import { useEffect } from "react";

/**
 * Phone status bar / browser bar colour. Phones paint the area around the clock with the
 * page's theme-color, so it must follow the theme the person chose in Seramet (not the phone's
 * own dark mode) and the screen they are on, or the app looks boxed in. Values match the
 * --card and --brand-deep tokens in styles.css.
 */
const APP = { light: "#ffffff", dark: "#1c2126" } as const;
export const BRAND_BAR = { light: "#145c45", dark: "#0f4a38" } as const;

const PHONE_QUERY = "(max-width: 1023px)";
const overrides: (typeof BRAND_BAR)[] = [];

function applyStatusBarColor() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const mode = root.classList.contains("dark") ? "dark" : "light";
  // Brand screens are green-topped on phones only; desktop keeps the app colour.
  const phone = window.matchMedia(PHONE_QUERY).matches;
  const override = phone ? overrides.at(-1) : undefined;
  const color = (override ?? APP)[mode];
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.append(meta);
  }
  meta.content = color;
  // iOS Safari tints the area behind the clock from the page edge, so the page must match.
  root.style.backgroundColor = override ? color : "";
}

/** Keeps theme-color in step with Seramet's own light/dark switch. Mount once at the root. */
export function useStatusBarThemeSync() {
  useEffect(() => {
    applyStatusBarColor();
    const observer = new MutationObserver(applyStatusBarColor);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    const media = window.matchMedia(PHONE_QUERY);
    media.addEventListener("change", applyStatusBarColor);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", applyStatusBarColor);
    };
  }, []);
}

/** Paints the status bar brand green while a full-bleed brand screen (sign in) is shown. */
export function useBrandStatusBar() {
  useEffect(() => {
    overrides.push(BRAND_BAR);
    applyStatusBarColor();
    return () => {
      overrides.splice(overrides.lastIndexOf(BRAND_BAR), 1);
      applyStatusBarColor();
    };
  }, []);
}
