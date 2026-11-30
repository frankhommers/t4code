import { useClerk } from "@clerk/react";
import { managedRelayAuthLoadStateAtom } from "@t3tools/client-runtime/relay";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import ElectronManagedAuthShell from "./ElectronManagedAuthShell";

const TEST_PUBLISHABLE_KEY = `pk_test_${btoa("clerk.offline-recovery.test$")}`;

describe("ElectronManagedAuthShell offline cold start recovery", () => {
  it("recovers an existing signed-in session in-place after a completely offline cold start", async () => {
    const originalFetch = globalThis.fetch;
    const originalSetTimeout = globalThis.setTimeout;
    const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");

    let online = false;
    Object.defineProperty(Navigator.prototype, "onLine", {
      configurable: true,
      get: () => online,
    });
    // Compress Clerk's internal GET retry delays so the real SDK offline retry loop completes quickly.
    globalThis.setTimeout = ((cb: TimerHandler, ms?: number, ...args: ReadonlyArray<unknown>) =>
      originalSetTimeout(
        cb,
        typeof ms === "number" && ms < 7_000 ? Math.min(ms, 15) : ms,
        ...args,
      )) as typeof setTimeout;

    (window as { __clerk_internal_electron?: unknown }).__clerk_internal_electron = {
      tokenCache: {
        getToken: async () => "saved_client_jwt",
        saveToken: async () => undefined,
      },
    };
    (window as { __internal_ClerkUICtor?: unknown }).__internal_ClerkUICtor = class MockClerkUI {
      async ensureMounted() {
        return this;
      }
      updateProps() {}
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (!online) {
        throw new TypeError("Failed to fetch");
      }
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.endsWith("/client")) {
        return Response.json({
          response: {
            object: "client",
            id: "client_recovered",
            last_active_session_id: "sess_recovered",
            sessions: [
              {
                object: "session",
                id: "sess_recovered",
                status: "active",
                expire_at: Date.now() + 3_600_000,
                abandon_at: Date.now() + 86_400_000,
                last_active_at: Date.now(),
                user: {
                  object: "user",
                  id: "user_recovered",
                  email_addresses: [],
                  external_accounts: [],
                  phone_numbers: [],
                  web3_wallets: [],
                  passkeys: [],
                  organization_memberships: [],
                },
                last_active_token: {
                  object: "token",
                  jwt: `${btoa(JSON.stringify({ alg: "RS256" }))}.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "user_recovered", sid: "sess_recovered" }))}.sig`,
                },
              },
            ],
            sign_in: null,
            sign_up: null,
          },
        });
      }
      return Response.json({
        response: {
          object: "environment",
          id: "env_recovered",
          auth_config: {},
          display_config: {
            id: "dconf_1",
            instance_environment_type: "development",
            application_name: "T4 Code",
          },
          user_settings: {},
          organization_settings: { enabled: false },
        },
      });
    }) as typeof fetch;

    const observed: { clerk: ReturnType<typeof useClerk> | null } = { clerk: null };
    function Observer() {
      observed.clerk = useClerk();
      return null;
    }

    try {
      await using _screen = await render(
        <ElectronManagedAuthShell publishableKey={TEST_PUBLISHABLE_KEY}>
          <Observer />
        </ElectronManagedAuthShell>,
      );

      // Offline cold start must enter "error" (not a placeholder "ready" without client.id).
      await vi.waitFor(
        () => {
          expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("error");
        },
        { timeout: 5_000 },
      );
      expect(observed.clerk?.client?.id).toBeUndefined();

      // Bring network back online: online event wakes recovery in-place with zero user clicks.
      online = true;
      window.dispatchEvent(new Event("online"));

      await vi.waitFor(
        () => {
          expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("ready");
          expect(observed.clerk?.status).toBe("ready");
          expect(observed.clerk?.client?.id).toBe("client_recovered");
          expect(observed.clerk?.session?.id).toBe("sess_recovered");
        },
        { timeout: 5_000 },
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
      if (originalOnLineDescriptor) {
        Object.defineProperty(Navigator.prototype, "onLine", originalOnLineDescriptor);
      }
      delete (window as { __clerk_internal_electron?: unknown }).__clerk_internal_electron;
      delete (window as { __internal_ClerkUICtor?: unknown }).__internal_ClerkUICtor;
    }
  });
});
