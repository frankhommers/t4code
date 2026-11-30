import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { HandoffRequestCard } from "./HandoffRequestCard";

const state = vi.hoisted(() => ({
  configs: new Map([["home", { settings: { environmentLabel: "Home Mac" } }]]),
  outbox: new Set<string>(),
  start: vi.fn().mockResolvedValue({ _tag: "Success" }),
  cancel: vi.fn().mockResolvedValue({ _tag: "Success" }),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: (value: unknown) => value }));
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: state.configs }));
vi.mock("../../state/threadHandoff", () => ({
  useCanMoveThreads: () => true,
  threadHandoffEnvironment: { start: state.start, cancel: state.cancel, options: () => null },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/peerLinks", () => ({
  useLinkableMachines: () => [],
  peerLinkEnvironment: { link: { permissionAtom: () => false } },
}));
vi.mock("../../state/peerPairingCode", () => ({ mintPairingCodeOn: vi.fn() }));
vi.mock("../../state/query", () => ({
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
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-thread-outbox", () => ({ useQueuedThreadKeys: () => state.outbox }));
vi.mock("./useHandoffProject", () => ({ useHandoffProject: () => ({ picker: null }) }));
vi.mock("./LinkRequestCard", () => ({ LINK_ACCESS_CHOICES: [] }));

const source = EnvironmentId.make("laptop");
const proposal = {
  visibility: "local",
  item: {
    id: "request-1",
    threadId: "thread-1",
    type: "handoff_request",
    handoffStatus: "pending",
    environmentId: "work",
  },
} as OrchestrationV2ProjectedTurnItem;

it("moves only after the user chooses and confirms, and allows declining with an unsent message", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  using _cleanup = {
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      state.outbox.clear();
    },
  };
  const render = (key: string) =>
    act(() =>
      root.render(
        <HandoffRequestCard
          key={key}
          environmentId={source}
          projectedItem={proposal}
          iconColor="black"
        />,
      ),
    );
  const button = (name: string) => {
    const result = Array.from(container.querySelectorAll("button")).find(
      (el) => el.textContent === name,
    );
    expect(result).toBeDefined();
    return result!;
  };
  render("idle");
  act(() => button("Home Mac").click());
  expect(state.start).not.toHaveBeenCalled();
  await act(async () => button("Move").click());
  expect(state.start).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: { environmentId: "home", threadId: "thread-1", turnItemId: "request-1" },
  });
  state.outbox.add("laptop:thread-1");
  render("queued");
  expect(button("Move").disabled).toBe(true);
  await act(async () => button("Not now").click());
  expect(state.cancel).toHaveBeenCalledExactlyOnceWith({
    environmentId: source,
    input: { threadId: "thread-1", turnItemId: "request-1" },
  });
});
