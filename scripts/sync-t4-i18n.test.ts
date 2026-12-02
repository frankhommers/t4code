import { describe, expect, it } from "vitest";
import { mergeLocaleCatalog, rewriteBrandToT4 } from "./sync-t4-i18n.ts";

describe("sync-t4-i18n", () => {
  it("rewrites T3 Code / T3 Connect recursively across strings, arrays, and JSX catalog objects", () => {
    expect(rewriteBrandToT4("Open T3 Code and T3 Connect now")).toBe(
      "Open T4 Code and T4 Connect now",
    );
    expect(rewriteBrandToT4("管理T3 Code更新与T3-Connect连接")).toBe(
      "管理T4 Code更新与T4-Connect连接",
    );
    expect(
      rewriteBrandToT4([
        "Connect to ",
        { i: 1, k: "_gt_strong_1", c: "T3%20Code" },
        " via T3 Connect",
      ]),
    ).toEqual(["Connect to ", { i: 1, k: "_gt_strong_1", c: "T4%20Code" }, " via T4 Connect"]);
  });

  it("merges direct upstream hashes, brand-matched hashes, preserves T4 keys, prunes stale keys, and honors allowlist", () => {
    const result = mergeLocaleCatalog({
      sourceEn: {
        keepExisting: "Existing T4 feature",
        directFromUpstream: "Open in browser",
        brandRenamedT4Key: "Sign in to T4 Code",
        "34ccbdf619b83be3": 'Revoke "T3 Code · …"',
        brandNewT4Only: "Only exists in T4",
      },
      existingLocale: {
        keepExisting: "现有 T4 功能",
        staleRemovedKey: "已删除的旧词条",
      },
      upstreamEn: {
        directFromUpstream: "Open in browser",
        upstreamT3Hash: "Sign in to T3 Code",
        "34ccbdf619b83be3": 'Revoke "T3 Code · …"',
      },
      upstreamLocale: {
        directFromUpstream: "在浏览器中打开",
        upstreamT3Hash: "登录 T3 Code",
        "34ccbdf619b83be3": '撤销 "T3 Code · …"',
      },
    });

    expect(result.nextCatalog).toEqual({
      keepExisting: "现有 T4 功能",
      directFromUpstream: "在浏览器中打开",
      brandRenamedT4Key: "登录 T4 Code",
      "34ccbdf619b83be3": '撤销 "T3 Code · …"',
    });
    expect(result.addedFromUpstreamDirect).toBe(2);
    expect(result.addedFromUpstreamBrandMatch).toBe(1);
    expect(result.pruned).toBe(1);
    expect(result.stillMissing).toEqual(["brandNewT4Only"]);
    expect(result.changed).toBe(true);
  });
});
