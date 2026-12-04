import { touchActiveProfile } from "./lib/profiles_bootstrap.js";
import { applyGeneratedThemeToFrames, applyThemeToDocument, persistTheme, readTheme, startThemeSync, THEME_KEY } from "../../shell/views/lib/workspace-theme.js";

export { applyGeneratedTheme, applyGeneratedThemeToDocument, applyGeneratedThemeToFrames,
    applyThemeToDocument, applyThemeScrollbarToDocument, GENERATED_THEME_ID_KEY,
    GENERATED_THEME_CSS_KEY, LEGACY_THEME_KEY, persistTheme, THEME_KEY } from "../../shell/views/lib/workspace-theme.js";

export function getTheme() {
    applyThemeToDocument();
    return readTheme();
}

export function setTheme(theme) {
    const next = persistTheme(theme);
    touchActiveProfile();
    applyGeneratedThemeToFrames();
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("think:theme-changed", { detail: next }));
    }
}

startThemeSync({ canvas: true });
