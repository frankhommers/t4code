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

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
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
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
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
