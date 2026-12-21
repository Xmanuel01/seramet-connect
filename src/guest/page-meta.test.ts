import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { guestPageTitle } from "@/guest/page-meta";

type Rule = { allow: boolean; pattern: string };

function robotsRules(): Rule[] {
  const text = readFileSync(new URL("../../public/robots.txt", import.meta.url), "utf8");
  return text
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .map((line) => /^(Allow|Disallow):\s*(\S+)$/i.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ allow: match[1]!.toLowerCase() === "allow", pattern: match[2]! }));
}

// Google's reading: the longest matching rule wins, and Allow wins a tie.
function crawlable(rules: Rule[], path: string): boolean {
  let best: Rule | undefined;
  for (const rule of rules) {
    const source = rule.pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    if (!new RegExp(`^${source}`).test(path)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow)
    )
      best = rule;
  }
  return best?.allow ?? true;
}

describe("public restaurant pages and search engines", () => {
  const rules = robotsRules();

  it("lets crawlers read restaurant pages and the data they show", () => {
    for (const path of [
      "/guest/mona-swahili",
      "/guest/mona-swahili/menu?branch=westlands",
      "/guest/mona-swahili/reserve?branch=westlands",
      "/api/seramet/guest/restaurants/mona-swahili",
      "/api/seramet/guest/restaurants/mona-swahili/westlands/menu?serviceMode=PICKUP",
      "/assets/index-3f2a.js",
      "/brand/seramet-icon-light.png",
      "/guest-cover.webp",
    ])
      expect(crawlable(rules, path), path).toBe(true);
  });

  it("keeps crawlers off personal links, table codes and the signed-in POS", () => {
    for (const path of [
      "/guest/mona-swahili/track/abc123",
      "/guest/mona-swahili/reservation/abc123",
      "/guest/mona-swahili/account?branch=westlands",
      "/guest/mona-swahili/menu?branch=westlands&qr=table-7",
      "/guest/mona-swahili/menu?branch=westlands&service=KIOSK",
      "/guest-service",
      "/",
      "/pos",
      "/api/seramet/orders",
      "/api/seramet/guest/orders/abc123",
    ])
      expect(crawlable(rules, path), path).toBe(false);
  });

  it("titles a page with the restaurant and branch once they load", () => {
    expect(guestPageTitle()).toBe("Order or reserve - Seramet Guest");
    expect(guestPageTitle({ publicName: "Mona Swahili", branchName: "Westlands" })).toBe(
      "Mona Swahili, Westlands - Order or reserve",
    );
    expect(guestPageTitle({ publicName: "Mona Swahili", branchName: "mona swahili" })).toBe(
      "Mona Swahili - Order or reserve",
    );
    expect(guestPageTitle({ publicName: " ", branchName: "Westlands" })).toBe(
      "Order or reserve - Seramet Guest",
    );
  });
});
