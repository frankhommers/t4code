#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { clerkFrontendApiHostnameFromPublishableKey } from "@t3tools/shared/relayAuth";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import Plist from "plist";
import { acquireDevRunnerLock } from "./lib/dev-runner-lock.ts";
import { loadRepoEnv } from "./lib/public-config.ts";

const relay = "https://relay.appstoreprice.com";
const clerk = "clerk.appstoreprice.com";
const team = "PRYY9PKKUP";
const bundleId = "com.frameflowtech.t4code";

class PackagingError extends Schema.TaggedError<
  PackagingError,
  { readonly brand: unique symbol }
>()("PackagingError", {
  message: Schema.String,
}) {}

const ensure = (ok: boolean, message: string) =>
  ok ? Effect.void : Effect.fail(new PackagingError({ message }));

const capture = Effect.fn("ios-package.capture")(function* (
  executable: string,
  args: string[],
  options: ChildProcess.CommandOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(executable, args, options));
  const [out, err, code] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  yield* ensure(Number(code) === 0, `${executable} 失败 (${code})：${err.trim()}`);
  return { out: out.trim(), err };
});

const run = Effect.fn("ios-package.run")(function* (
  executable: string,
  args: string[],
  options: ChildProcess.CommandOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(executable, args, {
      ...options,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  yield* ensure(Number(code) === 0, `${executable} 退出码 ${code}`);
});

const ExpoConfig = Schema.fromJsonString(
  Schema.Struct({
    ios: Schema.Struct({
      supportsTablet: Schema.Boolean,
      bundleIdentifier: Schema.String,
      appleTeamId: Schema.String,
      associatedDomains: Schema.Array(Schema.String),
    }),
    extra: Schema.Struct({
      clerk: Schema.Struct({ publishableKey: Schema.String, jwtTemplate: Schema.String }),
      relay: Schema.Struct({ url: Schema.String }),
    }),
  }),
);
const decodeExpo = Schema.decodeEffect(ExpoConfig);
const validateExpoConfig = Effect.fn("ios-package.validateExpoConfig")(function* (json: string) {
  const { ios, extra } = yield* decodeExpo(json);
  yield* ensure(
    ios.bundleIdentifier === bundleId &&
      ios.appleTeamId === team &&
      ios.associatedDomains.includes("webcredentials:" + clerk) &&
      ios.associatedDomains.includes("applinks:" + clerk),
    "请检查 Expo 正式版的包名、T3CODE_IOS_TEAM_ID 和 T3CODE_IOS_RELYING_PARTY。",
  );
  yield* ensure(
    ios.supportsTablet &&
      extra.relay.url.replace(/\/$/u, "") === relay &&
      clerkFrontendApiHostnameFromPublishableKey(extra.clerk.publishableKey) === clerk &&
      extra.clerk.jwtTemplate === "t3-relay",
    "Expo 配置未同时满足自建 Relay、Clerk 和 iPad 要求",
  );
});

const Profile = Schema.Struct({
  TeamIdentifier: Schema.Array(Schema.String),
  ProvisionedDevices: Schema.Array(Schema.String),
  ExpirationDate: Schema.Date,
  Entitlements: Schema.Struct({ "get-task-allow": Schema.optional(Schema.Boolean) }),
});
const Entitlements = Schema.Struct({
  "application-identifier": Schema.String,
  "get-task-allow": Schema.optional(Schema.Boolean),
  "com.apple.developer.associated-domains": Schema.optional(Schema.Array(Schema.String)),
});

const decodeProfile = Schema.decodeUnknownEffect(Profile);

const decodeEntitlements = Schema.decodeUnknownEffect(Entitlements);

const decodeFamilies = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.Number)));

export const verifyIpa = Effect.fn("ios-package.verifyIpa")(function* (
  ipa: string,
  devices: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unpack = yield* fs.makeTempDirectoryScoped({ prefix: "t4-ios-verify-" });
  yield* run("ditto", ["-x", "-k", ipa, unpack]);
  const app = path.join(unpack, "Payload", "T4Code.app");
  yield* run("codesign", ["--verify", "--strict", "--deep", app]);
  yield* validateExpoConfig(
    yield* fs.readFileString(path.join(app, "EXConstants.bundle/app.config")),
  );
  const plugins = path.join(app, "PlugIns");
  const extensions = (yield* fs.readDirectory(plugins)).filter((n) => n.endsWith(".appex"));
  const expected = new Set([bundleId, bundleId + ".sharing", bundleId + ".widgets"]);
  for (const target of [app, ...extensions.map((n) => path.join(plugins, n))]) {
    const info = path.join(target, "Info.plist");
    const id = (yield* capture("plutil", ["-extract", "CFBundleIdentifier", "raw", info])).out;
    const cert = (yield* capture("codesign", ["-dv", "--verbose=4", target])).err;
    const ent = yield* decodeEntitlements(
      Plist.parse((yield* capture("codesign", ["-d", "--entitlements", ":-", target])).out),
    );
    const profile = yield* decodeProfile(
      Plist.parse(
        (yield* capture("security", [
          "cms",
          "-D",
          "-i",
          path.join(target, "embedded.mobileprovision"),
        ])).out,
      ),
    );
    yield* ensure(
      expected.delete(id) &&
        (target !== app || id === bundleId) &&
        cert.includes("Authority=Apple Distribution:") &&
        profile.TeamIdentifier.includes(team) &&
        ent["application-identifier"] === team + "." + id &&
        !ent["get-task-allow"] &&
        !profile.Entitlements["get-task-allow"] &&
        profile.ExpirationDate.getTime() > (yield* Clock.currentTimeMillis) &&
        devices.every((device) => profile.ProvisionedDevices.includes(device)),
      `${id} 的签名、有效期或设备名单有误`,
    );
    if (target === app) {
      const domains = ent["com.apple.developer.associated-domains"] ?? [];
      const families = yield* decodeFamilies(
        (yield* capture("plutil", ["-extract", "UIDeviceFamily", "json", "-o", "-", info])).out,
      );
      yield* ensure(
        domains.includes("applinks:" + clerk) &&
          domains.includes("webcredentials:" + clerk) &&
          families.includes(1) &&
          families.includes(2),
        "主 App 的 Clerk 关联域或设备类型有误",
      );
    }
  }
  yield* ensure(expected.size === 0, "IPA 缺少预期的扩展");
  return app;
});

export const mainCheckout = Effect.fn("ios-package.mainCheckout")(function* (repo: string) {
  const listing = (yield* capture("git", ["-C", repo, "worktree", "list", "--porcelain", "-z"]))
    .out;
  for (const record of listing.split("\0\0")) {
    const fields = record.split("\0");
    if (fields.includes("branch refs/heads/main") && fields[0]?.startsWith("worktree ")) {
      return fields[0].slice("worktree ".length);
    }
  }
  return yield* new PackagingError({
    message: "此仓库没有已检出的 main，请先准备 main checkout。",
  });
});

const mainRevision = Effect.fn("ios-package.mainRevision")(function* (root: string) {
  const ref = (yield* capture("git", ["-C", root, "symbolic-ref", "--short", "HEAD"])).out;
  yield* ensure(ref === "main", "打包目录已切换分支，请重新运行。");
  return (yield* capture("git", ["-C", root, "rev-parse", "--short=10", "HEAD"])).out;
});

const developerDir = Effect.fn("ios-package.developerDir")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const configured = yield* Config.String("DEVELOPER_DIR").pipe(Config.withDefault(""));
  const selected = (yield* capture("xcode-select", ["-p"])).out;
  const apps = (yield* fs.readDirectory("/Applications"))
    .filter((n) => /^Xcode.*\.app$/u.test(n))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const dir of [
    configured,
    selected,
    ...apps.map((a) => `/Applications/${a}/Contents/Developer`),
  ]) {
    if (dir && (yield* fs.exists(dir + "/usr/bin/devicectl"))) return dir;
  }
  return yield* new PackagingError({ message: "找不到完整的 Xcode，请设置 DEVELOPER_DIR。" });
});

const otaHubUrl = "https://work-mbp.betta-cat.ts.net:41444/";

const command = Command.make(
  "t4-ios-package",
  {
    install: Flag.Literals("install", ["iphone", "ipad"]).pipe(Flag.optional),
    ota: Flag.Boolean("ota").pipe(
      Flag.withDescription("打包校验后通过 roamrun ota 发布到无线分发页"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("ios-package.package")(function* ({ install, ota }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* Config.String("HOME");
    const root = yield* mainCheckout(yield* path.fromFileUrl(new URL("..", import.meta.url)));
    const mobile = path.join(root, "apps/mobile");
    const local = loadRepoEnv({ repoRoot: mobile });
    const iphone = local.T4_IOS_IPHONE_UDID;
    const ipad = local.T4_IOS_IPAD_UDID;
    if (!iphone || !ipad || iphone === ipad)
      return yield* new PackagingError({
        message:
          "请在 main 的 apps/mobile/.env.local 配置 T4_IOS_IPHONE_UDID 和 T4_IOS_IPAD_UDID。",
      });
    const options = {
      cwd: mobile,
      extendEnv: true,
      env: {
        NODE_ENV: "production",
        APP_VARIANT: "production",
        DEVELOPER_DIR: yield* developerDir(),
      },
    };
    const cache = path.join(home, "Library/Caches/T4Code/ios-packaging");
    yield* acquireDevRunnerLock(cache, "t4-ios-package");
    const revision = yield* mainRevision(root);
    const config = (yield* capture(
      "./node_modules/.bin/expo",
      ["config", "--type", "public", "--json"],
      options,
    )).out;
    yield* validateExpoConfig(config);
    yield* Console.log(`打包来源：${root} · main ${revision}\nRelay：${relay} · Clerk：${clerk}`);
    if (!(yield* fs.exists(path.join(mobile, "ios/T4Code.xcworkspace")))) {
      yield* run("./node_modules/.bin/expo", ["prebuild", "--platform", "ios"], options);
    }
    const derivedData = path.join(cache, "DerivedData");
    const archive = path.join(cache, "T4Code.xcarchive");
    yield* fs.makeDirectory(cache, { recursive: true });
    yield* fs.remove(archive, { recursive: true, force: true });
    const tmp = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: "export-" });
    const archiveOptions = path.join(tmp, "export.plist");
    yield* fs.writeFileString(
      archiveOptions,
      Plist.build({
        method: "release-testing",
        signingStyle: "automatic",
        teamID: team,
        manageAppVersionAndBuildNumber: false,
      }),
    );
    // Keep -derivedDataPath and -archivePath fixed across runs so Xcode reuses all unchanged Pod
    // ArchiveIntermediates instead of recompiling 200+ native targets on every JS/TS change.
    // Run at nice 10 with 4 jobs so Defender/compiler I/O does not starve desktop responsiveness.
    const archiveArgs = [
      "-n",
      "10",
      "xcodebuild",
      "-quiet",
      "-jobs",
      "4",
      "-workspace",
      "ios/T4Code.xcworkspace",
      "-scheme",
      "T4Code",
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=iOS",
      "-derivedDataPath",
      derivedData,
      "-archivePath",
      archive,
      "DEVELOPMENT_TEAM=" + team,
      "archive",
    ];
    // Retry once if a transient ExpoModulesMacros 5s scan timeout interrupts the final phase.
    yield* run("nice", archiveArgs, options).pipe(
      Effect.catchTags({
        PackagingError: () =>
          Console.log("检测到归档中途失败，复用已有缓存自动重试一次…").pipe(
            Effect.andThen(run("nice", archiveArgs, options)),
          ),
      }),
    );
    const exported = path.join(tmp, "export");
    yield* run(
      "nice",
      [
        "-n",
        "10",
        "xcodebuild",
        "-quiet",
        "-exportArchive",
        "-archivePath",
        archive,
        "-exportOptionsPlist",
        archiveOptions,
        "-exportPath",
        exported,
        "-allowProvisioningUpdates",
      ],
      options,
    );
    yield* ensure((yield* mainRevision(root)) === revision, "打包期间 main 有更新，请重新运行。");
    const ipa = path.join(exported, "T4Code.ipa");
    const app = yield* verifyIpa(ipa, [iphone, ipad]);
    const downloads = path.join(home, "Downloads");
    const output = path.join(downloads, `T4Code-${revision}-self-hosted.ipa`);
    const stage = yield* fs.makeTempDirectoryScoped({ directory: downloads, prefix: ".t4-ios-" });
    const verified = path.join(stage, "verified.ipa");
    yield* fs.copyFile(ipa, verified);
    yield* fs.rename(verified, output);
    yield* Console.log(`校验通过：${output}`);
    if (ota) {
      yield* run("roamrun", ["ota", output, "--replace"]);
      yield* Console.log(`OTA 分发页：${otaHubUrl}`);
    }
    if (Option.isSome(install)) {
      const device = install.value === "iphone" ? iphone : ipad;
      yield* run(
        "./node_modules/.bin/expo",
        [
          "run:ios",
          "--configuration",
          "Release",
          "--no-bundler",
          "--no-install",
          "--device",
          device,
          "--binary",
          app,
        ],
        options,
      );
    }
  }, Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
