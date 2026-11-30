import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../state/atom-registry";
import { saveMobilePreferences } from "../state/preferences";
import { icloudBackup } from "./icloud-backup";
import { loadPreferences } from "./imperative";
import type { Preferences } from "./mobile-preferences";

let lastSyncedRemotePrefsAt = 0;

function parsePreferencesJson(raw: string): Preferences | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Preferences)
      : null;
  } catch {
    return null;
  }
}

/**
 * Forces an immediate snapshot of local preferences, environments, and auth credentials
 * into Apple iCloud Keychain.
 */
export async function backupNowToICloud(): Promise<boolean> {
  const status = icloudBackup.getStatus();
  if (!status.available || !status.config.enabled) return false;
  let backedUp = false;
  if (status.config.includePreferences) {
    try {
      const preferences = await loadPreferences();
      if (Object.keys(preferences).length > 0) {
        backedUp = icloudBackup.writePreferencesBackup(JSON.stringify(preferences)) || backedUp;
      }
    } catch {
      // Continue backing up secrets even if SQLite preferences fail to load.
    }
  }
  if (status.config.includeEnvironments) {
    backedUp = icloudBackup.backupAllLocalSecrets() || backedUp;
  }
  return backedUp;
}

/**
 * Pulls the latest iCloud snapshot into local storage and refreshes in-memory preferences.
 */
export async function restoreNowFromICloud(): Promise<{
  readonly restoredPreferences: boolean;
  readonly restoredEnvironments: boolean;
  readonly restoredCloudAuth: boolean;
}> {
  const status = icloudBackup.getStatus();
  if (!status.available) {
    return { restoredPreferences: false, restoredEnvironments: false, restoredCloudAuth: false };
  }
  let restoredPreferences = false;
  const remotePrefs = icloudBackup.readPreferencesBackup();
  if (remotePrefs) {
    const parsed = parsePreferencesJson(remotePrefs.payload);
    if (parsed) {
      lastSyncedRemotePrefsAt = remotePrefs.updatedAt;
      await runAtomCommand(appAtomRegistry, saveMobilePreferences, parsed, {
        reportFailure: false,
      });
      restoredPreferences = true;
    }
  }
  const secretRestore = icloudBackup.forceRestoreSecretsFromICloud();
  return {
    restoredPreferences,
    restoredEnvironments: secretRestore.restoredCatalog,
    restoredCloudAuth: secretRestore.restoredCloudAuth,
  };
}

async function syncOnForegroundOrLaunch(): Promise<void> {
  const status = await icloudBackup.getStatusAsync();
  if (!status.available || !status.config.enabled) return;

  // 1. Pull newer preferences written by another device (e.g. iPhone <-> iPad).
  if (status.config.includePreferences) {
    const remotePrefs = await icloudBackup.readPreferencesBackupAsync();
    if (remotePrefs && remotePrefs.updatedAt > lastSyncedRemotePrefsAt) {
      lastSyncedRemotePrefsAt = remotePrefs.updatedAt;
      const parsed = parsePreferencesJson(remotePrefs.payload);
      if (parsed) {
        await runAtomCommand(appAtomRegistry, saveMobilePreferences, parsed, {
          reportFailure: false,
        }).catch(() => {});
      }
    } else if (!remotePrefs) {
      // First time upgrading an existing device: push current preferences to iCloud immediately.
      const preferences = await loadPreferences().catch(() => null);
      if (preferences && Object.keys(preferences).length > 0) {
        const now = Date.now();
        lastSyncedRemotePrefsAt = now;
        await icloudBackup.writePreferencesBackupAsync(JSON.stringify(preferences), now);
      }
    }
  }

  // 2. Keep local environments, DPoP key, relay tokens, and Clerk session backed up.
  if (status.config.includeEnvironments) {
    await icloudBackup.backupAllLocalSecretsAsync();
  }
}

export function installICloudBackupSync(): () => void {
  if (Platform.OS !== "ios") return () => {};
  let syncInFlight = false;
  const runSync = () => {
    if (syncInFlight) return;
    syncInFlight = true;
    void syncOnForegroundOrLaunch().finally(() => {
      syncInFlight = false;
    });
  };
  const initialTimer = setTimeout(runSync, 1_500);
  const subscription = AppState.addEventListener("change", (nextState) => {
    if (nextState === "active") {
      runSync();
    }
  });
  return () => {
    clearTimeout(initialTimer);
    subscription.remove();
  };
}
