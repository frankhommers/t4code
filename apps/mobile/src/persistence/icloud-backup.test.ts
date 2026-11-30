import { describe, expect, it } from "vite-plus/test";

import {
  createICloudBackupController,
  ICLOUD_BACKUP_KEYS,
  LOCAL_SYNCED_SECRET_KEYS,
  mergeConnectionCatalogJson,
  type ICloudBackupBackend,
} from "./icloud-backup";

function createMemoryBackend(deviceName = "Ethan's iPhone") {
  const store = new Map<string, string>();
  const backend: ICloudBackupBackend = {
    icloudBackupStatus: () => ({
      available: true,
      icloudSignedIn: true,
      deviceName,
    }),
    icloudBackupGetItem: (key) => store.get(key) ?? null,
    icloudBackupSetItem: (key, value) => {
      store.set(key, value);
      return true;
    },
    icloudBackupRemoveItem: (key) => {
      store.delete(key);
      return true;
    },
    icloudBackupClearAll: () => {
      store.clear();
      return true;
    },
  };
  return { backend, store };
}

function createMemorySecrets() {
  const store = new Map<string, string>();
  return {
    store,
    secrets: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    },
  };
}

describe("icloud-backup", () => {
  it("backs up preferences, environments, and cloud credentials and restores them on fresh install", () => {
    let clock = 1_700_000_000_000;
    const { backend } = createMemoryBackend("Ethan's iPhone");
    const phoneSecrets = createMemorySecrets();

    const catalogJson = JSON.stringify({
      version: 1,
      targets: [{ environmentId: "env-work", label: "Work" }],
      disabledEnvironmentIds: [],
      dismissedEnvironmentIds: [],
      profiles: [{ connectionId: "conn-1" }],
      credentials: [{ connectionId: "conn-1", credential: { token: "secret-1" } }],
      remoteDpopTokens: [{ environmentId: "env-work", accessToken: "dpop-tok" }],
    });
    phoneSecrets.store.set(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog, catalogJson);
    phoneSecrets.store.set(LOCAL_SYNCED_SECRET_KEYS.dpopKey, '{"kty":"EC","d":"priv"}');
    phoneSecrets.store.set(LOCAL_SYNCED_SECRET_KEYS.relayTokens, '{"version":1,"entries":[]}');
    phoneSecrets.store.set(LOCAL_SYNCED_SECRET_KEYS.clerkJwt, "clerk-session-jwt");

    const phone = createICloudBackupController({
      backend,
      localSecrets: phoneSecrets.secrets,
      now: () => ++clock,
    });
    const prefsJson = JSON.stringify({ themeMode: "dark", locale: "zh" });
    expect(phone.writePreferencesBackup(prefsJson)).toBe(true);
    expect(phone.backupAllLocalSecrets()).toBe(true);

    const status = phone.getStatus();
    expect(status.available).toBe(true);
    expect(status.manifest?.environmentCount).toBe(1);
    expect(status.manifest?.hasCloudSession).toBe(true);
    expect(status.manifest?.deviceName).toBe("Ethan's iPhone");

    // Simulate deleting the app and reinstalling on a fresh device (empty local secrets).
    const freshSecrets = createMemorySecrets();
    const freshInstall = createICloudBackupController({
      backend,
      localSecrets: freshSecrets.secrets,
      now: () => ++clock,
    });

    const restoredSecrets = freshInstall.restoreSecretsOnBootSync();
    expect(restoredSecrets).toEqual({ restoredCatalog: true, restoredCloudAuth: true });
    expect(freshSecrets.store.get(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog)).toBe(catalogJson);
    expect(freshSecrets.store.get(LOCAL_SYNCED_SECRET_KEYS.dpopKey)).toBe(
      '{"kty":"EC","d":"priv"}',
    );
    expect(freshSecrets.store.get(LOCAL_SYNCED_SECRET_KEYS.relayTokens)).toBe(
      '{"version":1,"entries":[]}',
    );
    expect(freshSecrets.store.get(LOCAL_SYNCED_SECRET_KEYS.clerkJwt)).toBe("clerk-session-jwt");

    const restoredPrefs = freshInstall.readPreferencesBackup();
    expect(restoredPrefs?.payload).toBe(prefsJson);
  });

  it("merges new environments from iCloud without clobbering local or dismissed environments", () => {
    const local = JSON.stringify({
      version: 1,
      targets: [{ environmentId: "env-ipad", label: "iPad Local" }],
      disabledEnvironmentIds: [],
      dismissedEnvironmentIds: ["env-removed"],
      profiles: [{ connectionId: "conn-ipad" }],
      credentials: [{ connectionId: "conn-ipad", credential: { token: "a" } }],
      remoteDpopTokens: [],
    });
    const remote = JSON.stringify({
      version: 1,
      targets: [
        { environmentId: "env-work", label: "Work" },
        { environmentId: "env-removed", label: "Removed" },
      ],
      disabledEnvironmentIds: ["env-work"],
      dismissedEnvironmentIds: [],
      profiles: [{ connectionId: "conn-work" }],
      credentials: [{ connectionId: "conn-work", credential: { token: "b" } }],
      remoteDpopTokens: [{ environmentId: "env-work", accessToken: "tok" }],
    });

    const result = mergeConnectionCatalogJson(local, remote);
    expect(result?.changed).toBe(true);
    const parsed = JSON.parse(result!.merged) as {
      targets: Array<{ environmentId: string }>;
      disabledEnvironmentIds: string[];
      profiles: Array<{ connectionId: string }>;
      credentials: Array<{ connectionId: string }>;
      remoteDpopTokens: Array<{ environmentId: string }>;
    };
    expect(parsed.targets.map((t) => t.environmentId)).toEqual(["env-ipad", "env-work"]);
    expect(parsed.disabledEnvironmentIds).toEqual(["env-work"]);
    expect(parsed.profiles.map((p) => p.connectionId)).toEqual(["conn-ipad", "conn-work"]);
    expect(parsed.credentials.map((c) => c.connectionId)).toEqual(["conn-ipad", "conn-work"]);
    expect(parsed.remoteDpopTokens.map((t) => t.environmentId)).toEqual(["env-work"]);
  });

  it("respects disabled config and clears snapshots while preserving user toggles", () => {
    const { backend, store } = createMemoryBackend();
    const { secrets } = createMemorySecrets();
    const controller = createICloudBackupController({ backend, localSecrets: secrets });

    controller.updateConfig({ enabled: false });
    expect(controller.writePreferencesBackup('{"themeMode":"dark"}')).toBe(false);
    expect(store.has(ICLOUD_BACKUP_KEYS.preferences)).toBe(false);

    controller.updateConfig({ enabled: true });
    expect(controller.writePreferencesBackup('{"themeMode":"dark"}')).toBe(true);
    expect(store.has(ICLOUD_BACKUP_KEYS.preferences)).toBe(true);

    expect(controller.clearBackup()).toBe(true);
    expect(store.has(ICLOUD_BACKUP_KEYS.preferences)).toBe(false);
    expect(store.has(ICLOUD_BACKUP_KEYS.manifest)).toBe(false);
    expect(controller.readConfig().enabled).toBe(true);
  });

  it("caches config reads and deduplicates identical async backup writes", async () => {
    const store = new Map<string, string>();
    let getCalls = 0;
    let setCalls = 0;
    const backend: ICloudBackupBackend = {
      icloudBackupStatus: () => ({
        available: true,
        icloudSignedIn: true,
        deviceName: "Ethan's iPad",
      }),
      icloudBackupStatusAsync: async () => ({
        available: true,
        icloudSignedIn: true,
        deviceName: "Ethan's iPad",
      }),
      icloudBackupGetItem: (key) => {
        getCalls += 1;
        return store.get(key) ?? null;
      },
      icloudBackupGetItemAsync: async (key) => {
        getCalls += 1;
        return store.get(key) ?? null;
      },
      icloudBackupSetItem: (key, value) => {
        setCalls += 1;
        store.set(key, value);
        return true;
      },
      icloudBackupSetItemAsync: async (key, value) => {
        setCalls += 1;
        store.set(key, value);
        return true;
      },
      icloudBackupRemoveItem: (key) => {
        store.delete(key);
        return true;
      },
      icloudBackupClearAll: () => {
        store.clear();
        return true;
      },
    };
    const { secrets } = createMemorySecrets();
    const controller = createICloudBackupController({ backend, localSecrets: secrets });

    const payload = JSON.stringify({ themeMode: "dark", locale: "zh" });
    expect(await controller.writePreferencesBackupAsync(payload)).toBe(true);
    const setsAfterFirstWrite = setCalls;
    const getsAfterFirstWrite = getCalls;

    // Identical payload should short-circuit without touching Keychain again.
    expect(await controller.writePreferencesBackupAsync(payload)).toBe(true);
    expect(setCalls).toBe(setsAfterFirstWrite);
    expect(getCalls).toBe(getsAfterFirstWrite);

    // Changed payload should write again.
    const nextPayload = JSON.stringify({ themeMode: "light", locale: "zh" });
    expect(await controller.writePreferencesBackupAsync(nextPayload)).toBe(true);
    expect(setCalls).toBeGreaterThan(setsAfterFirstWrite);
  });
});
