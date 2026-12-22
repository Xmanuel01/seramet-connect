import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compile, optimize } from "@tailwindcss/node";
import { describe, expect, it } from "vitest";

// Phone dialogs are bottom sheets. The production build compiles styles.css with Tailwind and
// minifies it as @tailwindcss/vite does; that once dropped the rule's "translate: none" and left
// every phone dialog shifted half off the screen by the desktop centring (translate -50% -50%).
describe("phone dialog sheet survives the production CSS build", () => {
  it("still cancels the desktop centring after the minifier", async () => {
    const path = resolve(process.cwd(), "src/styles.css");
    const compiler = await compile(readFileSync(path, "utf8"), {
      base: dirname(path),
      onDependency: () => undefined,
    });
    const built = compiler.build(["translate-x-[-50%]", "translate-y-[-50%]"]);
    const minified = optimize(built, { minify: true }).code;
    const rule = minified.match(/\.seramet-dialog-content\{[^}]*inset:auto 0 0[^}]*\}/)?.[0];
    expect(rule, "the phone bottom-sheet rule").toBeDefined();
    expect(rule).toContain("--tw-translate-x:0");
    expect(rule).toContain("--tw-translate-y:0");
  }, 30_000);
});
