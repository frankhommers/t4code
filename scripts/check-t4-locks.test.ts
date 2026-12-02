import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectLockHits,
  getChangedFiles,
  parseT4LocksManifest,
  validateLockInvariants,
} from "./check-t4-locks.ts";

describe("check-t4-locks", () => {
  it("fails loudly on malformed lock headings instead of silently dropping them", () => {
    expect(() =>
      parseT4LocksManifest(`
### 1. Missing ID Lock

- **Protected Paths**:
  - \`apps/web/src/a.ts\`
`),
    ).toThrow(/missing <!-- t4-lock:/i);

    expect(() =>
      parseT4LocksManifest(`
### 1. Duplicate One
<!-- t4-lock: dup -->
- **Protected Paths**:
  - \`apps/web/src/a.ts\`

### 2. Duplicate Two
<!-- t4-lock: dup -->
- **Protected Paths**:
  - \`apps/web/src/b.ts\`
`),
    ).toThrow(/Duplicate t4-lock ID/i);

    expect(() =>
      parseT4LocksManifest(`
### 1. Empty Paths
<!-- t4-lock: empty-one -->
- **Protected Paths**:
- **Non-Negotiable Invariants**:
  - Keep it.
`),
    ).toThrow(/has no Protected Paths/i);
  });

  it("rejects commented-out @import for t4-overrides.css in index.css", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-locks-css-"));
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "apps/web/src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "apps/web/src/index.css"),
        '/* @import "./t4-overrides.css"; */\nbody { color: red; }\n',
        "utf8",
      );
      const errors = validateLockInvariants(dir, [], []);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/Missing T4 CSS override entry/i);

      NodeFS.writeFileSync(
        NodePath.join(dir, "apps/web/src/index.css"),
        'body { color: red; }\n@import "./t4-overrides.css";\n',
        "utf8",
      );
      expect(validateLockInvariants(dir, [], [])).toEqual([]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches renames out of locked directories and untracked files inside locked directories", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-locks-git-"));
    try {
      const git = (args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" });
      git(["init"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      NodeFS.mkdirSync(NodePath.join(dir, "apps/web/src/board"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "apps/web/src/board/Task.tsx"),
        "export const a = 1;\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "init"]);

      // Rename file OUT of locked directory
      git(["mv", "apps/web/src/board/Task.tsx", "apps/web/src/TaskMoved.tsx"]);
      // Add an untracked file INSIDE locked directory
      NodeFS.writeFileSync(
        NodePath.join(dir, "apps/web/src/board/NewUntracked.tsx"),
        "export const b = 2;\n",
      );

      const locks = parseT4LocksManifest(`
### 3. Task Board
<!-- t4-lock: task-board -->
- **Protected Paths**:
  - \`apps/web/src/board/\`
`);
      const changed = getChangedFiles(dir, undefined);
      const hits = collectLockHits(locks, changed);
      const boardHits = hits.get(locks[0]!) ?? [];
      expect(boardHits).toContain("apps/web/src/board/Task.tsx");
      expect(boardHits).toContain("apps/web/src/board/NewUntracked.tsx");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
