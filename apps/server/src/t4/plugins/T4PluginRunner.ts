// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as DateTime from "effect/DateTime";
import { T4PluginError } from "@t3tools/contracts";

export const T4_PLUGIN_DEFAULT_TIMEOUT_MS = 8_000;
export const T4_PLUGIN_HEALTH_TIMEOUT_MS = 12_000;
export const T4_PLUGIN_MAX_STDOUT_BYTES = 1024 * 1024; // 1 MiB
export const T4_PLUGIN_MAX_STDERR_BYTES = 256 * 1024; // 256 KiB
export const T4_PLUGIN_MAX_LOG_BYTES = 256 * 1024; // 256 KiB rolling log

const ENV_EXACT_WHITELIST_UPPER: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SYSTEMROOT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  // Explicit non-secret mise directories only (never MISE_GITHUB_TOKEN or similar tokens).
  "MISE_DATA_DIR",
  "MISE_CONFIG_DIR",
  "MISE_CACHE_DIR",
  "MISE_STATE_DIR",
  "MISE_SHIMS_DIR",
]);

const ENV_PREFIX_WHITELIST_UPPER: ReadonlyArray<string> = ["LC_", "XDG_"];

export function buildPluginChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      ENV_EXACT_WHITELIST_UPPER.has(upper) ||
      ENV_PREFIX_WHITELIST_UPPER.some((prefix) => upper.startsWith(prefix))
    ) {
      filtered[key] = value;
    }
  }

  // Ensure Desktop launched from Finder still resolves Node and mise-managed shims.
  const delimiter = NodePath.delimiter;
  const existingPathKey = Object.keys(filtered).find((key) => key.toUpperCase() === "PATH");
  const pathKey = existingPathKey ?? "PATH";
  const currentPathParts = (filtered[pathKey] ?? "").split(delimiter).filter(Boolean);
  const extraPathCandidates: string[] = [];
  const home = filtered.HOME ?? NodeOS.homedir();
  if (home) {
    extraPathCandidates.push(
      NodePath.join(home, ".local/share/mise/shims"),
      NodePath.join(home, ".local/bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    );
  }
  for (const candidate of extraPathCandidates) {
    if (!currentPathParts.includes(candidate) && NodeFS.existsSync(candidate)) {
      currentPathParts.push(candidate);
    }
  }
  if (currentPathParts.length > 0) {
    filtered[pathKey] = currentPathParts.join(delimiter);
  }

  // When hosted inside Electron, run the plugin entry script with Electron in Node mode.
  if (process.versions.electron) {
    filtered.ELECTRON_RUN_AS_NODE = "1";
  }

  return filtered;
}

export function appendPluginLog(logPath: string, lines: ReadonlyArray<string>): void {
  if (lines.length === 0) return;
  try {
    NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
    const timestamp = DateTime.formatIso(DateTime.nowUnsafe());
    const formatted = `${lines.map((line) => `[${timestamp}] ${line}`).join("\n")}\n`;
    NodeFS.appendFileSync(logPath, formatted, "utf8");
    const stat = NodeFS.statSync(logPath);
    if (stat.size > T4_PLUGIN_MAX_LOG_BYTES) {
      const content = NodeFS.readFileSync(logPath, "utf8");
      const sliced = content.slice(content.length - Math.floor(T4_PLUGIN_MAX_LOG_BYTES * 0.75));
      const firstNewline = sliced.indexOf("\n");
      NodeFS.writeFileSync(
        logPath,
        firstNewline >= 0 ? sliced.slice(firstNewline + 1) : sliced,
        "utf8",
      );
    }
  } catch {
    // Logging must never crash plugin execution.
  }
}

export function readPluginLogTail(logPath: string, tailLines: number): ReadonlyArray<string> {
  if (!NodeFS.existsSync(logPath)) return [];
  try {
    const content = NodeFS.readFileSync(logPath, "utf8");
    const lines = content.split(/\r?\n/u).filter((line) => line.length > 0);
    return lines.slice(-Math.max(1, tailLines));
  } catch {
    return [];
  }
}

function killProcessTree(child: NodeChildProcess.ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (NodePath.sep !== "\\") {
    try {
      // Negative PID targets the entire detached process group, cleaning up grandchild CLIs.
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall through to direct child kill.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

export interface PluginJsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface PluginJsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id?: string | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
    readonly data?: unknown;
  };
}

export interface PluginCancellationToken {
  readonly aborted: boolean;
  readonly onAbort: (listener: () => void) => () => void;
}

export function createPluginCancellationSource(): {
  readonly token: PluginCancellationToken;
  readonly abort: () => void;
} {
  let aborted = false;
  const listeners = new Set<() => void>();
  return {
    token: {
      get aborted() {
        return aborted;
      },
      onAbort(listener) {
        if (aborted) {
          listener();
          return () => undefined;
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    abort() {
      if (aborted) return;
      aborted = true;
      for (const listener of Array.from(listeners)) {
        listeners.delete(listener);
        listener();
      }
    },
  };
}

export interface RunPluginExecInput {
  readonly entryPath: string;
  readonly cwd: string;
  readonly logPath: string;
  readonly request: PluginJsonRpcRequest;
  readonly timeoutMs?: number;
  readonly cancelToken?: PluginCancellationToken;
}

export async function runPluginExecJsonRpc(
  input: RunPluginExecInput,
): Promise<PluginJsonRpcResponse> {
  const timeoutMs = input.timeoutMs ?? T4_PLUGIN_DEFAULT_TIMEOUT_MS;
  const env = buildPluginChildEnv();

  return await new Promise<PluginJsonRpcResponse>((resolve, reject) => {
    if (input.cancelToken?.aborted) {
      reject(new T4PluginError({ code: "disabled", message: "Plugin execution aborted." }));
      return;
    }

    const child = NodeChildProcess.spawn(process.execPath, [input.entryPath], {
      cwd: input.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: NodePath.sep !== "\\",
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let unsubscribeAbort: (() => void) | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      unsubscribeAbort?.();
      unsubscribeAbort = null;
    };

    const fail = (error: T4PluginError) => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(child);
      reject(error);
    };

    unsubscribeAbort =
      input.cancelToken?.onAbort(() => {
        appendPluginLog(input.logPath, [`[abort] ${input.request.method} cancelled`]);
        fail(new T4PluginError({ code: "disabled", message: "Plugin execution cancelled." }));
      }) ?? null;

    // @effect-diagnostics-next-line globalTimers:off -- child_process timeout boundary
    const timer = setTimeout(() => {
      appendPluginLog(input.logPath, [`[timeout] ${input.request.method} exceeded ${timeoutMs}ms`]);
      fail(
        new T4PluginError({
          code: "execution",
          message: `Plugin timed out after ${timeoutMs}ms.`,
        }),
      );
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > T4_PLUGIN_MAX_STDOUT_BYTES) {
        appendPluginLog(input.logPath, [
          `[limit] stdout exceeded ${T4_PLUGIN_MAX_STDOUT_BYTES} bytes`,
        ]);
        fail(
          new T4PluginError({
            code: "execution",
            message: `Plugin stdout exceeded ${T4_PLUGIN_MAX_STDOUT_BYTES} bytes.`,
          }),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= T4_PLUGIN_MAX_STDERR_BYTES) return;
      const remaining = T4_PLUGIN_MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.byteLength;
      stderrChunks.push(slice);
    });

    child.on("error", (error) => {
      appendPluginLog(input.logPath, [`[spawn-error] ${error.message}`]);
      fail(
        new T4PluginError({
          code: "execution",
          message: `Failed to start plugin process: ${error.message}`,
        }),
      );
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();

      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (stderrText.length > 0) {
        appendPluginLog(
          input.logPath,
          stderrText.split(/\r?\n/u).map((line) => `[stderr] ${line}`),
        );
      }

      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (code !== 0 && stdoutText.length === 0) {
        const msg = `Plugin exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}${stderrText ? `: ${stderrText.slice(0, 240)}` : ""}`;
        appendPluginLog(input.logPath, [`[exit-error] ${msg}`]);
        reject(new T4PluginError({ code: "execution", message: msg }));
        return;
      }

      try {
        const parsed = JSON.parse(stdoutText) as PluginJsonRpcResponse;
        if (!parsed || typeof parsed !== "object" || parsed.jsonrpc !== "2.0") {
          throw new Error("Response must be a JSON-RPC 2.0 object.");
        }
        resolve(parsed);
      } catch (error) {
        const msg = `Plugin returned invalid JSON-RPC output: ${error instanceof Error ? error.message : String(error)}`;
        appendPluginLog(input.logPath, [`[protocol-error] ${msg}`]);
        reject(new T4PluginError({ code: "execution", message: msg }));
      }
    });

    // Ignore async EPIPE when the child exits before reading stdin; exit handling reports the failure.
    child.stdin.on("error", () => undefined);
    try {
      child.stdin.end(`${JSON.stringify(input.request)}\n`);
    } catch (error) {
      fail(
        new T4PluginError({
          code: "execution",
          message: `Failed to send request to plugin stdin: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
    }
  });
}
