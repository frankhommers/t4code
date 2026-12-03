import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const withIosAlternateAppIcons = require("./withIosAlternateAppIcons.cjs");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("withIosAlternateAppIcons", () => {
  it("copies all three alternate Icon Composer bundles into the iOS project directory", () => {
    const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
    const platformRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-alt-icons-"));
    tempDirs.push(platformRoot);

    withIosAlternateAppIcons.copyAlternateIconBundles(mobileRoot, platformRoot, "T4Code");

    for (const icon of withIosAlternateAppIcons.ALTERNATE_APP_ICONS) {
      const iconJson = NodePath.join(platformRoot, "T4Code", `${icon.name}.icon`, "icon.json");
      expect(NodeFS.existsSync(iconJson)).toBe(true);
    }
  });
});
