import { T4PluginLinkBatcher } from "@t3tools/client-runtime/t4/plugins";
import { EnvironmentId, NonNegativeInt, T4PluginId } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../../test/render";

const ENV_ID = EnvironmentId.make("env-test-1");
const DOC_URL = "https://team.docs.example.com/doc/ABC123xyz";

function BatcherProbe({
  batcher,
  url,
}: {
  readonly batcher: T4PluginLinkBatcher;
  readonly url: string;
}) {
  const state = useSyncExternalStore(
    (onChange) => batcher.subscribeUrl(ENV_ID, url, onChange),
    () => batcher.getState(ENV_ID, url),
    () => batcher.getState(ENV_ID, url),
  );

  useEffect(() => {
    batcher.request(ENV_ID, url, 1);
  }, [batcher, url]);

  return (
    <div data-testid="probe" data-status={state.status}>
      {state.resolved?.title ?? url}
    </div>
  );
}

describe("T4PluginLinkBatcher with React 19 useSyncExternalStore", () => {
  it("resolves links without infinite render loops and preserves good titles on transient refresh errors", async () => {
    let callCount = 0;
    const batcher = new T4PluginLinkBatcher(async (_envId, urls, bypassCache) => {
      callCount += 1;
      if (bypassCache) {
        return {
          generation: NonNegativeInt.make(1),
          items: urls.map((url) => ({
            url,
            pluginId: T4PluginId.make("acme.doc-links"),
            resolverId: "docs",
            kind: "doc",
            status: "error",
            title: null,
            iconKey: "doc",
            subtitle: null,
            badges: [],
            modifiedAt: null,
            cached: false,
            errorMessage: "temporary network error",
          })),
        };
      }
      return {
        generation: NonNegativeInt.make(1),
        items: urls.map((url) => ({
          url,
          pluginId: T4PluginId.make("acme.doc-links"),
          resolverId: "docs",
          kind: "doc",
          status: "ok",
          title: "Q4 Architecture RFC",
          iconKey: "doc",
          subtitle: "Internal",
          badges: [{ label: "Internal", tone: "warning" }],
          modifiedAt: "2026-09-03T11:05:21.000Z",
          cached: false,
          errorMessage: null,
        })),
      };
    });

    await using screen = await render(<BatcherProbe batcher={batcher} url={DOC_URL} />);

    await expect.element(screen.getByTestId("probe")).toHaveTextContent("Q4 Architecture RFC");
    expect(callCount).toBe(1);

    // Manual refresh returning an error must not wipe the previously resolved good title.
    await batcher.refresh(ENV_ID, DOC_URL);
    await expect.element(screen.getByTestId("probe")).toHaveTextContent("Q4 Architecture RFC");
  });
});
