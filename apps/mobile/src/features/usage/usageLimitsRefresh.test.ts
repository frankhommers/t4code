import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

type RefreshResult = AsyncResult.AsyncResult<void, string | EnvironmentRpcUnavailableError>;

const state = vi.hoisted(() => ({
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
  permissionAtoms: new Map<string, Atom.Writable<boolean, boolean>>(),
  configAtoms: new Map<string, Atom.Writable<ServerConfig | null, ServerConfig | null>>(),
}));

function permissionAtomFor(environmentId: string): Atom.Writable<boolean, boolean> {
  let atom = state.permissionAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make(true);
    state.permissionAtoms.set(environmentId, atom);
  }
  return atom;
}

function configAtomFor(
  environmentId: string,
): Atom.Writable<ServerConfig | null, ServerConfig | null> {
  let atom = state.configAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make<ServerConfig | null>(null);
    state.configAtoms.set(environmentId, atom);
  }
  return atom;
}

vi.mock("../../state/server", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      configValueAtom: (environmentId: string) => configAtomFor(environmentId),
      refreshProviders: {
        label: "refresh providers",
        permissionAtom: (environmentId: string) => permissionAtomFor(environmentId),
        run: (
          _registry: unknown,
          input: {
            readonly environmentId: string;
            readonly input?: {
              readonly limitsOnly?: boolean;
              readonly refreshUsageLimits?: boolean;
            };
          },
        ) => {
          expect(input.input?.limitsOnly).toBe(true);
          return Effect.promise(() => state.refresh(input.environmentId)).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.void,
            ),
          );
        },
      },
    },
  };
});

import {
  environmentIdsKey,
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
} from "./usageLimitsRefresh";

const success: RefreshResult = AsyncResult.success(undefined);
const failure: RefreshResult = AsyncResult.failure(Cause.fail("offline"));

function setup(refresh: (environmentId: string) => Promise<RefreshResult>) {
  state.refresh = refresh;
  const registry = AtomRegistry.make();
  return {
    registry,
    failures: (ids: readonly EnvironmentId[]) => {
      const atom = limitsRefreshFailuresAtom(environmentIdsKey(ids));
      registry.mount(atom);
      return registry.get(atom);
    },
  };
}

it("keeps a newer environment failure when an older refresh finishes", async () => {
  const a = EnvironmentId.make("mobile-limits-a");
  const b = EnvironmentId.make("mobile-limits-b");
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId) =>
    environmentId === a ? pending.promise : Promise.resolve(failure),
  );
  failures([a, b]);
  const first = refreshEnvironmentLimits(registry, a);
  await refreshEnvironmentLimits(registry, b, { automatic: true });
  expect(failures([a, b])).toEqual([b]);
  pending.resolve(success);
  await first;
  expect(failures([a, b])).toEqual([b]);
});

it("does not let an older refresh clear a newer failure for the same environment", async () => {
  const a = EnvironmentId.make("mobile-limits-race-a");
  const b = EnvironmentId.make("mobile-limits-race-b");
  const aFirst = Promise.withResolvers<RefreshResult>();
  const bFirst = Promise.withResolvers<RefreshResult>();
  let aCalls = 0;
  const { registry, failures } = setup((environmentId) =>
    environmentId === b
      ? bFirst.promise
      : ++aCalls === 1
        ? aFirst.promise
        : Promise.resolve(failure),
  );
  failures([a, b]);
  const older = Promise.all([
    refreshEnvironmentLimits(registry, a, { automatic: true }),
    refreshEnvironmentLimits(registry, b, { automatic: true }),
  ]);
  aFirst.resolve(success);
  await refreshUsageLimits(a, () => aFirst.promise);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  bFirst.resolve(success);
  await older;
  expect(failures([a, b])).toEqual([a]);
});

it("skips an automatic refresh inside the throttle window without touching the outcome", async () => {
  const a = EnvironmentId.make("mobile-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([]);
});

it("waits for session permission before firing automatic limits refresh", async () => {
  const a = EnvironmentId.make("mobile-limits-wait-permission");
  const called = Promise.withResolvers<void>();
  const spy = vi.fn(() => {
    called.resolve();
    return Promise.resolve(success);
  });
  const { registry } = setup(spy);
  registry.set(permissionAtomFor(a), false);

  const autoAtom = limitsAutoRefreshSetAtom(environmentIdsKey([a]));
  registry.mount(autoAtom);
  expect(spy).not.toHaveBeenCalled();

  registry.set(permissionAtomFor(a), true);
  await called.promise;
  expect(spy).toHaveBeenCalledTimes(1);
});

it("ignores transient transport drops on automatic refresh but surfaces them on manual refresh", async () => {
  const a = EnvironmentId.make("mobile-limits-transient-drop");
  const transportFailure: RefreshResult = AsyncResult.failure(
    Cause.fail(
      new EnvironmentRpcUnavailableError({
        environmentId: a,
        message: "US4 is not connected.",
      }),
    ),
  );
  const { registry, failures } = setup(() => Promise.resolve(transportFailure));
  failures([a]);

  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([]);

  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
});

it("clears a refresh failure as soon as newer provider limits arrive over the config stream", async () => {
  const a = EnvironmentId.make("mobile-limits-config-recovers");
  const initialConfig = {
    providers: [],
    usageLimitSources: [],
  } as unknown as ServerConfig;
  const updatedConfig = {
    providers: [{ instanceId: "codex:default" }],
    usageLimitSources: initialConfig.usageLimitSources,
  } as unknown as ServerConfig;
  const { registry, failures } = setup(() => Promise.resolve(failure));
  registry.set(configAtomFor(a), initialConfig);
  failures([a]);

  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);

  registry.set(configAtomFor(a), updatedConfig);
  expect(failures([a])).toEqual([]);
});
