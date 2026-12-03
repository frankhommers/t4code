// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type { AntigravityAuthMethod, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "./Drivers/AntigravitySkills.ts";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "Sign in to Antigravity in Settings before you continue.";

const maxAuthorizationUrlLength = 16_384;
const maxBrowserHelperLineLength =
  Math.max(ANTIGRAVITY_AUTH_BROWSER_MARKER.length, ANTIGRAVITY_AUTH_STDOUT_PREFIX.length) +
  maxAuthorizationUrlLength +
  2;
const maxAuthStdoutLineBytes = maxBrowserHelperLineLength;
const authPrefixBytes = new TextEncoder().encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
const decodeUrl = Schema.decodeUnknownEffect(Schema.URLFromString);
const decodeBrowserHelperUrl = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const ProfileSettingsFile = Schema.Struct({
  auth: Schema.Struct({ type: Schema.String }),
  gcp: Schema.optional(
    Schema.Struct({
      project: Schema.optional(Schema.String),
      location: Schema.optional(Schema.String),
    }),
  ),
});
const encodeProfileSettings = Schema.encodeSync(Schema.fromJsonString(ProfileSettingsFile));
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;
const browserPreflightUrl = "https://example.invalid/t3-antigravity-browser-preflight";

const removedEnvironmentKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "ANTIGRAVITY_GEMINI_DIR",
  "ANTIGRAVITY_APP_DATA_DIR",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tokenPath: string;
  readonly tempDirectory: string;
  readonly browserCommand: string;
  readonly caBundlePath?: string;
  /**
   * The profile already holds a file sign-in (`antigravity-oauth-token`, written by `--login`).
   * Forcing file storage without one hides the keyring sign-in agy 1.5.x made before, so every
   * session's `authenticate` fails as signed out until the user signs in again.
   */
  readonly fileTokenStorage?: boolean;
}

/** Where agy 1.5.16 keeps a Google sign-in under AGY_CLI_FORCE_FILE_TOKEN_STORAGE. */
const ANTIGRAVITY_FILE_TOKEN_NAME = "antigravity-oauth-token";

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  readonly apiKey: string;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

export function antigravityAuthUsesBrowser(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAuthLabel(authMethod: AntigravityAuthMethod): string {
  switch (authMethod) {
    case "oauth-personal":
      return "Google account";
    case "oauth-business":
      return "Gemini Enterprise";
    case "gemini-api-key":
      return "Gemini API key";
    case "agent-platform":
      return "Agent Platform";
  }
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.";
    case "gemini-api-key":
      return auth.apiKey ? null : "Enter a Gemini API key in the Antigravity provider settings.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "Agent Platform needs an API key, or a GCP project and location, in the Antigravity provider settings.";
  }
}

/**
 * `auth.type` names the selected method so a native logout clears only that method's credentials
 * instead of every stored token. Never holds a credential.
 */
function antigravityProfileSettings(auth: AntigravityAuthConfig): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return `${encodeProfileSettings({
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  })}\n`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function authSupportError(detail: string, cause?: unknown) {
  return new AcpErrors.AcpTransportError({ detail, cause });
}

// The 1.5 CLI answers `authenticate` with this internal error when it has no sign-in and no display.
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  return (
    (isAcpRequestError(error) &&
      (error.code === -32000 ||
        (error.code === -32603 && error.errorMessage.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)))) ||
    (isAcpTransportError(error) && error.detail === ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)
  );
}

export interface AntigravityInstanceDirectories {
  readonly profile: string;
  /** Keep beside the profile: 120-character archive members under its longer name would exceed Windows' 260-character limit. */
  readonly runtimeTemp: string;
}

/** Hashes the instance ID so case-only differences stay separate on case-insensitive filesystems. */
export const resolveAntigravityInstanceDirectories = Effect.fn(
  "resolveAntigravityInstanceDirectories",
)(function* (stateDir: string, instanceId: ProviderInstanceId) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const key = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(instanceId)));
  return {
    profile: path.join(stateDir, "providers", "antigravity", key),
    runtimeTemp: path.join(stateDir, "antigravity-tmp", key.slice(0, 12)),
  } satisfies AntigravityInstanceDirectories;
});

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Windows treats environment keys as case-insensitive. Remove aliases too.
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  // Put the GCP pair in settings.json because GOOGLE_API_KEY takes precedence in the environment.
  const credential =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? { GEMINI_API_KEY: auth.apiKey }
      : auth.authMethod === "agent-platform" && auth.apiKey
        ? { GOOGLE_API_KEY: auth.apiKey }
        : {};
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // Older runtimes use file token storage only over SSH; 1.5.16 honours the force flag. Force it
    // only once the `--login` token file exists: earlier it hides a keyring sign-in.
    ...(auth.authMethod === "oauth-personal"
      ? {
          SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
          ...(profile.fileTokenStorage === true ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" } : {}),
        }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
  };
}

class AntigravitySkillLinkError extends Schema.TaggedError<AntigravitySkillLinkError>()(
  "AntigravitySkillLinkError",
  { link: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Antigravity user configuration at ${this.link}.`;
  }
}

const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "skills.json"],
] as const;

const ANTIGRAVITY_MCP_CONFIG_SEGMENTS = ["config", "mcp_config.json"] as const;
const ANTIGRAVITY_LEGACY_MCP_CONFIG_SEGMENTS = ["antigravity", "mcp_config.json"] as const;
const ANTIGRAVITY_EMPTY_MCP_CONFIG_JSON = '{"mcpServers":{}}\n';
const MAX_EMPTY_MCP_CONFIG_BYTES = 64_000n;

const decodeMcpConfigObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeUnknownRecord = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);

/** CLI 1.5.8+ seeds a 0-byte or empty `{"mcpServers":{}}` placeholder that may safely be replaced. */
export function isEmptyAntigravityMcpConfig(text: string): boolean {
  if (text.trim().length === 0) return true;
  const parsed = Option.getOrUndefined(decodeMcpConfigObject(text));
  if (parsed === undefined) return false;
  const keys = Object.keys(parsed);
  if (keys.length === 0) return true;
  if (keys.length === 1 && keys[0] === "mcpServers") {
    const servers = Option.getOrUndefined(decodeUnknownRecord(parsed.mcpServers));
    return servers !== undefined && Object.keys(servers).length === 0;
  }
  return false;
}

const resolveUserAntigravityMcpConfig = Effect.fn("resolveUserAntigravityMcpConfig")(function* (
  userGemini: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const primary = path.join(userGemini, ...ANTIGRAVITY_MCP_CONFIG_SEGMENTS);
  if (yield* fs.exists(primary).pipe(Effect.orElseSucceed(() => false))) {
    return primary;
  }
  const legacy = path.join(userGemini, ...ANTIGRAVITY_LEGACY_MCP_CONFIG_SEGMENTS);
  if (yield* fs.exists(legacy).pipe(Effect.orElseSucceed(() => false))) {
    return legacy;
  }
  return undefined;
});

/** Private GEMINI_HOME isolates credentials and hooks; link global skills, rules, and MCP config from ~/.gemini. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  const links = antigravityUserSkillDirectories(path, input.profileDirectory);
  const targets = antigravityUserSkillDirectories(path, userGemini);
  const directoryType = input.platform === "win32" ? "junction" : "dir";
  const userMcpTarget =
    input.platform === "win32" ? undefined : yield* resolveUserAntigravityMcpConfig(userGemini);
  const mcpLink = path.join(input.profileDirectory, ...ANTIGRAVITY_MCP_CONFIG_SEGMENTS);
  for (const [link, target, type, replaceEmptyMcpPlaceholder] of [
    [links[0], targets[0], directoryType, false],
    [links[1], targets[1], directoryType, false],
    // File symlinks need elevation or Developer Mode on Windows, so config files are copied there.
    ...(input.platform === "win32"
      ? []
      : [
          ...antigravityUserConfigFiles.map(
            (segments) =>
              [
                path.join(input.profileDirectory, ...segments),
                path.join(userGemini, ...segments),
                "file",
                false,
              ] as const,
          ),
          [
            mcpLink,
            userMcpTarget ?? path.join(userGemini, ...ANTIGRAVITY_MCP_CONFIG_SEGMENTS),
            "file",
            true,
          ] as const,
        ]),
  ] as const) {
    yield* Effect.gen(function* () {
      // The harness creates these folders itself, and mkdir fails on a dangling link.
      if (!(yield* fs.exists(target))) {
        const linked = yield* fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (linked) yield* fs.remove(link);
        return;
      }
      const existing = yield* fs.readLink(link).pipe(
        Effect.map((value): string | undefined => path.resolve(path.dirname(link), value)),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        // An empty folder (or an empty mcp_config.json placeholder) is written by the harness before linking.
        Effect.catch((error) =>
          replaceEmptyMcpPlaceholder
            ? Effect.gen(function* () {
                const info = yield* fs.stat(link);
                if (info.type !== "File" || info.size > MAX_EMPTY_MCP_CONFIG_BYTES) {
                  return yield* Effect.fail(error);
                }
                const text = yield* fs.readFileString(link);
                if (!isEmptyAntigravityMcpConfig(text)) {
                  return yield* Effect.fail(error);
                }
                yield* fs.remove(link);
                return undefined;
              })
            : Effect.tryPromise({
                try: async () => {
                  const info = await NodeFSP.lstat(link);
                  if (info.isFile() && info.size === 0) return NodeFSP.unlink(link);
                  return NodeFSP.rmdir(link);
                },
                catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
              }).pipe(
                Effect.as(undefined),
                Effect.mapError(() => error),
              ),
        ),
      );
      if (existing === target) return;
      if (existing !== undefined) {
        yield* fs.remove(link);
      }
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(target, link, type),
        catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity user configuration is not linked into the profile.", {
          link,
          target,
          error,
        }),
      ),
    );
  }
});

const RuleCopiesJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeRuleCopies = Schema.decodeUnknownOption(RuleCopiesJson);
const encodeRuleCopies = Schema.encodeSync(RuleCopiesJson);

/** Copies refresh each launch; the recorded copy keeps a file the profile owns or edited untouched. */
const copyAntigravityUserConfigFiles = Effect.fn("copyAntigravityUserConfigFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly userHome: string;
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userGemini = path.join(input.userHome, ".gemini");
    const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
    const readOptional = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
    const manifestText = yield* readOptional(manifestPath);
    const copies: Record<string, string> = {
      ...Option.getOrElse(decodeRuleCopies(manifestText), () => ({})),
    };
    const userMcpTarget = yield* resolveUserAntigravityMcpConfig(userGemini);
    const entries = [
      ...antigravityUserConfigFiles.map((segments) => ({
        key: segments.join("/"),
        link: path.join(input.profileDirectory, ...segments),
        target: path.join(userGemini, ...segments),
        replaceEmptyMcpPlaceholder: false,
      })),
      {
        key: ANTIGRAVITY_MCP_CONFIG_SEGMENTS.join("/"),
        link: path.join(input.profileDirectory, ...ANTIGRAVITY_MCP_CONFIG_SEGMENTS),
        target: userMcpTarget ?? path.join(userGemini, ...ANTIGRAVITY_MCP_CONFIG_SEGMENTS),
        replaceEmptyMcpPlaceholder: true,
      },
    ];
    for (const { key, link, target, replaceEmptyMcpPlaceholder } of entries) {
      yield* Effect.gen(function* () {
        const current = yield* readOptional(link);
        const replaceablePlaceholder =
          replaceEmptyMcpPlaceholder &&
          current !== undefined &&
          isEmptyAntigravityMcpConfig(current);
        if (
          current !== undefined &&
          current !== "" &&
          current !== copies[key] &&
          !replaceablePlaceholder
        ) {
          delete copies[key];
          return;
        }
        const source = yield* readOptional(target);
        if (source === undefined) {
          if (current !== undefined && current === copies[key]) yield* fs.remove(link);
          delete copies[key];
          return;
        }
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.writeFileString(link, source);
        copies[key] = source;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity user configuration is not copied into the profile.", {
            link,
            target,
            error,
          }),
        ),
      );
    }
    yield* fs
      .writeFileString(manifestPath, encodeRuleCopies(copies))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity rule copy record could not be written.", { error }),
        ),
      );
  },
);

/**
 * Isolated GEMINI_HOME for lightweight text-generation helpers (title generation, prompt
 * suggestions): shares `antigravity-acp` credentials/session storage via a link while hiding
 * user `mcp_config.json`, hooks, skills, and rules so helpers stay fast and side-effect free.
 */
export const prepareAntigravityHelperProfile = Effect.fn("prepareAntigravityHelperProfile")(
  function* (input: {
    readonly profile: AntigravityProfile;
  }): Effect.fn.Return<
    AntigravityProfile,
    AcpErrors.AcpTransportError,
    FileSystem.FileSystem | Path.Path | Scope.Scope
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const helperGeminiHome = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-antigravity-helper-" })
      .pipe(
        Effect.mapError(() =>
          authSupportError("Could not create an isolated Antigravity helper profile."),
        ),
      );
    if (input.profile.platform !== "win32") {
      yield* fs
        .chmod(helperGeminiHome, 0o700)
        .pipe(
          Effect.mapError(() =>
            authSupportError("Could not set permissions on the Antigravity helper profile."),
          ),
        );
    }
    const helperAcpLink = path.join(helperGeminiHome, "antigravity-acp");
    const linkType = input.profile.platform === "win32" ? "junction" : "dir";
    yield* Effect.tryPromise({
      try: () => NodeFSP.symlink(input.profile.acpDirectory, helperAcpLink, linkType),
      catch: (cause) => authSupportError("Could not link Antigravity helper credentials.", cause),
    });
    // Unlink before the scoped temp directory finalizer runs so target data is never traversed.
    yield* Effect.addFinalizer(() => fs.remove(helperAcpLink).pipe(Effect.ignore));
    const configDirectory = path.join(helperGeminiHome, "config");
    yield* fs
      .makeDirectory(configDirectory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          authSupportError("Could not create the Antigravity helper configuration directory."),
        ),
      );
    yield* fs
      .writeFileString(
        path.join(configDirectory, "mcp_config.json"),
        ANTIGRAVITY_EMPTY_MCP_CONFIG_JSON,
      )
      .pipe(
        Effect.mapError(() =>
          authSupportError("Could not write the isolated Antigravity helper MCP configuration."),
        ),
      );
    return {
      ...input.profile,
      geminiHome: helperGeminiHome,
    };
  },
);

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
  readonly tempDirectory?: string;
  /** Skip the Node browser-suppression preflight subprocess for non-interactive commands. */
  readonly skipBrowserPreflight?: boolean;
}) {
  const auth = input.auth ?? ANTIGRAVITY_PERSONAL_AUTH;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome =
    input.userHome ??
    resolveAntigravityUserHome(
      platform,
      input.baseEnv ?? process.env,
      yield* HostProcess.HomeDirectory,
    );
  const runtimeExecutablePath =
    input.runtimeExecutablePath ??
    (yield* resolveNodeExecutable("Antigravity sign-in", input.baseEnv).pipe(
      Effect.mapError(
        (cause) =>
          new AcpErrors.AcpTransportError({
            detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
            cause,
          }),
      ),
    ));
  const helperExecutable =
    platform === "win32" ? runtimeExecutablePath.replaceAll("\\", "/") : runtimeExecutablePath;
  const browserArguments = [helperExecutable, "-e", browserHelperSource, "--", "%s"];
  const browserCommand = browserArguments.map(quoteBrowserArgument).join(" ");
  if (
    browserCommand.includes(platform === "win32" ? ";" : ":") ||
    helperExecutable.includes("\r") ||
    helperExecutable.includes("\n") ||
    helperExecutable.includes("\0") ||
    helperExecutable.includes("%s")
  ) {
    return yield* authSupportError(
      "The T3 runtime path cannot be used to suppress Antigravity browser launches.",
    );
  }

  const geminiHome = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const tempDirectory = input.tempDirectory ?? path.join(acpDirectory, "tmp");
  let caBundlePath: string | undefined;
  if (platform === "linux") {
    // Bundled Python may look for certificates at paths absent on this distribution.
    // Relative paths would resolve differently when the agent runs in the project directory.
    for (const candidate of [
      (input.baseEnv ?? process.env).NIX_SSL_CERT_FILE,
      "/etc/ssl/certs/ca-bundle.crt",
      "/etc/ssl/certs/ca-certificates.crt",
      "/etc/pki/tls/certs/ca-bundle.crt",
      "/etc/ssl/cert.pem",
    ]) {
      if (
        candidate &&
        path.isAbsolute(candidate) &&
        (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
      ) {
        caBundlePath = candidate;
        break;
      }
    }
  }
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "acp_token.json"),
    tempDirectory,
    browserCommand,
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
    fileTokenStorage: yield* fs
      .exists(path.join(acpDirectory, ANTIGRAVITY_FILE_TOKEN_NAME))
      .pipe(Effect.orElseSucceed(() => false)),
  };
  const environment = antigravityEnvironment(profile, input.baseEnv ?? process.env, auth);
  if (!input.skipBrowserPreflight) {
    const expectedLine = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"${browserPreflightUrl}"`;
    const verifyOnce = Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          helperExecutable,
          ["-e", browserHelperSource, "--", browserPreflightUrl],
          {
            env: environment,
            extendEnv: false,
            shell: false,
          },
        ),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 4_096 }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      // Runtime warnings (Node deprecations, Electron notices) may share stderr; only the marker matters.
      const markerSeen = stderr.text.split(/\r?\n/).some((line) => line === expectedLine);
      if (Number(exitCode) !== 0 || !markerSeen) {
        yield* Effect.logWarning(
          "Antigravity browser suppression check returned unexpected output.",
          {
            exitCode: Number(exitCode),
            stdoutBytes: stdout.bytes,
            stderr: stderr.text.slice(0, 1_000),
          },
        );
        return yield* authSupportError("Antigravity browser suppression could not be verified.");
      }
    }).pipe(Effect.scoped);
    // A cold start under load can fail the first run; one retry within the same 30s budget absorbs it.
    yield* verifyOnce.pipe(
      Effect.retry({ times: 1 }),
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.fail(authSupportError("Antigravity browser suppression verification timed out.")),
      }),
      Effect.mapError((error) =>
        error._tag === "AcpTransportError"
          ? error
          : authSupportError("Antigravity browser suppression could not be verified."),
      ),
    );
  }

  for (const directory of [geminiHome, acpDirectory, tempDirectory]) {
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          authSupportError("The Antigravity profile directory could not be created."),
        ),
      );
    if (platform !== "win32") {
      yield* fs
        .chmod(directory, 0o700)
        .pipe(
          Effect.mapError(() =>
            authSupportError("The Antigravity profile directory permissions could not be set."),
          ),
        );
    }
  }
  yield* fs
    .writeFileString(path.join(acpDirectory, "settings.json"), antigravityProfileSettings(auth))
    .pipe(
      Effect.mapError(() =>
        authSupportError("The Antigravity profile settings could not be written."),
      ),
    );
  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });
  if (platform === "win32") {
    yield* copyAntigravityUserConfigFiles({ profileDirectory: geminiHome, userHome });
  }
  return profile;
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.installation.executablePath,
    args: [
      "acp",
      "--gemini-dir",
      input.profile.geminiHome,
      "--app-data-dir",
      // The CLI joins this beneath gemini-dir, including when the value is absolute.
      "antigravity-acp",
    ],
    cwd: input.cwd,
    env: antigravityEnvironment(
      input.profile,
      input.baseEnv ?? process.env,
      input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
    ),
    extendEnv: false,
  };
}

const ANTIGRAVITY_USAGE_AGENT_NAME = "t3-usage";

/**
 * Prepares the temp cwd for `agy -p /usage`: a tool-less agent so a misrouted prompt cannot act,
 * and browser stubs that fail so a signed-out profile cannot open a sign-in page.
 */
export const prepareAntigravityCliUsageWorkspace = Effect.fn("prepareAntigravityCliUsageWorkspace")(
  function* (cwd: string, platform: NodeJS.Platform) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentDirectory = path.join(cwd, ".agents", "agents", ANTIGRAVITY_USAGE_AGENT_NAME);
    yield* fs.makeDirectory(agentDirectory, { recursive: true });
    yield* fs.writeFileString(
      path.join(agentDirectory, "agent.md"),
      [
        "---",
        `name: ${ANTIGRAVITY_USAGE_AGENT_NAME}`,
        "description: Read CLI usage only",
        "mainAgent: true",
        "subagent: false",
        "tools: []",
        "mcpServers: []",
        "---",
        "Do not run model prompts or tools.",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    if (platform === "win32") {
      yield* fs.writeFileString(path.join(cwd, "open.cmd"), "@exit /b 1\r\n");
      return;
    }
    for (const name of ["open", "xdg-open"]) {
      yield* fs.writeFileString(path.join(cwd, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    }
  },
);

/**
 * Isolated environment for an opt-in `agy -p /usage` invocation.
 * Points root `agy` at the instance's own ACP profile directory and strips display variables
 * so the command can never open a browser window or touch another account's home.
 * `cwd` must be prepared by `prepareAntigravityCliUsageWorkspace`.
 */
export function buildAntigravityCliUsageSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
  readonly runtimeTempDirectory?: string;
  readonly printTimeout?: string;
}) {
  const {
    DISPLAY: _display,
    WAYLAND_DISPLAY: _wayland,
    ...env
  } = antigravityEnvironment(
    input.profile,
    input.baseEnv ?? process.env,
    input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
  );
  const tempDirectory = input.runtimeTempDirectory ?? input.profile.tempDirectory;
  const windows = input.profile.platform === "win32";
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const inheritedPath = env[pathKey];
  const usageEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(windows ? { TEMP: tempDirectory, TMP: tempDirectory } : { TMPDIR: tempDirectory }),
    [pathKey]: inheritedPath ? `${input.cwd}${windows ? ";" : ":"}${inheritedPath}` : input.cwd,
    BROWSER: `${input.cwd}${windows ? "\\open.cmd" : "/open"}`,
    ANTIGRAVITY_GEMINI_DIR: input.profile.geminiHome,
    ANTIGRAVITY_APP_DATA_DIR: "antigravity-acp",
  };
  return {
    command: input.installation.executablePath,
    args: [
      "-p",
      "/usage",
      "--output-format",
      "json",
      "--agent",
      ANTIGRAVITY_USAGE_AGENT_NAME,
      "--print-timeout",
      input.printTimeout ?? "20s",
    ] as const,
    cwd: input.cwd,
    env: usageEnv,
    extendEnv: false as const,
  };
}

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export const parseAntigravityAuthorizationUrl = Effect.fn("parseAntigravityAuthorizationUrl")(
  function* (
    authorizationUrl: string,
    kind: "loopback" | "code" = "loopback",
  ): Effect.fn.Return<AntigravityAuthorizationUrl, AcpErrors.AcpError> {
    const invalidUrl = () =>
      authSupportError("Antigravity returned an invalid Google sign-in URL.");
    if (authorizationUrl.length > maxAuthorizationUrlLength || /\s/.test(authorizationUrl)) {
      return yield* invalidUrl();
    }
    const url = yield* decodeUrl(authorizationUrl).pipe(Effect.mapError(invalidUrl));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("response_type").length !== 1 ||
      url.searchParams.get("response_type") !== "code" ||
      state === null ||
      state.length === 0 ||
      state.length > 512 ||
      /\s/.test(state) ||
      redirectUri === null ||
      (kind === "loopback"
        ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
        : redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI)
    ) {
      return yield* invalidUrl();
    }
    if (kind === "code") return { authorizationUrl, redirectUri, state };
    const redirect = yield* decodeUrl(redirectUri).pipe(Effect.mapError(invalidUrl));
    if (Number(redirect.port) < 1_024) return yield* invalidUrl();
    return { authorizationUrl, redirectUri, state };
  },
);

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > maxAuthorizationUrlLength || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url === null ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function makeAntigravityStdoutTransform(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  const handleAuthLine = Effect.fn("antigravityAuthSupport.handleStdoutLine")(function* (
    line: Uint8Array,
  ) {
    const message = new TextDecoder().decode(line).replace(/\r?\n$/, "");
    const request = yield* parseAntigravityAuthorizationUrl(
      message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length),
    );
    if (!input.onAuthorizationUrl) {
      return yield* authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE);
    }
    yield* input.onAuthorizationUrl(request.authorizationUrl);
  });

  return (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ): Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpErrors.AcpError> =>
    Stream.suspend(() => {
      // Stream non-auth JSON-RPC lines directly so multi-megabyte session/load replays never
      // hit a buffer cap; only buffer lines matching the auth stdout prefix.
      let mode: "matching-prefix" | "buffering-auth" | "passthrough" = "matching-prefix";
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const drainPending = () => {
        const line = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return line;
      };
      return stdout.pipe(
        Stream.mapEffect(
          Effect.fn("antigravityAuthSupport.splitStdoutLines")(function* (chunk: Uint8Array) {
            const forwarded: Uint8Array[] = [];
            let offset = 0;
            while (offset < chunk.byteLength) {
              if (mode === "passthrough") {
                const newline = chunk.indexOf(10, offset);
                if (newline === -1) {
                  forwarded.push(chunk.subarray(offset));
                  offset = chunk.byteLength;
                } else {
                  forwarded.push(chunk.subarray(offset, newline + 1));
                  offset = newline + 1;
                  mode = "matching-prefix";
                }
                continue;
              }

              if (mode === "matching-prefix") {
                let i = offset;
                while (
                  i < chunk.byteLength &&
                  pendingBytes + (i - offset) < authPrefixBytes.byteLength &&
                  chunk[i] === authPrefixBytes[pendingBytes + (i - offset)]
                ) {
                  i += 1;
                }
                const matchedTotal = pendingBytes + (i - offset);
                if (matchedTotal === authPrefixBytes.byteLength) {
                  pending.push(chunk.slice(offset, i));
                  pendingBytes = matchedTotal;
                  offset = i;
                  mode = "buffering-auth";
                  continue;
                }
                if (i === chunk.byteLength) {
                  pending.push(chunk.slice(offset, i));
                  pendingBytes = matchedTotal;
                  offset = i;
                  continue;
                }
                if (pendingBytes > 0) {
                  forwarded.push(drainPending());
                }
                const newline = chunk.indexOf(10, offset);
                if (newline === -1) {
                  forwarded.push(chunk.subarray(offset));
                  offset = chunk.byteLength;
                  mode = "passthrough";
                } else {
                  forwarded.push(chunk.subarray(offset, newline + 1));
                  offset = newline + 1;
                }
                continue;
              }

              const newline = chunk.indexOf(10, offset);
              const end = newline === -1 ? chunk.byteLength : newline + 1;
              const part = chunk.slice(offset, end);
              if (pendingBytes + part.byteLength > maxAuthStdoutLineBytes) {
                return yield* authSupportError(
                  "Antigravity sent a protocol line that is too large.",
                );
              }
              pending.push(part);
              pendingBytes += part.byteLength;
              offset = end;
              if (newline !== -1) {
                const authLine = drainPending();
                mode = "matching-prefix";
                yield* handleAuthLine(authLine);
              }
            }
            return forwarded;
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.suspend(() => {
            if (pendingBytes === 0) return Stream.empty;
            const trailing = drainPending();
            if (mode === "buffering-auth") {
              return Stream.fromEffect(handleAuthLine(trailing)).pipe(Stream.drain);
            }
            return Stream.succeed(trailing);
          }),
        ),
      );
    });
}

export function makeAntigravityStderrHandler(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  let pending = "";
  // Untraced: this runs for every stderr line.
  const handleLine = Effect.fnUntraced(function* (line: string) {
    const message = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (message.length > maxBrowserHelperLineLength) return;
    const url = message.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
      ? Effect.succeed(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length))
      : message.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)
        ? decodeBrowserHelperUrl(message.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        : undefined;
    if (url === undefined) return;
    yield* url.pipe(
      Effect.flatMap(parseAntigravityAuthorizationUrl),
      Effect.matchEffect({
        onFailure: () => Effect.void,
        onSuccess: (request) =>
          input.onAuthorizationUrl
            ? input.onAuthorizationUrl(request.authorizationUrl)
            : Effect.fail(authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)),
      }),
    );
  });

  return Effect.fn("antigravityAuthSupport.handleStderr")(function* (text: string) {
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > maxBrowserHelperLineLength) pending = "";
    yield* Effect.forEach(lines, handleLine, { discard: true });
  });
}
