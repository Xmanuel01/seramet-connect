import { test, expect, type Page } from "./fixtures";
import { readFileSync, readdirSync } from "node:fs";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));
const staticRoutes = [
  ...new Set(
    readdirSync("src/routes")
      .filter((name) => name.endsWith(".tsx"))
      .flatMap((name) =>
        [
          ...readFileSync("src/routes/" + name, "utf8").matchAll(/createFileRoute\("([^"$]+)"\)/g),
        ].map((match) => match[1]!),
      )
      .filter(
        (path) =>
          !["/login", "/staff-login", "/pos-login", "/register", "/reset-password"].includes(path),
      ),
  ),
];

async function overflowDetails(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector("main.seramet-mobile-main");
    if (!main) return [];
    // Overflow can be past the window, or only past the main area's content box: a grid or
    // flex main counts its end padding in scrollWidth, so a child 2px into it still overflows.
    const mainStyle = getComputedStyle(main);
    const limit = Math.min(
      innerWidth,
      main.getBoundingClientRect().left +
        main.clientLeft +
        main.clientWidth -
        parseFloat(mainStyle.paddingRight || "0"),
    );
    const sizes = {
      tag: "SIZES",
      classes: `page ${document.documentElement.scrollWidth}/${innerWidth} main ${main.scrollWidth}/${main.clientWidth} ${mainStyle.display} limit ${Math.round(limit)}`,
      width: 0,
      right: 0,
    };
    const found = [...main.querySelectorAll<HTMLElement>("*")]
      .filter((element) => {
        const bounds = element.getBoundingClientRect();
        if (bounds.width === 0 || bounds.right <= limit + 1) return false;
        // Deliberately scrollable tables/previews/navs are not page-level overflow.
        for (
          let parent = element.parentElement;
          parent && parent !== main;
          parent = parent.parentElement
        ) {
          if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowX)) return false;
        }
        return true;
      })
      .slice(0, 12)
      .map((element) => ({
        tag: element.tagName,
        classes: `${element.getAttribute("class") ?? ""} ${element.textContent?.slice(0, 40) ?? ""}`,
        width: Math.round(element.getBoundingClientRect().width),
        right: Math.round(element.getBoundingClientRect().right),
      }));
    // Text can spill past a box whose own edges fit, so check text runs as well.
    const clipped = (node: Node) => {
      for (
        let parent = node.parentElement;
        parent && parent !== main;
        parent = parent.parentElement
      ) {
        if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowX)) return true;
      }
      return false;
    };
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    const text: { tag: string; classes: string; width: number; right: number }[] = [];
    for (let node = walker.nextNode(); node && text.length < 8; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const bounds = range.getBoundingClientRect();
      if (bounds.width === 0 || bounds.right <= limit + 1 || clipped(node)) continue;
      text.push({
        tag: `TEXT in ${node.parentElement?.tagName ?? ""}`,
        classes: `${node.parentElement?.getAttribute("class") ?? ""} ${node.textContent.slice(0, 40)}`,
        width: Math.round(bounds.width),
        right: Math.round(bounds.right),
      });
    }
    return [sizes, ...found, ...text];
  });
}

test("all static application routes fit phone widths and retain desktop navigation", async ({
  browser,
}) => {
  test.setTimeout(600_000);
  if (
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E !== "true" ||
    process.env.SERAMET_E2E_BASE_URL ||
    !/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)
  ) {
    throw new Error("Disposable loopback mobile acceptance only");
  }
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await context.route("**/api/seramet/**", (route) =>
      route.continue({
        headers: {
          ...route.request().headers(),
          authorization: `Bearer ${fixture.managerAccessToken}`,
          "x-seramet-tenant-id": fixture.tenantId,
          "x-seramet-branch-id": fixture.firstBranchId,
        },
      }),
    );
    const page = await context.newPage();
    await page.goto("/login?account=1");
    await page.evaluate((f) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", f.tenantId);
      localStorage.setItem("seramet.session.user-id", f.userId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId: f.firstBranchId }),
      );
    }, fixture);
    const failures: string[] = [];
    for (const path of [...staticRoutes, "/items/E2E-001"]) {
      try {
        await page.goto(path, { timeout: 20_000 });
        await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible({
          timeout: 12_000,
        });
        await expect(page.locator("main")).toBeVisible();
        await expect(page.getByText("This page didn't load", { exact: true })).toHaveCount(0);
        for (const width of [320, 390, 430]) {
          await page.setViewportSize({ width, height: 844 });
          await expect
            .poll(
              () =>
                page.evaluate(
                  () =>
                    document.documentElement.scrollWidth <= innerWidth + 1 &&
                    [...document.querySelectorAll("main.seramet-mobile-main")].every(
                      (main) => main.scrollWidth <= main.clientWidth + 1,
                    ),
                ),
              { timeout: 3000, message: `${path} at ${width}px` },
            )
            .toBe(true);
        }
        await expect(page.getByRole("navigation", { name: "Mobile shortcuts" }))
          .toBeVisible({ timeout: 3000 })
          .catch(async (error) => {
            // Bare POS has its own order/menu nav; no extra tab bar should cover its actions.
            if (new URL(page.url()).pathname !== "/pos") throw error;
            await expect(page.getByRole("navigation", { name: "POS workspace" })).toBeVisible();
          });
        console.info("MOBILE", path, "PASS");
      } catch (error) {
        const message = `${path}: ${String(error).slice(0, 350)}`;
        failures.push(message);
        console.info(
          "MOBILE",
          message,
          JSON.stringify(await overflowDetails(page).catch(() => [])),
        );
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("navigation", { name: "Mobile shortcuts" })).toBeHidden();
    await expect(page.getByRole("navigation", { name: "Main navigation" }).first()).toBeVisible();
    expect(failures, failures.join("\n")).toEqual([]);
  } finally {
    await context.close();
  }
});

test("sign-in and public guest entry routes fit narrow phones", async ({ browser }) => {
  if (
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E !== "true" ||
    process.env.SERAMET_E2E_BASE_URL
  )
    throw new Error("Disposable loopback mobile acceptance only");
  const context = await browser.newContext({ viewport: { width: 320, height: 700 } });
  try {
    const page = await context.newPage();
    for (const path of [
      "/pos-login",
      "/login?account=1",
      "/staff-login",
      "/register",
      "/guest/" + fixture.tenantId,
      "/guest/" + fixture.tenantId + "/menu",
      "/guest/" + fixture.tenantId + "/reserve",
      "/guest/" + fixture.tenantId + "/account",
      "/guest/" + fixture.tenantId + "/track/invalid-token",
      "/guest/" + fixture.tenantId + "/reservation/invalid-token",
    ]) {
      await page.goto(path);
      await expect(page.locator("body")).toBeVisible();
      await expect(page.getByText("This page didn't load", { exact: true })).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), {
          message: path,
        })
        .toBe(true);
    }
  } finally {
    await context.close();
  }
});
