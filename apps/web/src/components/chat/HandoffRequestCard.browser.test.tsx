import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts";
import type { HandoffRequestItem } from "@t3tools/client-runtime/handoff-request";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { HandoffRequestCard } from "./HandoffRequestCard";

const defaultOptions = () => [
  { environmentId: "work", label: "Work", reason: null },
  {
    environmentId: "home",
    label: "Old hostname",
    reason: null,
    projectSelectionRequired: true,
    projectChoices: [
      { id: "one", title: "First checkout", workspaceRoot: "/one" },
      { id: "two", title: "Second checkout", workspaceRoot: "/two" },
    ],
  },
];

const state = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue({ _tag: "Success" }),
  cancel: vi.fn().mockResolvedValue({ _tag: "Success" }),
  refresh: vi.fn(),
  options: [] as Array<Record<string, unknown>>,
  sourceProject: null as Record<string, unknown> | null,
  projects: [] as Array<Record<string, unknown>>,
  threadShell: null as Record<string, unknown> | null,
}));

vi.mock("~/state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: Atom.make(
      new Map([["home", { settings: { environmentLabel: "Home Mac" } }]]),
    ),
  };
});
vi.mock("~/state/threadHandoff", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    canMoveThreadsAtom: () => Atom.make(true),
    threadHandoffEnvironment: { start: state.start, cancel: state.cancel, options: () => null },
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("~/state/peerLinks", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    useLinkableMachines: () => [],
    peerLinkEnvironment: { link: { permissionAtom: () => Atom.make(false) } },
  };
});
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { options: state.options },
    error: null,
    refresh: state.refresh,
  }),
}));
vi.mock("~/state/session", () => ({ useEnvironmentsWithScope: () => new Set() }));
vi.mock("~/state/entities", () => ({
  useProject: () => state.sourceProject,
  useProjects: () => state.projects,
  useThreadShell: () => state.threadShell,
}));
vi.mock("~/hooks/useAddProjectTargets", () => ({ useAddProjectTargets: () => [] }));
vi.mock("~/hooks/useLogicalProjectEnvironments", () => ({
  useLogicalProjectEnvironments: () => [],
}));
vi.mock("../AddProjectToMachineDialog", () => ({ openAddProjectToMachine: vi.fn() }));
vi.mock("./WorkLog", () => ({ WorkLogRow: () => null }));

const source = EnvironmentId.make("laptop");
const item = {
  id: TurnItemId.make("request-1"),
  threadId: ThreadId.make("thread-1"),
  type: "handoff_request",
  handoffStatus: "pending",
  environmentId: EnvironmentId.make("work"),
} as HandoffRequestItem;

function withCardState(overrides?: {
  options?: Array<Record<string, unknown>>;
  sourceProject?: Record<string, unknown> | null;
  projects?: Array<Record<string, unknown>>;
  threadShell?: Record<string, unknown> | null;
}): Disposable {
  state.start.mockClear();
  state.cancel.mockClear();
  state.refresh.mockClear();
  state.options = overrides?.options ?? defaultOptions();
  state.sourceProject = overrides?.sourceProject ?? null;
  state.projects = overrides?.projects ?? [];
  state.threadShell = overrides?.threadShell ?? null;
  return {
    [Symbol.dispose]: () => {
      state.start.mockClear();
      state.cancel.mockClear();
      state.refresh.mockClear();
      state.options = defaultOptions();
      state.sourceProject = null;
      state.projects = [];
      state.threadShell = null;
    },
  };
}

it("lets the user change the suggested machine and moves only on confirmation", async () => {
  using _state = withCardState();
  await using screen = await render(
    <HandoffRequestCard environmentId={source} item={item} visibility="local" />,
  );
  await screen.getByRole("combobox", { name: "Machine to continue on" }).click();
  await page.getByRole("option", { name: "Home Mac" }).click();
  expect(state.start).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("button", { name: "Move", exact: true })).toBeDisabled();
  await screen.getByRole("combobox", { name: "Choose a project" }).click();
  await page.getByRole("option", { name: "Second checkout · /two" }).click();
  await screen.getByRole("button", { name: "Move", exact: true }).click();
  expect(state.start).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: {
      environmentId: "home",
      projectId: "two",
      threadId: item.threadId,
      turnItemId: item.id,
    },
  });
});

it("declines a pending proposal without starting a move", async () => {
  using _state = withCardState();
  await using screen = await render(
    <HandoffRequestCard environmentId={source} item={item} visibility="local" />,
  );
  await screen.getByRole("button", { name: "Not now" }).click();
  expect(state.cancel).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: { threadId: item.threadId, turnItemId: item.id },
  });
  expect(state.start).not.toHaveBeenCalled();
});

it("requires an explicit pick when an older server omits projectChoices", async () => {
  using _state = withCardState({
    options: [
      {
        environmentId: "home",
        label: "Old hostname",
        reason: "Choose the destination project for this thread.",
        projectSelectionRequired: true,
      },
    ],
    threadShell: { projectId: "source-project" },
    sourceProject: {
      id: "source-project",
      environmentId: source,
      repositoryIdentity: { canonicalKey: "github.com/acme/repo" },
    },
    projects: [
      {
        id: "checkout-a",
        environmentId: "home",
        title: "Checkout A",
        workspaceRoot: "/a",
        repositoryIdentity: { canonicalKey: "github.com/acme/repo" },
      },
    ],
  });
  await using screen = await render(
    <HandoffRequestCard
      environmentId={source}
      item={{ ...item, environmentId: EnvironmentId.make("home") }}
      visibility="local"
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Move", exact: true })).toBeDisabled();
  await screen.getByRole("combobox", { name: "Choose a project" }).click();
  await page.getByRole("option", { name: "Checkout A · /a" }).click();
  await screen.getByRole("button", { name: "Move", exact: true }).click();
  expect(state.start).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: {
      environmentId: "home",
      projectId: "checkout-a",
      threadId: item.threadId,
      turnItemId: item.id,
    },
  });
});

it("shows the picker and lets the user reselect when a suggested project is stale", async () => {
  using _state = withCardState();
  await using screen = await render(
    <HandoffRequestCard
      environmentId={source}
      item={{
        ...item,
        environmentId: EnvironmentId.make("home"),
        projectId: ProjectId.make("deleted-project"),
      }}
      visibility="local"
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Move", exact: true })).toBeDisabled();
  await screen.getByRole("combobox", { name: "Choose a project" }).click();
  await page.getByRole("option", { name: "First checkout · /one" }).click();
  await screen.getByRole("button", { name: "Move", exact: true }).click();
  expect(state.start).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: {
      environmentId: "home",
      projectId: "one",
      threadId: item.threadId,
      turnItemId: item.id,
    },
  });
});
