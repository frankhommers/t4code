import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  T4ThreadTaskId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitManager from "../../git/GitManager.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Replay from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ActiveWaitService from "../activeWaits/ActiveWaitService.ts";
import * as ThreadLifecycleService from "./ThreadLifecycleService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Provider execution is disabled in this fixture"),
} satisfies Partial<ProviderAdapter.ProviderAdapterV2["Service"]>;

function gitSync(cwd: string, args: string[]) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function makeTempRepoWithWorktree() {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-lifecycle-"));
  const repoDir = NodePath.join(base, "repo");
  const worktreeDir = NodePath.join(base, "wt-feature");
  NodeFS.mkdirSync(repoDir, { recursive: true });
  gitSync(repoDir, ["init", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\n");
  gitSync(repoDir, ["add", "README.md"]);
  gitSync(repoDir, ["commit", "-m", "initial"]);
  gitSync(repoDir, ["worktree", "add", "-b", "feat/test", worktreeDir]);
  return {
    base,
    repoDir,
    worktreeDir,
    cleanup: () => NodeFS.rmSync(base, { recursive: true, force: true }),
  };
}

function makeTestLayer(options?: {
  readonly waitsByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<{ readonly taskId: T4ThreadTaskId; readonly targetThreadId: ThreadId }>
  >;
  readonly onUnwatch?: (threadId: ThreadId) => void;
}) {
  const unwatchedCounts = new Map<ThreadId, number>();
  const activeWaitsMock = Layer.succeed(ActiveWaitService.ActiveWaitService, {
    hasActiveWait: (threadId) =>
      Effect.succeed((options?.waitsByThread?.get(threadId)?.length ?? 0) > 0),
    listActive: (threadId) => {
      if (threadId === undefined) return Effect.succeed([]);
      const entries = options?.waitsByThread?.get(threadId) ?? [];
      return Effect.succeed(
        entries.map((entry) => ({
          kind: "peer_thread" as const,
          id: entry.taskId,
          subscriberThreadId: threadId,
          targetThreadId: entry.targetThreadId,
          targetTitle: "Peer worker",
          round: 1 as never,
          status: "running" as const,
          resumeHint: "Resume after peer finishes",
          createdAt: "2026-12-01T00:00:00.000Z" as never,
          updatedAt: "2026-12-01T00:00:00.000Z" as never,
        })),
      );
    },
    subscribe: () => Effect.die("unused") as never,
    unwatch: (input) =>
      Effect.sync(() => {
        options?.onUnwatch?.(input.subscriberThreadId);
        const count = options?.waitsByThread?.get(input.subscriberThreadId)?.length ?? 0;
        unwatchedCounts.set(input.subscriberThreadId, count);
        return { cancelled: NonNegativeInt.make(count) };
      }),
  });

  const base = Layer.mergeAll(
    Replay.layerWithRegistry(
      { name: "t4-lifecycle" },
      Registry.layerFromAdapters([adapter as ProviderAdapter.ProviderAdapterV2["Service"]]),
      { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
    ),
    ProjectionStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
    ProjectStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
    Sqlite.layerMemory,
    ServerSettings.layerTest(),
    GitVcsDriver.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t4-lifecycle-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
    Layer.mock(GitManager.GitManager)({
      invalidateStatus: () => Effect.void,
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      listMetadata: Effect.succeed([]),
    }),
    activeWaitsMock,
    NodeServices.layer,
  );

  return ThreadLifecycleService.layer.pipe(Layer.provideMerge(base));
}

const registerProjectAndThread = Effect.fn("T4LifecycleTest.register")(function* (input: {
  readonly projectId: ProjectId;
  readonly repoDir: string;
  readonly threadId: ThreadId;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}) {
  const orch = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const existing = (yield* projects.listShells()).find((p) => p.id === input.projectId);
  if (!existing) {
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make(`event-create-proj:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: "2026-12-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: "Repo",
        workspaceRoot: input.repoDir,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    });
  }
  yield* orch.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-thread:${input.threadId}`),
    threadId: input.threadId,
    projectId: input.projectId,
    title: `Thread ${input.threadId}`,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: input.branch,
    worktreePath: input.worktreePath,
    createdBy: "user",
    creationSource: "web",
  });
});

it.effect(
  "inspects dirty files and unmerged commits, blocks unconfirmed kill, then archives and removes worktree when confirmed",
  () => {
    const fixture = makeTempRepoWithWorktree();
    return Effect.gen(function* () {
      const lifecycle = yield* ThreadLifecycleService.ThreadLifecycleService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:dirty");
      const threadId = ThreadId.make("thread:dirty");
      yield* registerProjectAndThread({
        projectId,
        repoDir: fixture.repoDir,
        threadId,
        branch: "feat/test",
        worktreePath: fixture.worktreeDir,
      });

      // Create both an unmerged commit and an untracked dirty file.
      NodeFS.writeFileSync(
        NodePath.join(fixture.worktreeDir, "feature.ts"),
        "export const x = 1;\n",
      );
      gitSync(fixture.worktreeDir, ["add", "feature.ts"]);
      gitSync(fixture.worktreeDir, ["commit", "-m", "feat work"]);
      NodeFS.writeFileSync(NodePath.join(fixture.worktreeDir, "scratch.txt"), "dirty\n");

      const inspected = yield* lifecycle.inspectKill(threadId);
      expect(inspected.worktreeExists).toBe(true);
      expect(inspected.canRemoveWorktree).toBe(true);
      expect(inspected.dirtyFileCount).toBe(1);
      expect(inspected.hasUnmergedCommits).toBe(true);
      expect(inspected.requiresConfirmation).toBe(true);
      expect(inspected.warnings.map((w) => w.kind)).toEqual(
        expect.arrayContaining(["dirty_files", "unmerged_commits"]),
      );

      // Unconfirmed safeKill must be rejected server-side.
      const rejected = yield* lifecycle
        .safeKill({ threadId, mode: "archive_and_clean" })
        .pipe(Effect.flip);
      expect(rejected._tag).toBe("T4LifecycleError");
      expect((rejected as { code: string }).code).toBe("confirmation_required");
      expect(NodeFS.existsSync(fixture.worktreeDir)).toBe(true);

      // Confirmed safeKill archives the thread and removes the worktree cleanly.
      const killed = yield* lifecycle.safeKill({
        threadId,
        mode: "archive_and_clean",
        forceConfirmed: true,
      });
      expect(killed.threadArchived).toBe(true);
      expect(killed.threadDeleted).toBe(false);
      expect(killed.worktreeRemoved).toBe(true);
      expect(killed.worktreeKeptReason).toBeNull();
      expect(NodeFS.existsSync(fixture.worktreeDir)).toBe(false);
      const shell = yield* projections.getThreadShell(threadId);
      expect(shell?.archivedAt).not.toBeNull();
      expect(shell?.deletedAt).toBeNull();
    }).pipe(Effect.ensuring(Effect.sync(() => fixture.cleanup())), Effect.provide(makeTestLayer()));
  },
);

it.effect("keeps shared worktree and cancels active waits on delete_and_clean", () => {
  const fixture = makeTempRepoWithWorktree();
  const threadA = ThreadId.make("thread:shared-a");
  const threadB = ThreadId.make("thread:shared-b");
  const targetId = ThreadId.make("thread:peer-target");
  const unwatched: ThreadId[] = [];
  return Effect.gen(function* () {
    const lifecycle = yield* ThreadLifecycleService.ThreadLifecycleService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projectId = ProjectId.make("project:shared");
    yield* registerProjectAndThread({
      projectId,
      repoDir: fixture.repoDir,
      threadId: threadA,
      branch: "feat/test",
      worktreePath: fixture.worktreeDir,
    });
    yield* registerProjectAndThread({
      projectId,
      repoDir: fixture.repoDir,
      threadId: threadB,
      branch: "feat/test",
      worktreePath: fixture.worktreeDir,
    });
    yield* registerProjectAndThread({
      projectId,
      repoDir: fixture.repoDir,
      threadId: targetId,
      branch: "main",
      worktreePath: null,
    });

    const inspected = yield* lifecycle.inspectKill(threadA);
    expect(inspected.isSharedWorktree).toBe(true);
    expect(inspected.sharedThreadCount).toBe(1);
    expect(inspected.canRemoveWorktree).toBe(false);
    expect(inspected.activeWaitCount).toBe(1);
    expect(inspected.activeDispatchedTargets).toHaveLength(1);

    const killed = yield* lifecycle.safeKill({
      threadId: threadA,
      mode: "delete_and_clean",
      forceConfirmed: true,
    });
    expect(killed.threadDeleted).toBe(true);
    expect(killed.worktreeRemoved).toBe(false);
    expect(killed.worktreeKeptReason).toContain("shared");
    expect(killed.cancelledWaits).toBe(1);
    expect(unwatched).toEqual([threadA]);
    expect(NodeFS.existsSync(fixture.worktreeDir)).toBe(true);
    expect((yield* projections.getThreadShell(threadA))?.deletedAt).not.toBeNull();
  }).pipe(
    Effect.ensuring(Effect.sync(() => fixture.cleanup())),
    Effect.provide(
      makeTestLayer({
        waitsByThread: new Map([
          [threadA, [{ taskId: T4ThreadTaskId.make("task:1"), targetThreadId: targetId }]],
        ]),
        onUnwatch: (id) => unwatched.push(id),
      }),
    ),
  );
});

it.effect(
  "refuses to remove a project root checkout and honors missing source-control write scope",
  () => {
    const fixture = makeTempRepoWithWorktree();
    return Effect.gen(function* () {
      const lifecycle = yield* ThreadLifecycleService.ThreadLifecycleService;
      const projectId = ProjectId.make("project:root-guard");
      const rootThread = ThreadId.make("thread:root-checkout");
      const wtThread = ThreadId.make("thread:no-sc-write");
      yield* registerProjectAndThread({
        projectId,
        repoDir: fixture.repoDir,
        threadId: rootThread,
        branch: "main",
        worktreePath: fixture.repoDir,
      });
      yield* registerProjectAndThread({
        projectId,
        repoDir: fixture.repoDir,
        threadId: wtThread,
        branch: "feat/test",
        worktreePath: fixture.worktreeDir,
      });

      const rootInspected = yield* lifecycle.inspectKill(rootThread);
      expect(rootInspected.canRemoveWorktree).toBe(false);

      const authErr = yield* lifecycle
        .safeKill(
          { threadId: wtThread, mode: "archive_and_clean", removeWorktree: true },
          { canWriteSourceControl: false },
        )
        .pipe(Effect.flip);
      expect(authErr._tag).toBe("EnvironmentAuthorizationError");
      expect(NodeFS.existsSync(fixture.worktreeDir)).toBe(true);
    }).pipe(Effect.ensuring(Effect.sync(() => fixture.cleanup())), Effect.provide(makeTestLayer()));
  },
);
