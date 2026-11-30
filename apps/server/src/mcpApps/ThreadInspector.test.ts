import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type Project,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadInspector from "./ThreadInspector.ts";

describe("buildEstimatedContextCategories", () => {
  it("splits input, cached input, output, reasoning, autocompact buffer, and free space", () => {
    const categories = ThreadInspector.buildEstimatedContextCategories({
      usedTokens: 100_000,
      maxTokens: 200_000,
      lastCachedInputTokens: 60_000,
      lastOutputTokens: 10_000,
      lastReasoningOutputTokens: 4_000,
      autoCompactThreshold: 167_000,
    });
    expect(categories).toEqual([
      { id: "input", name: "Input", tokens: 30_000, kind: "used" },
      { id: "cached_input", name: "Cached input", tokens: 60_000, kind: "used" },
      { id: "output", name: "Output", tokens: 6_000, kind: "used" },
      { id: "reasoning", name: "Reasoning", tokens: 4_000, kind: "used" },
      { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
      { id: "free_space", name: "Free space", tokens: 67_000, kind: "free" },
    ]);
  });

  it("falls back to Messages and Free space when only total usage is known", () => {
    const categories = ThreadInspector.buildEstimatedContextCategories({
      usedTokens: 45_000,
      maxTokens: 200_000,
    });
    expect(categories).toEqual([
      { id: "messages", name: "Messages", tokens: 45_000, kind: "used" },
      { id: "free_space", name: "Free space", tokens: 155_000, kind: "free" },
    ]);
  });
});

describe("ThreadInspector service", () => {
  const threadId = ThreadId.make("thread:inspect-1");
  const projectId = ProjectId.make("project:inspect-1");
  const providerThreadId = ProviderThreadId.make("provider-thread:inspect-1");
  const providerSessionId = ProviderSessionId.make("provider-session:inspect-1");
  const instanceId = ProviderInstanceId.make("claudeAgent");

  it.effect("returns live provider breakdown and forwards reconnect/toggle controls", () =>
    Effect.gen(function* () {
      const reconnected: string[] = [];
      const toggled: Array<{ server: string; enabled: boolean }> = [];
      const providerThread = {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId,
        contextUsage: null,
      } as unknown as OrchestrationV2ProviderThread;

      const runtime = {
        driver: ProviderDriverKind.make("claudeAgent"),
        threadInspector: {
          inspect: () =>
            Effect.succeed({
              context: {
                source: "provider" as const,
                model: "claude-opus-4-6",
                totalTokens: 105_900,
                maxTokens: 240_000,
                percentage: 44.1,
                autoCompactThreshold: 207_000,
                isAutoCompactEnabled: true,
                categories: [
                  {
                    id: "messages" as const,
                    name: "Messages",
                    tokens: 44_500,
                    kind: "used" as const,
                  },
                  {
                    id: "mcp_tools" as const,
                    name: "MCP tools",
                    tokens: 18_300,
                    kind: "used" as const,
                  },
                ],
                mcpTools: [
                  { name: "mcp__linear__list_issues", serverName: "linear", tokens: 1_200 },
                ],
                memoryFiles: [{ path: "/repo/CLAUDE.md", type: "Project", tokens: 2_400 }],
                skills: [
                  {
                    name: "review",
                    source: "project",
                    path: "/repo/.agents/skills/review/SKILL.md",
                    tokens: 800,
                  },
                ],
              },
              mcpServers: [
                {
                  name: "linear",
                  status: "failed" as const,
                  toolCount: 0,
                  error: "Connection timed out",
                  canReconnect: true,
                  canToggle: true,
                  canSignIn: false,
                },
              ],
            }),
          reconnectMcpServer: ({ server }: { readonly server: string }) =>
            Effect.sync(() => void reconnected.push(server)),
          toggleMcpServer: ({
            server,
            enabled,
          }: {
            readonly server: string;
            readonly enabled: boolean;
          }) => Effect.sync(() => void toggled.push({ server, enabled })),
        },
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

      const testLayer = ThreadInspector.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    projectId,
                    activeProviderThreadId: providerThreadId,
                    worktreePath: null,
                    modelSelection: { instanceId, model: "claude-opus-4-6" },
                  },
                  providerThreads: [providerThread],
                } as never),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.succeedSome(runtime),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const inspector = yield* ThreadInspector.ThreadInspector;
        const result = yield* inspector.inspect({ threadId });
        assert.equal(result.sessionActive, true);
        assert.equal(result.providerThreadId, providerThreadId);
        assert.equal(result.context?.source, "provider");
        assert.equal(result.context?.totalTokens, 105_900);
        assert.equal(result.mcpServers.length, 1);
        assert.equal(result.mcpServers[0]?.name, "linear");

        yield* inspector.reconnectMcpServer({ threadId, providerThreadId, server: "linear" });
        yield* inspector.toggleMcpServer({
          threadId,
          providerThreadId,
          server: "linear",
          enabled: false,
        });
      }).pipe(Effect.provide(testLayer));

      expect(reconnected).toEqual(["linear"]);
      expect(toggled).toEqual([{ server: "linear", enabled: false }]);
    }),
  );

  it.effect("retains the last native provider breakdown after the session goes idle", () =>
    Effect.gen(function* () {
      let active = true;
      const providerThread = {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId,
        contextUsage: {
          usedTokens: 105_900,
          maxTokens: 240_000,
        },
      } as unknown as OrchestrationV2ProviderThread;

      const runtime = {
        driver: ProviderDriverKind.make("claudeAgent"),
        threadInspector: {
          inspect: () =>
            Effect.succeed({
              context: {
                source: "provider" as const,
                model: "claude-opus-4-6",
                totalTokens: 105_900,
                maxTokens: 240_000,
                percentage: 44.1,
                autoCompactThreshold: 207_000,
                isAutoCompactEnabled: true,
                categories: [
                  {
                    id: "messages" as const,
                    name: "Messages",
                    tokens: 44_500,
                    kind: "used" as const,
                  },
                  {
                    id: "mcp_tools" as const,
                    name: "MCP tools",
                    tokens: 18_300,
                    kind: "used" as const,
                  },
                ],
                mcpTools: [],
                memoryFiles: [],
                skills: [],
              },
              mcpServers: [],
            }),
        },
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

      const testLayer = ThreadInspector.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    projectId,
                    activeProviderThreadId: providerThreadId,
                    worktreePath: null,
                    modelSelection: { instanceId, model: "claude-opus-4-6" },
                  },
                  providerThreads: [providerThread],
                } as never),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.succeed(active ? Option.some(runtime) : Option.none()),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const inspector = yield* ThreadInspector.ThreadInspector;
        const live = yield* inspector.inspect({ threadId });
        assert.equal(live.sessionActive, true);
        assert.equal(live.context?.source, "provider");

        active = false;
        const idle = yield* inspector.inspect({ threadId });
        assert.equal(idle.sessionActive, false);
        assert.equal(idle.context?.source, "provider");
        assert.equal(idle.context?.categories.length, 2);
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "invalidates a cached native snapshot when idle contextUsage diverges and never backfills empty native categories with estimates",
    () =>
      Effect.gen(function* () {
        let active = true;
        let usedTokens = 80_000;
        let nativeCategories: Array<{
          readonly id: "messages";
          readonly name: string;
          readonly tokens: number;
          readonly kind: "used";
        }> = [{ id: "messages", name: "Messages", tokens: 80_000, kind: "used" }];

        const runtime = {
          driver: ProviderDriverKind.make("claudeAgent"),
          threadInspector: {
            inspect: () =>
              Effect.succeed({
                context: {
                  source: "provider" as const,
                  model: "claude-opus-4-6",
                  totalTokens: usedTokens,
                  maxTokens: 200_000,
                  percentage: Math.round((usedTokens / 200_000) * 100),
                  autoCompactThreshold: 167_000,
                  isAutoCompactEnabled: true,
                  categories: nativeCategories,
                  mcpTools: [],
                  memoryFiles: [],
                  skills: [],
                },
                mcpServers: [],
              }),
          },
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

        const testLayer = ThreadInspector.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: threadId,
                      projectId,
                      activeProviderThreadId: providerThreadId,
                      worktreePath: null,
                      modelSelection: { instanceId, model: "claude-opus-4-6" },
                    },
                    providerThreads: [
                      {
                        id: providerThreadId,
                        driver: ProviderDriverKind.make("claudeAgent"),
                        providerInstanceId: instanceId,
                        providerSessionId,
                        contextUsage: {
                          usedTokens,
                          maxTokens: 200_000,
                        },
                      } as unknown as OrchestrationV2ProviderThread,
                    ],
                  } as never),
              }),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                get: () => (active ? Effect.succeedSome(runtime) : Effect.succeedNone),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const inspector = yield* ThreadInspector.ThreadInspector;
          const live = yield* inspector.inspect({ threadId });
          assert.equal(live.context?.source, "provider");
          assert.equal(live.context?.totalTokens, 80_000);

          // After compaction updates usedTokens to 20_000 and session goes idle, stale 80_000 must not win.
          usedTokens = 20_000;
          active = false;
          const idleAfterCompact = yield* inspector.inspect({ threadId });
          assert.equal(idleAfterCompact.context?.totalTokens, 20_000);
          assert.equal(idleAfterCompact.context?.source, "estimated");

          // An active provider returning empty native categories must stay empty rather than injecting estimates.
          active = true;
          nativeCategories = [];
          const emptyNative = yield* inspector.inspect({ threadId });
          assert.equal(emptyNative.context?.source, "provider");
          assert.equal(emptyNative.context?.categories.length, 0);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "preserves newer cached native breakdown against late out-of-order null reads, clears cache when contextUsage resets to null, and detects providerTurn compaction updates",
    () =>
      Effect.gen(function* () {
        let active = true;
        let contextUsage: { readonly usedTokens: number; readonly maxTokens: number } | null = {
          usedTokens: 80_000,
          maxTokens: 200_000,
        };
        let providerTurns: Array<{
          readonly id: string;
          readonly providerThreadId: ProviderThreadId;
          readonly tokenUsage: {
            readonly usedTokens: number;
            readonly maxTokens: number;
            readonly updatedAt: string;
          };
        }> = [];

        const firstProjectEntered = yield* Deferred.make<void>();
        const firstProjectGate = yield* Deferred.make<void>();
        let projectReadCount = 0;
        let callIndex = 0;

        const runtime = {
          driver: ProviderDriverKind.make("claudeAgent"),
          threadInspector: {
            inspect: () =>
              Effect.sync(() => {
                const idx = ++callIndex;
                // Request 2 reaches provider inspect first (idx === 1) and returns 20k native breakdown;
                // Request 1 resumes afterwards (idx === 2) and returns null.
                if (idx === 2) {
                  return { context: null, mcpServers: [] };
                }
                return {
                  context: {
                    source: "provider" as const,
                    model: "claude-opus-4-6",
                    totalTokens: 20_000,
                    maxTokens: 200_000,
                    percentage: 10,
                    autoCompactThreshold: 167_000,
                    isAutoCompactEnabled: true,
                    categories: [
                      {
                        id: "messages" as const,
                        name: "Messages",
                        tokens: 20_000,
                        kind: "used" as const,
                      },
                    ],
                    mcpTools: [],
                    memoryFiles: [],
                    skills: [],
                  },
                  mcpServers: [],
                };
              }),
          },
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

        const testLayer = ThreadInspector.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: threadId,
                      projectId,
                      activeProviderThreadId: providerThreadId,
                      worktreePath: null,
                      modelSelection: { instanceId, model: "claude-opus-4-6" },
                    },
                    providerThreads: [
                      {
                        id: providerThreadId,
                        driver: ProviderDriverKind.make("claudeAgent"),
                        providerInstanceId: instanceId,
                        providerSessionId,
                        contextUsage,
                      } as unknown as OrchestrationV2ProviderThread,
                    ],
                    providerTurns,
                  } as never),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () =>
                  Effect.gen(function* () {
                    if (++projectReadCount === 1) {
                      yield* Deferred.succeed(firstProjectEntered, undefined);
                      yield* Deferred.await(firstProjectGate);
                    }
                    return Option.none<Project>();
                  }),
              }),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                get: () => (active ? Effect.succeedSome(runtime) : Effect.succeedNone),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const inspector = yield* ThreadInspector.ThreadInspector;
          // Request 1 reads thread at 80k, then stalls inside projects.getById before provider inspect.
          const staleFiber = yield* Effect.forkChild(inspector.inspect({ threadId }));
          yield* Deferred.await(firstProjectEntered);

          // Request 2 starts at 20k and caches the newer 20k native breakdown.
          contextUsage = { usedTokens: 20_000, maxTokens: 200_000 };
          const newer = yield* inspector.inspect({ threadId });
          assert.equal(newer.context?.source, "provider");
          assert.equal(newer.context?.totalTokens, 20_000);

          // Now Request 1 resumes and returns null — it must NOT wipe out Request 2's 20k cache.
          yield* Deferred.succeed(firstProjectGate, undefined);
          yield* Fiber.join(staleFiber);

          active = false;
          const idleStillFresh = yield* inspector.inspect({ threadId });
          assert.equal(idleStillFresh.context?.source, "provider");
          assert.equal(idleStillFresh.context?.totalTokens, 20_000);

          // Compaction written to an earlier turn (turn-2 updated later than turn-3) invalidates the cache.
          providerTurns = [
            {
              id: "turn-2",
              providerThreadId,
              tokenUsage: {
                usedTokens: 12_000,
                maxTokens: 200_000,
                updatedAt: "2026-11-30T09:05:00.000Z",
              },
            },
            {
              id: "turn-3",
              providerThreadId,
              tokenUsage: {
                usedTokens: 80_000,
                maxTokens: 200_000,
                updatedAt: "2026-11-30T09:00:00.000Z",
              },
            },
          ];
          const afterTurnCompact = yield* inspector.inspect({ threadId });
          assert.equal(afterTurnCompact.context?.source, "estimated");

          // Re-cache on active, then clear contextUsage from 20k -> null: must NOT return stale 20k.
          active = true;
          providerTurns = [];
          const recached = yield* inspector.inspect({ threadId });
          assert.equal(recached.context?.source, "provider");
          active = false;
          contextUsage = null;
          const afterReset = yield* inspector.inspect({ threadId });
          assert.equal(afterReset.context, null);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "resolves multi-providerThread scoped turn usage before provider inspect so mid-inspect compaction invalidates the cache",
    () =>
      Effect.gen(function* () {
        const otherProviderThreadId = ProviderThreadId.make("provider-thread:other");
        let active = true;
        let activeTurnUsage = {
          usedTokens: 80_000,
          maxTokens: 200_000,
          updatedAt: "2026-11-30T09:00:00.000Z",
        };

        const runtime = {
          driver: ProviderDriverKind.make("claudeAgent"),
          threadInspector: {
            inspect: () =>
              Effect.sync(() => {
                // Compaction lands on turn-2 while live provider inspect is returning the older 80k snapshot.
                activeTurnUsage = {
                  usedTokens: 20_000,
                  maxTokens: 200_000,
                  updatedAt: "2026-11-30T09:05:00.000Z",
                };
                return {
                  context: {
                    source: "provider" as const,
                    model: "claude-opus-4-6",
                    totalTokens: 80_000,
                    maxTokens: 200_000,
                    percentage: 40,
                    autoCompactThreshold: 167_000,
                    isAutoCompactEnabled: true,
                    categories: [
                      {
                        id: "messages" as const,
                        name: "Messages",
                        tokens: 80_000,
                        kind: "used" as const,
                      },
                    ],
                    mcpTools: [],
                    memoryFiles: [],
                    skills: [],
                  },
                  mcpServers: [],
                };
              }),
          },
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

        const testLayer = ThreadInspector.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: (_id, _fields, filter) =>
                  Effect.succeed({
                    thread: {
                      id: threadId,
                      projectId,
                      activeProviderThreadId: providerThreadId,
                      worktreePath: null,
                      modelSelection: { instanceId, model: "claude-opus-4-6" },
                    },
                    providerThreads: [
                      {
                        id: otherProviderThreadId,
                        driver: ProviderDriverKind.make("claudeAgent"),
                        providerInstanceId: instanceId,
                        providerSessionId: null,
                        contextUsage: null,
                      } as unknown as OrchestrationV2ProviderThread,
                      {
                        id: providerThreadId,
                        driver: ProviderDriverKind.make("claudeAgent"),
                        providerInstanceId: instanceId,
                        providerSessionId,
                        contextUsage: {
                          usedTokens: 80_000,
                          maxTokens: 200_000,
                        },
                      } as unknown as OrchestrationV2ProviderThread,
                    ],
                    providerTurns: filter?.providerTurnThreadIds?.includes(providerThreadId)
                      ? [
                          {
                            id: "turn-2",
                            providerThreadId,
                            tokenUsage: activeTurnUsage,
                          },
                        ]
                      : [
                          {
                            id: "turn-other",
                            providerThreadId: otherProviderThreadId,
                            tokenUsage: {
                              usedTokens: 5_000,
                              maxTokens: 200_000,
                              updatedAt: "2026-11-30T09:10:00.000Z",
                            },
                          },
                        ],
                  } as never),
              }),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                get: () => (active ? Effect.succeedSome(runtime) : Effect.succeedNone),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const inspector = yield* ThreadInspector.ThreadInspector;
          const live = yield* inspector.inspect({ threadId });
          assert.equal(live.context?.source, "provider");
          assert.equal(live.context?.totalTokens, 80_000);

          // Next idle inspect sees the compacted 20k turn-2 updatedAt and MUST NOT return stale 80k provider cache.
          active = false;
          const idle = yield* inspector.inspect({ threadId });
          assert.equal(idle.context?.source, "estimated");
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "enriches idle or non-inspector providers with estimated breakdown, deduped memory files, and workspace skills",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const p = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-inspector-" });
          const agentsPath = p.join(tempDir, "AGENTS.md");
          const claudePath = p.join(tempDir, "CLAUDE.md");
          yield* fs.writeFileString(agentsPath, "# Project Rules\n".repeat(40));
          yield* fs.symlink(agentsPath, claudePath);

          const providerThread = {
            id: providerThreadId,
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            providerSessionId: null,
            contextUsage: {
              usedTokens: 50_000,
              maxTokens: 200_000,
              lastCachedInputTokens: 30_000,
            },
          } as unknown as OrchestrationV2ProviderThread;

          const testLayer = ThreadInspector.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: {
                        id: threadId,
                        projectId,
                        activeProviderThreadId: providerThreadId,
                        worktreePath: null,
                        modelSelection: {
                          instanceId: ProviderInstanceId.make("antigravity"),
                          model: "gemini-4-neon",
                        },
                      },
                      providerThreads: [providerThread],
                    } as never),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  get: () => Effect.succeedNone,
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () =>
                    Effect.succeedSome({
                      id: projectId,
                      workspaceRoot: tempDir,
                    } as unknown as Project),
                }),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([
                    {
                      instanceId: ProviderInstanceId.make("antigravity"),
                      workspaceSnapshots: [
                        {
                          cwd: tempDir,
                          skills: [
                            {
                              name: "test-t3-app",
                              scope: "project",
                              path: p.join(tempDir, ".agents/skills/test-t3-app/SKILL.md"),
                            },
                          ],
                        },
                      ],
                    } as unknown as ServerProvider,
                  ]),
                }),
              ),
            ),
          );

          const result = yield* Effect.gen(function* () {
            const inspector = yield* ThreadInspector.ThreadInspector;
            return yield* inspector.inspect({ threadId });
          }).pipe(Effect.provide(testLayer));

          assert.equal(result.sessionActive, false);
          assert.equal(result.context?.source, "estimated");
          assert.equal(result.context?.totalTokens, 50_000);
          assert.equal(result.context?.maxTokens, 200_000);
          // Symlinked CLAUDE.md -> AGENTS.md must appear only once.
          assert.equal(result.context?.memoryFiles.length, 1);
          assert.equal(result.context?.memoryFiles[0]?.path, agentsPath);
          assert.equal(result.context?.skills.length, 1);
          assert.equal(result.context?.skills[0]?.name, "test-t3-app");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
