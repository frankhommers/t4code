import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import type { HandoffRequestItem } from "@t3tools/client-runtime/handoff-request";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { HandoffRequestCard } from "./HandoffRequestCard";

const commands = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue({ _tag: "Success" }),
  cancel: vi.fn().mockResolvedValue({ _tag: "Success" }),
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
    threadHandoffEnvironment: { ...commands, options: () => null },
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
    data: {
      options: [
        { environmentId: "work", label: "Work", reason: null },
        { environmentId: "home", label: "Old hostname", reason: null },
      ],
    },
    error: null,
  }),
}));
vi.mock("~/state/session", () => ({ useEnvironmentsWithScope: () => new Set() }));
vi.mock("./useHandoffProject", () => ({ useHandoffProject: () => ({ picker: null }) }));
vi.mock("./WorkLog", () => ({ WorkLogRow: () => null }));

const source = EnvironmentId.make("laptop");
const item = {
  id: TurnItemId.make("request-1"),
  threadId: ThreadId.make("thread-1"),
  type: "handoff_request",
  handoffStatus: "pending",
  environmentId: EnvironmentId.make("work"),
} as HandoffRequestItem;

it("lets the user change the suggested machine and moves only on confirmation", async () => {
  await using screen = await render(
    <HandoffRequestCard environmentId={source} item={item} visibility="local" />,
  );
  await screen.getByRole("combobox", { name: "Machine to continue on" }).click();
  await page.getByRole("option", { name: "Home Mac" }).click();
  expect(commands.start).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Move", exact: true }).click();
  expect(commands.start).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: { environmentId: "home", threadId: item.threadId, turnItemId: item.id },
  });
});

it("declines a pending proposal without starting a move", async () => {
  commands.start.mockClear();
  await using screen = await render(
    <HandoffRequestCard environmentId={source} item={item} visibility="local" />,
  );
  await screen.getByRole("button", { name: "Not now" }).click();
  expect(commands.cancel).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: { threadId: item.threadId, turnItemId: item.id },
  });
  expect(commands.start).not.toHaveBeenCalled();
});
