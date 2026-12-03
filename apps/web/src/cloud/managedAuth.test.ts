import {
  managedRelayAccountStateAtom,
  managedRelaySessionAtom,
  setManagedRelayAccountState,
} from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  activateManagedRelayAuthentication,
  deactivateManagedRelayAuthentication,
  managedRelayAccountService,
} from "./managedAuth";

const { runAtomCommandMock, runPromiseExitMock } = vi.hoisted(() => ({
  runAtomCommandMock: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  runPromiseExitMock: vi.fn(async () => Exit.void),
}));

vi.mock("@clerk/react", () => ({
  useClerk: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  return {
    ...actual,
    runAtomCommand: runAtomCommandMock,
  };
});

vi.mock("../lib/runtime", () => ({
  runtime: {
    runPromiseExit: runPromiseExitMock,
  },
}));

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: { _tag: "removeRelayEnvironments" },
  },
}));

type ClerkListener = (resources: {
  readonly client?: { readonly id?: string };
  readonly user: { readonly id: string } | null;
}) => void;

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: { getToken: vi.fn(async () => "clerk-token") },
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signOut: async () => {
      emit(null);
    },
  } as unknown as Parameters<typeof managedRelayAccountService.attach>[0];
  const emit = (userId: string | null) => {
    for (const listener of listeners) {
      listener({
        client: { id: "client_1" },
        user: userId === null ? null : { id: userId },
      });
    }
  };
  return { clerk, emit };
}

afterEach(() => {
  deactivateManagedRelayAuthentication();
  setManagedRelayAccountState(appAtomRegistry, "unknown");
  vi.clearAllMocks();
});

describe("managed relay authentication", () => {
  it("clears all token access synchronously before account cleanup can fail", async () => {
    activateManagedRelayAuthentication("account-1", async () => "account-1-token");
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");
    const token = await Effect.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)).pipe(
      Effect.flatMap((session) => session.readClerkToken()),
      Effect.runPromise,
    );
    expect(token).toBe("account-1-token");

    deactivateManagedRelayAuthentication();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    await cleanup;
  });

  it("preserves relay environments on passive expiry and only removes them on explicit sign-out or account switch", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: managedRelayAccountService.attach(clerk) };

    emit("account-1");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(appAtomRegistry.get(managedRelayAccountStateAtom)).toBe("active");

    // Passive expiry (no clerk.signOut call) clears credentials & token cache but keeps saved relay environments.
    emit(null);
    await vi.waitFor(() => expect(runPromiseExitMock).toHaveBeenCalledTimes(1));
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(appAtomRegistry.get(managedRelayAccountStateAtom)).toBe("signed-out");
    expect(runAtomCommandMock).not.toHaveBeenCalled();

    // Signing back into the same account reactivates without removing environments.
    emit("account-1");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(runAtomCommandMock).not.toHaveBeenCalled();

    // Passive expiry followed by a different account removes the prior account's relay environments first.
    emit(null);
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelayAccountStateAtom)).toBe("signed-out"),
    );
    emit("account-2");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-2"),
    );
    expect(runAtomCommandMock).toHaveBeenCalledTimes(1);

    // Explicit clerk.signOut() removes saved relay environments immediately.
    runAtomCommandMock.mockClear();
    await clerk.signOut?.();
    await vi.waitFor(() => expect(runAtomCommandMock).toHaveBeenCalledTimes(1));
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(appAtomRegistry.get(managedRelayAccountStateAtom)).toBe("signed-out");
  });
});
