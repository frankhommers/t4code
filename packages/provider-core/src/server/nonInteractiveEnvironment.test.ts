import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  AGENT_SUDO_SHIM_ALLOW_ENV,
  AGENT_SUDO_SHIM_DISABLE_ENV,
  mergeAgentProviderEnvironment,
} from "./nonInteractiveEnvironment.ts";

const posixHostLayer = (home = "/Users/alice") =>
  Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, "darwin"),
    Layer.succeed(HostProcess.HomeDirectory, home),
  );

const win32HostLayer = (home = "C:\\Users\\alice") =>
  Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(HostProcess.HomeDirectory, home),
  );

const runCommand = Effect.fn("nonInteractiveEnvironment.test.runCommand")(function* (
  executable: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(executable, args, {
          env,
          extendEnv: false,
        }),
      );
      const stdout = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
      const exitCode = yield* handle.exitCode;
      return {
        exitCode: Number(exitCode),
        lines: stdout.length === 0 ? [] : stdout.replace(/\n$/, "").split("\n"),
      };
    }),
  );
});

describe("mergeAgentProviderEnvironment", () => {
  it.effect("applies fail-fast POSIX defaults, overrides host pagers, and avoids CI/auto-yes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const merged = yield* mergeAgentProviderEnvironment(
        undefined,
        {
          PATH: "/usr/bin:/bin",
          PAGER: "less -R",
          GIT_PAGER: "delta",
          MANPAGER: "less",
          SYSTEMD_PAGER: "less",
          AWS_PAGER: "less",
        },
        { shimDir: null },
      );

      assert.equal(merged.PAGER, "cat");
      assert.equal(merged.GIT_PAGER, "cat");
      assert.equal(merged.MANPAGER, "cat");
      assert.equal(merged.SYSTEMD_PAGER, "cat");
      assert.equal(merged.AWS_PAGER, "");
      assert.equal(merged.GIT_TERMINAL_PROMPT, "0");
      assert.equal(merged.GCM_INTERACTIVE, "never");
      assert.equal(merged.NONINTERACTIVE, "1");
      assert.equal(merged.HOMEBREW_NO_AUTO_UPDATE, "1");
      assert.equal(merged.DEBIAN_FRONTEND, "noninteractive");
      assert.equal(merged.GH_PROMPT_DISABLED, "1");
      assert.equal(merged.PIP_NO_INPUT, "1");
      assert.isUndefined(merged.CI);
      assert.isUndefined(merged.NPM_CONFIG_YES);

      const hasFalse = (yield* fs.exists("/usr/bin/false")) || (yield* fs.exists("/bin/false"));
      if (hasFalse) {
        assert.isDefined(merged.SUDO_ASKPASS);
        assert.isDefined(merged.SSH_ASKPASS);
        assert.equal(merged.SSH_ASKPASS_REQUIRE, "force");
      }
    }).pipe(Effect.provide(posixHostLayer())),
  );

  it.effect("preserves explicit provider-instance overrides and host custom askpass settings", () =>
    Effect.gen(function* () {
      const merged = yield* mergeAgentProviderEnvironment(
        [
          { name: "PAGER", value: "less", sensitive: false },
          { name: "GIT_TERMINAL_PROMPT", value: "1", sensitive: false },
          { name: "SSH_ASKPASS", value: "/custom/ssh-askpass", sensitive: false },
        ],
        {
          PATH: "/usr/bin:/bin",
          SUDO_ASKPASS: "/custom/sudo-askpass",
        },
        { shimDir: null },
      );

      assert.equal(merged.PAGER, "less");
      assert.equal(merged.GIT_TERMINAL_PROMPT, "1");
      assert.equal(merged.SUDO_ASKPASS, "/custom/sudo-askpass");
      assert.equal(merged.SSH_ASKPASS, "/custom/ssh-askpass");
      // Never force SSH_ASKPASS_REQUIRE when the user explicitly provided SSH_ASKPASS.
      assert.isUndefined(merged.SSH_ASKPASS_REQUIRE);
    }).pipe(Effect.provide(posixHostLayer())),
  );

  it.effect("respects T4_ALLOW_INTERACTIVE_SUDO=1 by skipping SUDO_ASKPASS and sudo shim", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t4-agent-env-allow-" });
      const fakeBin = path.join(tmpRoot, "real-bin");
      const shimDir = path.join(tmpRoot, "agent-bin");
      yield* fs.makeDirectory(fakeBin, { recursive: true });
      const fakeSudo = path.join(fakeBin, "sudo");
      yield* fs.writeFileString(fakeSudo, "#!/bin/sh\nexit 0\n");
      yield* fs.chmod(fakeSudo, 0o755);

      const merged = yield* mergeAgentProviderEnvironment(
        [{ name: AGENT_SUDO_SHIM_ALLOW_ENV, value: "1", sensitive: false }],
        { PATH: fakeBin },
        { shimDir },
      );

      assert.isUndefined(merged.SUDO_ASKPASS);
      assert.equal(merged.PATH, fakeBin);
      assert.isFalse(yield* fs.exists(path.join(shimDir, "sudo")));
    }).pipe(Effect.provide(posixHostLayer())),
  );

  it.effect("applies Windows-safe defaults without POSIX pagers, askpass, or sudo shim", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t4-agent-env-win-" });
      const merged = yield* mergeAgentProviderEnvironment(
        undefined,
        {
          Path: "C:\\Windows\\System32",
          git_pager: "less",
          git_terminal_prompt: "1",
        },
        { shimDir: path.join(tmpRoot, "agent-bin") },
      );

      assert.equal(merged.GIT_PAGER, "");
      assert.equal(merged.AWS_PAGER, "");
      assert.isUndefined(merged.git_pager);
      // Existing case-insensitive host setting is preserved.
      assert.equal(merged.git_terminal_prompt, "1");
      assert.isUndefined(merged.GIT_TERMINAL_PROMPT);
      assert.isUndefined(merged.PAGER);
      assert.isUndefined(merged.SUDO_ASKPASS);
      assert.isUndefined(merged.SSH_ASKPASS);
      assert.isUndefined(merged.SSH_ASKPASS_REQUIRE);
      assert.isFalse(yield* fs.exists(path.join(tmpRoot, "agent-bin", "sudo")));
    }).pipe(Effect.provide(win32HostLayer())),
  );

  it.effect("omits sudo shim when no real sudo exists in PATH or when explicitly disabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t4-agent-env-nosudo-" });
      const emptyBin = path.join(tmpRoot, "empty-bin");
      const shimDir = path.join(tmpRoot, "agent-bin");
      yield* fs.makeDirectory(emptyBin, { recursive: true });

      const noSudo = yield* mergeAgentProviderEnvironment(
        undefined,
        { PATH: emptyBin },
        { shimDir },
      );
      assert.equal(noSudo.PATH, emptyBin);
      assert.isFalse(yield* fs.exists(path.join(shimDir, "sudo")));

      const realBin = path.join(tmpRoot, "real-bin");
      yield* fs.makeDirectory(realBin, { recursive: true });
      const fakeSudo = path.join(realBin, "sudo");
      yield* fs.writeFileString(fakeSudo, "#!/bin/sh\nexit 0\n");
      yield* fs.chmod(fakeSudo, 0o755);

      const disabled = yield* mergeAgentProviderEnvironment(
        [{ name: AGENT_SUDO_SHIM_DISABLE_ENV, value: "1", sensitive: false }],
        { PATH: realBin },
        { shimDir },
      );
      assert.equal(disabled.PATH, realBin);
      assert.isFalse(yield* fs.exists(path.join(shimDir, "sudo")));
    }).pipe(Effect.provide(posixHostLayer())),
  );

  it.effect(
    "materializes POSIX fail-fast sudo shim and handles all option, passthrough, symlink, and recursion edge cases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        if (!(yield* fs.exists("/bin/sh"))) return;

        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t4-sudo-shim test-" });
        const realBin = path.join(tmpRoot, "real bin");
        const shimDir = path.join(tmpRoot, "agent bin");
        const symlinkShimDir = path.join(tmpRoot, "symlink-bin");
        yield* fs.makeDirectory(realBin, { recursive: true });

        // Fake real sudo that prints each received argument on its own line.
        const fakeSudoPath = path.join(realBin, "sudo");
        yield* fs.writeFileString(
          fakeSudoPath,
          `#!/bin/sh
if [ "\${FAKE_SUDO_NESTED:-}" = "1" ]; then
  unset FAKE_SUDO_NESTED
  exec sudo nested-cmd
fi
printf '%s\\n' "$@"
`,
        );
        yield* fs.chmod(fakeSudoPath, 0o755);

        const basePath = `${realBin}:/usr/bin:/bin`;
        const merged = yield* mergeAgentProviderEnvironment(
          undefined,
          { PATH: basePath },
          { shimDir },
        );
        assert.equal(merged.PATH, `${shimDir}:${basePath}`);

        // Repeated call must not duplicate shimDir in PATH.
        const mergedTwice = yield* mergeAgentProviderEnvironment(undefined, merged, { shimDir });
        assert.equal(mergedTwice.PATH, `${shimDir}:${basePath}`);

        const shimBinary = path.join(shimDir, "sudo");
        const runSudo = (
          args: ReadonlyArray<string>,
          extraEnv?: Readonly<Record<string, string>>,
        ) =>
          runCommand(shimBinary, args, {
            PATH: merged.PATH!,
            ...extraEnv,
          }).pipe(
            Effect.map((result) => {
              assert.equal(result.exitCode, 0);
              return result.lines;
            }),
          );

        // Cases that MUST inject `-n`:
        assert.deepEqual(yield* runSudo(["echo", "hi"]), ["-n", "echo", "hi"]);
        assert.deepEqual(yield* runSudo(["-E", "echo", "hi"]), ["-n", "-E", "echo", "hi"]);
        assert.deepEqual(yield* runSudo(["-u", "root", "echo", "hi"]), [
          "-n",
          "-u",
          "root",
          "echo",
          "hi",
        ]);
        assert.deepEqual(yield* runSudo(["-uroot", "echo", "hi"]), ["-n", "-uroot", "echo", "hi"]);
        assert.deepEqual(yield* runSudo(["FOO=1", "BAR=2", "echo", "hi"]), [
          "-n",
          "FOO=1",
          "BAR=2",
          "echo",
          "hi",
        ]);
        // `-S` belongs to `ls`, NOT `sudo`.
        assert.deepEqual(yield* runSudo(["ls", "-S"]), ["-n", "ls", "-S"]);
        // `-S` is the argument to `-p`, NOT the `-S` flag.
        assert.deepEqual(yield* runSudo(["-p", "-S", "echo", "hi"]), [
          "-n",
          "-p",
          "-S",
          "echo",
          "hi",
        ]);
        // `--` terminates sudo options before `-S`.
        assert.deepEqual(yield* runSudo(["--", "-S"]), ["-n", "--", "-S"]);
        // `-k` WITH a command or `-v` still prompts unless `-n` is added.
        assert.deepEqual(yield* runSudo(["-k", "true"]), ["-n", "-k", "true"]);
        assert.deepEqual(yield* runSudo(["-k", "-v"]), ["-n", "-k", "-v"]);
        // `-h host cmd` takes a hostname and executes a command.
        assert.deepEqual(yield* runSudo(["-h", "myhost", "ls"]), ["-n", "-h", "myhost", "ls"]);

        // Cases that MUST pass through without injecting `-n`:
        assert.deepEqual(
          yield* runSudo(["-S", "-p", "", "brew", "uninstall", "--cask", "charles"]),
          ["-S", "-p", "", "brew", "uninstall", "--cask", "charles"],
        );
        assert.deepEqual(yield* runSudo(["-Ep", "", "-S", "cmd"]), ["-Ep", "", "-S", "cmd"]);
        assert.deepEqual(yield* runSudo(["--stdin", "cmd"]), ["--stdin", "cmd"]);
        assert.deepEqual(yield* runSudo(["-n", "cmd"]), ["-n", "cmd"]);
        assert.deepEqual(yield* runSudo(["--non-interactive", "cmd"]), [
          "--non-interactive",
          "cmd",
        ]);
        assert.deepEqual(yield* runSudo(["-A", "cmd"]), ["-A", "cmd"]);
        assert.deepEqual(yield* runSudo(["--askpass", "cmd"]), ["--askpass", "cmd"]);
        // Standalone `-k` clears timestamp and macOS sudo rejects `-n -k`.
        assert.deepEqual(yield* runSudo(["-k"]), ["-k"]);
        assert.deepEqual(yield* runSudo(["--reset-timestamp"]), ["--reset-timestamp"]);
        assert.deepEqual(yield* runSudo(["-K"]), ["-K"]);
        assert.deepEqual(yield* runSudo(["--remove-timestamp"]), ["--remove-timestamp"]);
        assert.deepEqual(yield* runSudo(["-h"]), ["-h"]);
        assert.deepEqual(yield* runSudo(["--help"]), ["--help"]);
        assert.deepEqual(yield* runSudo(["-V"]), ["-V"]);
        assert.deepEqual(yield* runSudo(["--version"]), ["--version"]);
        // BSD option-taking flags (`-a`/`--auth-type`, `-c`/`--login-class`):
        assert.deepEqual(yield* runSudo(["-a", "passwd", "-S", "id"]), [
          "-a",
          "passwd",
          "-S",
          "id",
        ]);
        assert.deepEqual(yield* runSudo(["-a", "-S", "id"]), ["-n", "-a", "-S", "id"]);
        assert.deepEqual(yield* runSudo(["--login-class", "daemon", "-S", "id"]), [
          "--login-class",
          "daemon",
          "-S",
          "id",
        ]);
        assert.deepEqual(yield* runSudo(["-cdaemon", "id"]), ["-n", "-cdaemon", "id"]);

        // Explicit opt-out env var:
        assert.deepEqual(yield* runSudo(["echo", "hi"], { [AGENT_SUDO_SHIM_ALLOW_ENV]: "1" }), [
          "echo",
          "hi",
        ]);

        // Nested sudo inside a sudo-invoked command is still protected with `-n`!
        assert.deepEqual(yield* runSudo(["outer"], { FAKE_SUDO_NESTED: "1" }), [
          "-n",
          "nested-cmd",
        ]);

        // Symlinked shim dir (analogous to macOS /var vs /private/var) must NOT recurse!
        yield* fs.symlink(shimDir, symlinkShimDir);
        const viaSymlink = yield* runCommand(path.join(symlinkShimDir, "sudo"), ["echo", "ok"], {
          PATH: `${symlinkShimDir}:${realBin}:/usr/bin:/bin`,
        });
        assert.equal(viaSymlink.exitCode, 0);
        assert.deepEqual(viaSymlink.lines, ["-n", "echo", "ok"]);

        // File-level symlink to shim in another PATH dir must be skipped rather than shadowing real sudo!
        const aliasBin = path.join(tmpRoot, "alias-bin");
        yield* fs.makeDirectory(aliasBin, { recursive: true });
        yield* fs.symlink(shimBinary, path.join(aliasBin, "sudo"));
        const viaFileAlias = yield* runCommand(shimBinary, ["echo", "alias-ok"], {
          PATH: `${shimDir}:${aliasBin}:${realBin}:/usr/bin:/bin`,
        });
        assert.equal(viaFileAlias.exitCode, 0);
        assert.deepEqual(viaFileAlias.lines, ["-n", "echo", "alias-ok"]);

        // Group/world-writable stale shim is atomically replaced with 0o755.
        yield* fs.chmod(shimBinary, 0o777);
        yield* mergeAgentProviderEnvironment(undefined, { PATH: basePath }, { shimDir });
        const refreshedStat = yield* fs.stat(shimBinary);
        assert.equal(refreshedStat.mode & 0o022, 0);

        // Unset PATH preserves POSIX default `/usr/bin:/bin` behind shimDir; explicit empty PATH omits shim.
        if (yield* fs.exists("/usr/bin/sudo")) {
          const unsetPath = yield* mergeAgentProviderEnvironment(undefined, {}, { shimDir });
          assert.equal(unsetPath.PATH, `${shimDir}:/usr/bin:/bin`);
        }
        const emptyPath = yield* mergeAgentProviderEnvironment(
          undefined,
          { PATH: "" },
          { shimDir },
        );
        assert.equal(emptyPath.PATH, "");

        // When PATH only contains the shim dir (no real sudo), exit 127 cleanly without looping.
        const missing = yield* runCommand(shimBinary, ["echo", "nope"], {
          PATH: shimDir,
        });
        assert.equal(missing.exitCode, 127);
      }).pipe(Effect.provide(posixHostLayer())),
  );
});
