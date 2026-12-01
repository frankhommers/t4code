import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "@t3tools/client-runtime/rpc";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

interface LimitsFailureSnapshot {
  readonly providers: ServerConfig["providers"] | undefined;
  readonly usageLimitSources: ServerConfig["usageLimitSources"] | undefined;
}

function isTransientAutomaticRefreshFailure(result: {
  readonly cause: Cause.Cause<unknown>;
}): boolean {
  if (Cause.hasInterruptsOnly(result.cause)) return true;
  const error = squashAtomCommandFailure(result);
  return isEnvironmentRpcUnavailable(error) || isRpcClientError(error);
}

function currentLimitsSnapshot(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): LimitsFailureSnapshot {
  const configAtom = serverEnvironment.configValueAtom;
  const config = configAtom === undefined ? null : registry.get(configAtom(environmentId));
  return {
    providers: config?.providers,
    usageLimitSources: config?.usageLimitSources,
  };
}

/**
 * Snapshot of provider/source refs when the last finished limits refresh failed.
 * Not kept alive: the limits view mounts it, and leaving the view forgets old failures.
 */
const limitsRefreshFailureStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<LimitsFailureSnapshot | null>(null).pipe(
    Atom.withLabel(`mobile:limits-refresh-failure-state:${environmentId}`),
  ),
);

/**
 * Whether the last finished limits refresh for an environment failed and no newer
 * provider or usage-limit-source snapshot has arrived since.
 */
const limitsRefreshFailedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const failedAt = get(limitsRefreshFailureStateAtom(environmentId));
    if (failedAt === null) return false;
    const configAtom = serverEnvironment.configValueAtom;
    if (configAtom === undefined) return true;
    const current = get(configAtom(environmentId));
    return (
      current?.providers === failedAt.providers &&
      current?.usageLimitSources === failedAt.usageLimitSources
    );
  }).pipe(Atom.withLabel(`mobile:limits-refresh-failed:${environmentId}`)),
);

export async function refreshEnvironmentLimits(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  options: { readonly automatic?: boolean } = {},
): Promise<void> {
  // One refresh runs per environment at a time, so results land in the order
  // they were started and the newest outcome always wins.
  const result = await refreshUsageLimits(
    environmentId,
    () =>
      runAtomCommand(
        registry,
        serverEnvironment.refreshProviders,
        {
          environmentId,
          input: options.automatic
            ? { limitsOnly: true }
            : { limitsOnly: true, refreshUsageLimits: true },
        },
        { reportFailure: false },
      ),
    options.automatic,
  );
  if (result === undefined) return;
  if (result._tag === "Failure") {
    if (options.automatic === true && isTransientAutomaticRefreshFailure(result)) {
      return;
    }
    registry.set(
      limitsRefreshFailureStateAtom(environmentId),
      currentLimitsSnapshot(registry, environmentId),
    );
    return;
  }
  registry.set(limitsRefreshFailureStateAtom(environmentId), null);
}

// Mounting starts an automatic refresh once session permissions are ready, which
// refreshUsageLimits throttles to one per minute per environment.
const limitsAutoRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const permissionAtom = serverEnvironment.refreshProviders.permissionAtom;
    if (permissionAtom !== undefined && !get(permissionAtom(environmentId))) {
      return;
    }
    void refreshEnvironmentLimits(get.registry, environmentId, { automatic: true });
  }).pipe(Atom.withLabel(`mobile:limits-auto-refresh:${environmentId}`)),
);

export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  return [...environmentIds].sort().join(",");
}

function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : key.split(",").map((id) => EnvironmentId.make(id));
}

/** Keyed by a sorted, comma-joined id list so equal selections share one atom. */
export const limitsAutoRefreshSetAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    for (const environmentId of splitEnvironmentIds(environmentIds)) {
      get(limitsAutoRefreshAtom(environmentId));
    }
  }),
);

export const limitsRefreshFailuresAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    splitEnvironmentIds(environmentIds).filter((environmentId) =>
      get(limitsRefreshFailedAtom(environmentId)),
    ),
  ),
);
