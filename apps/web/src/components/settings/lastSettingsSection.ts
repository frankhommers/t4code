import { isElectron } from "~/env";

import { movedSettingsPath, SETTINGS_SECTION_LABELS, type SettingsPath } from "./settingsSearch";

export const LAST_SETTINGS_PATH_STORAGE_KEY = "t4code:last-settings-path";
export const DEFAULT_SETTINGS_PATH: SettingsPath = "/settings/general";

const REMEMBERED_DETAIL_PARENTS: Readonly<Record<string, SettingsPath>> = {
  "/settings/open-source-licenses": "/settings/about",
};

function isKnownSettingsPath(pathname: string): pathname is SettingsPath {
  return Object.hasOwn(SETTINGS_SECTION_LABELS, pathname);
}

export function normalizeRememberedSettingsPath(
  pathname: string,
  options?: { readonly desktop?: boolean },
): SettingsPath | null {
  const trimmed = pathname.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/settings") return null;

  const redirected = movedSettingsPath(trimmed, "") ?? trimmed;
  const canonical = REMEMBERED_DETAIL_PARENTS[redirected] ?? redirected;
  if (!isKnownSettingsPath(canonical)) return null;

  const isDesktop = options?.desktop ?? isElectron;
  if (canonical === "/settings/snap-shot" && !isDesktop) {
    return null;
  }

  return canonical;
}

export function readLastSettingsPath(options?: { readonly desktop?: boolean }): SettingsPath {
  try {
    if (typeof window === "undefined") return DEFAULT_SETTINGS_PATH;
    const raw = window.localStorage.getItem(LAST_SETTINGS_PATH_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS_PATH;
    return normalizeRememberedSettingsPath(raw, options) ?? DEFAULT_SETTINGS_PATH;
  } catch {
    return DEFAULT_SETTINGS_PATH;
  }
}

export function rememberLastSettingsPath(
  pathname: string,
  options?: { readonly desktop?: boolean },
): void {
  const normalized = normalizeRememberedSettingsPath(pathname, options);
  if (!normalized) return;
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(LAST_SETTINGS_PATH_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function clearLastSettingsPath(): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.removeItem(LAST_SETTINGS_PATH_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions.
  }
}
