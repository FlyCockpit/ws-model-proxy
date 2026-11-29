import { describe, expect, it, vi } from "vitest";
import { DEFAULT_LOCALE, NAMESPACES, SUPPORTED_LOCALES } from "./config";
import i18n from "./index";

describe("cold locale resources", () => {
  it("has every shell locale synchronously and loads the remaining namespaces on demand", async () => {
    // This file has its own module graph and no preceding language switch.
    // A warmed singleton in a hydration matrix could hide missing eager data.
    expect(i18n.language).toBe(DEFAULT_LOCALE);
    for (const locale of SUPPORTED_LOCALES) {
      expect(i18n.hasResourceBundle(locale, "nav")).toBe(true);
      expect(i18n.hasResourceBundle(locale, "common")).toBe(true);
      if (locale !== DEFAULT_LOCALE) {
        expect(i18n.hasResourceBundle(locale, "auth")).toBe(false);
      }
    }
    for (const locale of SUPPORTED_LOCALES) {
      await i18n.changeLanguage(locale);
      await vi.waitFor(() => {
        for (const namespace of NAMESPACES) {
          expect(i18n.hasResourceBundle(locale, namespace)).toBe(true);
        }
      });
    }
    await i18n.changeLanguage(DEFAULT_LOCALE);
  });
});
