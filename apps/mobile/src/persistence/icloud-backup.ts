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
  icloudBackupStatusAsync?(): Promise<ICloudNativeStatus>;
  icloudBackupGetItemAsync?(key: string): Promise<string | null>;
  icloudBackupSetItemAsync?(key: string, value: string): Promise<boolean>;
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

  let cachedConfig: ICloudBackupConfig | null = null;
  let cachedNativeStatus: ICloudNativeStatus | null = null;
  let cachedManifest: ICloudBackupManifest | null | undefined;
  const lastWrittenPayloadByKey = new Map<string, string>();
  let pendingPrefsTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPrefsPayload: { payload: string; updatedAt: number } | null = null;
  let pendingCatalogTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCatalogPayload: { payload: string; updatedAt: number } | null = null;

  const getItemAsync = (backend: ICloudBackupBackend, key: string): Promise<string | null> =>
    typeof backend.icloudBackupGetItemAsync === "function"
      ? backend.icloudBackupGetItemAsync(key)
      : Promise.resolve(backend.icloudBackupGetItem(key));

  const setItemAsync = (
    backend: ICloudBackupBackend,
    key: string,
    value: string,
  ): Promise<boolean> =>
    typeof backend.icloudBackupSetItemAsync === "function"
      ? backend.icloudBackupSetItemAsync(key, value)
      : Promise.resolve(backend.icloudBackupSetItem(key, value));

  const statusAsync = (backend: ICloudBackupBackend): Promise<ICloudNativeStatus> =>
    typeof backend.icloudBackupStatusAsync === "function"
      ? backend.icloudBackupStatusAsync()
      : Promise.resolve(backend.icloudBackupStatus());

  const readConfig = (options?: { readonly force?: boolean }): ICloudBackupConfig => {
    const backend = resolveBackend();
    if (!backend) return { ...DEFAULT_ICLOUD_BACKUP_CONFIG, enabled: false };
    if (!options?.force && cachedConfig !== null) return cachedConfig;
    try {
      cachedConfig = parseConfig(backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.config));
      return cachedConfig;
    } catch {
      return cachedConfig ?? DEFAULT_ICLOUD_BACKUP_CONFIG;
    }
  };

  const readConfigAsync = async (options?: {
    readonly force?: boolean;
  }): Promise<ICloudBackupConfig> => {
    const backend = resolveBackend();
    if (!backend) return { ...DEFAULT_ICLOUD_BACKUP_CONFIG, enabled: false };
    if (!options?.force && cachedConfig !== null) return cachedConfig;
    try {
      cachedConfig = parseConfig(await getItemAsync(backend, ICLOUD_BACKUP_KEYS.config));
      return cachedConfig;
    } catch {
      return cachedConfig ?? DEFAULT_ICLOUD_BACKUP_CONFIG;
    }
  };

  const readManifest = (options?: { readonly force?: boolean }): ICloudBackupManifest | null => {
    const backend = resolveBackend();
    if (!backend) return null;
    if (!options?.force && cachedManifest !== undefined) return cachedManifest;
    try {
      cachedManifest = parseManifest(backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.manifest));
      return cachedManifest;
    } catch {
      return cachedManifest ?? null;
    }
  };

  const readManifestAsync = async (options?: {
    readonly force?: boolean;
  }): Promise<ICloudBackupManifest | null> => {
    const backend = resolveBackend();
    if (!backend) return null;
    if (!options?.force && cachedManifest !== undefined) return cachedManifest;
    try {
      cachedManifest = parseManifest(await getItemAsync(backend, ICLOUD_BACKUP_KEYS.manifest));
      return cachedManifest;
    } catch {
      return cachedManifest ?? null;
    }
  };

  const buildNextManifest = (
    nativeStatus: ICloudNativeStatus,
    existing: ICloudBackupManifest | null,
    patch: Partial<Omit<ICloudBackupManifest, "version">>,
  ): ICloudBackupManifest => ({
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
  });

  const writeManifestPatch = (patch: Partial<Omit<ICloudBackupManifest, "version">>) => {
    const backend = resolveBackend();
    if (!backend) return false;
    try {
      const nativeStatus = cachedNativeStatus ?? backend.icloudBackupStatus();
      cachedNativeStatus = nativeStatus;
      const existing = readManifest();
      const next = buildNextManifest(nativeStatus, existing, patch);
      const ok = backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.manifest, JSON.stringify(next));
      if (ok) cachedManifest = next;
      return ok;
    } catch {
      return false;
    }
  };

  const writeManifestPatchAsync = async (
    patch: Partial<Omit<ICloudBackupManifest, "version">>,
  ): Promise<boolean> => {
    const backend = resolveBackend();
    if (!backend) return false;
    try {
      const nativeStatus = cachedNativeStatus ?? (await statusAsync(backend));
      cachedNativeStatus = nativeStatus;
      const existing = await readManifestAsync();
      const next = buildNextManifest(nativeStatus, existing, patch);
      const ok = await setItemAsync(backend, ICLOUD_BACKUP_KEYS.manifest, JSON.stringify(next));
      if (ok) cachedManifest = next;
      return ok;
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
      cachedNativeStatus = nativeStatus;
      return {
        ...nativeStatus,
        config: readConfig({ force: true }),
        manifest: readManifest({ force: true }),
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

  const getStatusAsync = async (): Promise<ICloudBackupStatus> => {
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
      const [nativeStatus, config, manifest] = await Promise.all([
        statusAsync(backend),
        readConfigAsync({ force: true }),
        readManifestAsync({ force: true }),
      ]);
      cachedNativeStatus = nativeStatus;
      return { ...nativeStatus, config, manifest };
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
    cachedConfig = next;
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
      const parsed = parseTimestampedPayload(
        backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.preferences),
      );
      if (parsed) lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.preferences, parsed.payload);
      return parsed;
    } catch {
      return null;
    }
  };

  const readPreferencesBackupAsync = async (): Promise<ICloudTimestampedPayload | null> => {
    const backend = resolveBackend();
    if (!backend) return null;
    const config = await readConfigAsync();
    if (!config.enabled || !config.includePreferences) return null;
    try {
      const parsed = parseTimestampedPayload(
        await getItemAsync(backend, ICLOUD_BACKUP_KEYS.preferences),
      );
      if (parsed) lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.preferences, parsed.payload);
      return parsed;
    } catch {
      return null;
    }
  };

  const writePreferencesBackup = (payload: string, updatedAt = now()): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = readConfig();
    if (!config.enabled || !config.includePreferences) return false;
    if (lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.preferences) === payload) return true;
    try {
      const ok = backend.icloudBackupSetItem(
        ICLOUD_BACKUP_KEYS.preferences,
        JSON.stringify({ updatedAt, payload } satisfies ICloudTimestampedPayload),
      );
      if (ok) {
        lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.preferences, payload);
        writeManifestPatch({ updatedAt, preferencesUpdatedAt: updatedAt });
      }
      return ok;
    } catch {
      return false;
    }
  };

  const writePreferencesBackupAsync = async (
    payload: string,
    updatedAt = now(),
  ): Promise<boolean> => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = await readConfigAsync();
    if (!config.enabled || !config.includePreferences) return false;
    if (lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.preferences) === payload) return true;
    try {
      const ok = await setItemAsync(
        backend,
        ICLOUD_BACKUP_KEYS.preferences,
        JSON.stringify({ updatedAt, payload } satisfies ICloudTimestampedPayload),
      );
      if (ok) {
        lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.preferences, payload);
        await writeManifestPatchAsync({ updatedAt, preferencesUpdatedAt: updatedAt });
      }
      return ok;
    } catch {
      return false;
    }
  };

  const schedulePreferencesBackup = (payload: string, updatedAt = now()): void => {
    if (!resolveBackend()) return;
    if (lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.preferences) === payload) return;
    pendingPrefsPayload = { payload, updatedAt };
    if (pendingPrefsTimer !== null) clearTimeout(pendingPrefsTimer);
    pendingPrefsTimer = setTimeout(() => {
      pendingPrefsTimer = null;
      const next = pendingPrefsPayload;
      pendingPrefsPayload = null;
      if (next) void writePreferencesBackupAsync(next.payload, next.updatedAt);
    }, 1_500);
  };

  const readConnectionCatalogBackup = (): ICloudTimestampedPayload | null => {
    const backend = resolveBackend();
    if (!backend) return null;
    const config = readConfig();
    if (!config.enabled || !config.includeEnvironments) return null;
    try {
      const parsed = parseTimestampedPayload(
        backend.icloudBackupGetItem(ICLOUD_BACKUP_KEYS.connectionCatalog),
      );
      if (parsed) lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.connectionCatalog, parsed.payload);
      return parsed;
    } catch {
      return null;
    }
  };

  const writeConnectionCatalogBackup = (payload: string, updatedAt = now()): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = readConfig();
    if (!config.enabled || !config.includeEnvironments) return false;
    if (lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.connectionCatalog) === payload) return true;
    try {
      const ok = backend.icloudBackupSetItem(
        ICLOUD_BACKUP_KEYS.connectionCatalog,
        JSON.stringify({ updatedAt, payload } satisfies ICloudTimestampedPayload),
      );
      if (ok) {
        lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.connectionCatalog, payload);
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

  const writeConnectionCatalogBackupAsync = async (
    payload: string,
    updatedAt = now(),
  ): Promise<boolean> => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = await readConfigAsync();
    if (!config.enabled || !config.includeEnvironments) return false;
    if (lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.connectionCatalog) === payload) return true;
    try {
      const ok = await setItemAsync(
        backend,
        ICLOUD_BACKUP_KEYS.connectionCatalog,
        JSON.stringify({ updatedAt, payload } satisfies ICloudTimestampedPayload),
      );
      if (ok) {
        lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.connectionCatalog, payload);
        await writeManifestPatchAsync({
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
    let changed = false;
    try {
      const dpop = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.dpopKey);
      if (dpop && lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.dpopKey) !== dpop) {
        if (backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.dpopKey, dpop)) {
          lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.dpopKey, dpop);
          changed = true;
        }
      }

      const relayTokens = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.relayTokens);
      if (
        relayTokens &&
        lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.relayTokens) !== relayTokens
      ) {
        if (backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.relayTokens, relayTokens)) {
          lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.relayTokens, relayTokens);
          changed = true;
        }
      }

      const clerkJwt = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.clerkJwt);
      if (clerkJwt) {
        hasCloudSession = true;
        if (lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.clerkJwt) !== clerkJwt) {
          if (backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.clerkJwt, clerkJwt)) {
            lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.clerkJwt, clerkJwt);
            changed = true;
          }
        }
      }
      if (changed || cachedManifest?.hasCloudSession !== hasCloudSession) {
        writeManifestPatch({ hasCloudSession });
      }
      return true;
    } catch {
      return false;
    }
  };

  const backupAuxiliarySecretsAsync = async (): Promise<boolean> => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = await readConfigAsync();
    if (!config.enabled || !config.includeEnvironments) return false;
    let hasCloudSession = false;
    let changed = false;
    try {
      const dpop = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.dpopKey);
      if (dpop && lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.dpopKey) !== dpop) {
        if (await setItemAsync(backend, ICLOUD_BACKUP_KEYS.dpopKey, dpop)) {
          lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.dpopKey, dpop);
          changed = true;
        }
      }

      const relayTokens = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.relayTokens);
      if (
        relayTokens &&
        lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.relayTokens) !== relayTokens
      ) {
        if (await setItemAsync(backend, ICLOUD_BACKUP_KEYS.relayTokens, relayTokens)) {
          lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.relayTokens, relayTokens);
          changed = true;
        }
      }

      const clerkJwt = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.clerkJwt);
      if (clerkJwt) {
        hasCloudSession = true;
        if (lastWrittenPayloadByKey.get(ICLOUD_BACKUP_KEYS.clerkJwt) !== clerkJwt) {
          if (await setItemAsync(backend, ICLOUD_BACKUP_KEYS.clerkJwt, clerkJwt)) {
            lastWrittenPayloadByKey.set(ICLOUD_BACKUP_KEYS.clerkJwt, clerkJwt);
            changed = true;
          }
        }
      }
      if (changed || cachedManifest?.hasCloudSession !== hasCloudSession) {
        await writeManifestPatchAsync({ hasCloudSession });
      }
      return true;
    } catch {
      return false;
    }
  };

  const scheduleConnectionCatalogBackup = (payload: string, updatedAt = now()): void => {
    if (!resolveBackend()) return;
    pendingCatalogPayload = { payload, updatedAt };
    if (pendingCatalogTimer !== null) clearTimeout(pendingCatalogTimer);
    pendingCatalogTimer = setTimeout(() => {
      pendingCatalogTimer = null;
      const next = pendingCatalogPayload;
      pendingCatalogPayload = null;
      if (next) {
        void writeConnectionCatalogBackupAsync(next.payload, next.updatedAt).then(() =>
          backupAuxiliarySecretsAsync(),
        );
      }
    }, 1_000);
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

  const backupAllLocalSecretsAsync = async (): Promise<boolean> => {
    const backend = resolveBackend();
    if (!backend) return false;
    const config = await readConfigAsync();
    if (!config.enabled || !config.includeEnvironments) return false;
    let wrote = false;
    const catalog = localSecrets.getItem(LOCAL_SYNCED_SECRET_KEYS.connectionCatalog);
    if (catalog && hasAnyCatalogTargets(catalog)) {
      wrote = (await writeConnectionCatalogBackupAsync(catalog, now())) || wrote;
    }
    wrote = (await backupAuxiliarySecretsAsync()) || wrote;
    return wrote;
  };

  const clearBackup = (): boolean => {
    const backend = resolveBackend();
    if (!backend) return false;
    try {
      const config = readConfig();
      const cleared = backend.icloudBackupClearAll();
      lastWrittenPayloadByKey.clear();
      cachedManifest = null;
      cachedConfig = config;
      // Preserve the user's toggle preferences after wiping backup snapshots.
      backend.icloudBackupSetItem(ICLOUD_BACKUP_KEYS.config, JSON.stringify(config));
      return cleared;
    } catch {
      return false;
    }
  };

  return {
    getStatus,
    getStatusAsync,
    readConfig,
    readConfigAsync,
    updateConfig,
    readManifest,
    readManifestAsync,
    readPreferencesBackup,
    readPreferencesBackupAsync,
    writePreferencesBackup,
    writePreferencesBackupAsync,
    schedulePreferencesBackup,
    readConnectionCatalogBackup,
    writeConnectionCatalogBackup,
    writeConnectionCatalogBackupAsync,
    scheduleConnectionCatalogBackup,
    backupAuxiliarySecrets,
    backupAuxiliarySecretsAsync,
    backupAllLocalSecrets,
    backupAllLocalSecretsAsync,
    restoreSecretsOnBootSync,
    forceRestoreSecretsFromICloud,
    clearBackup,
  } as const;
}

export const icloudBackup = createICloudBackupController();
