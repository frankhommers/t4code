<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T4 Code logo" />
</p>

<h1 align="center">T4 Code</h1>

<p align="center">
  Everything in <a href="https://github.com/pingdotgg/t3code">T3 Code</a>, plus UI refinements, workflow automation, and zero telemetry.
</p>

<p align="center">
  <a href="https://github.com/imetn/t4code/releases"><strong>Releases</strong></a> ·
  <a href="./T4_CUSTOMIZATIONS.md">Customizations</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/pingdotgg/t3code">Upstream</a>
</p>

<p align="center">
  <em>Unofficial fork based on the MIT-licensed T3 Code source code. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.</em>
</p>

---

T4 Code tracks upstream [T3 Code](https://github.com/pingdotgg/t3code) and shares `~/.t3` userdata, so existing projects, threads, and provider logins carry over directly.

## What's different in T4 Code

### Interface and workflow

- Reworked model picker across web, desktop, and mobile with provider tabs, synced favorites, and a capsule reasoning slider.
- Task Board (`/board`) with draggable columns and split-pane chat, standalone popout thread windows, and a per-project Todos view (`/todos`) with calendar, timeline, and MCP tools.
- Sidebar environment filter chips, a top Working section, customizable utility shortcuts, and configurable `@` mention menus.
- Right-sidebar context breakdown (token budget, MCP tools, memory, skills) and inline connector controls.
- Mobile improvements including custom chat-list grouping, stacked multi-photo decks, iOS usage widgets, and a responsive environment connection map.

### Agent orchestration and reliability

- Cross-thread handoffs (`t4_thread_dispatch`) and zero-token GitHub Actions CI watches (`t4_ci_watch`) that wake the waiting thread when work finishes or blocks, with live wait indicators and one-click unwatch across desktop and mobile.
- Non-interactive runtime defaults and a command stall watchdog that catches hung interactive prompts before runs get stuck.
- Cross-device composer draft sync, image quoting, unified agent CLI update checks, and agent sender notices disabled by default.

### Usage, remote access, and privacy

- Compact two-column Usage Limits with pace curves, custom provider ordering, per-window filtering, and optional Magpie quota source support.
- Self-hosted Relay support, certificate-pinned Tailscale direct peer routing, and editable environment names and icons.
- Zero telemetry or analytics, close-to-tray background runs on desktop, and automatic updates for both the desktop app and headless boot services.

See [T4_CUSTOMIZATIONS.md](./T4_CUSTOMIZATIONS.md) for the full manifest of fork changes.

## Install

Prebuilt desktop installers (signed macOS Apple Silicon `.dmg`, Windows `x64`) and standalone Linux (`x64`, `arm64`) CLI archives are published on [GitHub Releases](https://github.com/imetn/t4code/releases).

Local use, LAN connections, and Tailscale direct access work out of the box with no account, Clerk setup, or relay server. A self-hosted Relay and Clerk instance is only needed if you want cloud relay tunneling (T4 Connect), which can be configured at runtime on desktop and web under **Settings -> Environments**.

## Build from source

Requires [Vite+](https://viteplus.dev/guide/) (`vp`), which manages the pinned Node.js version.

```bash
vp i
vp run dev
```

Common build tasks:

```bash
vp run dist:desktop:dmg:arm64   # macOS desktop app (.dmg)
vp run dist:desktop:win:x64     # Windows installer (.exe)
vp run icons:check              # Verify brand icons
```

See [docs/operations/00_development.md](./docs/operations/00_development.md) for dev server options, mobile builds, and tests.

## Attribution and license

T4 Code is an unofficial derivative project based on the [T3 Code](https://github.com/pingdotgg/t3code) open-source codebase. Source code remains under the [MIT License](./LICENSE). All T3 Tools trademarks, logos, and official branding have been replaced with independent T4 Code assets (see [TRADEMARK.md](./TRADEMARK.md)).
