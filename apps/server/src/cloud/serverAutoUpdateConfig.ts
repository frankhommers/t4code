import {
  DEFAULT_SERVER_AUTO_UPDATE_SETTINGS,
  MAX_SERVER_AUTO_UPDATE_IDLE_MINUTES,
  MAX_SERVER_AUTO_UPDATE_INTERVAL_MINUTES,
  MIN_SERVER_AUTO_UPDATE_IDLE_MINUTES,
  MIN_SERVER_AUTO_UPDATE_INTERVAL_MINUTES,
  ServerAutoUpdateMode,
  ServerAutoUpdateSettings,
  type ServerAutoUpdateSettingsPatch,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const SERVER_AUTO_UPDATE_MODE_ENV = "T3CODE_SERVER_AUTO_UPDATE_MODE";
export const SERVER_AUTO_UPDATE_INTERVAL_MINUTES_ENV = "T3CODE_SERVER_AUTO_UPDATE_INTERVAL_MINUTES";
export const SERVER_AUTO_UPDATE_IDLE_MINUTES_ENV = "T3CODE_SERVER_AUTO_UPDATE_IDLE_MINUTES";
export const SERVER_AUTO_UPDATE_DEFER_TERMINALS_ENV = "T3CODE_SERVER_AUTO_UPDATE_DEFER_TERMINALS";

const decodeModeOption = Schema.decodeUnknownOption(ServerAutoUpdateMode);
const decodeAutoUpdateSettings = Schema.decodeUnknownEffect(ServerAutoUpdateSettings);
const decodeAutoUpdateSettingsOption = Schema.decodeUnknownOption(ServerAutoUpdateSettings);

export class ServerAutoUpdateConfigFileError extends Schema.TaggedError<ServerAutoUpdateConfigFileError>()(
  "ServerAutoUpdateConfigFileError",
  {
    settingsPath: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface EffectiveServerAutoUpdateSettings {
  readonly effective: ServerAutoUpdateSettings;
  readonly overrides: ReadonlyArray<string>;
}

function parseBoundedInt(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return undefined;
  return parsed;
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }
  return undefined;
}

export function resolveEffectiveServerAutoUpdateSettings(
  persisted: ServerAutoUpdateSettings,
  env: Readonly<Record<string, string | undefined>>,
): EffectiveServerAutoUpdateSettings {
  const overrides: Array<string> = [];
  let mode = persisted.mode;
  let checkIntervalMinutes = persisted.checkIntervalMinutes;
  let idleDelayMinutes = persisted.idleDelayMinutes;
  let deferWhileTerminalsActive = persisted.deferWhileTerminalsActive;

  const envMode = decodeModeOption(env[SERVER_AUTO_UPDATE_MODE_ENV]?.trim().toLowerCase());
  if (Option.isSome(envMode)) {
    mode = envMode.value;
    overrides.push(`${SERVER_AUTO_UPDATE_MODE_ENV}=${envMode.value}`);
  }

  const envInterval = parseBoundedInt(
    env[SERVER_AUTO_UPDATE_INTERVAL_MINUTES_ENV],
    MIN_SERVER_AUTO_UPDATE_INTERVAL_MINUTES,
    MAX_SERVER_AUTO_UPDATE_INTERVAL_MINUTES,
  );
  if (envInterval !== undefined) {
    checkIntervalMinutes = envInterval;
    overrides.push(`${SERVER_AUTO_UPDATE_INTERVAL_MINUTES_ENV}=${envInterval}`);
  }

  const envIdle = parseBoundedInt(
    env[SERVER_AUTO_UPDATE_IDLE_MINUTES_ENV],
    MIN_SERVER_AUTO_UPDATE_IDLE_MINUTES,
    MAX_SERVER_AUTO_UPDATE_IDLE_MINUTES,
  );
  if (envIdle !== undefined) {
    idleDelayMinutes = envIdle;
    overrides.push(`${SERVER_AUTO_UPDATE_IDLE_MINUTES_ENV}=${envIdle}`);
  }

  const envDeferTerminals = parseEnvBoolean(env[SERVER_AUTO_UPDATE_DEFER_TERMINALS_ENV]);
  if (envDeferTerminals !== undefined) {
    deferWhileTerminalsActive = envDeferTerminals;
    overrides.push(`${SERVER_AUTO_UPDATE_DEFER_TERMINALS_ENV}=${envDeferTerminals}`);
  }

  return {
    effective: {
      mode,
      checkIntervalMinutes,
      idleDelayMinutes,
      deferWhileTerminalsActive,
    },
    overrides,
  };
}

const readSettingsJsonObject = Effect.fn("cloud.server_auto_update.read_json")(function* (
  settingsPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerAutoUpdateConfigFileError({
          settingsPath,
          reason: `Could not inspect ${settingsPath}.`,
          cause,
        }),
    ),
  );
  if (!exists) return {} as Record<string, unknown>;
  const raw = yield* fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerAutoUpdateConfigFileError({
          settingsPath,
          reason: `Could not read ${settingsPath}.`,
          cause,
        }),
    ),
  );
  if (raw.trim().length === 0) return {} as Record<string, unknown>;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    return yield* new ServerAutoUpdateConfigFileError({
      settingsPath,
      reason: `${settingsPath} is not valid JSON.`,
      cause,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return yield* new ServerAutoUpdateConfigFileError({
      settingsPath,
      reason: `${settingsPath} must contain a JSON object.`,
    });
  }
  return { ...(parsed as Record<string, unknown>) };
});

export const readServerAutoUpdateFromSettingsFile = Effect.fn(
  "cloud.server_auto_update.read_settings_file",
)(function* (settingsPath: string) {
  const document = yield* readSettingsJsonObject(settingsPath);
  const decoded = decodeAutoUpdateSettingsOption(document["serverAutoUpdate"]);
  return Option.getOrElse(decoded, () => ({ ...DEFAULT_SERVER_AUTO_UPDATE_SETTINGS }));
});

export const updateServerAutoUpdateInSettingsFile = Effect.fn(
  "cloud.server_auto_update.update_settings_file",
)(function* (settingsPath: string, patch: ServerAutoUpdateSettingsPatch) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const document = yield* readSettingsJsonObject(settingsPath);
  const current = Option.getOrElse(
    decodeAutoUpdateSettingsOption(document["serverAutoUpdate"]),
    () => ({
      ...DEFAULT_SERVER_AUTO_UPDATE_SETTINGS,
    }),
  );
  const next = yield* decodeAutoUpdateSettings({
    mode: patch.mode ?? current.mode,
    checkIntervalMinutes: patch.checkIntervalMinutes ?? current.checkIntervalMinutes,
    idleDelayMinutes: patch.idleDelayMinutes ?? current.idleDelayMinutes,
    deferWhileTerminalsActive: patch.deferWhileTerminalsActive ?? current.deferWhileTerminalsActive,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerAutoUpdateConfigFileError({
          settingsPath,
          reason: "Invalid server auto-update settings.",
          cause,
        }),
    ),
  );
  const nextDocument = {
    ...document,
    serverAutoUpdate: next,
  };
  yield* fs.makeDirectory(path.dirname(settingsPath), { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerAutoUpdateConfigFileError({
          settingsPath,
          reason: `Could not prepare settings directory for ${settingsPath}.`,
          cause,
        }),
    ),
  );
  yield* writeFileStringAtomically({
    filePath: settingsPath,
    contents: `${JSON.stringify(nextDocument, null, 2)}\n`,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ServerAutoUpdateConfigFileError({
          settingsPath,
          reason: `Could not write ${settingsPath}.`,
          cause,
        }),
    ),
  );
  return next;
});

export function formatServerAutoUpdateOneLine(resolved: EffectiveServerAutoUpdateSettings): string {
  const { effective, overrides } = resolved;
  const suffix = overrides.length > 0 ? ` (env: ${overrides.join(", ")})` : "";
  if (effective.mode === "off") {
    return `off${suffix}`;
  }
  const terminals = effective.deferWhileTerminalsActive ? "wait for terminals" : "ignore terminals";
  return `${effective.mode} · check every ${effective.checkIntervalMinutes}m · idle ${effective.idleDelayMinutes}m · ${terminals}${suffix}`;
}
