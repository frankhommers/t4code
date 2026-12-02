import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSafePrune,
  convertV11SimpleIcuToV12Ast,
  mergeLocaleCatalog,
  readGitJson,
  resolveGitCommit,
  rewriteBrandToT4,
} from "./sync-t4-i18n.ts";

describe("sync-t4-i18n", () => {
  it("rewrites T3 Code / T3 Connect recursively across strings, arrays, and JSX catalog objects", () => {
    expect(rewriteBrandToT4("Open T3 Code and T3 Connect now")).toBe(
      "Open T4 Code and T4 Connect now",
    );
    expect(rewriteBrandToT4("T3 Codes bakgrundstjänst och T3 Connects anslutning")).toBe(
      "T4 Codes bakgrundstjänst och T4 Connects anslutning",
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
        "17acf807aa38a29a": ['Revoke "T3 Code · …" in ', ["label"], "."],
        brandNewT4Only: "Only exists in T4",
      },
      existingLocale: {
        keepExisting: "现有 T4 功能",
        staleRemovedKey: "已删除的旧词条",
      },
      upstreamEn: {
        directFromUpstream: "Open in browser",
        upstreamT3Hash: "Sign in to T3 Code",
        "17acf807aa38a29a": ['Revoke "T3 Code · …" in ', ["label"], "."],
      },
      upstreamLocale: {
        directFromUpstream: "在浏览器中打开",
        upstreamT3Hash: "登录 T3 Code",
        "17acf807aa38a29a": ["在 ", ["label"], ' 中撤销 "T3 Code · …"。'],
      },
    });

    expect(result.nextCatalog).toEqual({
      keepExisting: "现有 T4 功能",
      directFromUpstream: "在浏览器中打开",
      brandRenamedT4Key: "登录 T4 Code",
      "17acf807aa38a29a": ["在 ", ["label"], ' 中撤销 "T3 Code · …"。'],
    });
    expect(result.addedFromUpstreamDirect).toBe(2);
    expect(result.addedFromUpstreamBrandMatch).toBe(1);
    expect(result.pruned).toBe(1);
    expect(result.stillMissing).toEqual(["brandNewT4Only"]);
    expect(result.changed).toBe(true);
  });

  it("carries over T4-only and T4-curated translations when GT re-keys hashes (e.g. GT v12)", () => {
    const result = mergeLocaleCatalog({
      sourceEn: {
        new_t4_only_hash: "Task Board",
        new_t4_curated_hash: "Settings",
        new_uncustomized_hash: "Open",
      },
      previousEn: {
        old_t4_only_hash: "Task Board",
        old_t4_curated_hash: "Settings",
        old_uncustomized_hash: "Open",
      },
      existingLocale: {
        old_t4_only_hash: "任务看板",
        old_t4_curated_hash: "T4 专属设置",
        old_uncustomized_hash: "打开",
      },
      baseLocale: {
        old_t4_curated_hash: "设置",
        old_uncustomized_hash: "打开",
      },
      upstreamEn: {
        new_t4_curated_hash: "Settings",
        new_uncustomized_hash: "Open",
      },
      upstreamLocale: {
        new_t4_curated_hash: "偏好设置",
        new_uncustomized_hash: "开启",
      },
    });

    expect(result.nextCatalog).toEqual({
      new_t4_only_hash: "任务看板",
      new_t4_curated_hash: "T4 专属设置",
      new_uncustomized_hash: "开启",
    });
    expect(result.carriedOverFromLocal).toBe(2);
    expect(result.addedFromUpstreamDirect).toBe(1);
    expect(result.stillMissing).toEqual([]);
  });

  it("carries over simple GT v11 ICU variable strings into GT v12 AST format when placeholders match", () => {
    expect(convertV11SimpleIcuToV12Ast("Open {appName}")).toEqual(["Open ", ["appName"]]);
    expect(convertV11SimpleIcuToV12Ast("{count, plural, one {# item} other {# items}}")).toBeNull();

    const result = mergeLocaleCatalog({
      sourceEn: {
        v12_open: ["Open ", ["appName"]],
        v12_mismatch: ["On ", ["host"]],
      },
      previousEn: {
        v11_open: "Open {appName}",
        v11_mismatch: "On {host}",
      },
      existingLocale: {
        v11_open: "打开 {appName}",
        v11_mismatch: "在 {wrongVar} 上",
      },
      upstreamEn: null,
      upstreamLocale: null,
    });

    expect(result.nextCatalog).toEqual({
      v12_open: ["打开 ", ["appName"]],
    });
    expect(result.carriedOverFromLocal).toBe(1);
    expect(result.stillMissing).toEqual(["v12_mismatch"]);
  });

  it("prefers T4-curated v11 ICU variable wording over upstream v12 while adopting upstream for unmodified entries", () => {
    const result = mergeLocaleCatalog({
      sourceEn: {
        v12_curated: [["action"], " (Enter)"],
        v12_unmodified: ["Open on ", ["label"]],
      },
      previousEn: {
        v11_curated: "{action} (Enter)",
        v11_unmodified: "Open on {label}",
      },
      existingLocale: {
        v11_curated: "{action}（回车）",
        v11_unmodified: "在 {label} 上打开",
      },
      baseLocale: {
        v11_curated: "{action} (Enter)",
        v11_unmodified: "在 {label} 上打开",
      },
      upstreamEn: {
        v12_curated: [["action"], " (Enter)"],
        v12_unmodified: ["Open on ", ["label"]],
      },
      upstreamLocale: {
        v12_curated: [["action"], " (Enter)"],
        v12_unmodified: ["于 ", ["label"], " 打开"],
      },
    });

    expect(result.nextCatalog).toEqual({
      v12_curated: [["action"], "（回车）"],
      v12_unmodified: ["于 ", ["label"], " 打开"],
    });
    expect(result.carriedOverFromLocal).toBe(1);
    expect(result.addedFromUpstreamDirect).toBe(1);
    expect(result.stillMissing).toEqual([]);
  });

  it("preserves same-English different-context translations via rekeyMap and refuses silent text-only collapse without one", () => {
    const baseParams = {
      sourceEn: {
        new_fast_generic: "Fast",
        new_fast_pace: "Fast",
      },
      previousEn: {
        old_fast_generic: "Fast",
        old_fast_pace: "Fast",
      },
      existingLocale: {
        old_fast_generic: "快速",
        old_fast_pace: "偏快",
      },
      upstreamEn: {
        up_fast_generic: "Fast",
      },
      upstreamLocale: {
        up_fast_generic: "快速",
      },
    };

    const withMap = mergeLocaleCatalog({
      ...baseParams,
      rekeyMap: new Map([
        ["new_fast_generic", "old_fast_generic"],
        ["new_fast_pace", "old_fast_pace"],
      ]),
    });
    expect(withMap.nextCatalog).toEqual({
      new_fast_generic: "快速",
      new_fast_pace: "偏快",
    });
    expect(withMap.carriedOverFromLocal).toBe(2);
    expect(withMap.ambiguousKeys).toEqual([]);
    expect(withMap.stillMissing).toEqual([]);

    // Without a context rekeyMap, neither T4-only context key may silently collapse onto upstream's generic "快速".
    const withoutMap = mergeLocaleCatalog(baseParams);
    expect(withoutMap.nextCatalog).toEqual({});
    expect(withoutMap.ambiguousKeys).toEqual(["new_fast_generic", "new_fast_pace"]);
    expect(withoutMap.stillMissing).toEqual(["new_fast_generic", "new_fast_pace"]);
  });

  it("applies three-way merge for upstream corrections while preserving T4-customized wording", () => {
    const result = mergeLocaleCatalog({
      sourceEn: {
        k_upstream_fixed: "Cancel",
        k_t4_customized: "Worktree",
      },
      existingLocale: {
        k_upstream_fixed: "取消操作",
        k_t4_customized: "工作树（T4）",
      },
      baseLocale: {
        k_upstream_fixed: "取消操作",
        k_t4_customized: "工作树",
      },
      upstreamEn: {
        k_upstream_fixed: "Cancel",
        k_t4_customized: "Worktree",
      },
      upstreamLocale: {
        k_upstream_fixed: "取消",
        k_t4_customized: "工作副本",
      },
    });

    expect(result.nextCatalog).toEqual({
      k_upstream_fixed: "取消",
      k_t4_customized: "工作树（T4）",
    });
    expect(result.updatedFromUpstream).toBe(1);
    expect(result.changed).toBe(true);
  });

  it("refuses to guess ambiguous English strings during brand matching and reports them", () => {
    const result = mergeLocaleCatalog({
      sourceEn: {
        new_t4_direct: "Direct",
      },
      existingLocale: {},
      upstreamEn: {
        up_direct_conn: "Direct",
        up_direct_exit: "Direct",
      },
      upstreamLocale: {
        up_direct_conn: "直连",
        up_direct_exit: "直接退出",
      },
    });

    expect(result.nextCatalog).toEqual({});
    expect(result.ambiguousKeys).toEqual(["new_t4_direct"]);
    expect(result.stillMissing).toEqual(["new_t4_direct"]);
  });

  it("aborts on empty source catalog and mass-prune guard unless allowPrune is set", () => {
    expect(() =>
      mergeLocaleCatalog({
        sourceEn: {},
        existingLocale: { a: "甲", b: "乙" },
        upstreamEn: null,
        upstreamLocale: null,
      }),
    ).toThrow(/empty source English catalog/i);

    expect(() =>
      assertSafePrune({
        label: "apps/web/src/i18n/translations/zh.json",
        existingCount: 100,
        nextCount: 90,
        allowPrune: false,
      }),
    ).toThrow(/mass prune/i);

    expect(() =>
      assertSafePrune({
        label: "apps/web/src/i18n/translations/zh.json",
        existingCount: 100,
        nextCount: 90,
        allowPrune: true,
      }),
    ).not.toThrow();

    expect(() =>
      assertSafePrune({
        label: "apps/web/src/i18n/translations/zh.json",
        existingCount: 2,
        nextCount: 0,
        allowPrune: true,
      }),
    ).toThrow(/to 0 keys/i);
  });

  it("validates git refs and throws on invalid JSON in git history while returning null for missing paths", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-i18n-git-"));
    try {
      const git = (args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
      git(["init"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      NodeFS.writeFileSync(NodePath.join(tmp, "bad.json"), "{not-json", "utf8");
      NodeFS.writeFileSync(NodePath.join(tmp, "ok.json"), '{"k":"v"}\n', "utf8");
      git(["add", "."]);
      git(["commit", "-m", "init"]);

      const sha = resolveGitCommit(tmp, "HEAD");
      expect(sha).toMatch(/^[0-9a-f]{40}$/u);
      expect(() => resolveGitCommit(tmp, "nope/nope")).toThrow(/Invalid git ref/i);
      expect(readGitJson(tmp, sha, "missing.json")).toBeNull();
      expect(readGitJson(tmp, sha, "ok.json")).toEqual({ k: "v" });
      expect(() => readGitJson(tmp, sha, "bad.json")).toThrow(/Invalid JSON/i);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
