import { test as base, type BrowserContext, type Page } from "@playwright/test";

export { expect } from "@playwright/test";
export type { Browser, BrowserContext, Page, Response } from "@playwright/test";

/**
 * The till asks a cashier to count the float when no drawer is open ("Start your shift").
 * Journeys that are not about cash answer "Not now", as a person would, wherever the prompt
 * appears; tests/e2e/till-cash.spec.ts covers the prompt itself without this handler.
 */
function answerStartShift(page: Page) {
  void page
    .addLocatorHandler(page.getByRole("dialog", { name: "Start your shift" }), async (dialog) => {
      await dialog.getByRole("button", { name: "Not now" }).click();
    })
    .catch(() => undefined);
}

function prepare(context: BrowserContext) {
  context.pages().forEach(answerStartShift);
  context.on("page", answerStartShift);
}

export const test = base.extend<object, { answerStartShift: boolean }>({
  answerStartShift: [true, { option: true, scope: "worker" }],
  context: async ({ context, answerStartShift: enabled }, provide) => {
    if (enabled) prepare(context);
    await provide(context);
  },
  browser: [
    async ({ browser, answerStartShift: enabled }, provide) => {
      if (!enabled) return provide(browser);
      const newContext = browser.newContext.bind(browser);
      const patched = Object.create(browser) as typeof browser;
      patched.newContext = async (options) => {
        const context = await newContext(options);
        prepare(context);
        return context;
      };
      patched.newPage = async (options) => {
        const context = await patched.newContext(options);
        const page = await context.newPage();
        page.once("close", () => void context.close().catch(() => undefined));
        return page;
      };
      await provide(patched);
    },
    { scope: "worker" },
  ],
});
