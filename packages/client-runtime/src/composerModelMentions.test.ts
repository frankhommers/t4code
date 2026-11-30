import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentions,
  formatComposerModelMention,
  rankComposerModelMentions,
  selectComposerModelMentions,
} from "./composerModelMentions.ts";

const models = [
  { id: "traex:gpt", name: "GPT-6.1", driverKind: "codex", providerDisplayName: "Traex" },
  {
    id: "opencode:traex-gpt",
    name: "GPT-6.1",
    subProvider: "Traex",
    driverKind: "opencode",
    providerDisplayName: "OpenCode",
  },
  {
    id: "opencode:opus",
    name: "Claude Opus 5.5",
    subProvider: "Anthropic",
    driverKind: "opencode",
    providerDisplayName: "OpenCode",
  },
  {
    id: "claude:opus",
    name: "Claude Opus 5.5",
    driverKind: "claudeAgent",
    providerDisplayName: "Claude",
  },
];

function rank(query: string): string[] {
  return rankComposerModelMentions(models, query, (model) => model).map((model) => model.id);
}

describe("rankComposerModelMentions", () => {
  it.each(["", "-", "---", ":/-/:"])(
    "offers no models for a bare or separator-only @%s",
    (query) => {
      expect(rank(query)).toEqual([]);
    },
  );

  it("finds a model under every provider that serves it", () => {
    expect(rank("gpt").toSorted()).toEqual(["opencode:traex-gpt", "traex:gpt"]);
  });

  it("splits words a mention joins with :, / or -", () => {
    expect(rank("opencode:traex")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode/gpt")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode-gpt")).toEqual(["opencode:traex-gpt"]);
  });

  it("keeps a hyphenated model name whole when it matches", () => {
    expect(rank("gpt-6.1").toSorted()).toEqual(["opencode:traex-gpt", "traex:gpt"]);
  });

  it.each(["src", "g", "agent", "pus"])(
    "does not offer models whose words only contain @%s",
    (query) => {
      expect(rank(query)).toEqual([]);
    },
  );
});

describe("collectComposerModelMentions", () => {
  it("reads back what formatComposerModelMention writes, inside prose", () => {
    const text = `use ${formatComposerModelMention("opencode", "anthropic/opus")}, then model:codex/gpt-5.4.`;
    expect(collectComposerModelMentions(text)).toEqual([
      {
        instanceId: "opencode",
        model: "anthropic/opus",
        source: "model:opencode/anthropic/opus",
        start: 4,
        end: 33,
      },
      { instanceId: "codex", model: "gpt-5.4", source: "model:codex/gpt-5.4", start: 40, end: 59 },
    ]);
  });

  it.each([
    ["(model:codex/gpt-6.1).", ["codex/gpt-6.1"]],
    ['"model:codex/gpt-6.1"', ["codex/gpt-6.1"]],
    ["model:codex/gpt-6.1,model:claudeAgent/sonnet", ["codex/gpt-6.1", "claudeAgent/sonnet"]],
    ["model:codex/gpt-6.1's output", ["codex/gpt-6.1"]],
    ["model:opencode/foo(bar)", ["opencode/foo(bar)"]],
    ["(model:codex/GPT-6.1-Sol[1m]).", ["codex/GPT-6.1-Sol[1m]"]],
    ["model:codex/gpt-6.1" + ")".repeat(128), ["codex/gpt-6.1"]],
  ])("bounds the reference in %s", (text, expected) => {
    const { mentions, rescans } = (() => {
      using split = vi.spyOn(String.prototype, "split");
      const mentions = collectComposerModelMentions(text);
      return { mentions, rescans: split.mock.calls.length };
    })();
    expect(mentions.map(({ instanceId, model }) => `${instanceId}/${model}`)).toEqual(expected);
    expect(rescans).toBeLessThanOrEqual(expected.length * 4);
  });

  it.each(["remodel:codex/gpt", "model:codex", "model:/gpt", "model:codex/.", "model:1x/gpt"])(
    "ignores %s",
    (text) => {
      expect(collectComposerModelMentions(text)).toEqual([]);
    },
  );
});

describe("selectComposerModelMentions", () => {
  const models = [
    {
      slug: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      driverKind: "codex",
      providerDisplayName: "Codex",
    },
    {
      slug: "gpt-6.2-astra",
      name: "GPT-6.2 Astra",
      driverKind: "codex",
      providerDisplayName: "Codex",
    },
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      driverKind: "claudeAgent",
      providerDisplayName: "Claude Code",
    },
  ] as const;
  const favoriteOrder = new Map<string, number>([
    ["claude-opus-5-5", 0],
    ["gpt-6.2-astra", 1],
  ]);

  it("shows only favorites on bare @ in favorites mode, and searches the full catalog when typing", () => {
    const bare = selectComposerModelMentions(models, "", (model) => model, {
      mode: "favorites",
      isFavorite: (model) => favoriteOrder.has(model.slug),
      favoriteOrder: (model) => favoriteOrder.get(model.slug) ?? Number.MAX_SAFE_INTEGER,
    });
    expect(bare.map((model) => model.slug)).toEqual(["claude-opus-5-5", "gpt-6.2-astra"]);

    const searched = selectComposerModelMentions(models, "gpt", (model) => model, {
      mode: "favorites",
      isFavorite: (model) => favoriteOrder.has(model.slug),
    });
    expect(searched.map((model) => model.slug)).toEqual(["gpt-6.2-astra", "gpt-6.2-sol"]);
  });

  it("supports all, search-only, and off modes", () => {
    const allBare = selectComposerModelMentions(models, "", (model) => model, {
      mode: "all",
      isFavorite: (model) => favoriteOrder.has(model.slug),
      favoriteOrder: (model) => favoriteOrder.get(model.slug) ?? Number.MAX_SAFE_INTEGER,
    });
    expect(allBare.map((model) => model.slug)).toEqual([
      "claude-opus-5-5",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
    ]);

    expect(
      selectComposerModelMentions(models, "", (model) => model, { mode: "search-only" }),
    ).toEqual([]);
    expect(
      selectComposerModelMentions(models, "gpt", (model) => model, { mode: "search-only" }).map(
        (model) => model.slug,
      ),
    ).toEqual(["gpt-6.2-sol", "gpt-6.2-astra"]);
    expect(selectComposerModelMentions(models, "gpt", (model) => model, { mode: "off" })).toEqual(
      [],
    );
  });
});
