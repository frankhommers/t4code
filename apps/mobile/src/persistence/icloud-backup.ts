export const ICLOUD_BACKUP_KEYS = {
  manifest: "manifest.v1",
  config: "config.v1",
  preferences: "preferences.v1",
  connectionCatalog: "connection-catalog.v1",
  dpopKey: "dpop-key.v1",
  relayTokens: "relay-tokens.v1",
  clerkJwt: "clerk-jwt.v1",
} as const;

export const LOCAL_SYNCED_SECRET_KEYS = {
  connectionCatalog: "t3code.connection-catalog.v1",
  dpopKey: "t3code.cloud.dpop-proof-key",
  relayTokens: "t3code.cloud.relay-access-tokens",
  clerkJwt: "__clerk_client_jwt",
} as const;

export interface ICloudBackupConfig {
  readonly enabled: boolean;
  readonly includePreferences: boolean;
  readonly includeEnvironments: boolean;
}

export const DEFAULT_ICLOUD_BACKUP_CONFIG: ICloudBackupConfig = {
  enabled: true,
  includePreferences: true,
  includeEnvironments: true,
};

export interface ICloudBackupManifest {
  readonly version: 1;
  readonly updatedAt: number;
  readonly deviceName: string;
  readonly preferencesUpdatedAt?: number;
  readonly catalogUpdatedAt?: number;
  readonly environmentCount: number;
  readonly hasCloudSession: boolean;
}

export interface ICloudTimestampedPayload {
  readonly updatedAt: number;
  readonly payload: string;
}

export interface ICloudNativeStatus {
  readonly available: boolean;
  readonly icloudSignedIn: boolean;
  readonly deviceName: string;
}

export interface ICloudBackupStatus extends ICloudNativeStatus {
  readonly config: ICloudBackupConfig;
  readonly manifest: ICloudBackupManifest | null;
}

export interface ICloudBackupBackend {
  icloudBackupStatus(): ICloudNativeStatus;
  icloudBackupGetItem(key: string): string | null;
  icloudBackupSetItem(key: string, value: string): boolean;
  icloudBackupRemoveItem(key: string): boolean;
  icloudBackupClearAll(): boolean;
}

interface LocalSecretStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

let cachedNativeBackend: ICloudBackupBackend | null | undefined;
let cachedSecureStore:
  | {
      getItem?: (key: string) => string | null;
      setItem?: (key: string, value: string) => void;
    }
  | null
  | undefined;

function isIOSRuntime(): boolean {
  try {
    const { Platform } = require("react-native") as { Platform?: { OS?: string } };
    return Platform?.OS === "ios";
  } catch {
    return false;
  }
}

function defaultNativeBackend(): ICloudBackupBackend | null {
  if (!isIOSRuntime()) return null;
  if (cachedNativeBackend !== undefined) return cachedNativeBackend;
  try {
    // Lazy require avoids loading Expo native bindings in Node unit tests.
    const { requireNativeModule } = require("expo") as {
      requireNativeModule: <T>(name: string) => T;
    };
    const mod = requireNativeModule<Partial<ICloudBackupBackend>>("T3NativeControls");
    if (
      typeof mod.icloudBackupStatus === "function" &&
      typeof mod.icloudBackupGetItem === "function" &&
      typeof mod.icloudBackupSetItem === "function" &&
      typeof mod.icloudBackupRemoveItem === "function" &&
      typeof mod.icloudBackupClearAll === "function"
    ) {
      cachedNativeBackend = mod as ICloudBackupBackend;
      return cachedNativeBackend;
    }
  } catch {
    // Native module unavailable (e.g. simulator/test without rebuild).
  }
  cachedNativeBackend = null;
  return null;
}

function resolveSecureStore() {
  if (cachedSecureStore !== undefined) return cachedSecureStore;
  try {
    cachedSecureStore = require("expo-secure-store") as {
      getItem?: (key: string) => string | null;
      setItem?: (key: string, value: string) => void;
    };
  } catch {
    cachedSecureStore = null;
  }
  return cachedSecureStore;
}

const defaultLocalSecrets: LocalSecretStore = {
  getItem: (key) => {
    try {
      return resolveSecureStore()?.getItem?.(key) ?? null;
    } catch {
      return null;
    }
  },
  setItem: (key, value) => {
    try {
      resolveSecureStore()?.setItem?.(key, value);
    } catch {
      // Ignore locked keychain writes during background boot.
    }
  },
};

function safeParseJson<T>(raw: string | null): T | null {
  if (!raw || raw.trim() === "") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseConfig(raw: string | null): ICloudBackupConfig {
  const parsed = safeParseJson<Partial<ICloudBackupConfig>>(raw);
  if (!parsed || typeof parsed !== "object") return DEFAULT_ICLOUD_BACKUP_CONFIG;
  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
    includePreferences:
      typeof parsed.includePreferences === "boolean" ? parsed.includePreferences : true,
    includeEnvironments:
      typeof parsed.includeEnvironments === "boolean" ? parsed.includeEnvironments : true,
  };
}

function parseManifest(raw: string | null): ICloudBackupManifest | null {
  const parsed = safeParseJson<Partial<ICloudBackupManifest>>(raw);
  if (
    !parsed ||
    parsed.version !== 1 ||
    typeof parsed.updatedAt !== "number" ||
    !Number.isFinite(parsed.updatedAt) ||
    typeof parsed.deviceName !== "string"
  ) {
    return null;
  }
  return {
    version: 1,
    updatedAt: parsed.updatedAt,
    deviceName: parsed.deviceName,
    ...(typeof parsed.preferencesUpdatedAt === "number"
      ? { preferencesUpdatedAt: parsed.preferencesUpdatedAt }
      : {}),
    ...(typeof parsed.catalogUpdatedAt === "number"
      ? { catalogUpdatedAt: parsed.catalogUpdatedAt }
      : {}),
    environmentCount:
      typeof parsed.environmentCount === "number" && parsed.environmentCount >= 0
        ? parsed.environmentCount
        : 0,
    hasCloudSession: Boolean(parsed.hasCloudSession),
  };
}

function parseTimestampedPayload(raw: string | null): ICloudTimestampedPayload | null {
  const parsed = safeParseJson<Partial<ICloudTimestampedPayload>>(raw);
  if (
    !parsed ||
    typeof parsed.updatedAt !== "number" ||
    !Number.isFinite(parsed.updatedAt) ||
    typeof parsed.payload !== "string" ||
    parsed.payload.trim() === ""
  ) {
    return null;
  }
  return { updatedAt: parsed.updatedAt, payload: parsed.payload };
}

function countCatalogEnvironments(catalogRaw: string | null): number {
  const parsed = safeParseJson<{ targets?: unknown }>(catalogRaw);
  return Array.isArray(parsed?.targets) ? parsed.targets.length : 0;
}

function hasAnyCatalogTargets(catalogRaw: string | null): boolean {
  return countCatalogEnvironments(catalogRaw) > 0;
}

interface RawCatalogShape {
  readonly version?: number;
  readonly targets?: ReadonlyArray<{ readonly environmentId?: string } & Record<string, unknown>>;
  readonly disabledEnvironmentIds?: ReadonlyArray<string>;
  readonly dismissedEnvironmentIds?: ReadonlyArray<string>;
  readonly profiles?: ReadonlyArray<{ readonly connectionId?: string } & Record<string, unknown>>;
  readonly credentials?: ReadonlyArray<
    { readonly connectionId?: string } & Record<string, unknown>
  >;
  readonly remoteDpopTokens?: ReadonlyArray<
    { readonly environmentId?: string } & Record<string, unknown>
  >;
  readonly githubRoutingPermissions?: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
}

/**
 * Merges environments backed up from another device into a local catalog without removing
 * existing local environments or resurrecting environments explicitly dismissed locally.
 */
export function mergeConnectionCatalogJson(
  localRaw: string | null,
  remoteRaw: string | null,
): { readonly merged: string; readonly changed: boolean } | null {
  if (!remoteRaw || remoteRaw.trim() === "") return null;
  const remote = safeParseJson<RawCatalogShape>(remoteRaw);
  if (!remote || !Array.isArray(remote.targets) || remote.targets.length === 0) {
    return null;
  }
  if (!localRaw || localRaw.trim() === "") {
    return { merged: remoteRaw, changed: true };
  }
  const local = safeParseJson<RawCatalogShape>(localRaw);
  if (!local || !Array.isArray(local.targets) || local.targets.length === 0) {
    return { merged: remoteRaw, changed: true };
  }

  const localEnvIds = new Set(
    local.targets
      .map((target) => target.environmentId)
      .filter((id): id is string => typeof id === "string"),
  );
  const dismissedIds = new Set(
    (local.dismissedEnvironmentIds ?? []).filter((id): id is string => typeof id === "string"),
  );
  const addedTargets = remote.targets.filter(
    (target) =>
      typeof target.environmentId === "string" &&
      !localEnvIds.has(target.environmentId) &&
      !dismissedIds.has(target.environmentId),
  );
  if (addedTargets.length === 0) {
    return { merged: localRaw, changed: false };
  }

  const localProfileIds = new Set(
    (local.profiles ?? [])
      .map((profile) => profile.connectionId)
      .filter((id): id is string => typeof id === "string"),
  );
  const addedProfiles = (remote.profiles ?? []).filter(
    (profile) =>
      typeof profile.connectionId === "string" && !localProfileIds.has(profile.connectionId),
  );

  const localCredentialIds = new Set(
    (local.credentials ?? [])
      .map((entry) => entry.connectionId)
      .filter((id): id is string => typeof id === "string"),
  );
  const addedCredentials = (remote.credentials ?? []).filter(
    (entry) =>
      typeof entry.connectionId === "string" && !localCredentialIds.has(entry.connectionId),
  );

  const localTokenEnvIds = new Set(
    (local.remoteDpopTokens ?? [])
      .map((entry) => entry.environmentId)
      .filter((id): id is string => typeof id === "string"),
  );
  const addedTokens = (remote.remoteDpopTokens ?? []).filter(
    (entry) =>
      typeof entry.environmentId === "string" &&
      !localTokenEnvIds.has(entry.environmentId) &&
      !dismissedIds.has(entry.environmentId),
  );

  const addedEnvIds = new Set(
    addedTargets
      .map((target) => target.environmentId)
      .filter((id): id is string => typeof id === "string"),
  );
  const localDisabled = new Set(local.disabledEnvironmentIds ?? []);
  for (const disabledId of remote.disabledEnvironmentIds ?? []) {
    if (addedEnvIds.has(disabledId)) {
      localDisabled.add(disabledId);
    }
  }

  const next: RawCatalogShape = {
    ...local,
    targets: [...local.targets, ...addedTargets],
    disabledEnvironmentIds: [...localDisabled],
    profiles: [...(local.profiles ?? []), ...addedProfiles],
    credentials: [...(local.credentials ?? []), ...addedCredentials],
    remoteDpopTokens: [...(local.remoteDpopTokens ?? []), ...addedTokens],
    ...(!local.githubRoutingPermissions?.length && remote.githubRoutingPermissions?.length
      ? { githubRoutingPermissions: remote.githubRoutingPermissions }
      : {}),
  };
  return { merged: JSON.stringify(next), changed: true };
}

export function createICloudBackupController(deps?: {
  readonly backend?: ICloudBackupBackend | null;
  readonly localSecrets?: LocalSecretStore;
  readonly now?: () => number;
}) {
  const resolveBackend = () =>
    deps && "backend" in deps ? (deps.backend ?? null) : defaultNativeBackend();
  const localSecrets = deps?.localSecrets ?? defaultLocalSecrets;
  const now = deps?.now ?? Date.now;

  const readConfig = (): ICloudBackupConfig => {
    const backend = resolveBackend();
    if (!backend) return { ...DEFAULT_ICLOUD_BACKUP_CONFIG, enabled: false };
    try {
      return parseConfig(backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.config));
    } catch {
      return DEFAULT_ICLOUD_BACKUP_CONFIG;
    }
  };

  const readManifest = (): ICloudBackupManifest | null => {
    const backend = resolveBackend();
    if (!backend) return null;
    try {
      return parseManifest(backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.manifest));
    } catch {
      return null;
    }
  };

  const writeManifestPatch = (patch: Partial<Omit<ICloudBackupManifest, "version">>) => {
    const backend = resolveBackend();
    if (!backend) return false;
    try {
      const nativeStatus = backend.icloudBackupStatus();
      const existing = readManifest();
      const next: ICloudBackupManifest = {
        version: 1,
        updatedAt: patch.updatedAt ?? now(),
        deviceName: patch.deviceName ?? nativeStatus.deviceName ?? "iOS",
        ...(patch.preferencesUpdatedAt !== undefined
          ? { preferencesUpdatedAt: patch.preferencesUpdatedAt }
          : existing?.preferencesUpdatedAt !== undefined
            ? { preferencesUpdatedAt: existing.preferencesUpdatedAt }
            : {}),
        ...(patch.catalogUpdatedAt !== undefined
          ? { catalogUpdatedAt: patch.catalogUpdatedAt }
          : existing?.catalogUpdatedAt !== undefined
            ? { catalogUpdatedAt: existing.catalogUpdatedAt }
            : {}),
        environmentCount: patch.environmentCount ?? existing?.environmentCount ?? 0,
        hasCloudSession: patch.hasCloudSession ?? existing?.hasCloudSession ?? false,
      };
      return backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.manifest, JSON.stringify(next));
    } catch {
      return false;
    }
  };

  const getStatus = (): ICloudBackupStatus => {
    const backend = resolveBackend();
    if (!backend) {
      return {
        available: false,
        icloudSignedIn: false,
        deviceName: "",
        config: { ...DEFAULT_ICLOUD_BACKUP_CONFIG, enabled: false },
        manifest: null,
      };
    }
    try {
      const nativeStatus = backend.icloudBackupStatus();
      return {
        ...nativeStatus,
        config: readConfig(),
        manifest: readManifest(),
      };
    } catch {
      return {
        available: false,
        icloudSignedIn: false,
        deviceName: "",
        config: { ...DEFAULT_ICLOUD_BACKUP_CONFIG, enabled: false },
        manifest: null,
      };
    }
  };

  const updateConfig = (patch: Partial<ICloudBackupConfig>): ICloudBackupConfig => {
    const current = readConfig();
    const next: ICloudBackupConfig = { ...current, ...patch };
    const backend = resolveBackend();
    if (backend) {
      try {
        backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.config, JSON.stringify(next));
      } catch {
        // Ignore transient keychain write error.
      }
    }
    return next;
  };

  const readPreferencesBackup = (): ICloudTimestampedPayload | null => {
    const backend = resolveBackend();
    if (!backend) return null;
    const config = readConfig();
    if (!config.enabled || !config.includePreferences) return null;
    try {
      return parseTimestampedPayload(backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.preferences));
    } catch {
      return null;
    }
  };

  const writePreferencesBackup = (payload: string, updatedAt = now()): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = readConfig();
    if (!config.enabled || !config.includePreferences) return false;
    try {
      const ok = backend.icloudBackupSetItem(
        ICLOUD_BACKUP_KEYS.preferences,
        JSON.stringify({ updatedAt, payload } satisfies ICloudTimestampedPayload),
      );
      if (ok) {
        writeManifestPatch({ updatedAt, preferencesUpdatedAt: updatedAt });
      }
      return ok;
    } catch {
      return false;
    }
  };

  const readConnectionCatalogBackup = (): ICloudTimestampedPayload | null => {
    const backend = resolveBackend();
    if (!backend) return null;
    const config = readConfig();
    if (!config.enabled || !config.includeEnvironments) return null;
    try {
      return parseTimestampedPayload(
        backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.connectionCatalog),
      );
    } catch {
      return null;
    }
  };

  const writeConnectionCatalogBackup = (payload: string, updatedAt = now()): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = readConfig();
    if (!config.enabled || !config.includeEnvironments) return false;
    try {
      const ok = backend.icloudBackupSetItem(
        ICLOUD_BACKUP_KEYS.connectionCatalog,
        JSON.stringify({ updatedAt, payload } satisfies ICloudTimestampedPayload),
      );
      if (ok) {
        writeManifestPatch({
          updatedAt,
          catalogUpdatedAt: updatedAt,
          environmentCount: countCatalogEnvironments(payload),
        });
      }
      return ok;
    } catch {
      return false;
    }
  };

  const backupAuxiliarySecrets = (): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = readConfig();
    if (!config.enabled || !config.includeEnvironments) return false;
    let hasCloudSession = false;
    try {
      const dpop = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.dpopKey);
      if (dpop) backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.dpopKey, dpop);

      const relayTokens = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.relayTokens);
      if (relayTokens) backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.relayTokens, relayTokens);

      const clerkJwt = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.clerkJwt);
      if (clerkJwt) {
        backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.clerkJwt, clerkJwt);
        hasCloudSession = true;
      }
      writeManifestPatch({ hasCloudSession });
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Runs synchronously at app launch before ClerkProvider and CatalogStore initialize.
   * Restores environments, DPoP key, relay tokens, and T4 Account session on a fresh install
   * (or merges newly added environments from another device).
   */
  const restoreSecretsOnBootSync = (): {
    readonly restoredCatalog: boolean;
    readonly restoredCloudAuth: boolean;
  } => {
    const backend = resolveBackend();
    if (!backend) return { restoredCatalog: false, restoredCloudAuth: false };
    const config = readConfig();
    if (!config.enabled || !config.includeEnvironments) {
      return { restoredCatalog: false, restoredCloudAuth: false };
    }
    let restoredCatalog = false;
    let restoredCloudAuth = false;
    try {
      const remoteCatalog = readConnectionCatalogBackup();
      if (remoteCatalog) {
        const localCatalog = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog);
        if (!hasAnyCatalogTargets(localCatalog)) {
          localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog, remoteCatalog.payload);
          restoredCatalog = true;
        } else {
          const merged = mergeConnectionCatalogJson(localCatalog, remoteCatalog.payload);
          if (merged?.changed) {
            localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog, merged.merged);
            restoredCatalog = true;
          }
        }
      }

      const localDpop = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.dpopKey);
      if (!localDpop) {
        const remoteDpop = backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.dpopKey);
        if (remoteDpop) {
          localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.dpopKey, remoteDpop);
        }
      }

      const localRelay = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.relayTokens);
      if (!localRelay) {
        const remoteRelay = backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.relayTokens);
        if (remoteRelay) {
          localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.relayTokens, remoteRelay);
        }
      }

      const localClerk = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.clerkJwt);
      if (!localClerk) {
        const remoteClerk = backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.clerkJwt);
        if (remoteClerk) {
          localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.clerkJwt, remoteClerk);
          restoredCloudAuth = true;
        }
      }
    } catch {
      // Never block app boot on keychain errors.
    }
    return { restoredCatalog, restoredCloudAuth };
  };

  /**
   * Forces a full restore of environments & auth secrets from iCloud, overwriting local copies
   * when an iCloud snapshot exists.
   */
  const forceRestoreSecretsFromICloud = (): {
    readonly restoredCatalog: boolean;
    readonly restoredCloudAuth: boolean;
  } => {
    const backend = resolveBackend();
    if (!backend) return { restoredCatalog: false, restoredCloudAuth: false };
    let restoredCatalog = false;
    let restoredCloudAuth = false;
    try {
      const remoteCatalog = parseTimestampedPayload(
        backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.connectionCatalog),
      );
      if (remoteCatalog) {
        localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog, remoteCatalog.payload);
        restoredCatalog = true;
      }
      const remoteDpop = backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.dpopKey);
      if (remoteDpop) localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.dpopKey, remoteDpop);

      const remoteRelay = backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.relayTokens);
      if (remoteRelay) localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.relayTokens, remoteRelay);

      const remoteClerk = backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.clerkJwt);
      if (remoteClerk) {
        localSecrets.setItem(LOCAL_SYNCED_SECRET_KEYS.clerkJwt, remoteClerk);
        restoredCloudAuth = true;
      }
    } catch {
      // Ignore errors.
    }
    return { restoredCatalog, restoredCloudAuth };
  };

  const backupAllLocalSecrets = (): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = readConfig();
    if (!config.enabled || !config.includeEnvironments) return false;
    let wrote = false;
    const catalog = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog);
    if (catalog && hasAnyCatalogTargets(catalog)) {
      wrote = writeConnectionCatalogBackup(catalog, now()) || wrote;
    }
    wrote = backupAuxiliarySecrets() || wrote;
    return wrote;
  };

  const clearBackup = (): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    try {
      const config = readConfig();
      const cleared = backend.icloudBackupClearAll();
      // Preserve the user's toggle preferences after wiping backup snapshots.
      backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.config, JSON.stringify(config));
      return cleared;
    } catch {
      return false;
    }
  };

  return {
    getStatus,
    readConfig,
    updateConfig,
    readManifest,
    readPreferencesBackup,
    writePreferencesBackup,
    readConnectionCatalogBackup,
    writeConnectionCatalogBackup,
    backupAuxiliarySecrets,
    backupAllLocalSecrets,
    restoreSecretsOnBootSync,
    forceRestoreSecretsFromICloud,
    clearBackup,
  } as const;
}

export const icloudBackup = createICloudBackupController();
