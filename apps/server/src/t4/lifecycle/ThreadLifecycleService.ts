import {
  authScopeRequiredResponse,
  AuthSourceControlWriteScope,
  CommandId,
  EnvironmentAuthorizationError,
  NonNegativeInt,
  OrchestrationV2ProviderSessionJson,
  type T4InspectKillResult,
  type T4KillDispatchedTarget,
  type T4KillWarning,
  T4LifecycleError,
  type T4SafeKillInput,
  type T4SafeKillResult,
  type ThreadId,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitManager from "../../git/GitManager.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { isLinkedWorktree, removeLinkedWorktree } from "../../vcs/worktreeRemoval.ts";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import { isFilesystemRoot } from "../../worktreesDirectory.ts";
import * as ActiveWaitService from "../activeWaits/ActiveWaitService.ts";

const decodeSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);

const DESTRUCTIVE_WARNING_KINDS: ReadonlySet<T4KillWarning["kind"]> = new Set([
  "dirty_files",
  "unmerged_commits",
  "detached_head",
  "paused_git_operation",
  "unpushed_submodules",
  "inspection_failed",
]);

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const activeWaits = yield* ActiveWaitService.ActiveWaitService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const terminals = yield* TerminalManager.TerminalManager;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const isWindows = yield* HostProcess.isWindows;

  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };

  const canonical = (target: string) =>
    fs.realPath(target).pipe(
      Effect.map(pathKey),
      Effect.orElseSucceed(() => pathKey(target)),
    );

  const insideOrEqual = (rootKey: string, candidateKey: string) => {
    if (rootKey === candidateKey) return true;
    const relative = path.relative(rootKey, candidateKey);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  const listOtherWorktreeThreadIds = Effect.fn("T4Lifecycle.listOtherWorktreeThreadIds")(function* (
    worktreeKey: string,
    excludeThreadId: ThreadId,
  ) {
    const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    const others: ThreadId[] = [];
    for (const binding of bindings) {
      if (binding.threadId === excludeThreadId) continue;
      if ((yield* canonical(binding.worktreePath)) === worktreeKey) {
        others.push(binding.threadId);
      }
    }
    return others;
  });

  const containsProjectRoot = Effect.fn("T4Lifecycle.containsProjectRoot")(function* (
    worktreeKey: string,
  ) {
    const projects = yield* projectStore.listShells();
    for (const project of projects) {
      const rootKey = yield* canonical(project.workspaceRoot);
      if (insideOrEqual(worktreeKey, rootKey)) return true;
    }
    return false;
  });

  const hasOpenTerminalAt = Effect.fn("T4Lifecycle.hasOpenTerminalAt")(function* (
    worktreeKey: string,
  ) {
    for (const terminal of yield* terminals.listMetadata) {
      if (terminal.status !== "starting" && terminal.status !== "running") continue;
      if (terminal.worktreePath !== null) {
        const termWorktreeKey = yield* canonical(terminal.worktreePath);
        if (insideOrEqual(worktreeKey, termWorktreeKey)) return true;
      }
      const termCwdKey = yield* canonical(terminal.cwd);
      if (insideOrEqual(worktreeKey, termCwdKey)) return true;
    }
    return false;
  });

  const listLiveSessionsAt = Effect.fn("T4Lifecycle.listLiveSessionsAt")(function* (
    worktreeKey: string,
  ) {
    const rows = yield* sql<{ thread_id: string | null; payload_json: string }>`
      SELECT thread_id, payload_json FROM orchestration_v2_projection_provider_sessions
      WHERE status != 'stopped'
    `.pipe(NodeSqliteClient.readOnly);
    const liveSessions: Array<{ readonly id: string; readonly threadId: ThreadId | null }> = [];
    for (const row of rows) {
      const session = yield* decodeSession(row.payload_json).pipe(Effect.orElseSucceed(() => null));
      if (session === null) continue;
      const cwdKey = yield* canonical(session.cwd);
      if (insideOrEqual(worktreeKey, cwdKey) && (yield* providerSessions.isLive(session.id))) {
        liveSessions.push({
          id: session.id,
          threadId: row.thread_id !== null ? ThreadId.make(row.thread_id) : null,
        });
      }
    }
    return liveSessions;
  });

  const resolveWorktreeRepository = Effect.fn("T4Lifecycle.resolveWorktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "T4Lifecycle.resolveCommonDir",
      cwd: worktreePath,
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    });
    return path.dirname(trimAsciiWhitespace(commonDir.stdout));
  });

  const inspectGitWorktree = Effect.fn("T4Lifecycle.inspectGitWorktree")(function* (
    worktreePath: string,
    projectWorkspaceRoot: string | null,
  ) {
    const warnings: T4KillWarning[] = [];
    let dirtyFileCount = 0;
    let hasUnmergedCommits = false;
    let hasSubmodules = false;

    const status = yield* git.execute({
      operation: "T4Lifecycle.status",
      cwd: worktreePath,
      args: ["status", "--porcelain=v1", "-z", "--ignore-submodules=none", "--untracked-files=all"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) {
      warnings.push({
        kind: "inspection_failed",
        summary: "Local changes exceed the inspection limit.",
      });
    } else {
      const records = status.stdout.split("\0").filter(Boolean);
      for (let i = 0; i < records.length; i++) {
        dirtyFileCount += 1;
        if (/^[RC]|^.[RC]/.test(records[i]!)) i += 1;
      }
      if (dirtyFileCount > 0) {
        warnings.push({
          kind: "dirty_files",
          summary: `${dirtyFileCount} uncommitted or untracked ${dirtyFileCount === 1 ? "file" : "files"}.`,
        });
      }
    }

    const symRef = yield* git.execute({
      operation: "T4Lifecycle.symbolicRef",
      cwd: worktreePath,
      args: ["symbolic-ref", "--quiet", "HEAD"],
      env: { LC_ALL: "C" },
      allowNonZeroExit: true,
    });
    if (symRef.exitCode !== 0) {
      warnings.push({
        kind: "detached_head",
        summary: "Worktree is in a detached HEAD state.",
      });
    }

    const opPaths = yield* git.execute({
      operation: "T4Lifecycle.gitOpState",
      cwd: worktreePath,
      args: [
        "rev-parse",
        "--git-path",
        "rebase-merge",
        "--git-path",
        "rebase-apply",
        "--git-path",
        "MERGE_HEAD",
        "--git-path",
        "CHERRY_PICK_HEAD",
        "--git-path",
        "REVERT_HEAD",
        "--git-path",
        "BISECT_LOG",
      ],
      allowNonZeroExit: true,
    });
    if (opPaths.exitCode === 0) {
      for (const entry of opPaths.stdout.trim().split(/\r?\n/)) {
        if (!entry) continue;
        if (yield* fs.exists(path.resolve(worktreePath, entry))) {
          warnings.push({
            kind: "paused_git_operation",
            summary: "A Git rebase, merge, cherry-pick, or bisect is in progress.",
          });
          break;
        }
      }
    }

    const head = yield* git
      .resolveCommit({ cwd: worktreePath, revision: "HEAD" })
      .pipe(Effect.orElseSucceed(() => null));
    if (head !== null) {
      const repoCwd =
        projectWorkspaceRoot !== null
          ? path.resolve(projectWorkspaceRoot)
          : yield* resolveWorktreeRepository(worktreePath).pipe(
              Effect.orElseSucceed(() => worktreePath),
            );
      const remotes = yield* git
        .execute({
          operation: "T4Lifecycle.listRemotes",
          cwd: repoCwd,
          args: ["remote"],
        })
        .pipe(Effect.orElseSucceed(() => null));
      let baseRef: string | null = null;
      if (remotes && remotes.stdout.trim() !== "") {
        const remote = yield* git
          .resolvePrimaryRemoteName(repoCwd)
          .pipe(Effect.orElseSucceed(() => null));
        if (remote !== null) {
          const defaultBranch = yield* git
            .resolveDefaultBranchName(repoCwd, remote)
            .pipe(Effect.orElseSucceed(() => null));
          if (defaultBranch !== null) {
            baseRef = `refs/remotes/${remote}/${defaultBranch}`;
          }
        }
      }
      if (baseRef === null) {
        const projectHead = yield* git
          .execute({
            operation: "T4Lifecycle.resolveProjectBranch",
            cwd: repoCwd,
            args: ["symbolic-ref", "--quiet", "HEAD"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (projectHead && projectHead.exitCode === 0) {
          baseRef = trimAsciiWhitespace(projectHead.stdout);
        }
      }
      if (baseRef !== null) {
        const base = yield* git
          .resolveCommit({ cwd: worktreePath, revision: baseRef })
          .pipe(Effect.orElseSucceed(() => null));
        if (base !== null) {
          const ancestor = yield* git.execute({
            operation: "T4Lifecycle.isAncestor",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          if (ancestor.exitCode !== 0) {
            hasUnmergedCommits = true;
            warnings.push({
              kind: "unmerged_commits",
              summary: "Branch has commits not merged into the default branch.",
            });
          }
        }
      }
    }

    if (yield* fs.exists(path.join(worktreePath, ".gitmodules"))) {
      hasSubmodules = true;
      const populated = yield* git
        .execute({
          operation: "T4Lifecycle.submodules",
          cwd: worktreePath,
          args: [
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ],
          maxOutputBytes: 64 * 1024,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (populated !== null) {
        for (const subPath of populated.stdout.split("\0").filter(Boolean)) {
          const unpushed = yield* git
            .execute({
              operation: "T4Lifecycle.submoduleUnpushed",
              cwd: subPath,
              args: [
                "rev-list",
                "--max-count=1",
                "HEAD",
                "--exclude=refs/t3/*",
                "--all",
                "--reflog",
                "--not",
                "--remotes",
              ],
              allowNonZeroExit: true,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (unpushed && unpushed.exitCode === 0 && unpushed.stdout.trim() !== "") {
            warnings.push({
              kind: "unpushed_submodules",
              summary: "Submodule contains commits not pushed to a remote.",
            });
            break;
          }
        }
      }
    }

    return { dirtyFileCount, hasUnmergedCommits, hasSubmodules, warnings };
  });

  const inspectKillInternal = Effect.fn("T4Lifecycle.inspectKillInternal")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* projections.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new T4LifecycleError({
            code: "orchestration_error",
            message: `Failed to read thread state: ${String(cause)}`,
          }),
      ),
    );
    if (thread === null || thread.deletedAt !== null) {
      return yield* new T4LifecycleError({
        code: "not_found",
        message: "Thread not found.",
      });
    }

    const projects = yield* projectStore.listShells().pipe(Effect.orElseSucceed(() => []));
    const project = projects.find((entry) => entry.id === thread.projectId) ?? null;

    const warnings: T4KillWarning[] = [];
    const waitsResult = yield* activeWaits.listActive(threadId).pipe(
      Effect.catch(() => {
        warnings.push({
          kind: "inspection_failed",
          summary: "Unable to verify active waits for this thread.",
        });
        return Effect.succeed([]);
      }),
    );

    const activeDispatchedTargets: T4KillDispatchedTarget[] = [];
    for (const wait of waitsResult) {
      if (wait.kind === "peer_thread") {
        activeDispatchedTargets.push({
          taskId: wait.id,
          targetThreadId: wait.targetThreadId,
          targetTitle: wait.targetTitle,
        });
      }
    }
    if (waitsResult.length > 0) {
      warnings.push({
        kind: "active_waits",
        summary: `${waitsResult.length} active ${waitsResult.length === 1 ? "wait" : "waits"} will be cancelled.`,
      });
    }
    if (activeDispatchedTargets.length > 0) {
      warnings.push({
        kind: "dispatched_targets",
        summary: `${activeDispatchedTargets.length} dispatched peer ${activeDispatchedTargets.length === 1 ? "thread is" : "threads are"} still running.`,
      });
    }

    let worktreeExists = false;
    let canRemoveWorktree = false;
    let isSharedWorktree = false;
    let sharedThreadCount = 0;
    let dirtyFileCount = 0;
    let hasUnmergedCommits = false;
    let hasSubmodules = false;

    if (thread.worktreePath !== null) {
      const resolvedPath = path.resolve(thread.worktreePath);
      const worktreeKey = yield* canonical(resolvedPath);
      worktreeExists = yield* fs.exists(resolvedPath).pipe(Effect.orElseSucceed(() => false));
      const otherThreads = yield* listOtherWorktreeThreadIds(worktreeKey, threadId).pipe(
        Effect.orElseSucceed(() => []),
      );
      sharedThreadCount = otherThreads.length;
      isSharedWorktree = sharedThreadCount > 0;
      if (isSharedWorktree) {
        warnings.push({
          kind: "shared_worktree",
          summary: `Worktree is shared with ${sharedThreadCount} other ${sharedThreadCount === 1 ? "thread" : "threads"} and will be kept.`,
        });
      }

      const isRoot =
        isFilesystemRoot(resolvedPath, path) ||
        isFilesystemRoot(worktreeKey, path) ||
        (yield* containsProjectRoot(worktreeKey).pipe(Effect.orElseSucceed(() => true)));
      const linked = worktreeExists
        ? yield* isLinkedWorktree(resolvedPath).pipe(Effect.orElseSucceed(() => false))
        : false;
      canRemoveWorktree = worktreeExists && linked && !isRoot && !isSharedWorktree;

      if (canRemoveWorktree) {
        if (yield* hasOpenTerminalAt(worktreeKey).pipe(Effect.orElseSucceed(() => false))) {
          warnings.push({
            kind: "open_terminal",
            summary: "An active terminal is open in this worktree.",
          });
        }
        const liveSessions = yield* listLiveSessionsAt(worktreeKey).pipe(
          Effect.orElseSucceed(() => []),
        );
        const otherLiveSessions = liveSessions.filter((s) => s.threadId !== threadId);
        if (otherLiveSessions.length > 0) {
          warnings.push({
            kind: "live_session",
            summary: "Another live provider session is currently open in this worktree.",
          });
        } else if (liveSessions.length > 0) {
          warnings.push({
            kind: "live_session",
            summary: "A live provider session is open in this worktree and will be stopped.",
          });
        }

        const gitInspection = yield* inspectGitWorktree(
          resolvedPath,
          project?.workspaceRoot ?? null,
        ).pipe(
          Effect.orElseSucceed(() => ({
            dirtyFileCount: 0,
            hasUnmergedCommits: false,
            hasSubmodules: false,
            warnings: [
              {
                kind: "inspection_failed" as const,
                summary: "Unable to inspect Git status of this worktree.",
              },
            ],
          })),
        );
        dirtyFileCount = gitInspection.dirtyFileCount;
        hasUnmergedCommits = gitInspection.hasUnmergedCommits;
        hasSubmodules = gitInspection.hasSubmodules;
        warnings.push(...gitInspection.warnings);
      }
    }

    const requiresConfirmation = warnings.some(
      (warning) => warning.kind !== "shared_worktree" && warning.kind !== "dispatched_targets",
    );

    const result: T4InspectKillResult = {
      threadId,
      worktreePath: thread.worktreePath,
      branch: thread.branch,
      worktreeExists,
      canRemoveWorktree,
      isSharedWorktree,
      sharedThreadCount: NonNegativeInt.make(sharedThreadCount),
      dirtyFileCount: NonNegativeInt.make(dirtyFileCount),
      hasUnmergedCommits,
      activeWaitCount: NonNegativeInt.make(waitsResult.length),
      activeDispatchedTargets,
      warnings,
      requiresConfirmation,
    };

    return { thread, project, result, hasSubmodules };
  });

  const inspectKill = Effect.fn("T4Lifecycle.inspectKill")(function* (threadId: ThreadId) {
    return (yield* inspectKillInternal(threadId)).result;
  });

  const safeKill = Effect.fn("T4Lifecycle.safeKill")(function* (
    input: T4SafeKillInput,
    options?: { readonly canWriteSourceControl?: boolean },
  ) {
    const canWriteSourceControl = options?.canWriteSourceControl ?? true;
    const {
      thread,
      project,
      result: inspection,
      hasSubmodules,
    } = yield* inspectKillInternal(input.threadId);

    const wantRemoveWorktree = input.removeWorktree !== false;
    if (wantRemoveWorktree && inspection.canRemoveWorktree && !canWriteSourceControl) {
      if (input.removeWorktree === true) {
        return yield* new EnvironmentAuthorizationError({
          message: "This connection cannot remove worktrees.",
          ...authScopeRequiredResponse(AuthSourceControlWriteScope),
        });
      }
    }

    const willAttemptWorktreeRemoval =
      wantRemoveWorktree && inspection.canRemoveWorktree && canWriteSourceControl;
    const hasDestructiveWarning = inspection.warnings.some((warning) =>
      DESTRUCTIVE_WARNING_KINDS.has(warning.kind),
    );
    if (willAttemptWorktreeRemoval && hasDestructiveWarning && input.forceConfirmed !== true) {
      return yield* new T4LifecycleError({
        code: "confirmation_required",
        message: "Worktree has uncommitted changes, unmerged commits, or unresolved Git state.",
      });
    }

    // 1. Stop thread (fencing T4 reactors) and drain active waits cleanly.
    if (thread.activeRunId !== null || inspection.activeWaitCount > 0) {
      const stopUuid = yield* random.uuidV4();
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          threadId: input.threadId,
          commandId: CommandId.make(`t4-safe-kill:stop:${input.threadId}:${stopUuid}`),
        })
        .pipe(Effect.provideService(DispatchModeLimit, undefined), Effect.ignore);
    }

    let cancelledWaits = 0;
    if (inspection.activeWaitCount > 0) {
      const unwatched = yield* activeWaits
        .unwatch({ subscriberThreadId: input.threadId, all: true })
        .pipe(Effect.orElseSucceed(() => ({ cancelled: NonNegativeInt.make(0) })));
      cancelledWaits = unwatched.cancelled;
    }

    let interruptedTargets = 0;
    if (
      input.interruptDispatchedTargets === true &&
      inspection.activeDispatchedTargets.length > 0
    ) {
      const seenTargets = new Set<ThreadId>();
      for (const target of inspection.activeDispatchedTargets) {
        if (seenTargets.has(target.targetThreadId)) continue;
        seenTargets.add(target.targetThreadId);
        const targetShell = yield* projections
          .getThreadShell(target.targetThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          targetShell !== null &&
          targetShell.deletedAt === null &&
          targetShell.activeRunId !== null
        ) {
          const targetUuid = yield* random.uuidV4();
          const stopped = yield* orchestrator
            .dispatch({
              type: "thread.stop",
              threadId: target.targetThreadId,
              commandId: CommandId.make(
                `t4-safe-kill:stop-target:${target.targetThreadId}:${targetUuid}`,
              ),
            })
            .pipe(
              Effect.provideService(DispatchModeLimit, undefined),
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          if (stopped) interruptedTargets += 1;
        }
      }
    }

    // 2. Archive or delete thread atomically via Orchestrator.
    let threadArchived = thread.archivedAt !== null;
    let threadDeleted = false;
    const lifecycleUuid = yield* random.uuidV4();
    if (input.mode === "archive_and_clean") {
      if (thread.archivedAt === null) {
        yield* orchestrator
          .dispatch({
            type: "thread.archive",
            threadId: input.threadId,
            commandId: CommandId.make(`t4-safe-kill:archive:${input.threadId}:${lifecycleUuid}`),
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, undefined),
            Effect.mapError(
              (cause) =>
                new T4LifecycleError({
                  code: "orchestration_error",
                  message: `Failed to archive thread: ${cause.message}`,
                }),
            ),
          );
        threadArchived = true;
      }
    } else {
      yield* orchestrator
        .dispatch({
          type: "thread.delete",
          threadId: input.threadId,
          commandId: CommandId.make(`t4-safe-kill:delete:${input.threadId}:${lifecycleUuid}`),
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, undefined),
          Effect.mapError(
            (cause) =>
              new T4LifecycleError({
                code: "orchestration_error",
                message: `Failed to delete thread: ${cause.message}`,
              }),
          ),
        );
      threadDeleted = true;
    }

    // 3. Remove linked worktree under workspace lease if safe & authorized.
    let worktreeRemoved = false;
    let worktreeKeptReason: string | null = null;
    if (!wantRemoveWorktree) {
      worktreeKeptReason = thread.worktreePath !== null ? "Worktree kept by request." : null;
    } else if (thread.worktreePath === null) {
      worktreeKeptReason = null;
    } else if (!inspection.canRemoveWorktree) {
      worktreeKeptReason = inspection.isSharedWorktree
        ? `Worktree is shared with ${inspection.sharedThreadCount} other ${inspection.sharedThreadCount === 1 ? "thread" : "threads"}.`
        : !inspection.worktreeExists
          ? null
          : "Path is not a removable linked worktree.";
    } else if (!canWriteSourceControl) {
      worktreeKeptReason = "Missing source-control write permission.";
    } else {
      const worktreePath = path.resolve(thread.worktreePath);
      const outcome = yield* withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          const existsNow = yield* fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => false));
          if (!existsNow) return { removed: false, keptReason: null as string | null };
          const worktreeKey = yield* canonical(worktreePath);
          if (
            isFilesystemRoot(worktreePath, path) ||
            isFilesystemRoot(worktreeKey, path) ||
            (yield* containsProjectRoot(worktreeKey).pipe(Effect.orElseSucceed(() => true)))
          ) {
            return { removed: false, keptReason: "Path contains a project root checkout." };
          }
          const others = yield* listOtherWorktreeThreadIds(worktreeKey, input.threadId).pipe(
            Effect.orElseSucceed(() => []),
          );
          if (others.length > 0) {
            return {
              removed: false,
              keptReason: `Worktree is now shared with ${others.length} other ${others.length === 1 ? "thread" : "threads"}.`,
            };
          }
          const otherLiveSessions = (yield* listLiveSessionsAt(worktreeKey).pipe(
            Effect.orElseSucceed(() => []),
          )).filter((s) => s.threadId !== input.threadId);
          if (otherLiveSessions.length > 0) {
            return {
              removed: false,
              keptReason: "Another live provider session is open in this worktree.",
            };
          }
          const repository = yield* resolveWorktreeRepository(worktreePath).pipe(
            Effect.orElseSucceed(() => project?.workspaceRoot ?? null),
          );
          if (repository === null) {
            return { removed: false, keptReason: "Unable to resolve parent Git repository." };
          }
          yield* Effect.scoped(
            removeLinkedWorktree({
              operation: "T4Lifecycle.safeKill",
              cwd: repository,
              worktreePath,
              force: Boolean(input.forceConfirmed || hasSubmodules),
              execute: git.execute,
              run: (args, cwd) =>
                git.execute({
                  operation: "T4Lifecycle.removeWorktree",
                  cwd,
                  args: [...args],
                }),
            }),
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
          if (project !== null) {
            yield* gitManager.invalidateStatus(project.workspaceRoot).pipe(Effect.ignore);
          }
          return { removed: true, keptReason: null as string | null };
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("T4Lifecycle.safeKill kept worktree after removal error", {
              threadId: input.threadId,
              worktreePath,
              error,
            }).pipe(
              Effect.as({
                removed: false,
                keptReason: error instanceof Error ? error.message : String(error),
              }),
            ),
          ),
        ),
      );
      worktreeRemoved = outcome.removed;
      worktreeKeptReason = outcome.keptReason;
    }

    const result: T4SafeKillResult = {
      threadId: input.threadId,
      mode: input.mode,
      threadArchived,
      threadDeleted,
      worktreeRemoved,
      worktreeKeptReason,
      cancelledWaits: NonNegativeInt.make(cancelledWaits),
      interruptedTargets: NonNegativeInt.make(interruptedTargets),
    };
    return result;
  });

  return { inspectKill, safeKill };
});

export class ThreadLifecycleService extends Context.Service<
  ThreadLifecycleService,
  Effect.Success<typeof make>
>()("t3/t4/lifecycle/ThreadLifecycleService") {}

export const layer = Layer.effect(ThreadLifecycleService, make);
