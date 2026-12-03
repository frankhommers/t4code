// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { T4PluginId, type T4PluginManifest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import type { T4BuiltinPluginBundle } from "./builtins/index.ts";
import { buildPluginChildEnv } from "./T4PluginRunner.ts";
import * as T4PluginService from "./T4PluginService.ts";

const FIXTURE_BUILTIN_ID = T4PluginId.make("acme.doc-links");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeInMemorySecretStore() {
  const store = new Map<string, Uint8Array>();
  return {
    store,
    layer: Layer.succeed(ServerSecretStore.ServerSecretStore, {
      get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          store.set(name, value);
        }),
      create: (name, value) =>
        Effect.sync(() => {
          store.set(name, value);
        }),
      getOrCreateRandom: (name, bytes) =>
        Effect.sync(() => {
          const existing = store.get(name);
          if (existing) return existing;
          const next = new Uint8Array(bytes);
          store.set(name, next);
          return next;
        }),
      remove: (name) =>
        Effect.sync(() => {
          store.delete(name);
        }),
    }),
  };
}

function makeFixtureBuiltinBundle(): T4BuiltinPluginBundle {
  const manifest: T4PluginManifest = {
    manifestVersion: 1,
    id: FIXTURE_BUILTIN_ID,
    name: "Acme Doc Links",
    version: "1.0.0",
    description: "Fixture link resolver plugin for unit tests.",
    execution: "exec",
    main: "dist/index.mjs",
    permissions: {
      exec: ["mock-doc-cli"],
      storage: ["cache"],
    },
    icons: {
      doc: "icons/doc.png",
      wiki: "icons/wiki.png",
      recording: "icons/recording.png",
    },
    contributes: {
      linkResolvers: [
        {
          id: "docs",
          hosts: ["*.docs.example.com"],
          routes: [
            { path: "/doc/:token", kind: "doc", icon: "doc" },
            { path: "/wiki/:token", kind: "wiki", icon: "wiki" },
            { path: "/recording/:token", kind: "recording", icon: "recording", resolve: false },
          ],
          batch: { maxItems: 50 },
        },
      ],
    },
    configSchema: {
      type: "object",
      properties: {
        mode: { type: "string", title: "Mode", default: "ok" },
        callLogPath: { type: "string", title: "Call Log Path", default: "" },
      },
    },
  };

  const script = `#!/usr/bin/env node
import fs from "node:fs";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const req = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const params = req.params ?? {};
const config = params.config ?? {};
if (typeof config.callLogPath === "string" && config.callLogPath.length > 0) {
  fs.appendFileSync(config.callLogPath, JSON.stringify({ method: req.method, count: params.items?.length ?? 0 }) + "\\n");
}

if (req.method === "health.check") {
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id: req.id ?? 1,
    result: { status: "ok", summary: "Fixture plugin healthy" },
  }) + "\\n");
  process.exit(0);
}

if (config.mode === "fail") {
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id: req.id ?? 1,
    error: { code: -32001, message: "Upstream CLI auth expired" },
  }) + "\\n");
  process.exit(0);
}

const items = [];
for (const item of params.items ?? []) {
  if (item.token === "FORBIDDEN_DOC") {
    items.push({ key: item.key, status: "forbidden", errorMessage: "No permission" });
  } else if (item.token === "DELETED_DOC") {
    items.push({ key: item.key, status: "not_found", errorMessage: "Deleted" });
  } else if (item.kind === "wiki") {
    items.push({
      key: item.key,
      status: "ok",
      title: "Wiki Title " + item.token,
      kind: "doc",
      icon: "doc",
      badges: [{ label: "L3", tone: "warning" }],
    });
  } else {
    items.push({
      key: item.key,
      status: "ok",
      title: "Doc Title " + item.token,
      kind: item.kind,
      icon: "doc",
      badges: [{ label: "L2", tone: "info" }],
    });
  }
}
process.stdout.write(JSON.stringify({
  jsonrpc: "2.0",
  id: req.id ?? 1,
  result: { items },
}) + "\\n");
`;

  return {
    id: FIXTURE_BUILTIN_ID,
    defaultEnabled: true,
    manifest,
    files: {
      "t4-plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
      "dist/index.mjs": script,
      "icons/doc.png": TINY_PNG,
      "icons/wiki.png": TINY_PNG,
      "icons/recording.png": TINY_PNG,
    },
  };
}

function makeTestLayer(
  stateDir: string,
  secretLayer: Layer.Layer<ServerSecretStore.ServerSecretStore>,
  builtins: ReadonlyArray<T4BuiltinPluginBundle> = [makeFixtureBuiltinBundle()],
) {
  const configLayer = ServerConfig.ServerConfig.layerTest(stateDir, stateDir).pipe(
    Layer.provide(NodeServices.layer),
  );
  return T4PluginService.makeLayerWithBuiltins(builtins).pipe(
    Layer.provide(Layer.merge(configLayer, secretLayer)),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("T4PluginService", () => {
  it.effect("ships standard layer with an empty built-in catalog by default", () => {
    const stateDir = createTempDir("t4-plugin-default-empty-");
    const secrets = makeInMemorySecretStore();
    const configLayer = ServerConfig.ServerConfig.layerTest(stateDir, stateDir).pipe(
      Layer.provide(NodeServices.layer),
    );
    const layer = T4PluginService.layer.pipe(
      Layer.provide(Layer.merge(configLayer, secrets.layer)),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* T4PluginService.T4PluginService;
        const snap = yield* service.getSnapshot();
        expect(snap.plugins).toHaveLength(0);
        expect(snap.catalog).toHaveLength(0);
      }),
    ).pipe(Effect.provide(layer));
  });

  it.effect(
    "seeds default-enabled fixture plugin, batches requests, caches results, and handles errors",
    () => {
      const stateDir = createTempDir("t4-plugin-state-");
      const logDir = createTempDir("t4-plugin-log-");
      const callLogPath = NodePath.join(logDir, "calls.ndjson");
      const secrets = makeInMemorySecretStore();
      const layer = makeTestLayer(stateDir, secrets.layer);

      return Effect.scoped(
        Effect.gen(function* () {
          const service = yield* T4PluginService.T4PluginService;
          const initial = yield* service.getSnapshot();
          expect(initial.plugins).toHaveLength(1);
          expect(initial.plugins[0]?.id).toBe(FIXTURE_BUILTIN_ID);
          expect(initial.plugins[0]?.enabled).toBe(true);
          expect(Object.keys(initial.plugins[0]?.icons ?? {})).toContain("doc");

          yield* service.runCommand({
            kind: "updateConfig",
            pluginId: FIXTURE_BUILTIN_ID,
            values: { mode: "ok", callLogPath },
          });

          const resolved = yield* service.resolveLinks({
            urls: [
              "https://team.docs.example.com/doc/DOC1?from=copy",
              "https://team.docs.example.com/wiki/WIKI1",
              "https://team.docs.example.com/doc/FORBIDDEN_DOC",
              "https://team.docs.example.com/doc/DELETED_DOC",
              "https://team.docs.example.com/recording/REC1",
              "https://team.docs.example.com/doc/DOC1?from=copy",
            ],
          });

          // Recording has resolve:false and duplicate DOC1 is deduplicated -> 4 items resolved in 1 call.
          expect(resolved.items).toHaveLength(4);
          const byUrl = new Map(resolved.items.map((item) => [item.url, item]));
          expect(byUrl.get("https://team.docs.example.com/doc/DOC1?from=copy")).toMatchObject({
            status: "ok",
            title: "Doc Title DOC1",
            iconKey: "doc",
            badges: [{ label: "L2", tone: "info" }],
            cached: false,
          });
          expect(byUrl.get("https://team.docs.example.com/wiki/WIKI1")).toMatchObject({
            status: "ok",
            title: "Wiki Title WIKI1",
            kind: "doc",
            iconKey: "doc",
            badges: [{ label: "L3", tone: "warning" }],
            cached: false,
          });
          expect(byUrl.get("https://team.docs.example.com/doc/FORBIDDEN_DOC")?.status).toBe(
            "forbidden",
          );
          expect(byUrl.get("https://team.docs.example.com/doc/DELETED_DOC")?.status).toBe(
            "not_found",
          );

          const callsAfterFirst = NodeFS.readFileSync(callLogPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean);
          expect(callsAfterFirst).toHaveLength(1);

          // Second call hits per-plugin SQLite cache with zero subprocess invocations.
          const cachedAgain = yield* service.resolveLinks({
            urls: [
              "https://team.docs.example.com/doc/DOC1",
              "https://team.docs.example.com/wiki/WIKI1",
            ],
          });
          expect(cachedAgain.items.every((item) => item.cached === true)).toBe(true);
          const callsAfterSecond = NodeFS.readFileSync(callLogPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean);
          expect(callsAfterSecond).toHaveLength(1);

          const healthRes = yield* service.runCommand({
            kind: "checkHealth",
            pluginId: FIXTURE_BUILTIN_ID,
            verify: false,
          });
          expect(healthRes.kind).toBe("health");
          if (healthRes.kind === "health") {
            expect(healthRes.health.status).toBe("ok");
          }

          // Disabling stops link resolution immediately.
          yield* service.runCommand({
            kind: "setEnabled",
            pluginId: FIXTURE_BUILTIN_ID,
            enabled: false,
          });
          const whileDisabled = yield* service.resolveLinks({
            urls: ["https://team.docs.example.com/doc/DOC1"],
          });
          expect(whileDisabled.items).toHaveLength(0);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "removes all plugin files on uninstall and respects builtin tombstone across restarts",
    () => {
      const stateDir = createTempDir("t4-plugin-uninstall-");
      const secrets = makeInMemorySecretStore();
      const layer = makeTestLayer(stateDir, secrets.layer);

      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            yield* service.runCommand({
              kind: "uninstall",
              pluginId: FIXTURE_BUILTIN_ID,
            });
            const snap = yield* service.getSnapshot();
            expect(snap.plugins).toHaveLength(0);
            expect(snap.catalog[0]?.installed).toBe(false);
          }),
        ).pipe(Effect.provide(layer));

        expect(
          NodeFS.existsSync(
            NodePath.join(stateDir, "userdata", "plugins", "data", FIXTURE_BUILTIN_ID),
          ),
        ).toBe(false);
        expect(
          NodeFS.existsSync(
            NodePath.join(stateDir, "userdata", "plugins", "packages", FIXTURE_BUILTIN_ID),
          ),
        ).toBe(false);

        // Restarting server with the same stateDir must NOT resurrect the uninstalled builtin.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const snap = yield* service.getSnapshot();
            expect(snap.plugins).toHaveLength(0);
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));
      });
    },
  );

  it.effect(
    "trips circuit breaker after 3 plugin-level failures and supports third-party local plugin install",
    () => {
      const stateDir = createTempDir("t4-plugin-local-");
      const secrets = makeInMemorySecretStore();
      const layer = makeTestLayer(stateDir, secrets.layer);

      const localPluginDir = createTempDir("t4-custom-plugin-");
      NodeFS.writeFileSync(NodePath.join(localPluginDir, "icon.png"), TINY_PNG);
      NodeFS.writeFileSync(
        NodePath.join(localPluginDir, "t4-plugin.json"),
        JSON.stringify({
          manifestVersion: 1,
          id: "demo.notion-icons",
          name: "Notion Icons",
          version: "0.1.0",
          description: "Declarative icon plugin for Notion links.",
          execution: "data",
          permissions: {},
          icons: { page: "icon.png" },
          contributes: {
            linkResolvers: [
              {
                id: "pages",
                hosts: ["*.notion.so", "notion.so"],
                routes: [{ path: "/:token", kind: "page", icon: "page", resolve: false }],
              },
            ],
          },
        }),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const service = yield* T4PluginService.T4PluginService;
          yield* service.runCommand({
            kind: "updateConfig",
            pluginId: FIXTURE_BUILTIN_ID,
            values: { mode: "fail" },
          });

          for (let attempt = 1; attempt <= 3; attempt += 1) {
            const res = yield* service.resolveLinks({
              urls: [`https://team.docs.example.com/doc/FAIL_${attempt}`],
            });
            expect(res.items[0]?.status).toBe("error");
          }

          const tripped = yield* service.getSnapshot();
          const fixture = tripped.plugins.find((p) => p.id === FIXTURE_BUILTIN_ID);
          expect(fixture?.status).toBe("error");
          expect(fixture?.circuitBrokenUntil).not.toBeNull();

          yield* service.runCommand({
            kind: "resetCircuitBreaker",
            pluginId: FIXTURE_BUILTIN_ID,
          });
          const resetSnap = yield* service.getSnapshot();
          expect(
            resetSnap.plugins.find((p) => p.id === FIXTURE_BUILTIN_ID)?.circuitBrokenUntil,
          ).toBeNull();

          const inspectRes = yield* service.runCommand({
            kind: "inspectLocal",
            sourcePath: localPluginDir,
          });
          expect(inspectRes.kind).toBe("inspectLocal");
          let inspectedHash = "";
          if (inspectRes.kind === "inspectLocal") {
            expect(inspectRes.inspection.manifest.id).toBe(T4PluginId.make("demo.notion-icons"));
            inspectedHash = inspectRes.inspection.packageHash;
          }

          // Reject installation if expectedPackageHash does not match inspected files.
          const hashMismatch = yield* service
            .runCommand({
              kind: "installLocal",
              sourcePath: localPluginDir,
              expectedPackageHash:
                "0000000000000000000000000000000000000000000000000000000000000000",
              approvePermissions: true,
            })
            .pipe(Effect.result);
          expect(hashMismatch._tag).toBe("Failure");

          yield* service.runCommand({
            kind: "installLocal",
            sourcePath: localPluginDir,
            expectedPackageHash: inspectedHash,
            approvePermissions: true,
          });
          const afterInstall = yield* service.getSnapshot();
          expect(
            afterInstall.plugins.some((p) => p.id === T4PluginId.make("demo.notion-icons")),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "backs up corrupted registry without resurrecting builtins and enforces T4_PLUGINS_DISABLED=1",
    () => {
      const stateDir = createTempDir("t4-plugin-corrupt-");
      const secrets = makeInMemorySecretStore();
      const pluginsDir = NodePath.join(stateDir, "userdata", "plugins");
      NodeFS.mkdirSync(pluginsDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(pluginsDir, "t4-registry.json"),
        "{not-valid-json",
        "utf8",
      );

      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const snap = yield* service.getSnapshot();
            expect(snap.plugins).toHaveLength(0);
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        const backups = NodeFS.readdirSync(pluginsDir).filter((name) =>
          name.startsWith("t4-registry.json.corrupt."),
        );
        expect(backups.length).toBeGreaterThanOrEqual(1);

        const envStateDir = createTempDir("t4-plugin-envkill-");
        try {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const service = yield* T4PluginService.T4PluginService;
              const seeded = yield* service.getSnapshot();
              expect(seeded.plugins).toHaveLength(1);

              vi.stubEnv("T4_PLUGINS_DISABLED", "1");
              const healthAttempt = yield* service
                .runCommand({
                  kind: "checkHealth",
                  pluginId: FIXTURE_BUILTIN_ID,
                })
                .pipe(Effect.result);
              expect(healthAttempt._tag).toBe("Failure");
              const resolveWhileKilled = yield* service.resolveLinks({
                urls: ["https://team.docs.example.com/doc/DOC1"],
              });
              expect(resolveWhileKilled.items).toHaveLength(0);
            }),
          ).pipe(Effect.provide(makeTestLayer(envStateDir, secrets.layer)));
        } finally {
          vi.unstubAllEnvs();
        }
      });
    },
  );

  it.effect(
    "keeps uninstalled builtins tombstoned after registry corruption, local install, and restart (M3)",
    () => {
      const stateDir = createTempDir("t4-plugin-m3-");
      const secrets = makeInMemorySecretStore();
      const pluginsDir = NodePath.join(stateDir, "userdata", "plugins");
      const registryPath = NodePath.join(pluginsDir, "t4-registry.json");

      const localPluginDir = createTempDir("t4-m3-local-");
      NodeFS.writeFileSync(NodePath.join(localPluginDir, "icon.png"), TINY_PNG);
      NodeFS.writeFileSync(
        NodePath.join(localPluginDir, "t4-plugin.json"),
        JSON.stringify({
          manifestVersion: 1,
          id: "demo.m3-plugin",
          name: "M3 Plugin",
          version: "0.1.0",
          description: "Minimal local plugin for M3 recovery test.",
          execution: "data",
          permissions: {},
          icons: { doc: "icon.png" },
          contributes: {},
        }),
      );

      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            yield* service.runCommand({
              kind: "uninstall",
              pluginId: FIXTURE_BUILTIN_ID,
            });
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        NodeFS.writeFileSync(registryPath, "{corrupt-json", "utf8");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const afterBoot = yield* service.getSnapshot();
            expect(afterBoot.plugins).toHaveLength(0);

            const inspectRes = yield* service.runCommand({
              kind: "inspectLocal",
              sourcePath: localPluginDir,
            });
            const expectedPackageHash =
              inspectRes.kind === "inspectLocal" ? inspectRes.inspection.packageHash : "";
            yield* service.runCommand({
              kind: "installLocal",
              sourcePath: localPluginDir,
              expectedPackageHash,
              approvePermissions: true,
            });
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const afterRestart = yield* service.getSnapshot();
            expect(afterRestart.plugins.map((p) => p.id)).toEqual([
              T4PluginId.make("demo.m3-plugin"),
            ]);
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        const backups = NodeFS.readdirSync(pluginsDir).filter((name) =>
          name.startsWith("t4-registry.json.corrupt."),
        );
        expect(backups).toHaveLength(1);
      });
    },
  );

  it.effect(
    "does not re-enable a disabled builtin when its persisted entry is partially corrupted (M4)",
    () => {
      const stateDir = createTempDir("t4-plugin-m4-");
      const secrets = makeInMemorySecretStore();
      const pluginsDir = NodePath.join(stateDir, "userdata", "plugins");
      const registryPath = NodePath.join(pluginsDir, "t4-registry.json");

      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            yield* service.runCommand({
              kind: "setEnabled",
              pluginId: FIXTURE_BUILTIN_ID,
              enabled: false,
            });
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        const parsed = JSON.parse(NodeFS.readFileSync(registryPath, "utf8")) as {
          plugins: Array<Record<string, unknown>>;
        };
        delete parsed.plugins[0]!.updatedAt;
        NodeFS.writeFileSync(registryPath, JSON.stringify(parsed, null, 2), "utf8");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const snap = yield* service.getSnapshot();
            const fixture = snap.plugins.find((p) => p.id === FIXTURE_BUILTIN_ID);
            expect(fixture?.enabled ?? false).toBe(false);
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const snap = yield* service.getSnapshot();
            const fixture = snap.plugins.find((p) => p.id === FIXTURE_BUILTIN_ID);
            expect(fixture?.enabled ?? false).toBe(false);
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        const backups = NodeFS.readdirSync(pluginsDir).filter((name) =>
          name.startsWith("t4-registry.json.corrupt."),
        );
        expect(backups).toHaveLength(1);
      });
    },
  );

  it.effect(
    "surfaces unloaded plugins with missing package files so users can uninstall them cleanly (S1) and preserves Windows Path casing (S2)",
    () => {
      const stateDir = createTempDir("t4-plugin-s1-");
      const secrets = makeInMemorySecretStore();
      const localPluginDir = createTempDir("t4-s1-local-");
      NodeFS.writeFileSync(NodePath.join(localPluginDir, "icon.png"), TINY_PNG);
      NodeFS.writeFileSync(
        NodePath.join(localPluginDir, "t4-plugin.json"),
        JSON.stringify({
          manifestVersion: 1,
          id: "demo.s1-plugin",
          name: "S1 Plugin",
          version: "0.1.0",
          description: "Test missing package recovery.",
          execution: "data",
          permissions: {},
          icons: { doc: "icon.png" },
          contributes: {},
        }),
      );

      const childEnv = buildPluginChildEnv({ Path: "/custom/win/bin", HOME: NodeOS.homedir() });
      expect(childEnv.Path).toContain("/custom/win/bin");
      expect(childEnv.PATH).toBeUndefined();

      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const inspectRes = yield* service.runCommand({
              kind: "inspectLocal",
              sourcePath: localPluginDir,
            });
            const expectedPackageHash =
              inspectRes.kind === "inspectLocal" ? inspectRes.inspection.packageHash : "";
            yield* service.runCommand({
              kind: "installLocal",
              sourcePath: localPluginDir,
              expectedPackageHash,
              approvePermissions: true,
            });
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));

        NodeFS.rmSync(
          NodePath.join(stateDir, "userdata", "plugins", "packages", "demo.s1-plugin"),
          { recursive: true, force: true },
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* T4PluginService.T4PluginService;
            const snap = yield* service.getSnapshot();
            const broken = snap.plugins.find((p) => p.id === T4PluginId.make("demo.s1-plugin"));
            expect(broken).toBeDefined();
            expect(broken?.status).toBe("error");
            expect(broken?.lastError).toBeTruthy();

            yield* service.runCommand({
              kind: "uninstall",
              pluginId: T4PluginId.make("demo.s1-plugin"),
            });
            const afterUninstall = yield* service.getSnapshot();
            expect(
              afterUninstall.plugins.some((p) => p.id === T4PluginId.make("demo.s1-plugin")),
            ).toBe(false);
          }),
        ).pipe(Effect.provide(makeTestLayer(stateDir, secrets.layer)));
      });
    },
  );
});
