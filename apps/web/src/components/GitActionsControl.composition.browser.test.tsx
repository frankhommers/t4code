import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { PublishRepositoryDialog } from "./GitActionsControl";

const publish = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      versionControlSystems: [],
      sourceControlProviders: [["github", "GitHub"] as const, ["gitlab", "GitLab"] as const].map(
        ([kind, label]) => ({
          kind: SourceControlProviderKind.make(kind),
          label,
          status: "available",
          version: Option.none(),
          installHint: `Install ${label}`,
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
        }),
      ),
    },
  }),
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: vi.fn(),
  useSourceControlActionRunning: vi.fn(),
  useVcsInitAction: vi.fn(),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: publish.run,
  }),
}));

function setup() {
  publish.run.mockReset();
  publish.run.mockReturnValue(new Promise(() => {}));
}

it("keeps composition Enter in the repository path from publishing", async () => {
  setup();
  await using _screen = await render(
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={undefined}
    />,
  );
  await page.getByRole("button", { name: "Next" }).click();
  const path = page.getByRole("textbox", { name: "Repository" });
  await expect.element(path).toHaveFocus();
  await path.fill("octo/repo");

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      ...nativeEvent,
      bubbles: true,
      cancelable: true,
    });
    await act(() => path.element().dispatchEvent(event));
    expect(publish.run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  }

  await userEvent.keyboard("{Enter}");
  expect(publish.run).toHaveBeenCalledOnce();
});

it("keeps the submitted provider in the publish summary", async () => {
  setup();
  const published = Promise.withResolvers<unknown>();
  publish.run.mockReturnValue(published.promise);
  let offeredProviders = { gitlab: true };
  const ui = () => (
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={offeredProviders}
    />
  );
  await using screen = await render(ui());
  await page.getByRole("radio", { name: "GitLab", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("textbox", { name: "Repository" }).fill("demo/new-repository");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  expect(publish.run).toHaveBeenCalledWith(expect.objectContaining({ provider: "gitlab" }));
  offeredProviders = { gitlab: false };
  await screen.rerender(ui());

  const url = "https://gitlab.invalid/demo/new-repository";
  await act(async () => {
    published.resolve(
      AsyncResult.success({
        repository: { provider: "gitlab", nameWithOwner: "demo/new-repository", url, sshUrl: url },
        remoteName: "origin",
        remoteUrl: url,
        branch: "main",
        status: "pushed",
      }),
    );
    await published.promise;
  });
  await expect.element(page.getByRole("heading", { name: "Repository published" })).toBeVisible();
  expect(page.getByText(/^main is now live on /).element().textContent).toBe(
    "main is now live on GitLab.",
  );
  await expect.element(page.getByRole("button", { name: "Open on GitLab" })).toBeVisible();
});

it("does not show a dismissed attempt's failure after reopening", async () => {
  setup();
  const attempt = Promise.withResolvers<AsyncResult.AsyncResult<never, Error>>();
  publish.run.mockReturnValue(attempt.promise);
  function Harness() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen
        </button>
        <PublishRepositoryDialog
          open={open}
          onOpenChange={setOpen}
          environmentId={null}
          threadRef={null}
          gitCwd="/repo"
          offeredProviders={undefined}
        />
      </>
    );
  }
  await using _screen = await render(<Harness />);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "Repository" }).fill("octo/repo");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  expect(publish.run).toHaveBeenCalledOnce();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await act(async () => {
    attempt.resolve(AsyncResult.failure(Cause.fail(new Error("Repository name was rejected"))));
    await attempt.promise;
  });

  await page.getByRole("button", { name: "Reopen" }).click();
  await page.getByRole("button", { name: "Next" }).click();
  await expect.element(page.getByRole("textbox", { name: "Repository" })).toBeVisible();
  expect(page.getByRole("alert").query()).toBeNull();
});
