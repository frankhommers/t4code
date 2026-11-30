import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { toastManager } from "./components/ui/toast";
import { startProviderAuthDelivery } from "./providerAuthDelivery";
import { appAtomRegistry } from "./rpc/atomRegistry";

const unavailable = Atom.make(false);
vi.mock(import("./state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: () => Atom.make(null),
    },
    environmentUnreachableAtom: () => unavailable,
  };
});

it("reports an absent sign-in destination once the environment catalog answers", async () => {
  const original = location.href;
  using notice = vi.spyOn(toastManager, "add");
  const delivery = {
    environmentId: "missing",
    instanceId: "codex",
    flowId: "test-flow",
    callbackUrl: "http://127.0.0.1:12345/auth/callback?code=test",
    returnHash: "",
  };
  try {
    history.replaceState(
      null,
      "",
      "/welcome#codex-auth=" + encodeURIComponent(JSON.stringify(delivery)),
    );
    startProviderAuthDelivery();
    expect(location.hash).toBe("");
    expect(notice).not.toHaveBeenCalled();
    appAtomRegistry.set(unavailable, true);
    await vi.waitFor(() =>
      expect(notice).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          description: "The environment it was for isn't available on this device.",
        }),
      ),
    );
  } finally {
    history.replaceState(null, "", original);
  }
});
