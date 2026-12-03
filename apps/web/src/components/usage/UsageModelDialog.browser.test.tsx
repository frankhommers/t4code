import { RegistryContext } from "@effect/atom-react";
import { clearCachedUsageSnapshots } from "@t3tools/client-runtime/state/usage";
import {
  AuthDiagnosticsReadScope,
  USAGE_CONTRACT_VERSION,
  UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { Cause, Schema } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useUsage } from "../../state/usage";
import { UsageModelDialog } from "./UsageModelDialog";

const summaries = vi.hoisted(() => new Map<string, unknown>());
const sessionAtoms = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("../../state/presentation", async () => ({
  environmentPresentations: {
    presentationsAtom: (await import("effect/reactivity")).Atom.make(
      new Map([
        ["local", { connection: { phase: "connected" }, entry: { target: { label: "Local" } } }],
      ]),
    ),
  },
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  environmentSession: {
    sessionStateAtom: () => sessionAtoms.current,
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    usageSummary: ({ input }: { readonly input: UsageSummaryInput }) =>
      summaries.get(input.sinceDay),
    usageModelFilterAtom: () => Atom.make(undefined),
    configValueAtom: () => Atom.make(null),
  },
}));

const window = (sinceDay: string) =>
  ({ sinceDay, untilDay: "2026-11-30", timeZone: "UTC" }) as UsageSummaryInput;

const decodeSummary = Schema.decodeSync(UsageSummary);
const summary = (sinceDay: string, costUsd: number) =>
  decodeSummary({
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-11-30T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay,
    untilDay: "2026-11-30",
    buckets: [
      {
        day: "2026-11-25",
        provider: "claude",
        model: "claude-fable-5",
        totals: {
          uncachedInputTokens: 1000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        costUsd,
        cacheSavingsUsd: 0,
        costSource: "modelPriced",
        records: 1,
        unpricedRecords: 0,
        sessions: 1,
      },
    ],
    sources: [
      {
        fingerprint: {
          hostId: "host",
          provider: "claude",
          resolvedHomePath: "/home",
          volumeId: "",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      },
    ],
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 0,
  });

function summaryAtom() {
  return Atom.make<AsyncResult.AsyncResult<UsageSummary, Error>>(AsyncResult.initial(true)).pipe(
    Atom.keepAlive,
  );
}

function setup() {
  clearCachedUsageSnapshots();
  summaries.clear();
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: [AuthDiagnosticsReadScope] as string[] }),
  ).pipe(Atom.keepAlive);
  sessionAtoms.current = session;
  const month = summaryAtom();
  const week = summaryAtom();
  summaries.set("2026-11-01", month);
  summaries.set("2026-11-24", week);
  return { registry: AtomRegistry.make(), session, month, week };
}

function ModelDialogOnUsage({ input }: { readonly input: UsageSummaryInput }) {
  const { shown } = useUsage(input);
  const model = shown?.merged.models[0];
  if (shown === null || model === undefined) return null;
  return (
    <UsageModelDialog
      model={model}
      environments={shown.environments}
      metric="cost"
      chartWindow={{
        days: ["2026-11-25"],
        hours: [],
        resolution: "day",
        timeZone: "UTC",
        referenceTime: undefined,
        hour12: false,
      }}
      onSetPrice={() => {}}
      onClose={() => {}}
    />
  );
}

describe("UsageModelDialog", () => {
  it("exposes each stat as its own label and value to screen readers", async () => {
    await using _screen = await render(
      <UsageModelDialog
        model={{
          model: "claude-sonnet-4-5",
          provider: "claude",
          costUsd: 2,
          totalTokens: 1_000_000,
          tokens: {
            uncachedInputTokens: 100_000,
            cachedInputTokens: 900_000,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          records: 1,
          unpricedRecords: 0,
          unpricedTokens: 0,
          costShare: 1,
          tokenShare: 1,
        }}
        environments={[]}
        metric="cost"
        chartWindow={{
          days: [],
          hours: [],
          resolution: "day",
          timeZone: "UTC",
          referenceTime: undefined,
          hour12: false,
        }}
        onSetPrice={() => {}}
        onClose={() => {}}
      />,
    );

    const dialog = page.getByRole("dialog");
    for (const [label, value] of [
      ["Cost", "$2.00"],
      ["Tokens", "1M"],
      ["Per 1M tokens", "$2.00"],
      ["Cache hit", "90.0%"],
    ] as const) {
      await expect
        .element(dialog.getByRole("term").getByText(label, { exact: true }))
        .toBeVisible();
      await expect
        .element(dialog.getByRole("definition").getByText(value, { exact: true }).first())
        .toBeVisible();
    }
  });

  it("keeps the trend on the retained window until the next window answers", async () => {
    const { registry, month, week } = setup();
    registry.set(month, AsyncResult.success(summary("2026-11-01", 10)));
    const ui = (input: UsageSummaryInput) => (
      <RegistryContext.Provider value={registry}>
        <ModelDialogOnUsage input={input} />
      </RegistryContext.Provider>
    );
    // The dialog reads usage state only; no route is involved.
    await using screen = await render(ui(window("2026-11-01")), { router: false });
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("cell", { name: "$10.00" })).toBeVisible();

    await screen.rerender(ui(window("2026-11-24")));
    await expect.element(dialog.getByRole("cell", { name: "$10.00" })).toBeVisible();

    registry.set(week, AsyncResult.success(summary("2026-11-24", 3)));
    await expect.element(dialog.getByRole("cell", { name: "$3.00" })).toBeVisible();
  });

  it("drops the retained window once the next window fails", async () => {
    const { registry, month, week } = setup();
    registry.set(month, AsyncResult.success(summary("2026-11-01", 10)));
    const ui = (input: UsageSummaryInput) => (
      <RegistryContext.Provider value={registry}>
        <ModelDialogOnUsage input={input} />
      </RegistryContext.Provider>
    );
    await using screen = await render(ui(window("2026-11-01")), { router: false });
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("cell", { name: "$10.00" })).toBeVisible();

    await screen.rerender(ui(window("2026-11-24")));
    await expect.element(dialog.getByRole("cell", { name: "$10.00" })).toBeVisible();

    registry.set(week, AsyncResult.failure(Cause.fail(new Error("scan failed"))));
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("clears the retained usage snapshot immediately when diagnostics access is revoked", async () => {
    const { registry, session, month } = setup();
    registry.set(month, AsyncResult.success(summary("2026-11-01", 13)));
    const ui = (input: UsageSummaryInput) => (
      <RegistryContext.Provider value={registry}>
        <ModelDialogOnUsage input={input} />
      </RegistryContext.Provider>
    );
    await using _screen = await render(ui(window("2026-11-01")), { router: false });
    await expect
      .element(page.getByRole("dialog").getByRole("cell", { name: "$13.00" }))
      .toBeVisible();

    registry.set(session, AsyncResult.success({ authenticated: true, scopes: [] }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("hydrates the persisted SWR snapshot immediately on remount while live RPC is pending, then updates live", async () => {
    const first = setup();
    first.registry.set(first.month, AsyncResult.success(summary("2026-11-01", 10)));
    const firstUi = (
      <RegistryContext.Provider value={first.registry}>
        <ModelDialogOnUsage input={window("2026-11-01")} />
      </RegistryContext.Provider>
    );
    await using firstScreen = await render(firstUi, { router: false });
    await expect
      .element(page.getByRole("dialog").getByRole("cell", { name: "$10.00" }))
      .toBeVisible();
    await firstScreen.unmount();

    // Simulate a fresh mount (new AtomRegistry, pending query): SWR snapshot paints immediately.
    summaries.clear();
    const pendingMonth = summaryAtom();
    summaries.set("2026-11-01", pendingMonth);
    const freshRegistry = AtomRegistry.make();
    const freshUi = (
      <RegistryContext.Provider value={freshRegistry}>
        <ModelDialogOnUsage input={window("2026-11-01")} />
      </RegistryContext.Provider>
    );
    await using _secondScreen = await render(freshUi, { router: false });
    await expect
      .element(page.getByRole("dialog").getByRole("cell", { name: "$10.00" }))
      .toBeVisible();

    // Live RPC resolves with updated numbers -> replaces the cached snapshot.
    freshRegistry.set(pendingMonth, AsyncResult.success(summary("2026-11-01", 18)));
    await expect
      .element(page.getByRole("dialog").getByRole("cell", { name: "$18.00" }))
      .toBeVisible();
  });
});
