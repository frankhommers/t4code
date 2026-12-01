import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  buildExportOptionsPlist,
  extractDeliveryUuid,
  formatDuration,
  nextBuildNumber,
  PackagingError,
  runLogged,
  summarizeBuildFailure,
} from "./package-t4-ios.ts";

it("formatDuration formats sub-minute and multi-minute durations", () => {
  assert.strictEqual(formatDuration(0), "0.0s");
  assert.strictEqual(formatDuration(11_500), "11.5s");
  assert.strictEqual(formatDuration(110_000), "1m50s");
});

it("nextBuildNumber stays monotonic against today's YYYYMMDD01 floor", () => {
  const day = new Date(2026, 11, 1); // 2026-12-01 local
  assert.strictEqual(nextBuildNumber("2026113005", day), "2026120101");
  assert.strictEqual(nextBuildNumber("2026120101", day), "2026120102");
  assert.strictEqual(nextBuildNumber("2026120114", day), "2026120115");
  assert.strictEqual(nextBuildNumber("invalid", day), "2026120101");
});

it("extractDeliveryUuid parses altool upload output", () => {
  const sample = [
    "UPLOAD SUCCEEDED with no errors",
    "Delivery UUID: ef80a346-8d23-4e88-8720-48e2d0399708",
  ].join("\n");
  assert.strictEqual(extractDeliveryUuid(sample), "ef80a346-8d23-4e88-8720-48e2d0399708");
  assert.strictEqual(extractDeliveryUuid("no uuid here"), undefined);
});

it("buildExportOptionsPlist switches between ad-hoc and app-store-connect signing", () => {
  const appStore = buildExportOptionsPlist("app-store");
  assert.isTrue(appStore.includes("<string>app-store-connect</string>"));
  assert.isTrue(appStore.includes("<string>T4Code AppStore Main</string>"));
  assert.isTrue(appStore.includes("<string>T4Code AppStore Widgets</string>"));
  assert.isTrue(appStore.includes("<string>T4Code AppStore Sharing</string>"));
  assert.isTrue(appStore.includes("<key>uploadSymbols</key>"));

  const adHoc = buildExportOptionsPlist("ad-hoc");
  assert.isTrue(adHoc.includes("<string>release-testing</string>"));
  assert.isFalse(adHoc.includes("T4Code AppStore Main"));
});

it("summarizeBuildFailure extracts key error lines plus bounded tail", () => {
  const filler = Array.from({ length: 150 }, (_, index) => `Compiling Target${index}.m`);
  const log = [
    "Build started",
    "Pods/Foo/Bar.mm:42:9: fatal error: 'MissingHeader.h' file not found",
    "ld: symbol(s) not found for architecture arm64",
    ...filler,
    "** BUILD FAILED **",
  ].join("\n");

  const summary = summarizeBuildFailure(log, { tailLines: 20, maxChars: 4_000 });

  assert.isTrue(summary.includes("关键报错摘要"));
  assert.isTrue(summary.includes("MissingHeader.h"));
  assert.isTrue(summary.includes("symbol(s) not found"));
  assert.isTrue(summary.includes("** BUILD FAILED **"));
  assert.isTrue(summary.includes("Compiling Target149.m"));
  assert.isFalse(summary.includes("Compiling Target0.m"));
  assert.isAtMost(summary.length, 4_200);
});

it("summarizeBuildFailure clips gigantic single lines and enforces maxChars", () => {
  const giantLine = `clang ${"-I/very/long/path ".repeat(200)}`;
  const log = Array.from({ length: 120 }, () => giantLine).join("\n");

  const summary = summarizeBuildFailure(log, { tailLines: 100, maxChars: 2_000 });

  assert.isTrue(summary.includes("truncated"));
  assert.isAtMost(summary.length, 2_100);
});

it("summarizeBuildFailure handles empty logs cleanly", () => {
  assert.strictEqual(summarizeBuildFailure("   \n\r\n"), "(日志为空)");
});

it.layer(NodeServices.layer)("runLogged", (it) => {
  it.effect("writes stdout+stderr to log file and overwrites across runs on success", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "package-t4-ios-test-" });
      const logPath = path.join(dir, "nested", "xcodebuild-build.log");

      const first = yield* runLogged(
        "step-1",
        process.execPath,
        ["-e", "console.log('first-out'); console.error('first-err');"],
        logPath,
      );
      assert.strictEqual(first.logPath, logPath);
      const firstContent = yield* fs.readFileString(logPath);
      assert.isTrue(firstContent.includes("first-out"));
      assert.isTrue(firstContent.includes("first-err"));

      // Second run must overwrite the previous log so disk usage stays bounded.
      yield* runLogged("step-2", process.execPath, ["-e", "console.log('second-only');"], logPath);
      const secondContent = yield* fs.readFileString(logPath);
      assert.isTrue(secondContent.includes("second-only"));
      assert.isFalse(secondContent.includes("first-out"));
    }),
  );

  it.effect("preserves non-zero exitCode and logPath in PackagingError on failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "package-t4-ios-fail-" });
      const logPath = path.join(dir, "xcodebuild-build.log");

      const error = yield* runLogged(
        "xcodebuild build",
        process.execPath,
        [
          "-e",
          "console.log('step ok'); console.error('Foo.swift:10: error: boom'); console.error('** BUILD FAILED **'); process.exit(65);",
        ],
        logPath,
      ).pipe(Effect.flip);

      assert.instanceOf(error, PackagingError);
      assert.strictEqual(error.exitCode, 65);
      assert.strictEqual(error.logPath, logPath);
      assert.isTrue(error.message.includes("65"));
      assert.isTrue(error.message.includes(logPath));
      const content = yield* fs.readFileString(logPath);
      assert.isTrue(content.includes("Foo.swift:10: error: boom"));
      assert.isTrue(content.includes("** BUILD FAILED **"));
    }),
  );
});
