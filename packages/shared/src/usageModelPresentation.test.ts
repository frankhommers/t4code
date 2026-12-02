import { describe, expect, it } from "vite-plus/test";

import { parseUsageModelDisplay } from "./usageModelPresentation.ts";

describe("parseUsageModelDisplay", () => {
  it("formats standard provider model slugs into human-friendly labels and vendor icons", () => {
    expect(parseUsageModelDisplay("gemini-4-neon", "antigravity")).toEqual({
      displayName: "Gemini 4 Neon",
      routePrefix: null,
      brandIconId: "gemini",
    });

    expect(parseUsageModelDisplay("gemini-4-hydrogen", "antigravity")).toEqual({
      displayName: "Gemini 4 Hydrogen",
      routePrefix: null,
      brandIconId: "gemini",
    });

    expect(parseUsageModelDisplay("gemini-3.8-flash", "antigravity")).toEqual({
      displayName: "Gemini 3.8 Flash",
      routePrefix: null,
      brandIconId: "gemini",
    });

    expect(parseUsageModelDisplay("claude-opus-5-5", "claude")).toEqual({
      displayName: "Claude Opus 5.5",
      routePrefix: null,
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("claude-sonnet-5-5", "claude")).toEqual({
      displayName: "Claude Sonnet 5.5",
      routePrefix: null,
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("claude-fable-5-2", "claude")).toEqual({
      displayName: "Claude Fable 5.2",
      routePrefix: null,
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("claude-haiku-5-5", "claude")).toEqual({
      displayName: "Claude Haiku 5.5",
      routePrefix: null,
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("gpt-6.2-sol", "codex")).toEqual({
      displayName: "GPT-6.2-Sol",
      routePrefix: null,
      brandIconId: "openai",
    });

    expect(parseUsageModelDisplay("gpt-6.2-astra", "codex")).toEqual({
      displayName: "GPT-6.2-Astra",
      routePrefix: null,
      brandIconId: "openai",
    });

    expect(parseUsageModelDisplay("gpt-6.1-sol", "codex")).toEqual({
      displayName: "GPT-6.1-Sol",
      routePrefix: null,
      brandIconId: "openai",
    });

    expect(parseUsageModelDisplay("grok-4.7-build", "grok")).toEqual({
      displayName: "Grok 4.7 Build",
      routePrefix: null,
      brandIconId: "grok",
    });
  });

  it("extracts gateway and routing prefixes while matching the model vendor icon", () => {
    expect(parseUsageModelDisplay("group/auto-claude-haiku-5-5", "claude")).toEqual({
      displayName: "Claude Haiku 5.5",
      routePrefix: "group/auto",
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("openrouter/anthropic/claude-opus-5-5", "opencode")).toEqual({
      displayName: "Claude Opus 5.5",
      routePrefix: "openrouter/anthropic",
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("openai.gpt-5.4-mini", "codex")).toEqual({
      displayName: "GPT-5.4-Mini",
      routePrefix: "openai",
      brandIconId: "openai",
    });
  });

  it("matches model vendor icon independently from the harness provider", () => {
    // Gemini model invoked through Claude Code harness still gets the Gemini icon.
    expect(parseUsageModelDisplay("gemini-4-neon", "claude")).toEqual({
      displayName: "Gemini 4 Neon",
      routePrefix: null,
      brandIconId: "gemini",
    });
  });

  it("handles context suffixes, legacy Claude 3.x slugs, and third-party models", () => {
    expect(parseUsageModelDisplay("claude-opus-5-5[1m]", "claude")).toEqual({
      displayName: "Claude Opus 5.5 (1M)",
      routePrefix: null,
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("claude-3-5-sonnet-20241022", "claude")).toEqual({
      displayName: "Claude 3.5 Sonnet 20241022",
      routePrefix: null,
      brandIconId: "claude",
    });

    expect(parseUsageModelDisplay("deepseek-r1", "opencode")).toEqual({
      displayName: "DeepSeek R1",
      routePrefix: null,
      brandIconId: "deepseek",
    });

    expect(parseUsageModelDisplay("qwen3-coder", "opencode")).toEqual({
      displayName: "Qwen3 Coder",
      routePrefix: null,
      brandIconId: "qwen",
    });

    expect(parseUsageModelDisplay("kimi-k2.5", "opencode")).toEqual({
      displayName: "Kimi K2.5",
      routePrefix: null,
      brandIconId: "kimi",
    });

    expect(parseUsageModelDisplay("glm-4.5", "opencode")).toEqual({
      displayName: "GLM 4.5",
      routePrefix: null,
      brandIconId: "zhipu",
    });

    expect(parseUsageModelDisplay("minimax-m2", "opencode")).toEqual({
      displayName: "MiniMax M2",
      routePrefix: null,
      brandIconId: "minimax",
    });
  });

  it("preserves unknown model IDs without mangling them", () => {
    expect(parseUsageModelDisplay("my-custom-local-model", "pi")).toEqual({
      displayName: "my-custom-local-model",
      routePrefix: null,
      brandIconId: null,
    });
  });
});
