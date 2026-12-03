import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

const USAGE_SNAPSHOT_STORAGE_KEY = "t4code:usage-summary-snapshots:v1";
const USAGE_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const USAGE_SNAPSHOT_MAX_ENTRIES = 32;

interface StoredUsageSnapshotEntry {
  readonly savedAtMs: number;
  readonly summary: UsageSummary;
}

interface StoredUsageSnapshotEnvelope {
  readonly version: number;
  readonly entries: Readonly<Record<string, StoredUsageSnapshotEntry>>;
}

const memorySnapshots = new Map<string, StoredUsageSnapshotEntry>();
let storageHydrated = false;

function resolveLocalStorage(): Storage | null {
  try {
    const candidate = (globalThis as { readonly localStorage?: Storage }).localStorage;
    if (
      candidate !== undefined &&
      typeof candidate.getItem === "function" &&
      typeof candidate.setItem === "function"
    ) {
      return candidate;
    }
  } catch {
    // Restricted storage environments fall back to in-memory snapshots.
  }
  return null;
}

function usageSnapshotKey(environmentId: EnvironmentId, input: UsageSummaryInput): string {
  return JSON.stringify([
    environmentId,
    input.sinceDay,
    input.untilDay,
    input.timeZone,
    input.resolution ?? "day",
    input.sinceTime ?? null,
    input.untilTime ?? null,
    input.modelFilter ?? null,
  ]);
}

function isStoredSummaryCompatible(value: unknown): value is UsageSummary {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<UsageSummary>;
  return (
    candidate.contractVersion === USAGE_CONTRACT_VERSION &&
    typeof candidate.readAt === "string" &&
    typeof candidate.sinceDay === "string" &&
    typeof candidate.untilDay === "string" &&
    typeof candidate.timeZone === "string" &&
    Array.isArray(candidate.buckets) &&
    Array.isArray(candidate.sources)
  );
}

function hydrateUsageSnapshotsFromStorage(nowMs: number): void {
  if (storageHydrated) return;
  storageHydrated = true;
  const storage = resolveLocalStorage();
  if (storage === null) return;
  try {
    const raw = storage.getItem(USAGE_SNAPSHOT_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<StoredUsageSnapshotEnvelope>;
    if (
      parsed.version !== USAGE_CONTRACT_VERSION ||
      typeof parsed.entries !== "object" ||
      parsed.entries === null
    ) {
      return;
    }
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        typeof entry.savedAtMs !== "number" ||
        !Number.isFinite(entry.savedAtMs) ||
        nowMs - entry.savedAtMs > USAGE_SNAPSHOT_MAX_AGE_MS ||
        !isStoredSummaryCompatible(entry.summary)
      ) {
        continue;
      }
      memorySnapshots.set(key, { savedAtMs: entry.savedAtMs, summary: entry.summary });
    }
  } catch {
    // Ignore corrupt or inaccessible localStorage payloads.
  }
}

function persistUsageSnapshotsToStorage(): void {
  const storage = resolveLocalStorage();
  if (storage === null) return;
  try {
    const payload: StoredUsageSnapshotEnvelope = {
      version: USAGE_CONTRACT_VERSION,
      entries: Object.fromEntries(memorySnapshots),
    };
    storage.setItem(USAGE_SNAPSHOT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore QuotaExceededError or private-mode restrictions.
  }
}

export function readCachedUsageSummary(
  environmentId: EnvironmentId,
  input: UsageSummaryInput,
  // @effect-diagnostics-next-line globalDate:off
  nowMs = Date.now(),
): UsageSummary | null {
  hydrateUsageSnapshotsFromStorage(nowMs);
  const key = usageSnapshotKey(environmentId, input);
  const entry = memorySnapshots.get(key);
  if (entry === undefined) return null;
  if (
    nowMs - entry.savedAtMs > USAGE_SNAPSHOT_MAX_AGE_MS ||
    entry.summary.contractVersion !== USAGE_CONTRACT_VERSION
  ) {
    memorySnapshots.delete(key);
    return null;
  }
  return entry.summary;
}

export function writeCachedUsageSummary(
  environmentId: EnvironmentId,
  input: UsageSummaryInput,
  summary: UsageSummary,
  // @effect-diagnostics-next-line globalDate:off
  nowMs = Date.now(),
): void {
  if (summary.contractVersion !== USAGE_CONTRACT_VERSION) return;
  if (summary.sources.some((source) => source.refreshing === true)) return;
  hydrateUsageSnapshotsFromStorage(nowMs);
  const key = usageSnapshotKey(environmentId, input);
  const existing = memorySnapshots.get(key);
  if (existing !== undefined && existing.summary.readAt === summary.readAt) return;
  // Refresh LRU insertion order.
  memorySnapshots.delete(key);
  memorySnapshots.set(key, { savedAtMs: nowMs, summary });
  while (memorySnapshots.size > USAGE_SNAPSHOT_MAX_ENTRIES) {
    const oldestKey = memorySnapshots.keys().next().value;
    if (oldestKey === undefined) break;
    memorySnapshots.delete(oldestKey);
  }
  persistUsageSnapshotsToStorage();
}

export function clearCachedUsageSnapshots(): void {
  memorySnapshots.clear();
  storageHydrated = false;
  const storage = resolveLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(USAGE_SNAPSHOT_STORAGE_KEY);
    } catch {
      // Ignore storage removal errors.
    }
  }
}

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<
  EnvironmentId,
  { readonly promise: Promise<unknown>; readonly automatic: boolean }
>();

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined) {
    if (automatic) return undefined;
    // A manual click carries extra opt-in probes (such as manual CLI quota checks); do not let an
    // earlier automatic page-mount refresh swallow it. Queue the manual refresh right behind it.
    if (!pending.automatic) return (await pending.promise) as A;
    await pending.promise.catch(() => undefined);
    return refreshUsageLimits(environmentId, refresh, false);
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // @effect-diagnostics-next-line globalDate:off
  if (automatic && Date.now() < refreshAfter) return;
  const entry: { promise: Promise<A>; automatic: boolean } = {
    promise: undefined as unknown as Promise<A>,
    automatic,
  };
  const current = Promise.resolve()
    .then(refresh)
    .finally(() => {
      if (limitsRefreshes.get(environmentId) === entry) {
        limitsRefreshes.delete(environmentId);
      }
      // @effect-diagnostics-next-line globalDate:off
      limitsRefreshAfter.set(environmentId, Date.now() + 60_000);
    });
  entry.promise = current;
  limitsRefreshes.set(environmentId, entry);
  return await current;
}

export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationAtom">;
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map(async (environmentId) => {
      const query = server.usageSummary({
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      });
      const presentation = presentations.presentationAtom(environmentId);
      const controller = new AbortController();
      const abortWhenDisconnected = () => {
        if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
      };
      const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
      abortWhenDisconnected();
      try {
        const ratesResult = await runAtomCommand(
          registry,
          server.refreshUsageRates,
          { environmentId, input: {} },
          { reportFailure: false },
        );
        const sessionUnavailable =
          ratesResult._tag === "Failure" &&
          isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
        registry.refresh(query);
        if (sessionUnavailable || controller.signal.aborted) return;
        await executeAtomQuery(registry, query, {
          reportFailure: false,
          signal: controller.signal,
        });
      } finally {
        unsubscribe();
      }
    }),
  );
}
