import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
  type ComposerProjectCandidate,
  type ComposerThreadCandidate,
} from "./composerThreadItems.ts";

const environmentId = EnvironmentId.make("env-composer");

it("references projects by their host folder, leaving out other machines, archives and scratch", () => {
  const project: ComposerProjectCandidate = {
    id: ProjectId.make("common"),
    environmentId,
    title: "Common library",
    workspaceRoot: "/work/Shared code",
  };
  const projects = [
    project,
    { ...project, id: ProjectId.make("remote"), environmentId: EnvironmentId.make("other") },
    { ...project, id: ProjectId.make("archived"), archivedAt: "2026-10-01T00:00:00.000Z" },
    { ...project, id: ProjectId.make("scratch"), isScratch: true as const },
  ];
  const expected = [
    {
      id: "project:env-composer:common",
      type: "path",
      path: "/work/Shared code",
      label: "Common library",
      description: "/work/Shared code",
    },
  ];
  expect(matchComposerProjectItems({ projects, environmentId, query: " COMMON " })).toEqual(
    expected,
  );
  expect(matchComposerProjectItems({ projects, environmentId, query: "shared" })).toEqual(expected);
  expect(matchComposerProjectItems({ projects, environmentId, query: "" })).toEqual([]);
  expect(matchComposerProjectItems({ projects, environmentId, query: "missing" })).toEqual([]);
});

function shell(
  id: string,
  title: string,
  overrides: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate {
  return {
    environmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: null,
    archivedAt: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

it("ranks thread mentions like the palette and leaves out subagent threads", () => {
  const items = matchComposerThreadItems({
    shells: [
      shell("newer-mid-word", "Remodel the settings page", {
        updatedAt: "2026-10-20T00:00:00.000Z",
      }),
      shell("word", "Fix model picker"),
      shell("subagent", "Model review", {
        lineage: {
          rootThreadId: ThreadId.make("word"),
          parentThreadId: ThreadId.make("word"),
          relationshipToParent: "subagent",
        },
      }),
      shell("other-environment", "Model docs", { environmentId: EnvironmentId.make("env-other") }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "model",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map((item) => item.thread.threadId)).toEqual(["word", "newer-mid-word"]);
});

it("offers the composer thread's own used side chats, but not other threads' side chats", () => {
  const sideChatOf = (parent: string) => ({
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "fork" as const,
    sideChat: true,
  });
  const latestUserMessageAt = "2026-10-22T00:00:00.000Z";
  const items = matchComposerThreadItems({
    shells: [
      shell("mine", "Why is the build slow?", { lineage: sideChatOf("main"), latestUserMessageAt }),
      shell("unused", "Slow side chat", { lineage: sideChatOf("main") }),
      shell("theirs", "Why is the test slow?", {
        lineage: sideChatOf("other"),
        latestUserMessageAt,
      }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: ThreadId.make("main"),
    query: "slow",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, description }) => ({ id: thread.threadId, description }))).toEqual([
    { id: "mine", description: "Side chat" },
  ]);
});

it("also offers threads on linked machines, naming the machine, but no other machine's", () => {
  const vps = EnvironmentId.make("env-vps");
  const items = matchComposerThreadItems({
    shells: [
      shell("here", "Deploy script"),
      shell("there", "Deploy script", { environmentId: vps }),
      shell("unlinked", "Deploy notes", { environmentId: EnvironmentId.make("env-unlinked") }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: null,
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, label, description }) => ({ thread, label, description }))).toEqual([
    { thread: { environmentId, threadId: "here" }, label: "Deploy script", description: "Thread" },
    {
      thread: { environmentId: vps, threadId: "there" },
      label: "Deploy script",
      description: "Thread on Hetzner VPS",
    },
  ]);

  const sameIdItems = matchComposerThreadItems({
    shells: [
      shell("same", "Deploy script"),
      shell("same", "Deploy script", { environmentId: vps }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: ThreadId.make("same"),
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(sameIdItems.map(({ thread, description }) => ({ thread, description }))).toEqual([
    {
      thread: { environmentId: vps, threadId: "same" },
      description: "Thread on Hetzner VPS",
    },
  ]);
});

describe("matchComposerEnvironmentItems", () => {
  const environments = [
    { environmentId: EnvironmentId.make("env-here"), label: "Laptop", machine: "laptop" },
    { environmentId: EnvironmentId.make("env-vps"), label: "Hetzner VPS", machine: "cloud" },
    { environmentId: EnvironmentId.make("env-mini"), label: "Mac mini", machine: "mac-mini" },
  ] as const;

  it("offers the other machines matching the query, never the composer's own", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "  vps ",
      }),
    ).toEqual([
      {
        id: "environment:env-vps",
        type: "environment",
        environmentId: "env-vps",
        machine: "cloud",
        label: "Hetzner VPS",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "lap",
      }),
    ).toEqual([]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
      }),
    ).toEqual([]);
  });

  it("offers machines the composer's environment links to that this client is not paired with", () => {
    expect(
      matchComposerEnvironmentItems({
        environments: [],
        linkedEnvironments: new Map([
          [EnvironmentId.make("env-here"), "Laptop"],
          [EnvironmentId.make("env-build"), "buildbox"],
        ]),
        environmentId: EnvironmentId.make("env-here"),
        query: "build",
      }),
    ).toEqual([
      {
        id: "environment:env-build",
        type: "environment",
        environmentId: "env-build",
        machine: "server",
        label: "buildbox",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map([[EnvironmentId.make("env-vps"), "Hetzner VPS"]]),
        environmentId: EnvironmentId.make("env-here"),
        query: "vps",
      }).map((item) => item.machine),
    ).toEqual(["cloud"]);
  });

  it("supports always, search-only, and off visibility modes for bare and searched queries", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
        mode: "always",
      }).map((item) => item.label),
    ).toEqual(["Hetzner VPS", "Mac mini"]);

    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "vps",
        mode: "off",
      }),
    ).toEqual([]);
  });
});

it("lists recent active threads on bare @ when mode is always, and hides all when off", () => {
  const shells = [
    shell("older", "Older thread", {
      updatedAt: "2026-10-20T00:00:00.000Z",
      latestUserMessageAt: "2026-10-20T00:00:00.000Z",
    }),
    shell("newest", "Newest thread", {
      updatedAt: "2026-10-22T12:00:00.000Z",
      latestUserMessageAt: "2026-10-22T12:00:00.000Z",
    }),
    shell("middle", "Middle thread", {
      updatedAt: "2026-10-21T00:00:00.000Z",
      latestUserMessageAt: "2026-10-21T00:00:00.000Z",
    }),
  ];
  const bare = matchComposerThreadItems({
    shells,
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
    mode: "always",
  });
  expect(bare.map((item) => item.thread.threadId)).toEqual(["newest", "middle", "older"]);

  const disabled = matchComposerThreadItems({
    shells,
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "newest",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
    mode: "off",
  });
  expect(disabled).toEqual([]);
});

it("prefers current-machine threads over linked machines and sorts matches newest first", () => {
  const home = EnvironmentId.make("env-home");
  const now = Date.parse("2026-10-23T12:00:00.000Z");

  const crossMachine = matchComposerThreadItems({
    shells: [
      shell("home-thread", "t4code | 开发新功能", {
        environmentId: home,
        updatedAt: "2026-10-23T11:00:00.000Z",
        latestUserMessageAt: "2026-10-23T11:00:00.000Z",
        opens: { openedAt: now - 60_000, score: 50, picks: [] },
      }),
      shell("work-thread", "T4 Code | 开发新功能", {
        environmentId,
        updatedAt: "2026-10-23T10:00:00.000Z",
        latestUserMessageAt: "2026-10-23T10:00:00.000Z",
        opens: { openedAt: now - 60_000, score: 2, picks: [] },
      }),
    ],
    environmentId,
    linkedEnvironments: new Map([[home, "Home"]]),
    excludeThreadId: null,
    query: "开发新",
    now,
  });
  expect(crossMachine.map((item) => item.thread)).toEqual([
    { environmentId, threadId: "work-thread" },
    { environmentId: home, threadId: "home-thread" },
  ]);

  const bareCrossMachine = matchComposerThreadItems({
    shells: [
      shell("home-newer", "Home newer", {
        environmentId: home,
        updatedAt: "2026-10-23T11:30:00.000Z",
        latestUserMessageAt: "2026-10-23T11:30:00.000Z",
      }),
      shell("work-older", "Work older", {
        environmentId,
        updatedAt: "2026-10-23T09:00:00.000Z",
        latestUserMessageAt: "2026-10-23T09:00:00.000Z",
      }),
      shell("work-newer", "Work newer", {
        environmentId,
        updatedAt: "2026-10-23T10:00:00.000Z",
        latestUserMessageAt: "2026-10-23T10:00:00.000Z",
      }),
    ],
    environmentId,
    linkedEnvironments: new Map([[home, "Home"]]),
    excludeThreadId: null,
    query: "",
    now,
    mode: "always",
  });
  expect(bareCrossMachine.map((item) => item.thread.threadId)).toEqual([
    "work-newer",
    "work-older",
    "home-newer",
  ]);

  const sameMachineRecency = matchComposerThreadItems({
    shells: [
      shell("older-frequent", "T4Code | 筛选移植上游高价值改进", {
        updatedAt: "2026-10-22T08:00:00.000Z",
        latestUserMessageAt: "2026-10-22T08:00:00.000Z",
        opens: { openedAt: now - 30_000, score: 40, picks: [] },
      }),
      shell("newer-active", "T3 Code | 上游贡献小助手", {
        updatedAt: "2026-10-23T11:50:00.000Z",
        latestUserMessageAt: "2026-10-23T11:50:00.000Z",
        opens: { openedAt: now - 30_000, score: 1, picks: [] },
      }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "上游",
    now,
  });
  expect(sameMachineRecency.map((item) => item.thread.threadId)).toEqual([
    "newer-active",
    "older-frequent",
  ]);
});
