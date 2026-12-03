import { describe, expect, it } from "vite-plus/test";

import {
  isBareExternalLinkText,
  matchPluginLinkHost,
  matchPluginLinkUrl,
  matchPluginRoutePath,
  T4PluginId,
} from "./plugin.ts";

const samplePlugins = [
  {
    id: T4PluginId.make("acme.doc-links"),
    enabled: true,
    config: { customHosts: ["docs.internal.example"] },
    contributes: {
      linkResolvers: [
        {
          id: "docs",
          hosts: ["*.docs.example.com", "wiki.example.org"],
          hostsFromConfig: "customHosts",
          routes: [
            { path: "/doc/:token", kind: "doc", icon: "doc" },
            { path: "/wiki/:token", kind: "wiki", icon: "wiki" },
            { path: "/drive/folder/:token", kind: "folder", icon: "folder" },
            { path: "/recording/:token", kind: "recording", icon: "recording", resolve: false },
          ],
        },
      ],
    },
  },
];

describe("t4 plugin link matching contracts", () => {
  it("matches exact and subdomain wildcard hosts safely without regexes", () => {
    expect(matchPluginLinkHost("team.docs.example.com", "*.docs.example.com")).toBe(true);
    expect(matchPluginLinkHost("docs.example.com", "*.docs.example.com")).toBe(true);
    expect(matchPluginLinkHost("evil-docs.example.com", "*.docs.example.com")).toBe(false);
    expect(matchPluginLinkHost("wiki.example.org", "wiki.example.org")).toBe(true);
    expect(matchPluginLinkHost("sub.wiki.example.org", "wiki.example.org")).toBe(false);
  });

  it("matches static and :token route paths while rejecting traversal", () => {
    expect(matchPluginRoutePath("/doc/ABC123xyz", "/doc/:token")).toEqual({
      token: "ABC123xyz",
    });
    expect(matchPluginRoutePath("/drive/folder/fld123", "/drive/folder/:token")).toEqual({
      token: "fld123",
    });
    expect(matchPluginRoutePath("/page/abc123", "/doc/:token")).toBeNull();
    expect(matchPluginRoutePath("/doc/..%2Fsecret", "/doc/:token")).toBeNull();
  });

  it("matches wildcard hosts, customHosts, and resolve:false routes while ignoring non-matching paths", () => {
    const doc = matchPluginLinkUrl(
      "https://team.docs.example.com/doc/ABC123xyz?from=share",
      samplePlugins,
    );
    expect(doc).toMatchObject({
      kind: "doc",
      token: "ABC123xyz",
      key: "doc:ABC123xyz",
      iconKey: "doc",
      resolve: true,
    });

    const wikiCustom = matchPluginLinkUrl(
      "https://docs.internal.example/wiki/WIKI456",
      samplePlugins,
    );
    expect(wikiCustom).toMatchObject({ kind: "wiki", token: "WIKI456", resolve: true });

    const recording = matchPluginLinkUrl(
      "https://team.docs.example.com/recording/rec123",
      samplePlugins,
    );
    expect(recording).toMatchObject({ kind: "recording", iconKey: "recording", resolve: false });

    expect(
      matchPluginLinkUrl("https://team.docs.example.com/app/other123", samplePlugins),
    ).toBeNull();
  });

  it("distinguishes bare URL link text from custom markdown labels", () => {
    const url = "https://team.docs.example.com/doc/ABC123xyz";
    expect(isBareExternalLinkText(url, url)).toBe(true);
    expect(isBareExternalLinkText(`${url}/`, url)).toBe(true);
    expect(isBareExternalLinkText("team.docs.example.com/doc/ABC123xyz", url)).toBe(true);
    expect(isBareExternalLinkText("Architecture Proposal", url)).toBe(false);
    expect(isBareExternalLinkText(null, url)).toBe(false);
  });
});
