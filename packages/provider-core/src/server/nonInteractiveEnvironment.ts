import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { mergeProviderInstanceEnvironment } from "./instanceEnvironment.ts";
import * as ProviderHost from "./ProviderHost.ts";

/**
 * Env vars set on agent provider processes (never on interactive user terminals) so
 * common CLIs fail fast instead of blocking indefinitely on `/dev/tty` or pagers.
 *
 * Intentionally avoids `CI=1` or auto-accept flags like `NPM_CONFIG_YES=true` which
 * change build/test semantics or silently approve destructive actions.
 */
const AGENT_NON_INTERACTIVE_DEFAULT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  NONINTERACTIVE: "1",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  DEBIAN_FRONTEND: "noninteractive",
  GH_PROMPT_DISABLED: "1",
  PIP_NO_INPUT: "1",
};

const AGENT_NON_INTERACTIVE_POSIX_PAGER_ENV: Readonly<Record<string, string>> = {
  PAGER: "cat",
  GIT_PAGER: "cat",
  MANPAGER: "cat",
  SYSTEMD_PAGER: "cat",
  AWS_PAGER: "",
};

const AGENT_NON_INTERACTIVE_WIN32_PAGER_ENV: Readonly<Record<string, string>> = {
  GIT_PAGER: "",
  AWS_PAGER: "",
};

const DEFAULT_POSIX_PATH = "/usr/bin:/bin";
const FALSE_BINARY_CANDIDATES = ["/usr/bin/false", "/bin/false"] as const;

export const AGENT_SUDO_SHIM_ALLOW_ENV = "T4_ALLOW_INTERACTIVE_SUDO";
export const AGENT_SUDO_SHIM_DISABLE_ENV = "T4_DISABLE_AGENT_SUDO_SHIM";

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * POSIX `/bin/sh` `sudo` wrapper that injects `-n` unless the caller opted out or passed
 * `-n`/`-S`/`-A`/`-V`/`-K`/`--help`/`--version` or standalone `-h`/`-k`.
 * Preserves `request_secret`'s `sudo -S -p ''` flow while failing fast on bare `sudo`.
 */
export function buildAgentSudoShimScript(shimDir: string): string {
  return `#!/bin/sh
# T4 Code non-interactive fail-fast sudo shim.
# Opt out via ${AGENT_SUDO_SHIM_ALLOW_ENV}=1 or explicit -S/--stdin, -A/--askpass, or -n/--non-interactive.

if [ "\${_T4_SUDO_SHIM_EXEC:-}" = "$0" ]; then
  echo "sudo: recursive shim invocation detected" >&2
  exit 127
fi

BAKED_SHIM_DIR=${shellSingleQuote(shimDir)}
CANON_BAKED_SHIM_DIR=$(CDPATH= cd -P -- "$BAKED_SHIM_DIR" 2>/dev/null && pwd -P)
case "$0" in
  */*)
    SELF_SHIM_DIR=$(CDPATH= cd -P -- "$(dirname -- "$0")" 2>/dev/null && pwd -P)
    ;;
  *)
    SELF_SHIM_DIR=""
    ;;
esac

REAL_SUDO=""
OLD_IFS=$IFS
IFS=:
set -f
for dir in \${PATH:-${DEFAULT_POSIX_PATH}}; do
  [ -z "$dir" ] && dir=.
  canon_dir=$(CDPATH= cd -P -- "$dir" 2>/dev/null && pwd -P)
  if [ -n "$CANON_BAKED_SHIM_DIR" ] && [ "$canon_dir" = "$CANON_BAKED_SHIM_DIR" ]; then
    continue
  fi
  if [ -n "$SELF_SHIM_DIR" ] && [ "$canon_dir" = "$SELF_SHIM_DIR" ]; then
    continue
  fi
  candidate="$dir/sudo"
  if [ -f "$candidate" ] && [ -x "$candidate" ]; then
    if [ "$candidate" -ef "$0" ] 2>/dev/null; then
      continue
    fi
    REAL_SUDO="$candidate"
    break
  fi
done
set +f
IFS=$OLD_IFS

if [ -z "$REAL_SUDO" ]; then
  echo "sudo: command not found" >&2
  exit 127
fi

if [ "\${${AGENT_SUDO_SHIM_ALLOW_ENV}:-}" = "1" ] || [ "$#" -eq 0 ]; then
  _T4_SUDO_SHIM_EXEC="$REAL_SUDO" exec "$REAL_SUDO" "$@"
fi

passthrough=0
only_timestamp_reset=1
expect_arg=0
total_args=$#
idx=0

for arg in "$@"; do
  idx=$((idx + 1))
  if [ "$expect_arg" -eq 1 ]; then
    expect_arg=0
    continue
  fi
  case "$arg" in
    --)
      only_timestamp_reset=0
      break
      ;;
    --non-interactive|--stdin|--askpass|--help|--version|--remove-timestamp)
      passthrough=1
      break
      ;;
    --reset-timestamp)
      continue
      ;;
    --auth-type|--chdir|--close-from|--group|--host|--login-class|--other-user|--prompt|--chroot|--role|--command-timeout|--type|--user)
      only_timestamp_reset=0
      expect_arg=1
      continue
      ;;
    --*)
      only_timestamp_reset=0
      continue
      ;;
    -*)
      if [ "$arg" = "-" ]; then
        only_timestamp_reset=0
        break
      fi
      rest=\${arg#-}
      while [ -n "$rest" ]; do
        ch=\${rest%"\${rest#?}"}
        rest=\${rest#?}
        case "$ch" in
          n|S|A|V|K)
            passthrough=1
            break 2
            ;;
          h)
            if [ "$idx" -eq 1 ] && [ "$total_args" -eq 1 ] && [ "$arg" = "-h" ]; then
              passthrough=1
              break 2
            fi
            only_timestamp_reset=0
            if [ -n "$rest" ]; then
              break
            fi
            expect_arg=1
            break
            ;;
          k)
            continue
            ;;
          a|c|C|D|g|p|R|r|T|t|U|u)
            only_timestamp_reset=0
            if [ -n "$rest" ]; then
              break
            fi
            expect_arg=1
            break
            ;;
          *)
            only_timestamp_reset=0
            ;;
        esac
      done
      ;;
    [A-Za-z_]*=*)
      case "\${arg%%=*}" in
        *[!A-Za-z0-9_]*)
          only_timestamp_reset=0
          break
          ;;
        *)
          only_timestamp_reset=0
          continue
          ;;
      esac
      ;;
    *)
      only_timestamp_reset=0
      break
      ;;
  esac
done

if [ "$passthrough" -eq 1 ] || [ "$only_timestamp_reset" -eq 1 ]; then
  _T4_SUDO_SHIM_EXEC="$REAL_SUDO" exec "$REAL_SUDO" "$@"
fi

_T4_SUDO_SHIM_EXEC="$REAL_SUDO" exec "$REAL_SUDO" -n "$@"
`;
}

const findFalseBinary = Effect.fnUntraced(function* (fileSystem: FileSystem.FileSystem) {
  for (const candidate of FALSE_BINARY_CANDIDATES) {
    const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) return candidate;
  }
  return undefined;
});

const hasRealSudoInPath = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  effectivePath: string,
  shimDir: string,
) {
  if (effectivePath.length === 0) return false;
  const resolvedShimDir = yield* fileSystem
    .realPath(shimDir)
    .pipe(Effect.orElseSucceed(() => path.resolve(shimDir)));
  const resolvedShimFile = yield* fileSystem
    .realPath(path.join(shimDir, "sudo"))
    .pipe(Effect.orElseSucceed(() => path.join(resolvedShimDir, "sudo")));
  const entries = effectivePath.split(":");
  for (const rawEntry of entries) {
    const entry = rawEntry.length === 0 ? "." : rawEntry;
    const resolvedEntry = yield* fileSystem
      .realPath(entry)
      .pipe(Effect.orElseSucceed(() => path.resolve(entry)));
    if (resolvedEntry === resolvedShimDir) continue;
    const candidate = path.join(entry, "sudo");
    const resolvedCandidate = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.orElseSucceed(() => path.resolve(candidate)));
    if (resolvedCandidate === resolvedShimFile) continue;
    const stat = yield* fileSystem.stat(candidate).pipe(Effect.orElseSucceed(() => undefined));
    if (stat !== undefined && stat.type === "File" && (stat.mode & 0o111) !== 0) {
      return true;
    }
  }
  return false;
});

let tempShimSequence = 0;

const ensureAgentSudoShim = Effect.fn("ensureAgentSudoShim")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  shimDir: string,
) {
  const shimPath = path.join(shimDir, "sudo");
  const expectedScript = buildAgentSudoShimScript(shimDir);
  const expectedBytes = Buffer.byteLength(expectedScript, "utf8");

  // Inspect stat BEFORE reading so a stale FIFO cannot block provider startup and
  // group/world-writable files are always atomically replaced.
  const existingStat = yield* fileSystem.stat(shimPath).pipe(Effect.orElseSucceed(() => undefined));
  if (
    existingStat !== undefined &&
    existingStat.type === "File" &&
    Number(existingStat.size) === expectedBytes &&
    (existingStat.mode & 0o022) === 0 &&
    (existingStat.mode & 0o700) === 0o700
  ) {
    const existing = yield* fileSystem
      .readFileString(shimPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (existing === expectedScript) {
      return shimDir;
    }
  }

  yield* fileSystem.makeDirectory(shimDir, { recursive: true });
  tempShimSequence += 1;
  const tempPath = path.join(shimDir, `.sudo.tmp.${process.pid}.${tempShimSequence}`);
  yield* Effect.acquireUseRelease(
    Effect.succeed(tempPath),
    (tmp) =>
      Effect.gen(function* () {
        yield* fileSystem.writeFileString(tmp, expectedScript);
        yield* fileSystem.chmod(tmp, 0o755);
        yield* fileSystem.rename(tmp, shimPath);
      }),
    (tmp) => fileSystem.remove(tmp).pipe(Effect.ignore),
  );
  return shimDir;
});

function prependPosixPath(effectivePath: string, dir: string): string {
  if (effectivePath.length === 0) return dir;
  const parts = effectivePath.split(":");
  if (parts[0] === dir) return effectivePath;
  return `${dir}:${effectivePath}`;
}

function getEnvValue(env: NodeJS.ProcessEnv, key: string, windows: boolean): string | undefined {
  if (!windows) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function setEnvValue(env: NodeJS.ProcessEnv, key: string, value: string, windows: boolean): void {
  if (windows) {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === upper) delete env[existing];
    }
    env[upper] = value;
    return;
  }
  env[key] = value;
}

export interface AgentProviderEnvironmentOptions {
  /**
   * Directory for the POSIX fail-fast `sudo` shim.
   * - `string`: use that exact directory
   * - `undefined`: automatically derive `<ProviderHost.paths.stateDir>/agent-bin` when available
   * - `null`: explicitly disable materializing the `sudo` shim (env defaults still apply)
   */
  readonly shimDir?: string | null | undefined;
}

/**
 * Merges host environment, T4 Code's fail-fast non-interactive agent defaults, and
 * explicit provider-instance overrides (which always win).
 *
 * Use ONLY for spawning agent provider processes — never for interactive user terminals.
 */
export const mergeAgentProviderEnvironment = Effect.fn("mergeAgentProviderEnvironment")(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: AgentProviderEnvironmentOptions,
) {
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const providerHost = yield* Effect.serviceOption(ProviderHost.ProviderHost);

  const explicitVarNames = new Set<string>();
  const explicitVarValues = new Map<string, string>();
  for (const variable of environment ?? []) {
    if (typeof variable.value !== "string") continue;
    const key = windows ? variable.name.toUpperCase() : variable.name;
    explicitVarNames.add(key);
    explicitVarValues.set(key, variable.value);
  }

  const allowInteractiveSudo =
    explicitVarValues.get(AGENT_SUDO_SHIM_ALLOW_ENV) === "1" ||
    (!explicitVarNames.has(AGENT_SUDO_SHIM_ALLOW_ENV) &&
      getEnvValue(baseEnv, AGENT_SUDO_SHIM_ALLOW_ENV, windows) === "1");
  const disableSudoShim =
    allowInteractiveSudo ||
    explicitVarValues.get(AGENT_SUDO_SHIM_DISABLE_ENV) === "1" ||
    (!explicitVarNames.has(AGENT_SUDO_SHIM_DISABLE_ENV) &&
      getEnvValue(baseEnv, AGENT_SUDO_SHIM_DISABLE_ENV, windows) === "1");

  const augmentedBase: NodeJS.ProcessEnv = { ...baseEnv };

  // Always override host pagers (users commonly export PAGER=less / GIT_PAGER=delta in shell rc)
  // before applying explicit provider-instance overrides, so instance overrides still win.
  const pagerDefaults = windows
    ? AGENT_NON_INTERACTIVE_WIN32_PAGER_ENV
    : AGENT_NON_INTERACTIVE_POSIX_PAGER_ENV;
  for (const [key, value] of Object.entries(pagerDefaults)) {
    setEnvValue(augmentedBase, key, value, windows);
  }

  for (const [key, value] of Object.entries(AGENT_NON_INTERACTIVE_DEFAULT_ENV)) {
    if (getEnvValue(augmentedBase, key, windows) === undefined) {
      setEnvValue(augmentedBase, key, value, windows);
    }
  }

  if (!windows && Option.isSome(fileSystem)) {
    const falseBinary = yield* findFalseBinary(fileSystem.value);
    if (falseBinary !== undefined) {
      if (
        !allowInteractiveSudo &&
        augmentedBase.SUDO_ASKPASS === undefined &&
        !explicitVarNames.has("SUDO_ASKPASS")
      ) {
        augmentedBase.SUDO_ASKPASS = falseBinary;
      }
      if (
        augmentedBase.SSH_ASKPASS === undefined &&
        augmentedBase.SSH_ASKPASS_REQUIRE === undefined &&
        !explicitVarNames.has("SSH_ASKPASS") &&
        !explicitVarNames.has("SSH_ASKPASS_REQUIRE")
      ) {
        augmentedBase.SSH_ASKPASS = falseBinary;
        augmentedBase.SSH_ASKPASS_REQUIRE = "force";
      }
    }
  }

  const merged = yield* mergeProviderInstanceEnvironment(environment, augmentedBase);

  const resolvedShimDir =
    options?.shimDir === null
      ? undefined
      : (options?.shimDir ??
        (Option.isSome(providerHost) && Option.isSome(path)
          ? path.value.join(providerHost.value.paths.stateDir, "agent-bin")
          : undefined));

  if (
    !windows &&
    !disableSudoShim &&
    resolvedShimDir !== undefined &&
    Option.isSome(fileSystem) &&
    Option.isSome(path)
  ) {
    // Distinguish unset PATH (POSIX default search path) from explicit empty PATH="".
    const effectivePath = merged.PATH === undefined ? DEFAULT_POSIX_PATH : merged.PATH;
    const realSudoPresent = yield* hasRealSudoInPath(
      fileSystem.value,
      path.value,
      effectivePath,
      resolvedShimDir,
    ).pipe(Effect.orElseSucceed(() => false));
    if (realSudoPresent) {
      const materialized = yield* ensureAgentSudoShim(
        fileSystem.value,
        path.value,
        resolvedShimDir,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.non-interactive-env.sudo-shim-failed", {
            shimDir: resolvedShimDir,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (materialized !== undefined) {
        return {
          ...merged,
          PATH: prependPosixPath(effectivePath, materialized),
        };
      }
    }
  }

  return merged;
});
