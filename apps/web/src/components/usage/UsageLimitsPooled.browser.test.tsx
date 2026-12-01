import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled account-first grouping", () => {
  it("groups multi-account limits by account and shows active reset countdowns", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("Work", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Personal", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("80%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("40%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText("↻ in 30m")).not.toBeInTheDocument();
  });

  it("orders 5h before weekly and lets users manage accounts and individual lines in detail dialog", async () => {
    const ef: ServerProvider = {
      ...managedChatGpt("ef", "EF"),
      usageLimits: {
        checkedAt,
        windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 86 }],
      },
    };
    const hy: ServerProvider = {
      ...managedChatGpt("hy", "HY"),
      usageLimits: {
        checkedAt,
        windows: [
          { id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 6 },
          { id: "session", label: "5h", kind: "session", usedPercent: 0 },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [hy, ef] },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        now={Date.parse(checkedAt)}
        viewMode="compact"
      />,
    );

    const fiveHourRect = screen.getByText("5h", { exact: true }).element().getBoundingClientRect();
    const hyWeeklyRect = screen.getByText("94%", { exact: true }).element().getBoundingClientRect();
    expect(hyWeeklyRect.top).toBeGreaterThan(fiveHourRect.top);

    await screen.getByRole("button", { name: "Manage Codex" }).click();
    await expect.element(screen.getByText("Shown accounts")).toBeVisible();
    await expect.element(screen.getByText("Visible quota lines").first()).toBeVisible();
  });
});

describe("UsageLimitsPooled compact card layout", () => {
  it("stacks quota rows one per full-width line inside each compact provider card", async () => {
    const provider: ServerProvider = {
      ...managedChatGpt("claude", "Claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "session",
            label: "Session",
            kind: "session",
            usedPercent: 0,
            resetsAt: "2026-10-25T20:00:00.000Z",
          },
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 18,
            resetsAt: "2026-10-30T16:00:00.000Z",
          },
          {
            id: "weekly_fable",
            label: "Weekly · Fable",
            kind: "weekly",
            usedPercent: 16,
            resetsAt: "2026-10-30T16:00:00.000Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [provider] },
        },
      ],
    ]);

    await using screen = await render(
      <div style={{ width: 960 }}>
        <UsageLimitsPooled
          presentations={presentations}
          now={Date.parse(checkedAt)}
          viewMode="compact"
        />
      </div>,
    );

    const sessionRect = screen
      .getByText("Session", { exact: true })
      .element()
      .getBoundingClientRect();
    const weeklyRect = screen
      .getByText("Weekly", { exact: true })
      .element()
      .getBoundingClientRect();
    const modelRect = screen
      .getByText("Weekly · Fable", { exact: true })
      .element()
      .getBoundingClientRect();

    expect(weeklyRect.top).toBeGreaterThan(sessionRect.bottom);
    expect(modelRect.top).toBeGreaterThan(weeklyRect.bottom);
    expect(Math.abs(sessionRect.left - weeklyRect.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(weeklyRect.left - modelRect.left)).toBeLessThanOrEqual(1);
  });
});

describe("UsageLimitsPooled collapsible hidden cards", () => {
  it("closes the detail dialog on hide and toggles between the collapsed link and restore box", async () => {
    window.localStorage.removeItem("t4code:usage-limits-display:v1");
    const claude: ServerProvider = {
      ...managedChatGpt("claude", "Claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "session",
            label: "Session",
            kind: "session",
            usedPercent: 10,
            resetsAt: "2026-10-25T20:00:00.000Z",
          },
        ],
      },
    };
    const codex: ServerProvider = {
      ...managedChatGpt("codex", "Codex"),
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 25,
            resetsAt: "2026-10-30T16:00:00.000Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [claude, codex] },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    // Open Claude detail dialog and click Hide card: dialog closes and footer starts collapsed.
    await screen.getByRole("button", { name: "Manage Claude" }).click();
    await screen.getByRole("button", { name: "Hide card" }).click();

    await expect.element(screen.getByRole("button", { name: "Hide card" })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Hidden cards:")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Show 1 hidden card/ })).toBeVisible();

    // Expanding shows the restore box and hides the collapsed link (mutually exclusive).
    await screen.getByRole("button", { name: /Show 1 hidden card/ }).click();
    await expect.element(screen.getByText("Hidden cards:")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Show 1 hidden card/ }))
      .not.toBeInTheDocument();

    // Collapsing returns to the muted link.
    await screen.getByRole("button", { name: "Collapse hidden cards" }).click();
    await expect.element(screen.getByRole("button", { name: /Show 1 hidden card/ })).toBeVisible();

    // Expanding and restoring Claude clears the hidden cards footer completely.
    await screen.getByRole("button", { name: /Show 1 hidden card/ }).click();
    await screen.getByRole("button", { name: "Claude" }).click();
    await expect.element(screen.getByText("Hidden cards:")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /Show \d+ hidden cards?/ }))
      .not.toBeInTheDocument();
    window.localStorage.removeItem("t4code:usage-limits-display:v1");
  });
});
