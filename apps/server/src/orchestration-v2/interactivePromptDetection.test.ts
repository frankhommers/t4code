import { assert, describe, it } from "@effect/vitest";

import {
  appendCommandOutputTail,
  detectInteractivePrompt,
  extractLastVisibleTerminalLine,
} from "./interactivePromptDetection.ts";

describe("detectInteractivePrompt", () => {
  it("detects credential prompts across sudo, ssh possessive, gpg, cli logins, ANSI codes, and Chinese", () => {
    const cases = [
      "==> Running uninstall script\nPassword:",
      "[sudo] password for ethan: ",
      "alice@prod.example.com's password: ",
      "ethan's passphrase: ",
      "\x1b[1;33mPassword:\x1b[0m ",
      "Loading...\rEnter passphrase for key '/Users/ethan/.ssh/id_ed25519': ",
      "Enter PIN for authenticator: ",
      "Enter verification code (OTP): ",
      "API token: ",
      "Username for 'https://github.com': ",
      "请输入 sudo 密码：",
      "口令:",
    ];

    for (const sample of cases) {
      const detected = detectInteractivePrompt(sample);
      assert.isDefined(detected, `expected credential prompt for ${JSON.stringify(sample)}`);
      assert.equal(detected.kind, "credential");
    }
  });

  it("detects confirmation, single-default choice, press-enter, pager stalls, and interactive menus", () => {
    assert.equal(
      detectInteractivePrompt("Are you sure you want to continue connecting (yes/no)? ")?.kind,
      "confirmation",
    );
    assert.equal(
      detectInteractivePrompt("Proceed with installation? [Y/n] ")?.kind,
      "confirmation",
    );
    assert.equal(detectInteractivePrompt("OK to proceed? (y)")?.kind, "confirmation");
    assert.equal(detectInteractivePrompt("Overwrite /etc/hosts? [y/N/a]\n")?.kind, "confirmation");
    assert.equal(detectInteractivePrompt("是否继续执行？(y/n)")?.kind, "confirmation");
    assert.equal(detectInteractivePrompt("确认覆盖现有文件？")?.kind, "confirmation");
    assert.equal(
      detectInteractivePrompt("Press RETURN/ENTER to continue or any other key to abort:")?.kind,
      "continue",
    );
    assert.equal(detectInteractivePrompt("Press any key to continue...\n")?.kind, "continue");
    assert.equal(detectInteractivePrompt("按回车键继续")?.kind, "continue");
    assert.equal(detectInteractivePrompt("(END)")?.kind, "continue");
    assert.equal(detectInteractivePrompt("--More--(42%)")?.kind, "continue");
    assert.equal(detectInteractivePrompt("Enter your choice [1-3]: ")?.kind, "selection");
    assert.equal(detectInteractivePrompt("请选择要执行的环境：")?.kind, "selection");
    assert.equal(
      detectInteractivePrompt(
        "? Select deployment target:\n❯ staging\n  production\n(Use arrow keys)\n",
      )?.kind,
      "selection",
    );
  });

  it("does not false-positive on test logs, feature flag docs, build output, URLs, timestamps, or finished lines", () => {
    const negatives = [
      "",
      "   \n\n",
      // Completed credential log lines end with a newline!
      "Password:\n",
      "Checking password: OK\n",
      "API token: loaded from keychain\n",
      "Enter passphrase: verified\n",
      // Test and documentation log lines that mention prompt phrases
      "PASS docs: Press enter to continue\n",
      "feature flag default [y/n]\n",
      "config option: allow_overwrite [y/n]\n",
      "(END)\n",
      // Normal build / compiler / server / test output
      "Compiling t4code v0.1.14 (42%)",
      "Listening on http://127.0.0.1:3773",
      "2026-11-30T16:00:00Z INFO server started",
      "Test Files  12 passed (12)",
      "Waiting for server to start...",
      "Resolving password hash...",
      "Downloading packages: [3/10]",
      "error: invalid password provided",
      // Overlong JSON / log dump
      `{"password": "${"x".repeat(260)}"}:`,
    ];

    for (const sample of negatives) {
      assert.isUndefined(
        detectInteractivePrompt(sample),
        `unexpected prompt detection for ${JSON.stringify(sample)}`,
      );
    }
  });

  it("handles carriage returns and rolling detached output tail bounds cleanly", () => {
    const extracted = extractLastVisibleTerminalLine(
      "\x1b]0;terminal title\x07Downloading 10%\rDownloading 100%\rPassword: ",
    );
    assert.equal(extracted.line, "Password:");
    assert.isFalse(extracted.hasTrailingNewline);

    const longChunk = "a".repeat(5000);
    const bounded = appendCommandOutputTail("", longChunk);
    assert.equal(bounded.length, 4096);
    const withPrompt = appendCommandOutputTail(bounded, "\nPassword:");
    assert.equal(withPrompt.length, 4096);
    assert.equal(detectInteractivePrompt(withPrompt)?.kind, "credential");
  });
});
