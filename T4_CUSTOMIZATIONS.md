# T4 Code Customizations & Locked Features

> **Single source of truth for T4 Code (`imetn/t4code`) fork customizations.**
>
> Every module listed below has been **designed, verified, and finalized (`Locked`)** for T4 Code.
> Upstream (`pingdotgg/t3code`) fixes and features are welcome, **but upstream merges, cherry-picks, and refactors MUST NEVER silently overwrite, regress, or drop any locked behavior below.**

## Fork Merge & Release Protocol

1. **Protect locked behavior by default.**
   - Before merging or porting any upstream PR, run `vp run check:t4-locks` (or inspect this file) to see if any locked module is touched.
   - When resolving conflicts in a locked module, **preserve T4 Code's finalized UI, copy, layout, and semantics** and graft only the orthogonal upstream fix/feature around them.
   - If you believe an upstream change is genuinely better and should **replace** a locked T4 customization, **stop and present a side-by-side comparison to the user for explicit approval first.** Never silently replace it.
2. **Release from latest `main` only.**
   - Every macOS Desktop (`v0.1.12-t4.x`) and iOS/Android Mobile release MUST be built from the latest `main` branch after all user-confirmed changes (especially confirmed UI changes) have been landed and verified on `main`.
   - Never release from an unmerged side branch or stale commit that omits recently confirmed UI work.
3. **Keep this manifest current.**
   - Whenever the user confirms and finalizes a new custom feature or UI redesign, append or update its entry here in the same commit.

---

## Locked Modules Registry

Each entry uses `<!-- t4-lock: <id> -->` and explicit path prefixes/files so `scripts/check-t4-locks.ts` can detect touches automatically without duplicating lists.

### 1. Model Selector Redesign (Web / Desktop & Mobile)

<!-- t4-lock: model-selector -->

- **Status**: `Locked` (finalized in `4ee8ae85e6`, toolbar refinement in `521aa66f91`)
- **Surfaces**: Web, Desktop, Mobile (iOS & Android)
- **Protected Paths**:
  - `apps/web/src/components/chat/ComposerModelEffort.tsx`
  - `apps/web/src/components/chat/ModelPickerContent.tsx`
  - `apps/web/src/components/chat/ModelPickerSidebar.tsx`
  - `apps/web/src/components/chat/ModelListRow.tsx`
  - `apps/web/src/components/chat/ProviderModelPicker.tsx`
  - `apps/web/src/components/settings/FavoriteModelsSection.tsx`
  - `apps/web/src/t4-overrides.css`
  - `apps/mobile/src/features/threads/MobileReasoningPowerSlider.tsx`
  - `apps/mobile/src/features/threads/ThreadSettingsSheet.tsx`
  - `apps/mobile/src/features/threads/ThreadSettingsRows.shared.tsx`
  - `apps/mobile/src/features/settings/FavoriteModelsSection.tsx`
  - `apps/mobile/src/components/ComposerModelControl.tsx`
  - `apps/mobile/src/components/ComposerToolbar.tsx`
- **Non-Negotiable Invariants**:
  - **Web / Desktop**:
    - Grounded `h-12` top horizontal provider & favorites header (`bg-accent/55 dark:bg-foreground/4`) with a recessed segmented pill rail (`bg-foreground/6`), elevated active pill (`bg-popover shadow-xs`, `text-xs font-semibold`), and grounded circular search button visually bookending the matching bottom deck; provider tab order follows the user's custom order from **Settings → Agent Providers** (`ServerSettings.providerInstanceOrder`, falling back to `t3code:provider-instance-order:<envId>` on Web/Desktop and synced across devices including Mobile `buildModelOptions`).
    - Selected model rows show a crisp checkmark and semibold label with **NO persistent gray background fill** (`selectedFill={false}`); compact `min-h-8` / `13px` row density inside a content-adaptive list (fitting short lists tightly at their exact measured height with zero dead space, and capping overflowing 9+ model lists at `314px` so the bottom peeking row sits cleanly behind a progressive soft-blur fade veil signaling scrollability).
    - Favorite star toggle on every model row, plus cross-provider Favorites tab ordered by `ServerSettings.favorites` with **NO drag handles or reorder controls inside the model picker popup**; cross-provider favorite model reordering lives in **Settings → Providers** (`FavoriteModelsSection.tsx`, `@dnd-kit` drag handles + arrow buttons) and syncs across devices.
    - Unified quiet bottom control deck (`bg-accent/45 dark:bg-foreground/4`) housing the slim `24px` **Capsule Reasoning Power Slider** with `18px` circular dot thumb (NOT vertical bar), airy luminous cobalt gradient, pure circular drifting white starfield dots whose density & speed scale with reasoning level (no sparkle icon or scratch lines), and **NO sparkle/star AI-slop icon** in front of the Reasoning label (even on Ultra/Max).
    - No redundant text badge next to `Reasoning` when level labels are already shown beneath the slider.
    - Compact **Standard / Fast** mode toggle positioned inline with the Reasoning header (replacing depth text labels), and extra model options (such as `Cyber Access · Standard`) share the single bottom footer row alongside the right-aligned Permissions menu (`ComposerPickerFooter`).
  - **Mobile (iOS & Android)**:
    - Compact half-sheet (`ThreadSettingsSheet`, `detent: 0.58`, `maxDetent: 0.9`) with **zero nested boxes / zero capsule-inside-capsule nesting** on pure native iOS 26 Liquid Glass (`canvas: "transparent"` so `UISheetPresentationController` owns the sheet glass, with interactive `GlassView` capsules on active provider tab / Speed / extra options / Runtime pills), generous `22pt` horizontal insets, and inset `22pt`-margined `0.5pt` hairline dividers (never edge-to-edge).
    - Aligned `34pt` top header row (`Choose model` title on left + bare ghost `magnifyingglass` and `ellipsis` icon buttons on right at the same line height, no redundant active-model subtitle), followed by a flat single-layer horizontal provider & favorites tab strip (`18pt` icons, subtle vertical divider after Favorites matching Desktop, elevated active pill with `13px` semibold label, Reanimated `LinearTransition` pill glide, and live midpoint/`targetContentOffset` swipe tracking with zero momentum lag).
    - Direct checkmark-only model list (`38pt` rows, `14.5px` typography, high-contrast `text-foreground/90` unselected labels) with **NO selected-row background box or shadow** (only bold foreground text + right-side `✓` checkmark, legible `0.72` favorite star opacity on unselected rows).
    - PC-aligned bottom controls: `Reasoning` header row showing level count (`X / Y`) + inline `Std / Fast` switcher, standalone full-width `28pt` Capsule Reasoning Power Slider (`22pt` circular thumb, detent dots hidden behind fill, pure circular drifting starfield dots without sparkle/scratch artifacts), and a single unified bottom footer row carrying provider-specific extra options (such as GPT `Cyber Access`) on the left and the `Runtime` (`完全访问 ⌄`) menu pill on the right.
    - Cross-provider Favorites tab follows `ServerSettings.favorites` order cleanly without reorder mode inside the model picker sheet; cross-provider favorite reordering lives in **Settings → Providers** (`apps/mobile/src/features/settings/FavoriteModelsSection.tsx`, using `SettingsDragHandle` + Reanimated smooth shift + haptics) synced live with Desktop/Web.
    - Composer model pill (`ThreadComposer` + `ComposerModelControl`) displays only the provider icon (`iconOnly={!compactEditor.isExpanded}`) while the composer is empty or fits on a single compact line so the input field maximizes horizontal writing width, and automatically reveals the full active model name and reasoning effort once expanded to multi-line mode (`compactEditor.isExpanded`), while preserving the simplified mobile composer toolbar (`521aa66f91`).

### 2. Project Todos Center (`/todos`), MCP Tools & Full-Screen Calendar / Timeline

<!-- t4-lock: project-todos -->

- **Status**: `Locked` (`adbde2be0d`, `1b2de0c332`)
- **Surfaces**: Server, Contracts, Client Runtime, Web, Desktop
- **Protected Paths**:
  - `packages/contracts/src/t4/projectTodo.ts`
  - `packages/client-runtime/src/t4/projectTodos.ts`
  - `apps/server/src/t4/todo/`
  - `apps/server/src/t4/mcp/`
  - `apps/server/src/t4/persistence/`
  - `apps/web/src/components/t4/todo/`
  - `apps/web/src/state/projectTodos.ts`
  - `apps/web/src/routes/_chat.todos.tsx`
- **Non-Negotiable Invariants**:
  - Isolated per-project todos & pinned notes with dedicated MCP tools (`project_todo_list`, `project_todo_read`, `project_todo_add`, `project_todo_update`), full-screen month calendar view, timeline view, and native header integration.

### 3. Task Board (`/board`) Split-Pane Chat, Utility Shortcuts & Citation Badges

<!-- t4-lock: task-board -->

- **Status**: `Locked` (`52017e3524`, `55f2e2fc28`, `1b2de0c332`)
- **Surfaces**: Web, Desktop, Contracts, Shared
- **Protected Paths**:
  - `apps/web/src/components/board/TaskBoardPage.tsx`
  - `apps/web/src/components/board/taskBoard.logic.ts`
  - `apps/web/src/components/board/TaskBoardThreadPane.tsx`
  - `apps/web/src/components/chat/draftAssistantCitations.ts`
  - `apps/web/src/components/sidebar/SidebarChrome.tsx`
  - `apps/web/src/t4-overrides.css`
- **Non-Negotiable Invariants**:
  - Left main sidebar stays untouched (never auto-collapsed) when opening a Task Board card.
  - Whole columns on the full Task Board can be dragged horizontally by their header handle (`@dnd-kit`) to reorder them, persisted in `localStorage` (`t4code:task-board-column-order`) and mirrored in the split-view docked column tabs while preserving card drag-and-drop between Active and Settled.
  - Clicking a Task Board card keeps 1 column docked on the left (~1/4 board width with status-tinted active column tabs) rendering session cards directly with each column's semantic status color tint (`info` blue / `warning` amber / `accent` neutral / `success` emerald) on card fills, borders, and selected rings—without an outer column card wrapper or duplicate column header (while the full 4-column board view preserves tinted column card containers with `bg-card` session cards)—and turns the right 3-column area into a pure-chat split view (`ThreadDetailsPanel` / `会话详情` and right-panel sheet hidden by default on open, toggleable on demand without mutating full-view state), with clicking the already-selected card again (or pressing `Enter`/`Space` on it, clicking `All columns` / `Back to board`, or pressing `Esc`) collapsing the split view back to the full 4-column board, plus "Expand to full thread", card corner clipping fix, persistent citation badges, and provider vendor icons + friendly model names via `ProviderInstanceIcon` on each card.
  - Bottom sidebar utility icons expose customizable toggle shortcuts (`settings.open` `⌘,`, `board.open` `⌘⌥K`, `todos.open` `⌘⌥T`, `pullRequests.open` `⌘⌥P`, `issues.open` `⌘⇧I` / `Ctrl+Alt+I`, `usage.open` `⌘U`) in tooltips and Command Palette, and pressing `Esc` from any utility/modal mode (`/board`, `/todos`, `/pull-requests`, `/issues`, `/workflows`, `/settings`, `/usage`) returns cleanly to the normal chat view.

### 4. Telegram-Style Cross-Device Composer Draft Sync

<!-- t4-lock: synced-drafts -->

- **Status**: `Locked` (`7cebf14129`, `d8568a32d7`)
- **Surfaces**: Server, Contracts, Client Runtime, Web, Mobile
- **Protected Paths**:
  - `apps/server/src/t4/drafts/`
  - `apps/mobile/src/state/syncedDrafts.ts`
  - `apps/mobile/src/state/use-composer-drafts.ts`
- **Non-Negotiable Invariants**:
  - Cross-device draft sync across Web/Desktop/Mobile and local draft highlight badges in the mobile thread list.

### 5. Mobile Chat List Sort/Grouping, PR Tab Toggle, Centered Tab Dock & Nowdex iOS Widgets

<!-- t4-lock: mobile-navigation-widgets -->

- **Status**: `Locked` (`25fc8b6449`, `d8568a32d7`, `521aa66f91`, `d4684baffd`, `e66c166e8f`)
- **Surfaces**: Mobile (iOS & Android), Native Swift Widgets
- **Protected Paths**:
  - `apps/mobile/src/features/threads/threadListSort.ts`
  - `apps/mobile/src/features/threads/threadListV2.ts`
  - `apps/mobile/src/features/threads/thread-list-v2-items.tsx`
  - `apps/mobile/src/features/home/ThreadListFilters.tsx`
  - `apps/mobile/src/features/home/home-list-filter-menu.ts`
  - `apps/mobile/src/features/layout/workspace/WorkspaceNativeTabs.ios.tsx`
  - `apps/mobile/src/features/layout/workspace/WorkspaceTabDock.ios.tsx`
  - `apps/mobile/src/features/layout/workspace/WorkspaceToolbar.tsx`
  - `apps/mobile/src/features/layout/workspace/navigation-tabs.ts`
  - `apps/mobile/src/features/layout/workspace/navigation-tab-order.ts`
  - `apps/mobile/modules/t3-composer-editor/ios/T3ComposerEditorView.swift`
  - `apps/mobile/modules/t3-native-controls/android/build.gradle`
  - `apps/mobile/modules/t3-native-controls/android/src/main/java/expo/modules/t3nativecontrols/T3ScrollPullModule.kt`
  - `apps/mobile/modules/t3-native-controls/expo-module.config.json`
  - `apps/mobile/modules/t3-native-controls/ios/T3FrostedCutoutView.swift`
  - `apps/mobile/modules/t3-native-controls/ios/T3ICloudBackup.swift`
  - `apps/mobile/modules/t3-native-controls/ios/T3KeyboardCommandsModule.swift`
  - `apps/mobile/modules/t3-native-controls/ios/T3NativeControlsModule.swift`
  - `apps/mobile/modules/t3-native-controls/ios/T3NativeImageViewer.swift`
  - `apps/mobile/modules/t3-native-controls/ios/T3SegmentedControlView.swift`
  - `apps/mobile/modules/t3-native-controls/ios/T3SidebarTabBarView.swift`
  - `apps/mobile/modules/t3-preview-tunnel/ios/T3TunnelWebView.swift`
  - `apps/mobile/modules/t3-review-diff/ios/T3ReviewDiffView.swift`
  - `apps/mobile/modules/t3-source-text/ios/T3SourceText.mm`
  - `apps/mobile/modules/t3-terminal/ios/T3TerminalView.swift`
  - `apps/mobile/src/widgets/SubscriptionUsage.tsx`
  - `apps/mobile/src/widgets/subscriptionUsageSnapshot.ts`
  - `apps/mobile/plugins/withWidgetLogoAsset.cjs`
  - `apps/mobile/plugins/withWidgetMultiProviderIntent.cjs`
- **Non-Negotiable Invariants**:
  - Custom mobile chat list sort/grouping options (`Group by status`, collapsible `Group by project` folders with per-project quick `+` button and persisted collapse state, and `No grouping`), collapsible headers for every status group (`Completed`, `Working`, `Other`, `Snoozed`, `Settled`) with persisted state, **consistent `Device · Project` ordering across both non-project-grouped chat list rows (`💻 Home · Project`) and the thread detail header subtitle (`Home · Project`)**, **draft-first ordering** (non-working sessions with an unsent composer draft—including visited ones—surface at the top of `Completed`, while working sessions with a draft stay strictly inside `Working`), a **perfect circular (`size-8 rounded-full`) Liquid Glass `×` filter reset button**, **multi-select environment filter** (`All environments` checked exclusively when empty with all devices below unchecked; checking all individual devices collapses cleanly back to `All environments`; iOS keeps the menu presented while toggling multiple devices), and **context-aware `Needs decision` chip** (hidden when 0 and inactive; trailing `hand.raised` icon at 1; trailing numeric count without parentheses at ≥ 2, mutually exclusive with the hand icon) in `ThreadListFilters.tsx`, toggleable PR tab, permanently centered iOS bottom tab dock (`WorkspaceTabDock.ios.tsx` / `T3SidebarTabBarView.swift`) with **no dynamic compose circle on the bottom bar**, and top-right Chats header (`WorkspaceToolbar.tsx`) placing **Search (`magnifyingglass`) to the left of New Session (`square.and.pencil`, pinned in the far top-right corner)**.
  - Nowdex-style multi-provider pace-aware iOS widgets with Claude reset countdown, Antigravity own Gemini weekly quota lock, `100%` non-truncation layout (`521aa66f91`), inline-slot uniform `2pt` same-color vertical pace marker with **clean neutral-gray used slots (no translucent deficit tint on consumed segments)**, and iOS 17+ native multi-select ordered `SubscriptionUsageProviderEntity` configuration (default empty = `All (in app order)`, preserving user selection/reorder order + Magpie extra providers from App Group so multiple independent Medium widgets can show distinct provider sets).

### 6. Compact 2-Column Usage Limits, Pace Curve, Provider Order & Apple HIG T4 Tray

<!-- t4-lock: usage-and-tray -->

- **Status**: `Locked` (`356d25280e`, `e66c166e8f`, `bcb0a0ea21`, `dd28dfa4c7`, `6e52b043cb`)
- **Surfaces**: Web, Desktop, Mobile
- **Protected Paths**:
  - `apps/web/src/components/usage/UsageLimitsPooled.tsx`
  - `apps/web/src/components/usage/UsageLimitCardDetailDialog.tsx`
  - `apps/web/src/components/usage/UsageBrandIcon.tsx`
  - `apps/web/src/components/usage/useSyncedUsageLimitsDisplay.ts`
  - `apps/web/src/components/usage/usageLimitHistory.ts`
  - `apps/web/src/components/usage/usagePagePreferences.ts`
  - `apps/web/src/components/settings/ProviderSettingsPanel.tsx`
  - `apps/web/src/components/settings/providerInstanceOrder.logic.ts`
  - `apps/mobile/src/features/usage/UsageLimitsPooled.tsx`
  - `apps/mobile/src/features/usage/UsageLimitCardDetailScreen.tsx`
  - `apps/mobile/src/features/usage/UsageBrandIcon.tsx`
  - `apps/mobile/src/features/usage/useSyncedUsageLimitsDisplay.ts`
  - `packages/shared/src/usageLimitsDisplay.ts`
  - `packages/shared/src/providerBrandIcons.ts`
  - `apps/desktop/src/window/DesktopTray.ts`
- **Non-Negotiable Invariants**:
  - Unified Account-First Usage Limits grid combining native provider pools, Magpie extra quota groups, and balance cards into a single orderable grid across Web/Desktop (2-column Compact with pace curve + Standard) and Mobile (iPhone single-column + iPadOS 2-column Compact / Standard): multi-account cards group by **account** with **one full-width progress bar per metric row** (never side-by-side multi-account segments in one row), strict shortest-period-first (`5h / session → weekly → monthly → other`) window ordering, zero-network bundled LobeHub brand icons (`providerBrandIcons.ts`), custom device alias (`environmentLabel`) resolution, cross-machine Magpie account/balance deduplication, and `sanitizeUsageAccountLabel` cleanup.
  - **Upstream progress bar style (Locked across Web/Desktop & Mobile)**: Every quota bar (native & Magpie) keeps the upstream visual language with diagonal hatch refill indicator and cutout `PaceGap` vertical tick — Web/Desktop Compact (`h-2 rounded-full`, `opacity-80` fill + `opacity-25` hatch), Web/Desktop Standard (`h-5 rounded-md`, `opacity-35` fill + `opacity-25` hatch), and Mobile (`h-3.5 rounded-md`, `AccountSegment` `opacity: 0.35` fill + hatch) — never unhatched thin `h-1.5` flat bars. Balance split bars (e.g. DeepSeek) match each surface's bar geometry and always place **paid / topped-up balance on the left** (primary fill) and **granted / bonus balance on the right** (lighter fill) because granted credit is consumed first (draining right-to-left).
  - Clicking any card (or its `⋯` button on Web/Desktop) opens the Card Detail & Account Management dialog/screen (`UsageLimitCardDetailDialog` / `UsageLimitCardDetailScreen`) supporting card hide/restore, visible account count cap (`maxVisibleAccounts`), per-account `↑`/`↓` reordering, per-account visibility toggle, custom account remarks/aliases, and per-account individual quota-line toggles — synced across devices via `ServerSettings.usageLimitsDisplay` (with local fallback).
  - **Mobile Limits page minimalist card & interaction model**: Top-right of every Mobile Limits card shows **only the account remark/alias when present** (never `↑`, `↓`, `⋯`, or `All models`/`Gemini only` pill buttons); cards reorder via **long-press and vertical drag** (`DraggableUsageLimitCard` + `reorderUsageLimitCard`); inside `UsageLimitCardDetailScreen`, all provider quota windows (including Antigravity 3P windows by default) render as full-width tappable progress bars where **colored = shown** and **tapped dimmed light gray = hidden**.
  - Provider drag-reordering in Settings & Usage Limits, close-to-tray background agent continuity, and Apple HIG T4 monochrome tray icon.

### 7. Configurable Agent Message Sender Note (`agentMessageSenderNote`)

<!-- t4-lock: agent-sender-note -->

- **Status**: `Locked` (`eb5c4b60e0`)
- **Surfaces**: Contracts, Server, Web, Mobile
- **Protected Paths**:
  - `apps/mobile/src/features/settings/components/AgentMessageSenderNoteSettings.tsx`
  - `apps/web/src/components/settings/AgentMessageSenderNoteSettings.tsx`
  - `packages/contracts/src/orchestrationV2.ts`
  - `packages/contracts/src/settings.ts`
- **Non-Negotiable Invariants**:
  - `agentMessageSenderNote` defaults to `{ mode: "off" }` so **neither** user client/device `sentFrom` notices (`[T4 Code: User sent this message from ...]`) **nor** cross-thread / MCP / scheduled-task agent notices are prepended to prompts sent to any provider unless explicitly configured.
  - `mode: "default"` explicitly enables the built-in `[T4 Code: ...]` source notices for both user client/device `sentFrom` messages and cross-thread / MCP / scheduled-task messages.
  - `mode: "custom"` prepends the configured `customPrefix` only before cross-thread / MCP / scheduled-task messages while keeping normal user messages unprefixed (no `sentFrom` notice).

### 8. Sidebar Environment Filter Chips, Top Working Shelf & Custom Environment Label

<!-- t4-lock: sidebar-and-env-label -->

- **Status**: `Locked` (`9d5c798776`, `52017e3524`, `b8bf51abbc`, `fa9b4b08e9`, `cab4e6760d`)
- **Surfaces**: Web, Server
- **Protected Paths**:
  - `apps/server/src/environment/ServerEnvironment.ts`
  - `apps/web/src/components/Sidebar.tsx`
  - `apps/web/src/components/Sidebar.logic.ts`
  - `apps/web/src/components/sidebar/SidebarListMarkers.tsx`
- **Non-Negotiable Invariants**:
  - Runtime-readable custom `environmentLabel` from `settings.json` in `ServerEnvironment.ts`.
  - Pinned `All` tab, icon-labeled drag-to-reorder environment filter chips with horizontal scroll fade, and top `Working` sidebar shelf.
  - In project-grouped (`按项目分组` / `boringSidebarEnabled`) sidebar mode, sections order as `Pinned` → `Completed` (unseen completed / attention-needing threads plus non-working threads with an unsent draft sorted to the top of `Completed`, hidden completely when empty and returning each thread to its project folder once visited and draft-free) → `Working` (when top shelf is enabled; working threads with drafts stay strictly in `Working` and never duplicate into `Completed`) → `Project folders` (without duplicating threads currently shown in `Completed`) → `Snoozed` / `Settled`. In flat inbox mode (`workingShelfEnabled`), non-working threads with an unsent draft also float to the top of the active/completed list via `promoteDraftThreadsFirst`.

### 9. Quote Images from Chat Context Menu & Dashboard Project Icons

<!-- t4-lock: media-quote-and-dashboard-icons -->

- **Status**: `Locked` (`a6f0c3f3af`, `d9d16589aa`)
- **Surfaces**: Web, Mobile, Shared
- **Protected Paths**:
  - `apps/mobile/src/components/ProjectFavicon.tsx`
  - `apps/mobile/src/state/mediaActions.ts`
  - `apps/web/src/components/media/MediaActions.tsx`
  - `packages/shared/src/dashboardIcons.ts`
- **Non-Negotiable Invariants**:
  - Right-click / long-press "Quote image" into composer across Web and Mobile.
  - `dashboard-icon` project icon rendering (`DashboardProjectFavicon`) preserved alongside upstream nested-project icon fallbacks.

### 10. T4 Code Branding, Zero Telemetry, Self-Hosted Relay, Tailscale & Release Pipeline

<!-- t4-lock: branding-relay-release -->

- **Status**: `Locked` (`6ffb6bf2bb`, `423d89db8d`, `45e2f0c3e3`, `636f49cf17`, `cab4e6760d`, `e494bd6756`, `a6f0c3f3af`, `81bc87bef3`, `f204780d7b`, `adffeac32f`)
- **Surfaces**: All surfaces, Server, Desktop, Mobile, Release Scripts
- **Protected Paths**:
  - `apps/web/src/branding.ts`
  - `apps/desktop/src/updates/DesktopUpdates.ts`
  - `apps/desktop/src/updates/DesktopRemoteUpdates.ts`
  - `apps/server/src/cloud/npmRelease.ts`
  - `scripts/release-t4.ts`
  - `.github/workflows/release-t4.yml`
  - `apps/mobile/app.config.ts`
  - `apps/server/src/environment/ServerEnvironment.ts`
  - `apps/server/src/peer/PeerTailnetTlsServer.ts`
  - `apps/server/src/peer/tailnetRoute.ts`
  - `apps/web/src/components/settings/TailscaleDirectRow.tsx`
  - `scripts/check-t4-branding.ts`
- **Non-Negotiable Invariants**:
  - **T4 Code / T4 Connect branding** (`com.frameflowtech.t4code`, `imetn/t4code` GitHub Releases auto-update feed, sticky update floor fix, unified `T4 Code` / `T4 Connect` copy across Web/Mobile/Desktop UI, i18n catalogs, and agent instructions guarded by `vp run check:t4-branding`, and default `t4` worktree branch/folder prefix in `packages/shared/src/git.ts` & `packages/contracts/src/settings.ts` with full backward compatibility for legacy `t3/` & `t3-` worktrees and `~/.t3` data dir).
  - **Automatic Desktop Updates (`autoUpdateMode`, default `"auto"`)**: 30-minute poll + wake-from-sleep check, immediate background auto-download, fine-grained 1%/500ms download progress with live speed & byte totals, immediate connecting/restarting states (`installing: true`), idle direct restart + inline progress bar in Settings → About, active in-app & OS notifications with 1-minute countdown warning, seamless silent install on screen-lock or 10-minute idle, and 2-hour forced deadline fallback (guarded by `notAppliedVersion` loop prevention), configurable in Settings → About (`Automatic` / `Download & notify` / `Manual`).
  - **Zero telemetry / analytics** — never re-enable upstream OTLP/analytics/telemetry endpoints or PostHog/Sentry reporting.
  - **Self-hosted Relay & Reverse Proxy**: custom relay URL + custom Clerk publishable key / CLI OAuth client ID + live latency verification + `https` reverse-proxy issuer normalization + private-network HTTP peer linking + fail-closed relay allowlist + automatic in-place Clerk startup-failure recovery across Electron Desktop and iOS/Android Mobile (`createClerkLoadRecovery` on backoff, network recovery, foregrounding, and manual `Retry T4 Connect`) with distinct `session-load-failed` connection diagnosis + passive Clerk session-expiry device preservation (`createCloudAccountService` persists `lastCloudAccountId`, drops credentials & resets token cache on passive expiry without removing saved Relay environments, surfaces `signed_out` authentication-blocked diagnosis, automatically reconnects when re-authenticating the same account while skipping redundant mobile onboarding, and still performs full Relay environment cleanup on explicit `signOut()` or cross-account switch).
  - **Tailscale auto-discovery, sign-in & certificate-pinned IPv4 peer routing**: `tailnetSignIn` capability, independent opt-in Desktop `tailscaleDirectEnabled` toggle starting a dedicated ephemeral-cert TLS listener (`PeerTailnetTlsServer` guarded by `makeTailnetConnectionFilter` and a strict peer-link route allowlist without exposing the main loopback app or plain `http://100.x` in `DirectEndpoints`), authenticated peer-link route sync (`GET /api/peer-link/routes` with `{ renew: false }` + `T3-Link-Tailnet-Route` header carrying `<epoch> <nodeId> <https://100.x:port> <certSha256>` fenced by `secret_name` and monotonic `route_epoch` in `t4_peer_link_tailnet`), `PinnedTailnetHttpsAgent` verifying exact leaf SHA-256 + `localAddress` before writing any HTTP/Bearer bytes with seamless HTTPS fallback and short-lived failure backoff, and server-classified `activeUrl` / `activeTransport` channel badges across Web, Desktop, and Mobile.
    Its `auth_tailnet_device_blocks` table has no T3 Code migration id: it is created after the numbered migrations, so the shared `~/.t3` database keeps T3 Code's ids. T4 builds that recorded it as migration 119 (T3 Code's `WorkflowRunSubject`) are repaired at startup, which also applies T3 Code's 121 and 125.
  - **Signed & notarized macOS releases** via `scripts/release-t4.ts` (`Developer ID Application` + `xcrun stapler validate` + `spctl`), paired with **GitHub Actions cloud append builds** in `.github/workflows/release-t4.yml` (`mode=append-existing`, default `targets=linux-and-windows`) that resolve and check out the exact commit of an existing `v<version>` tag, build `linux-x64` + `linux-arm64` single-executable CLI archives (with `t3-resource-monitor`, smoke tests, and `SHA256SUMS`) plus unsigned Windows `x64` NSIS installers (`T4-Code-<version>-x64.exe` / `.blockmap` / `latest.yml` on `windows-2025` with `T3CODE_TELEMETRY_CHANNEL=dev`, `T3CODE_DESKTOP_UPDATE_REPOSITORY=imetn/t4code`, static-CRT `x86_64-pc-windows-msvc` resource monitor, and embedded Linux `x64` WSL runtime), and upload non-destructively via `gh release upload --clobber` without touching locally signed macOS assets or release notes.

### 11. Antigravity & ACP Stability Guards

<!-- t4-lock: antigravity-acp -->

- **Status**: `Locked` (`7bc53945ab`, `0ced2f8be8`, `8b77e00612`, `6cb37b532b`, `2a9e74993e`, `1925582ea7`, `fa22f7369b`)
- **Surfaces**: Server, `packages/provider-acp`
- **Protected Paths**:
  - `packages/provider-acp/src/server/adapter.ts`
  - `apps/server/src/provider/acp/AntigravityTurnOutcome.ts`
  - `apps/server/src/provider/Drivers/AntigravitySkills.ts`
  - `apps/server/src/provider/AntigravityProvider.ts`
- **Non-Negotiable Invariants**:
  - Flavor-gated, callback-permit-synchronized steer decline (`flavor.promptRefusedWhileAgentWaits`) in `packages/provider-acp/src/server/adapter.ts` — do not downgrade to an unsynchronized or unconditional check.
  - Per-failure outcome-resume retry controls (`maxResumeAttempts`, `resumeDelayMs`, `resumeAttemptKey`, `isOutcomeResume`, `previousOutcomeFailure`) and transient Antigravity GeoIP location-400 single-retry (8s backoff for recently connected profiles, blocked until a newer turn reaches the model, with protobuf length-varint status normalization) in `AntigravityTurnOutcome.ts` & `packages/provider-acp/src/server/adapter.ts`.
  - ToS-compliant opt-in `agy` CLI quota checks, keychain login visibility, wake latch stability, and session reopen after settings rebuild.

### 12. Right-Sidebar Context Breakdown & Connectors Management

<!-- t4-lock: thread-context-connectors -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Client Runtime, Server, Providers (`Claude`, `Codex`, `Kiro`, `core`), Web, Desktop
- **Protected Paths**:
  - `apps/server/src/mcpApps/ThreadInspector.ts`
  - `apps/web/src/components/chat/ThreadDetailsContext.tsx`
  - `apps/web/src/components/chat/ThreadDetailsContext.logic.ts`
  - `apps/web/src/components/chat/ThreadDetailsConnectors.tsx`
  - `apps/web/src/components/chat/ThreadDetailsUsage.tsx`
  - `apps/web/src/components/chat/ThreadDetailsUsage.logic.ts`
  - `apps/web/src/components/chat/useThreadInspector.ts`
  - `apps/web/src/components/chat/ThreadDetailsPanel.tsx`
- **Non-Negotiable Invariants**:
  - Right-sidebar `Context` row aligns with official `ThreadDetailsControl` (`h-8`, `13px`, `16px` rotating `>` → `v` disclosure chevron): providers with native breakdowns (`source === "provider"`, e.g. Claude / Kiro) show a multi-segment color-coded context bar even while collapsed (event-driven with server-side idle snapshot caching in `ThreadInspector`), and expand inline without duplicating the progress bar to display grouped active / space / deferred rows, expandable MCP tools / Memory files / Skills inventories, and `{tokens} until auto-compact` + `Compact session` actions; providers without native classification stay a clean non-expandable single row without fabricated categories or an expand chevron.
  - Right-sidebar `Connectors` row shares the identical `h-8` / `16px` `>` → `v` disclosure control and opens per-server status, reconnect (`provider.mcp.reconnect`), enable/disable toggle (`provider.mcp.toggle`), and OAuth sign-in actions.
  - Right-sidebar `Usage limits` keeps the official monochrome dark/gray bar + pace tick + click-to-`/usage` navigation, automatically falls back to connected peer environments' readable limits when the local environment has none, filters Antigravity windows by the active model, orders windows consistently, and honors `hiddenLimitWindows` configured on `/usage`.

### 13. Mobile Stacked Multi-Photo Deck in Chat Feed

<!-- t4-lock: mobile-stacked-photo-deck -->

- **Status**: `Locked`
- **Surfaces**: Mobile
- **Protected Paths**:
  - `apps/mobile/src/features/threads/StackedPhotoDeck.tsx`
  - `apps/mobile/src/features/threads/stacked-photo-deck.ts`
  - `apps/mobile/src/features/threads/ThreadFeed.tsx`
- **Non-Negotiable Invariants**:
  - Multi-image user messages (`>= 2` images) render by default as an interactive stacked photo deck with up to 3 layered cards, horizontal swipe cycling with haptic feedback, single-tap full-screen gallery preview, and a left-side `Expand N` (`展开 N`) pill that toggles into an expanded 2/3-column photo grid with a `Collapse` (`收起`) button.

### 14. Global Hidden Scrollbars (Web / Desktop)

<!-- t4-lock: global-hidden-scrollbars -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop
- **Protected Paths**:
  - `apps/web/src/components/ui/scroll-area.tsx`
  - `apps/web/src/t4-overrides.css`
- **Non-Negotiable Invariants**:
  - Native scrollbars are hidden globally (`scrollbar-width: none`, `::-webkit-scrollbar { display: none; width: 0; height: 0 }`, `--app-scrollbar-width: 0px`) across all scrollable containers via `apps/web/src/t4-overrides.css` (imported by `apps/web/src/index.css`), and `ScrollArea`'s overlay `ScrollBar` stays invisible (`pointer-events-none opacity-0`) during idle, hover, and scroll while preserving full scrolling behavior and Base UI thumb geometry.

### 15. Mobile Environment Detail Redesign, Device Renaming & Responsive Connection Map

<!-- t4-lock: mobile-environments-map-rename -->

- **Status**: `Locked` (`5932010554`, `db8b283a56`, `2521f5a05d`, `76f7750877`)
- **Surfaces**: Mobile (iPhone & iPad), Web (price overrides label consistency)
- **Protected Paths**:
  - `apps/mobile/src/features/settings/SettingsEnvironmentDetailRouteScreen.tsx`
  - `apps/mobile/src/features/settings/SettingsEnvironmentsRouteScreen.tsx`
  - `apps/mobile/src/features/connection/PullRequestRoutingSettings.tsx`
  - `apps/mobile/src/features/connection/ReorderableEnvironmentRows.tsx`
  - `apps/mobile/src/features/connection/map/`
  - `apps/mobile/src/state/environmentOrder.ts`
- **Non-Negotiable Invariants**:
  - Environment Detail screen supports renaming any connected environment (including T4 Connect relay-managed hosts) and changing its machine icon via `serverEnvironment.updateSettings` (`environmentLabel` / `environmentIcon`), with renamed labels consistently surfaced across PR routing and all connection notices.
  - `Settings → Environments` exposes a native `List | Connection map` segmented control: iPhone renders a narrow vertical spine + right peer-link rail + bottom focused inspector; iPad renders a container-width-responsive horizontal topology map with auto-fit scaling (full-width canvas + compact horizontal inspector below in sheets `< 1040pt`, side-by-side split in fullscreen `>= 1040pt`) requiring zero default horizontal scrolling.
  - `Settings → Environments` (`List`) supports drag-to-reorder via `Edit / Done` + `SettingsDragHandle` persisted in `mobilePreferences.environmentOrder`, automatically ordering environment lists and filter pickers across Sessions (`ThreadListFilters` / filter menu / sidebar), Archived Threads, Pull Requests, Usage, Settings scope, and `@` mentions.

### 16. Unified Agent CLI Version Status & Update Checks (Web / Desktop & Mobile)

<!-- t4-lock: provider-cli-version-status -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server, Providers (`Antigravity`, `Managed Codex`, `Kiro`, `core`), Web, Desktop, Mobile
- **Protected Paths**:
  - `packages/provider-kiro/src/server/driver.ts`
  - `apps/server/src/provider/AntigravityInstallation.ts`
  - `apps/server/src/provider/CodexInstallation.ts`
  - `apps/server/src/provider/Drivers/AntigravityDriver.ts`
  - `apps/server/src/provider/Drivers/CodexManagedProvider.ts`
  - `apps/web/src/components/settings/ProviderSetupSection.tsx`
  - `apps/web/src/components/settings/ProviderInstanceCard.tsx`
  - `apps/mobile/src/features/settings/environment-maintenance.ts`
- **Non-Negotiable Invariants**:
  - Antigravity (managed and custom/PATH), Managed Codex, and Kiro CLI (via `https://prod.download.cli.kiro.dev/stable/latest/manifest.json` with copyable `kiro-cli update`) populate unified `ServerProvider.versionAdvisory`, and `server.refreshProviders` supports lightweight `refreshVersionChecks: true` to invalidate only latest-version caches without triggering model rediscovery or spawning `agy`.
  - Non-intrusive CLI version status UI across Web/Desktop and Mobile: provider card headers display quiet `vX.Y.Z · Up to date` (`已是最新`) when current, a soft info `Badge` (`↑ vA.B.C`) opening the update popover when behind latest, and a subtle `RefreshCwIcon` button for on-demand CLI update checks; Antigravity's Runtime row displays inline `vX.Y.Z · Up to date` or `vX.Y.Z → vA.B.C` with `Update to vA.B.C` without duplicating an extra update button in the Status row, and Mobile supports triggering managed provider updates directly from Environment Detail.

### 17. Agent Non-Interactive Runtime & Command Stall Watchdog

<!-- t4-lock: agent-noninteractive-watchdog -->

- **Status**: `Locked`
- **Surfaces**: Server, All Agent Providers (`Antigravity`, `Codex`, `Claude`, `Cursor`, `Muse`, `Kiro`, `Pi`, `OpenCode`, `Grok`, `fx`, `ACP Registry`)
- **Protected Paths**:
  - `packages/provider-core/src/server/nonInteractiveEnvironment.ts`
  - `apps/server/src/orchestration-v2/interactivePromptDetection.ts`
  - `apps/server/src/orchestration-v2/CommandStallWatchdog.ts`
- **Non-Negotiable Invariants**:
  - Agent provider spawns (never interactive user terminals in `apps/server/src/terminal/Manager.ts`) receive fail-fast non-interactive environment defaults (overriding host pagers, setting `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `NONINTERACTIVE=1`, `HOMEBREW_NO_AUTO_UPDATE=1`, `DEBIAN_FRONTEND=noninteractive`, `GH_PROMPT_DISABLED=1`, `PIP_NO_INPUT=1`, plus POSIX `SUDO_ASKPASS` / `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force` when unset) and an opt-outable POSIX fail-fast `sudo` PATH shim (only when real `sudo` exists in `PATH`) that preserves `request_secret`'s `sudo -S -p ''` flow while injecting `-n` on bare `sudo` invocations.
  - `ProviderSessionManager` runs a universal two-tier monotonic `CommandStallWatchdog` (15s per-command silence on detected interactive prompt morphology, 3m total command + thread silence; paused whenever approvals, user questions, or `secret_request` cards are pending in `ProjectionStore`, and skipped for `monitor` commands) that deduplicates per active turn, gently steers only non-interrupting steer-capable providers without echoing raw argv/stdout or persisting fake user bubbles, and falls back to a user-visible warning `system_notice` when steering is unsafe, unsupported, or declined.

### 18. Categorized Configurable `@` Mention Menu (Desktop / Web & Mobile)

<!-- t4-lock: configurable-at-mention-menu -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Client Runtime, Web, Desktop, Mobile
- **Protected Paths**:
  - `packages/client-runtime/src/composerThreadItems.ts`
  - `packages/client-runtime/src/composerModelMentions.ts`
  - `apps/web/src/components/chat/ComposerCommandMenu.tsx`
  - `apps/web/src/components/chat/useComposerMenuItems.ts`
  - `apps/mobile/src/features/threads/ComposerCommandPopover.tsx`
  - `apps/mobile/src/features/threads/use-composer-command-menu.ts`
  - `apps/mobile/src/features/settings/SettingsFollowUpRouteScreen.tsx`
- **Non-Negotiable Invariants**:
  - Per-device `mentionMenu` preferences (`threads`, `machines`, `files` in `always | search-only | off`; `models` in `all | favorites | search-only | off`, ordered monotonically left-to-right) with Desktop/Web defaults (`threads: "always"`, `machines: "always"`, `models: "favorites"`, `files: "off"`) and Mobile defaults (`threads: "always"`, `machines: "always"`, `models: "search-only"`, `files: "off"`).
  - Bare `@` immediately renders categorized sections (`Recent threads`, `Machines`, `Favorite models` / `Models`, `Files`) skipping empty categories; typing a query searches the full model catalog (unless `off`) with favorited models ranked first and marked with a star; disabling `files` (or `search-only` on bare `@`) skips workspace file search RPCs entirely.
  - On Mobile, thread rows use a two-line layout while machine and model rows stay compact single-line (left icon + label, right metadata + optional favorite star).
  - `@` thread mentions (`matchComposerThreadItems`) always rank current-machine threads ahead of linked remote machines (for both bare `@` and searched queries within real title matches) and sort matches by most recent activity (`updated_at`) rather than letting historical `opens` frequency or `USE_BOOST_LIMIT` ties bury newer threads.

### 19. Standalone Thread Popout Window, Codex-Style Context Menus & Usage Filter Refinements (Desktop / Web)

<!-- t4-lock: thread-popout-window-and-usage-filters -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Desktop, Web
- **Protected Paths**:
  - `apps/web/src/lib/popoutWindow.ts`
  - `apps/web/src/localApi.ts`
  - `apps/web/src/contextMenuFallback.ts`
  - `apps/web/src/components/usage/usageFilterSelection.ts`
  - `apps/web/src/components/usage/UsagePage.tsx`
- **Non-Negotiable Invariants**:
  - Sidebar thread context menu, Chat header thread menu, and Command Palette offer `Open in separate window` (`在独立窗口打开`), launching a compact dedicated chat window (`?window=chat`) without the left sidebar, right panel, or terminal drawer while keeping the chat timeline, composer, and toggleable `ThreadDetailsPanel` (`会话详情`), leaving the main window's sidebar thread list completely untouched, and deduplicating one native Electron window per `(environmentId, threadId)`.
  - Usage page environment dropdown omits the verbose shared-transcript-directory deduplication dump so the menu stays compact, and both environment & provider filter menus follow exclusive-from-All multi-select semantics: while `All` is checked, individual entries render unchecked; clicking an entry selects only that entry; clicking additional entries multi-selects them; unchecking the last entry (or selecting all) resets back to `All`.
  - Usage overview displays per-environment share (`Tokens by environment` / `Cost by environment` share bar with visible percentages when 2+ environments contribute, plus an `Environment` breakdown tab on both Web/Desktop and Mobile backed by deduplicated `MergedUsage.environments`).
  - Context menus across both Desktop and Web render the unified Codex-aligned frosted popover (`rounded-2xl` surface, `min-h-8` rows with concentric `10px` hover pills, `16px` `1.65`-stroke monochrome outline icons on every action including `window-plus` for `Open in separate window` and `eye` for `Mark unread`, and aligned leading spacers for any iconless sibling), rather than Electron's icon-stripping native `NSMenu` (while keeping native text-editing context menus in inputs/webviews intact).
  - Quoting an image via right-click (`Quote image`) or `ExpandedImageDialog` inserts the inline image chip AND immediately moves keyboard focus/caret into the composer without `ExpandedImageDialog`'s close handler pulling focus back to the timeline thumbnail.

### 20. Customizable Antigravity Quota Auto-Refresh Interval (Contracts, Server & Web/Desktop Settings)

<!-- t4-lock: antigravity-usage-probe-interval -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server, Web, Desktop
- **Protected Paths**:
  - `packages/contracts/src/settings.ts`
  - `apps/server/src/provider/antigravityCliUsage.ts`
  - `apps/server/src/provider/Drivers/AntigravityDriver.ts`
  - `apps/web/src/components/settings/ProviderSettingsForm.tsx`
- **Non-Negotiable Invariants**:
  - `AntigravitySettings.usageProbeIntervalMinutes` defaults to `"60"` (1 hour) and lets users choose safe auto-refresh intervals (`15`, `30`, `60`, `120`, `240`, `360`, `720`, `1440` minutes) to reduce Google account suspension risk.
  - The `Auto-refresh interval` selector in `ProviderSettingsForm` is shown only when `usageProbeMode === "auto"` (via `visibleWhen`) and preserves ascending option order with `defaultValue: "60"`.
  - Automatic failure backoff in `antigravityCliUsage.ts` never retries faster than the user's configured `usageProbeIntervalMinutes`.

### 21. Cross-Thread Automated Handoff & Wakeup (`T4 Thread Tasks`)

<!-- t4-lock: t4-thread-tasks -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server, MCP Tools, Orchestration V2, Provider Instructions, Evals
- **Protected Paths**:
  - `packages/contracts/src/t4/threadTask.ts`
  - `apps/server/src/t4/threadTasks/`
  - `apps/server/src/t4/wakes/`
  - `apps/server/src/t4/mcp/ThreadTaskToolkit.ts`
- **Non-Negotiable Invariants**:
  - Isolated local peer-thread handoff toolkit (`t4_thread_dispatch`, `t4_thread_unwatch`, `t4_thread_watch_list`) using `McpToolAccess.writesThreads` + `callerLinkOrigin` local refusal + `isListedThreadLineage && !isDelegatedAppThread` on both caller and target (zero changes to upstream `t3_thread_send` wire contracts and zero remote-forwarding bypass risk).
  - Durable reserve-before-dispatch in `T4Sqlite` migration `003_ThreadTasks` (`t4_thread_tasks`, per-round `t4_thread_task_rounds` with `(subscriber_thread_id, request_key)` idempotency, request fingerprint & 3-consecutive-failure circuit breaker, `t4_thread_task_wakes` frozen-payload outbox, and `t4_thread_causal_budget` tracking both outbound sends & inbound wakes across hops with `MAX_CHAIN_DEPTH = 5` and active dependency graph cycle check).
  - Event-driven `ThreadTaskReactor` with O(1) in-memory active watch routing, strict per-run attribution (explicit `queue` mode, `redirected` detection, `latestRestartContinuation` + `awaitRestartContinuation`, delayed `run.output-submitted` with `>8KB` `outputOmitted`), owned live runtime-request & `queue_held` blocking wakes, and post-commit non-blocking `ThreadStopObserver` (exported via `Orchestrator.layer` `provideMerge`) covering both `thread.stop` and `run.interrupt({ holdQueue: true })` with lock-free stop fencing & `NotificationAdmission`.
  - Wake delivery status records what happened (shared with #22 via `t4/wakes/WakeCancellation.ts`): withdrawing a `pending` wake voids it at once; a `committed` wake is invalidated at once but stays `committed` with a durable `cancel_queued` / `interrupt_raced` marker until the drain settles it—cancelling a queued run or interrupting an `interrupt_raced` started run records `voided`, while an already-executed run (or an accepted non-raced delivery whose run is gone) stays `committed` with `error_reason='executed'` so subsequent cancels, polls, and rounds skip it. Cancel, supersede, the next round, and cold start all drain.
  - Preserves Locked #7 (`agentMessageSenderNote: "off"`) and Locked #17 (`CommandStallWatchdog`) untouched.

### 22. Bot-Extensible External Watch Kernel & Zero-Token CI Run Watch (`T4 External Watches`)

<!-- t4-lock: t4-external-watches -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Source Control Core & GitHub Driver, Server, MCP Tools, Orchestration V2, Provider Instructions, Evals
- **Protected Paths**:
  - `packages/contracts/src/t4/externalWatch.ts`
  - `packages/source-control-github/src/server/gitHubWorkflowRuns.ts`
  - `apps/server/src/t4/externalWatches/`
  - `apps/server/src/t4/mcp/ExternalWatchToolkit.ts`
- **Non-Negotiable Invariants**:
  - Zero-token server-side external watch kernel in `T4Sqlite` migration `004_ExternalWatches` (`t4_external_watches`, `t4_external_watch_wakes` with foreign-key cascade and 7-day retention pruning) exposed via local-only MCP tools `t4_ci_watch`, `t4_ci_unwatch`, and `t4_ci_watch_list` (`McpToolAccess.actsAsCaller` / `readsAsCaller`, rejecting subagent, linked, non-live, and read-only callers).
  - Reuses the single shared `GitHubRest` quota reserve via `SourceControlDrivers` (`packages/source-control-github/src/server/driver.ts`), conditional `If-None-Match` HTTP 304 polling, and `PullRequestService.addressedProject` default repository resolution.
  - Strict failure and security policy: `rate-limited` (including local 10% reserve pauses) and transport/5xx errors are uncounted with backoff, while auth/404/forbidden/missing-tool failures transition to `unreadable` after 3 consecutive errors; workflow discovery enforces `headRepositoryFullName` matching (blocking fork PR hijacking) and excludes stale pre-registration completed runs when `headSha` is absent.
  - Approval-waiting wakes fire at most once per `(runId, runAttempt)` and, unless their run already executed, are voided/cancelled when terminal completes; TTL expiry performs one final non-ETag read; `thread.stop`, `run.interrupt({ holdQueue: true })`, `thread.archived`, and `thread.deleted` cancel active watches with lock-free Stop fencing and cold-start Stop recovery.
  - Active watches keep the 15s poll / 10m rehydrate cadence; with no active watch, pending wake, or due daily pruning, the background loop emits no trace spans, resumes the 15s cadence immediately on new work, and runs an untraced 2-minute database check to catch work or undrained markers the in-memory sets missed.
  - Interoperates cleanly with Phase 1 (`ThreadTaskReactor` checks `ExternalWatchReactor.hasActiveWatch` for `targetStillWaiting`, CI wakes never write `t4_thread_causal_budget` or reset Phase 1 `chainDepth`) and preserves Locked #7 (`agentMessageSenderNote: "off"`) and Locked #17 (`CommandStallWatchdog`).

### 23. Cross-Surface Active Waits & One-Click Unwatch (`T4 Active Waits`)

<!-- t4-lock: t4-active-waits -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server, Client Runtime, Web/Desktop (composer banner, sidebar badge, Task Board badge), Mobile (thread detail card, thread list pill), i18n
- **Protected Paths**:
  - `packages/contracts/src/t4/activeWait.ts`
  - `apps/server/src/t4/activeWaits/`
  - `apps/server/src/t4/T4Services.ts`
  - `packages/client-runtime/src/t4/activeWaits.ts`
  - `apps/web/src/state/activeWaits.ts`
  - `apps/web/src/components/chat/ActiveWaitsBanner.tsx`
  - `apps/mobile/src/state/activeWaits.ts`
  - `apps/mobile/src/features/threads/ActiveWaitsCard.tsx`
  - `apps/mobile/src/features/threads/ActiveWaitsRowPill.tsx`
- **Non-Negotiable Invariants**:
  - One read-only projection of Phase 1 peer-thread tasks (Locked #21) and Phase 2 CI watches (Locked #22) streamed over `t4.activeWaits.subscribe` (snapshot, then per-subscriber-thread `thread_updated` deltas) and gated by the optional `capabilities.activeWaits` flag, so older servers show nothing instead of erroring. `t4.activeWaits.unwatch` (single wait or `all`) requires `AuthOrchestrationOperateScope` in `CLIENT_GUARDED_RPC_SCOPES`, and clients hide Unwatch without it.
  - The locked Phase 1/2 services and reactors gain only additive `ActiveWaitBus.notify` calls after each committed state change, with no behavior change. Unwatch reuses their existing cancel paths, so stop fencing, wake outboxes and causal budgets stay untouched.
  - Per-thread derived atoms keep array identity for unchanged threads. Mobile list rows subscribe to their own primitive badge key (`threadActiveWaitsBadgeKeyAtom`) in a separate pill component and never pass the wait map through list data or `extraData`. The UI uses only static icons, with no continuous animation.
  - Unwatch all always asks for confirmation (web AlertDialog, mobile `Dialog.confirm`); mobile also confirms a single Unwatch. Failures are reported (web toast, mobile alert).

### 24. Non-Intrusive Magpie Usage Limit Source, Per-Provider Quota Source Selector & On-Demand Quota History

<!-- t4-lock: magpie-usage-limit-source -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server, Shared, Client Runtime, Web/Desktop, Mobile (including backward-compatible wire projection for un-updated mobile clients & iOS widgets)
- **Protected Paths**:
  - `apps/server/src/usage/magpieApi.ts`
  - `apps/server/src/usage/UsageLimitSources.ts`
  - `apps/web/src/components/settings/UsageProviderSettings.tsx`
  - `apps/web/src/components/settings/AddUsageLimitSourceDialog.tsx`
  - `apps/web/src/components/usage/usageLimitHistory.ts`
  - `apps/web/src/components/usage/UsageLimitsPooled.tsx`
  - `apps/mobile/src/features/usage/UsageLimitsPooled.tsx`
- **Non-Negotiable Invariants**:
  - Opt-in external `kind: "magpie"` usage limit source in `UsageLimitSources` (supporting `"auto"` local gateway discovery via `~/.config/magpie/gateway.json` + `/api/hello` with fallback to `127.0.0.1:3425`, or explicit remote URL + optional read-only Bearer key): periodic background polls strictly call `GET /v1/magpie/quotas?kept=1` (zero upstream vendor traffic), explicit manual refreshes call `GET /v1/magpie/quotas`, and Codex reset credits stay strictly read-only (`redeem: null`).
  - Per-provider `ProviderInstanceConfig.usageLimitSource` (`"auto" | "native" | "magpie"`, surfaced in `ProviderInstanceCard` only when a Magpie source is enabled): `"auto"` prefers Magpie as SSOT when readable and seamlessly falls back to native probes (preserving Antigravity's safe low-frequency probe); `"magpie"` skips native upstream usage probing in `ProviderRegistry` and omits native `usageLimits` on the wire; `"native"` ignores Magpie for that provider.
  - On-demand `t4.usageLimits.history` RPC (`capabilities.usageLimitHistory`) fetches `/v1/magpie/quotas/history` only when compact pace curves are rendered on `/usage`, filtering to each active reset cycle and downsampling to `<= 80` points per window (zero main WebSocket overhead), dual-keying Codex series by window kind and falling back to local samples for non-Magpie windows.
  - Backward compatibility via `magpieUsageLimitSources` client capability: `redactServerSettingsForClient` strips `kind: "magpie"` from `ServerSettings` for older clients, `serverUpdateSettings` preserves stored `usageLimitSource` pins when older clients edit provider instances, and `ws.ts` projects `kind: "magpie"` snapshots to `kind: "http"` when extra `quotaAccounts` are present (for `httpUsageLimitSources`-capable clients) or `kind: "cliproxy"` otherwise (never attaching `nextCreditId`) so un-updated Mobile clients and iOS Nowdex widgets immediately receive synced Magpie quotas without breaking schema decoding or showing broken redeem buttons.

### 25. Headless Background Server Auto-Update (`ServerAutoUpdater` & `t3 service auto-update`)

<!-- t4-lock: headless-server-auto-update -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server (`boot-service`), CLI (`t3 service auto-update`, `t3 service status`), Web/Desktop Settings, Mobile Settings, i18n
- **Protected Paths**:
  - `apps/server/src/cloud/ServerAutoUpdater.ts`
  - `apps/server/src/cloud/serverAutoUpdateConfig.ts`
- **Non-Negotiable Invariants**:
  - Runs exclusively when `capability === "boot-service"` (never on `desktop-managed` Electron servers or foreground `t3 serve`) and parks behind `ServerActivation` so trial startup and commit boundaries are never delayed.
  - Two-phase update flow: checks only the current release track (`cliReleaseChannelOf(currentVersion)`), stages via `ServerSelfUpdate.update({ stageOnly: true })` (SHA256 + preflight), and applies only after a continuous idle quiet window with zero active runs/tools/subagents, zero pending user-blocking requests (approvals, questions, link/secret requests), and (when `deferWhileTerminalsActive` is true) zero running terminal subprocesses. In `"auto"` mode, a 6-hour busy grace fallback applies only when `continueThreadsAfterServerUpdate` is enabled and neither blocking user requests nor active terminal subprocesses are present.
  - Rollback circuit-breaker persists failed `ServerSelfUpdateOutcome.targetVersion` in `runtime/auto-update-state.json` so a rolled-back version is never automatically retried until a strictly newer release is published.
  - Configurable live (zero-restart via `settings.json` watcher) from Web/Mobile Settings (`ServerSettings.serverAutoUpdate`), `t3 service auto-update [--mode|--interval|--idle-delay|--terminals|--reset]`, and environment overrides (`T3CODE_SERVER_AUTO_UPDATE_*`), while honoring `ManagedPolicy` update restrictions and mirrors.

### 26. Smart CJK Markdown Table Layout, Auto-Wide PNG Export, Expand Modal & Dimension Card View

<!-- t4-lock: smart-markdown-tables -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop, i18n
- **Protected Paths**:
  - `apps/web/src/components/chat/markdownTableLayout.ts`
  - `apps/web/src/components/chat/MarkdownTableCards.tsx`
  - `apps/web/src/components/chat/MarkdownTable.tsx`
  - `apps/web/src/components/chat/tablePng.ts`
  - `apps/web/src/t4-overrides.css`
- **Non-Negotiable Invariants**:
  - Pure render-time table analysis (`analyzeMarkdownTable`) computes East Asian visual widths (`CJK = 2`, `Latin = 1`) and allocates `<colgroup>` widths using P75 + square-root density weights with CJK-safe minimum floors (`table-layout: fixed` for non-math smart tables) so short Chinese label columns never shatter into 2-character vertical strips.
  - Compact 1–2 column tables fit cleanly at 100% width with no extra toolbar clutter and keep their natural compact PNG export dimensions; wide/multi-column tables (`>= 3` columns or exceeding lane comfort width) expand to a balanced scrollable width, pin column 0 (`position: sticky`) on wide horizontal scroll, softly wrap inline `code`, and add a subtle header tint + row hover highlight.
  - Multi-column tables expose **Card view / Table view** switching (`MarkdownTableCards`, 2-column adaptive grid that pairs short fields and promotes dense or trailing odd fields to full width with lossless Markdown/CSV/HTML/Chat/PNG export) and a wide **Expand table** dialog (`max-w-[min(94vw,80rem)]`).
  - `Copy as PNG` on multi-column/wide tables reflows offscreen (`renderMarkdownTableExportPng`) to a comfortable standalone width (up to 1200px) with sticky disabled and alternating row tinting so exported PNGs never inherit narrow chat-lane cramping or scrolled sticky overlays.

### 27. Composer Standalone-Line Citations with Inline Comment Preview

<!-- t4-lock: composer-citation-rows -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop, Mobile
- **Protected Paths**:
  - `apps/web/src/components/chat/AssistantCitationChip.tsx`
  - `apps/web/src/components/ComposerPromptEditorTiptap.tsx`
  - `apps/web/src/components/chat/ChatComposer.tsx`
  - `apps/web/src/t4-overrides.css`
  - `apps/mobile/src/lib/composerContext.ts`
  - `apps/mobile/src/features/threads/ThreadDetailScreen.tsx`
  - `apps/mobile/src/native/T3ComposerEditor.ios.tsx`
  - `apps/mobile/src/native/T3ComposerEditor.native.tsx`
  - `apps/mobile/modules/t3-composer-editor/ios/T3ComposerEditorView.swift`
  - `apps/mobile/modules/t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ContextChip.kt`
- **Non-Negotiable Invariants**:
  - Inserting an assistant citation via `citeAssistantText` (`ensureLeadingNewline: true` on Web/Desktop; `buildStandaloneAssistantCitationInsertion` in Mobile's `handleCiteAssistantText`, covering text, block, and image citations) places each new citation on its own line (`\n`) whenever preceding non-empty content exists on the current line (trimming trailing horizontal spaces before the caret), and on Web/Desktop canceling a newly inserted citation (`removeOnCancel.beforeNewline` / `replacedBefore`) cleanly undoes the paragraph break and restores the previous trailing whitespace.
  - Inside the composer (`AssistantCitationChip` on Web/Desktop; native `T3ComposerEditorView.swift` / `T3ContextChip.kt` on Mobile), each citation stays a single cohesive atomic node (no heavy card border/box) rendered on its own visual line with a circled 1-based ordinal badge (`①`, `②`, `③`), accent-colored quoted excerpt (`assistantCitationLabel` without duplicating/replacing with the comment), and normal foreground comment text flowing inline right beside it whenever a comment exists (including synced drafts from another device).

### 28. Narrow-Viewport Compact Single-Line Pill Composer

<!-- t4-lock: compact-pill-composer -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop (standalone/popout `< 640px` windows), Mobile Web
- **Protected Paths**:
  - `apps/web/src/components/chat/ChatComposer.tsx`
  - `apps/web/src/components/chat/ComposerSurface.tsx`
  - `apps/web/src/components/chat/ComposerControlsBar.tsx`
  - `apps/web/src/components/chat/ProviderModelPicker.tsx`
  - `apps/web/src/components/chat/useComposerMultilinePrompt.ts`
- **Non-Negotiable Invariants**:
  - On narrow viewports (`max-sm`, `< 640px`) when empty or single-line (no attachments, pending questions/approvals, voice dictation, or validation errors), the composer renders a `48px` full-capsule single-line pill (`data-chat-composer-pill="true"`, `rounded-full`) with the live `<ComposerPromptEditor>` mounted in place (zero focus jump, zero IME/cursor loss): left attach button (`📎`), middle single-line input, right provider icon-only trigger (`ProviderModelPicker` `iconOnly`, clicking still opens the full model picker) + circular send/stop button.
  - Wrapping past one line, inserting a newline, or adding attachments/voice/questions smoothly lifts the composer in place into the 2-row `rounded-2xl` card revealing the full model name, thinking level, and mic button, using compact-slot width hysteresis in `useComposerMultilinePrompt` to prevent expand/collapse oscillation when widening, and collapsing back to the single-line pill when shortened or cleared.

### 29. Remember Last Visited Settings Section

<!-- t4-lock: remember-last-settings-section -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop
- **Protected Paths**:
  - `apps/web/src/components/settings/lastSettingsSection.ts`
  - `apps/web/src/routes/_chat.settings.tsx`
  - `apps/web/src/components/settings/SettingsSidebarNav.tsx`
- **Non-Negotiable Invariants**:
  - Entering `/settings` (from sidebar icon, `⌘,`, macOS menu, or Command Palette) redirects via `readLastSettingsPath()` to the last visited valid Settings section persisted in `localStorage` (`t4code:last-settings-path`), falling back cleanly to `/settings/general` when unset, corrupted, or unsupported on the current surface, while following `movedSettingsPath` redirects and mapping detail subpages (`/settings/open-source-licenses` → `/settings/about`).
  - Only active committed/navigated Settings sections (`navPathname` in `SettingsContentLayout`) update the remembered path—hover/focus route preloads (`preloadRoute`) never overwrite it—and reopening Settings scrolls the active section into view in `SettingsSidebarNav` (`block: "nearest"`).

### 30. Mobile Markdown Block Long-Press Quote Menu & Resilient Live Activity Deep Links

<!-- t4-lock: mobile-markdown-block-quote-and-links -->

- **Status**: `Locked`
- **Surfaces**: Mobile (iOS & Android), Native `react-native-enriched-markdown` tarball
- **Protected Paths**:
  - `apps/mobile/deps/react-native-enriched-markdown-1.2.0-t3.19-t4quote1.tgz`
  - `apps/mobile/src/native/EnrichedMarkdownText.tsx`
  - `apps/mobile/src/native/HighlightedCodeBlock.tsx`
  - `apps/mobile/src/features/threads/UserMessageCitationCard.tsx`
  - `apps/mobile/src/features/threads/userMessageCitationSegments.ts`
  - `apps/mobile/src/lib/appLinking.ts`
  - `apps/mobile/src/widgets/AgentActivity.tsx`
  - `apps/mobile/src/widgets/AgentActivityWidget.tsx`
- **Non-Negotiable Invariants**:
  - Long-pressing any assistant Markdown block on mobile—blockquotes & admonitions, native code blocks, fallback `HighlightedCodeBlock` fences, tables, display math (`$$`), and fenced `math` blocks—shows **Cite / 引用** (`quote.bubble`) as the **first** context-menu item ahead of `Copy` and `Copy as Markdown` whenever `onCiteText` is provided, cleanly mapping the whole block back into the composer citation selector without adding `Cite` to non-citable surfaces (user messages or file previews).
  - Sent user messages on mobile (`UserMessageMarkdownContent` + `UserMessageCitationCard`) render each assistant citation like Desktop's `AssistantCitationEmbed`—a compact tappable rounded quote card showing up to 2 lines of the quoted assistant passage (opening `AssistantCitationSheet` on tap) followed directly below by the user's full untruncated manual `comment` in normal selectable bubble typography—instead of collapsing citations into single-line truncated pills.
  - Live Activity (`AgentActivity` / `AgentActivityWidget`) and app link routing (`normalizeAppLinkPath` in `appLinking.ts`) guarantee canonical `t4code://threads/<environmentId>/<threadId>` URLs across all Dynamic Island / Lock Screen banner regions (including `bannerSmall` and `expandedLeading`), rewrite legacy `/<envUuid>/<threadId>` links to `/threads/<envUuid>/<threadId>`, and include the active `threadId` in initial local arming cards so tapping from Notification Center or Dynamic Island never lands on `NotFound`.

### 31. Selection Toolbar Smart Side-Chat Quote (`Ask in side chat` / `Add to side chat`)

<!-- t4-lock: selection-side-chat -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop, i18n
- **Protected Paths**:
  - `apps/web/src/components/chat/AssistantSelectionToolbar.tsx`
  - `apps/web/src/components/chat/MessagesTimeline.tsx`
  - `apps/web/src/components/chat/useSideChat.ts`
  - `apps/web/src/components/ChatView.tsx`
  - `apps/web/src/lib/sideChatPane.ts`
- **Non-Negotiable Invariants**:
  - Selecting text in an assistant message on a main server thread with side chats available shows a unified frosted-glass capsule toolbar (`Cite` | smart side-chat action) separated by a hairline vertical divider.
  - When a side chat is already open and active in the right panel (`rightPanelOpen && activeRightPanelSurface.kind === "thread"` with `sideThreadKindOf === "side-chat"`), the action reads **Add to side chat** (`添加到侧边聊天`) and appends the citation on its own line into that open side chat's draft without forking a new tab, focusing the side chat composer at the end.
  - When no side chat is currently open/active, the action reads **Ask in side chat** (`在侧边聊天中提问`), forks a new side chat inheriting the parent thread's model and runtime mode, pre-fills the citation in the new side chat's composer, opens it in the right panel, and focuses its composer at the end.
  - Inside a side chat, subagent, or unsent draft thread, the toolbar stays single-action (`Cite` only) so side chats never nest.

### 32. Remove Hosted `app.t3.codes` Prompt Link Copy Actions

<!-- t4-lock: hide-hosted-prompt-link-copy -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop, Mobile
- **Protected Paths**:
  - `apps/web/src/components/chat/TimelineUserMessageRow.tsx`
  - `apps/web/src/components/CommandPalette.tsx`
  - `apps/mobile/src/features/threads/ThreadFeed.tsx`
- **Non-Negotiable Invariants**:
  - T4 Code does not expose **Copy prompt link** (or **Copy prompt link with repo and model**) actions that generate `https://app.t3.codes/new?prompt=...` URLs pointing to upstream's hosted web app—neither as link buttons beside user/automation message copy buttons on Web/Desktop, nor in the Web Command Palette, nor in the Mobile user-message copy long-press menu.
  - Plain text message copying (`MessageCopyButton` / `CopyTextButton`) remains intact on all surfaces.

### 33. Unified File, Diff & Terminal Selection Quote (`Cite` & Smart Side-Chat)

<!-- t4-lock: file-preview-selection-quote -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop, i18n
- **Protected Paths**:
  - `apps/web/src/components/SelectionActionCapsule.tsx`
  - `apps/web/src/components/files/fileSelectionQuote.ts`
  - `apps/web/src/components/files/FileSelectionToolbar.tsx`
  - `apps/web/src/components/files/FilePreviewPanel.tsx`
  - `apps/web/src/components/diffs/DiffSelectionToolbar.tsx`
  - `apps/web/src/components/DiffPanel.tsx`
  - `apps/web/src/components/ThreadTerminalDrawer.tsx`
  - `apps/web/src/components/PersistentThreadTerminals.tsx`
  - `apps/web/src/components/chat/RightPanelSurfaceContent.tsx`
  - `apps/web/src/components/ChatView.tsx`
- **Non-Negotiable Invariants**:
  - Selecting text in the right-panel file preview (rendered Markdown, editable code editor, read-only source preview, and other text/document previews), right-panel Diff view (`DiffPanel`), or bottom/right-panel Terminal (`ThreadTerminalDrawer`) shows the unified frosted-glass dual-button capsule toolbar (`Cite` | smart side-chat action) via `SelectionActionCapsule` matching Lock #31 (`AssistantSelectionToolbar`).
  - Clicking **Cite** (`添加到对话`) inserts a compact `review-comment` chip (for files/diffs, with file path, line range, and selected excerpt) or `terminal` chip (for terminals, with terminal label, line range, and output) into the main chat composer draft and focuses the main composer—without changing wire contracts, stealing terminal focus while typing, or interfering with line-gutter inline review comments.
  - Clicking the side-chat action inserts the same chip into an already-open side-chat tab (`Add to side chat` / `添加到侧边聊天`, switching to that tab) or forks a new side chat (`Ask in side chat` / `在侧边聊天中提问`) when no side-chat tab is open, and focuses the side chat composer at the end.

### 34. Antigravity Global User MCP Config Reuse with Isolated Helper Profile

<!-- t4-lock: antigravity-user-mcp-config -->

- **Status**: `Locked`
- **Surfaces**: Server (Antigravity provider & text generation)
- **Protected Paths**:
  - `apps/server/src/provider/antigravityAuthSupport.ts`
  - `apps/server/src/provider/Drivers/AntigravityDriver.ts`
  - `apps/server/src/textGeneration/AntigravityTextGeneration.ts`
- **Non-Negotiable Invariants**:
  - Antigravity's private `GEMINI_HOME` links (Unix/macOS) or copies (Windows) the user's global `~/.gemini/config/mcp_config.json` (falling back to `~/.gemini/antigravity/mcp_config.json`) into `<profileDirectory>/config/mcp_config.json`, smoothly replacing 0-byte or empty `{"mcpServers":{}}` placeholders created by the Agy CLI while preserving any non-empty profile-local override and keeping T4's injected `t3-code` ACP MCP server intact.
  - Lightweight Antigravity helpers (thread title generation and prompt suggestions) run inside a scoped isolated helper `GEMINI_HOME` (`prepareAntigravityHelperProfile`) that links only `antigravity-acp` credentials/sessions and writes an empty `{"mcpServers":{}}` `config/mcp_config.json`, so external user MCP servers never block or slow down helpers while `hooks.json` remains guarded.

### 35. Update Everything Dialog Visual Redesign (Single-Line Pills & Stacked Provider Accordion)

<!-- t4-lock: update-everything-dialog-redesign -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop
- **Protected Paths**:
  - `apps/web/src/components/sidebar/UpdateEverythingDialog.tsx`
  - `apps/web/src/components/sidebar/useUpdateEverything.ts`
  - `apps/web/src/components/sidebar/updateEverything.logic.ts`
- **Non-Negotiable Invariants**:
  - `UpdateEverythingDialog` uses a widened `sm:max-w-2xl` single-line table layout: machine cells show `EnvironmentMachineIcon` + name; the `T4 Code` column is always populated with matching `h-6.5 rounded-full` pills (blue `↑ vX.Y.Z` for updates, soft muted pill with emerald check `✓ vX.Y.Z` for up-to-date machines, soft `Skipped` pill for skipped machines) with full role/version transitions in hover tooltips instead of stacked multi-line text.
  - Auxiliary status indicators (`restarts last`, running thread count pill) render in a dedicated right-aligned `Status` column shown only when at least one row has a status.
  - Provider updates render as `rounded-full` brand-icon pills (`ProviderInstanceIcon`): 1–2 providers display side by side, while 3+ providers use a later-overlaps-earlier (`z-index: index + 1`) single-line accordion stack where only the last pill shows its full name by default and hovering/focusing any icon expands that pill in place while collapsing the others (without floating popovers).

### 36. Unified Assistant Image Citation (Numbered Badges, Inline Comment Popover & Mobile Chip Parity)

<!-- t4-lock: assistant-image-citation -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Shared, Web, Desktop, Mobile, i18n
- **Protected Paths**:
  - `packages/contracts/src/assistantCitations.ts`
  - `packages/shared/src/assistantCitations.ts`
  - `apps/web/src/lib/assistantTextSelection.ts`
  - `apps/web/src/components/chat/AssistantCitationSource.tsx`
  - `apps/web/src/components/chat/AssistantCitationChip.tsx`
  - `apps/web/src/components/chat/AssistantCitationCommentEditor.tsx`
  - `apps/web/src/components/chat/ChatMarkdownMedia.tsx`
  - `apps/web/src/components/chat/ChatComposer.tsx`
  - `apps/web/src/t4-overrides.css`
  - `apps/mobile/src/state/mediaActions.ts`
  - `apps/mobile/src/features/threads/ThreadFeed.tsx`
  - `apps/mobile/src/features/threads/ThreadDetailScreen.tsx`
  - `apps/mobile/src/features/threads/UserMessageCitationCard.tsx`
  - `apps/mobile/src/components/AssistantCitationSheet.tsx`
- **Non-Negotiable Invariants**:
  - `AssistantCitation` (`t3-citation://v1/...`) carries optional `image: { name, index, ref? }` metadata so quoted assistant images share the exact same sequential numbering (`1, 2, 3...`), comment binding, provider expansion (`<assistant_citations>`), and cross-device synced drafts as text citations.
  - On **Web/Desktop**, quoting an image inside an assistant message (via the hover bottom-right quick-cite button or right-click **Quote image** / `引用图片`) attaches the image file for the multimodal model (`skipImageInlineChip: true`), inserts the unified citation chip, shows a sequential blue numbered badge + blue outline on the image, and immediately opens the inline comment popover anchored to the image; clicking the badge reopens the comment editor, and clicking a sent image citation card jumps back to and pulses the cited image.
  - On **Mobile**, quoting an image inside an assistant message attaches the image file (`appendReference: false`) and inserts the unified inline citation chip directly into the bottom composer with keyboard focus (matching Mobile's native text citation flow), with tap-to-edit via `AssistantCitationSheet` and unified image + comment cards in sent user messages (`UserMessageCitationCard`).

### 37. Usage Model Breakdown Redesign (Model vs Harness Separation & Bare Vendor Icons)

<!-- t4-lock: usage-model-breakdown -->

- **Status**: `Locked`
- **Surfaces**: Shared, Mobile (iPhone & iPad), Web, Desktop
- **Protected Paths**:
  - `packages/shared/src/usageModelPresentation.ts`
  - `apps/mobile/src/features/usage/UsageBrandIcon.tsx`
  - `apps/mobile/src/features/usage/UsageRouteScreen.tsx`
  - `apps/web/src/components/usage/UsageBrandIcon.tsx`
  - `apps/web/src/components/usage/UsagePage.tsx`
  - `apps/web/src/components/usage/UsageModelDialog.tsx`
- **Non-Negotiable Invariants**:
  - `parseUsageModelDisplay` formats raw model IDs into human-friendly display names (`gemini-4-neon` → `Gemini 4 Neon`, `claude-opus-5-5` → `Claude Opus 5.5`, `gpt-6.2-sol` → `GPT-6.2-Sol`, `group/auto-claude-haiku-5-5` → `Claude Haiku 5.5` with muted monospace `routePrefix: "group/auto"`) and matches the vendor brand icon against the **model family** first (so e.g. `gemini-4-neon` invoked via Claude Code still displays the Gemini logo).
  - Model vendor icons (`UsageModelVendorIcon`) render **bare** (no gray background tile/box), matching `ProviderIcon` across the rest of T4 Code, with monochrome icons inheriting `text-foreground` / `dark:invert` and falling back to the harness provider icon when unrecognized.
  - Usage → Breakdown → Model rows clearly separate the two concepts—**Model** (left bare vendor icon + top-line friendly name + optional monospace route prefix) vs **Harness** (second line `● <Harness Name> · <Share>` + slim relative progress bar tinted with the harness provider color)—with clean right-aligned stacked `tabular-nums` primary/secondary metrics on Mobile (1-col & 2-col with clean odd-row divider handling) and aligned model cell + dialog title presentation on Web/Desktop.

### 38. Server-Atomic Safe Kill, ActiveWait Protection & Cross-Surface Needs Decision (`T4 Thread Lifecycle`)

<!-- t4-lock: t4-thread-lifecycle-safe-kill -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server (`ThreadLifecycleService`, `ThreadSettlementService` & `StorageCleanup` ActiveWait guards), Client Runtime, Web/Desktop (`/board` Safe Kill + Waiting age, `useThreadActions`), Mobile (`ThreadListFilters` Needs decision pill, `useThreadListActions` Safe Kill), i18n
- **Protected Paths**:
  - `packages/contracts/src/t4/threadLifecycle.ts`
  - `apps/server/src/t4/lifecycle/ThreadLifecycleService.ts`
  - `packages/client-runtime/src/t4/threadLifecycle.ts`
  - `apps/web/src/state/threadLifecycle.ts`
  - `apps/web/src/components/t4/lifecycle/SafeKillDialog.tsx`
  - `apps/mobile/src/state/threadLifecycle.ts`
- **Non-Negotiable Invariants**:
  - `ThreadSettlementService` and `StorageCleanup` both query `ActiveWaitService.hasActiveWait` (fail-closed) so threads with active T4 peer-thread or CI waits are never auto-settled or stripped of their worktrees while waiting.
  - `t4.lifecycle.inspectKill` (`AuthOrchestrationReadScope`) and `t4.lifecycle.safeKill` (`AuthOrchestrationOperateScope`, plus server-enforced `AuthSourceControlWriteScope` when removing worktrees), gated by `capabilities.threadSafeKill`, inspect dirty files, unmerged commits (`merge-base --is-ancestor`), detached HEAD, paused git operations, unpushed submodules, shared worktrees, project root checkouts, open terminals, live provider sessions, and active waits/dispatched peer targets, then execute atomic `Stop → drain active waits (+ optional interruptDispatchedTargets) → archive/delete → linked worktree removal` under `withWorkspaceLease` with server-side `confirmation_required` enforcement.
  - Web/Desktop `/board` (`TaskBoardPage.tsx`, preserving all Lock #3 invariants) surfaces waiting-age badges on `attention` cards and a hover Safe Kill button opening `SafeKillDialog`; `useThreadActions.deleteThread` upgrades worktree deletion to `inspectKill` + `safeKill` when `capabilities.threadSafeKill === true`.
  - Mobile (`ThreadListFilters.tsx` + `HomeScreen.tsx`, preserving Lock #5 bottom 5-tab dock untouched) adds a `Needs decision` Liquid Glass filter pill (with count badge and Reset `×` support), and `useThreadListActions.confirmDeleteThread` inspects and runs atomic `safeKill` for worktree-backed threads so deleting from Mobile cleanly removes linked worktrees instead of orphaning them.

### 39. T4 Plugin Center (`T4 Plugins`)

<!-- t4-lock: t4-plugin-center -->

- **Status**: `Locked`
- **Surfaces**: Contracts, Server (`T4PluginService`, `T4PluginRunner`, `T4PluginCacheStore`), Client Runtime (`T4PluginLinkBatcher`), Web/Desktop (`/plugins`, `/settings/plugins`, `PluginExternalLink`, `PluginCenterPage`), Mobile (`SettingsPluginsRouteScreen`, `useEnrichedLinkVariants` hook without touching locked `EnrichedMarkdownText.tsx`), i18n
- **Protected Paths**:
  - `packages/contracts/src/t4/plugin.ts`
  - `packages/client-runtime/src/t4/plugins.ts`
  - `apps/server/src/t4/plugins/`
  - `apps/web/src/state/plugins.ts`
  - `apps/web/src/components/t4/plugins/`
  - `apps/web/src/routes/_chat.plugins.tsx`
  - `apps/web/src/routes/_chat.settings.plugins.tsx`
  - `apps/mobile/src/state/plugins.ts`
  - `apps/mobile/src/features/settings/SettingsPluginsRouteScreen.tsx`
- **Non-Negotiable Invariants**:
  - Declarative contribution points (`t4-plugin.json`) + server-side isolated `exec` subprocess runtime (JSON-RPC 2.0 over stdio, process-group timeout cleanup, env whitelist excluding tokens, circuit breaker, `T4_PLUGINS_DISABLED=1` kill switch) + isolated external storage under `<stateDir>/plugins/` (`t4-registry.json`, `packages/`, `data/<id>/cache.sqlite`, `data/<id>/config.json`, `logs/<id>.log`) with zero mutation of chat messages or `statev2.sqlite` / `t4.sqlite`.
  - Standard T4 Code builds ship with an empty built-in plugin catalog (`getBuiltinPluginBundles() => []`); third-party or organization-specific plugins are installed externally via `inspectLocal` hash verification (`expectedPackageHash`) + explicit trust approval. Corrupted registries are backed up without resurrecting disabled or uninstalled plugins.
  - Link-resolver plugins resolve bare URLs in batches into native icons, titles, and hover metadata cards while preserving original URLs via `data-markdown-copy` on bare links and preserving custom markdown link labels.
  - Plugin Center is reachable from both the Main Sidebar (`/plugins`) and Settings (`/settings/plugins`, Mobile Settings → Plugins), gated by `capabilities.plugins`.

### 40. Mobile Pending Q&A Redesign & Option + Supplement Coexistence

<!-- t4-lock: mobile-qa-redesign -->

- **Status**: `Locked`
- **Surfaces**: Mobile (iPhone & iPad), Server (Antigravity elicitation note routing)
- **Protected Paths**:
  - `apps/mobile/src/features/threads/mobilePendingUserInput.ts`
  - `apps/mobile/src/features/threads/PendingUserInputCard.tsx`
  - `apps/mobile/src/features/threads/QuestionAttachments.tsx`
  - `apps/mobile/src/features/threads/QuestionAnswerHistory.tsx`
  - `apps/mobile/src/features/threads/pendingUserInputLayout.ts`
- **Non-Negotiable Invariants**:
  - Selecting an offered option and typing in the input below **coexist** without clearing each other: tapping an option keeps any typed supplementary note (placeholder switches to `Add a note (optional)` / `补充说明（可选）`), tapping an active single-select option again deselects it, and submitting combines option(s) + supplementary text via `<option>\n\n<note>` (single-select) or appending `\n\n<note>` to the last selected value (multi-select), routed cleanly to `qN_other` in `AntigravityProtocol` and resolved cleanly by `getQuestionAnswerText`.
  - Pending questions use a restrained monochrome iOS layout: single-row header with quiet `answered / total` counter, hairline dividers + `1 · header` numbering between questions (no nested gray cards), grouped iOS option container (`rounded-2xl border border-border bg-card`) with monochrome ink checkmark circles/boxes, adaptive max height (`expandToFullAvailableHeight` for multi-question/long prompts), and a single-line `rounded-[22px]` composer pill with bare inline `+` attachment button on the left.
  - Chat timeline expanded Q&A (`QuestionAnswerHistory`) separates questions with hairline dividers and `1.`/`2.` numbering, keeps questions muted (`text-foreground-muted`), and highlights user answers with a left accent hairline (`border-l-2 border-border`) and primary-ink text (`font-t3-medium text-foreground`), splitting primary choice and supplementary note onto separate lines when present.

### 41. iOS Alternate App Icon Switcher (Blueprint Default)

<!-- t4-lock: ios-alternate-app-icons -->

- **Status**: `Locked`
- **Surfaces**: Mobile (iOS — iPhone & iPad)
- **Protected Paths**:
  - `apps/mobile/plugins/withIosAlternateAppIcons.cjs`
  - `apps/mobile/src/native/native-app-icon.ts`
  - `apps/mobile/src/features/settings/appearance/sections/AppIconAppearanceSection.tsx`
  - `assets/light/app-icon.icon`
- **Non-Negotiable Invariants**:
  - Production iOS builds default to the **Blueprint** (`assets/dev/app-icon.icon`) Liquid Glass app icon and bundle three alternate native `.icon` sets (`AppIconBlack`, `AppIconNightly`, `AppIconLight`) via `withIosAlternateAppIcons.cjs` (`ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES` + `ASSETCATALOG_COMPILER_INCLUDE_ALL_APPICON_ASSETS = YES`).
  - Settings → Appearance exposes a 4-icon iOS switcher (`AppIconAppearanceSection`) backed by `T3NativeControlsModule.getAlternateIconState` / `setAlternateIconName`, degrading gracefully (hidden without crashing) on older native binaries running an OTA before the native build is installed.

### 42. Native Desktop/Web UI Text Selection Guard (`user-select: none` Chrome + Content Allowlist)

<!-- t4-lock: native-ui-user-select -->

- **Status**: `Locked`
- **Surfaces**: Web, Desktop (Electron)
- **Protected Paths**:
  - `apps/web/src/t4-overrides.css`
  - `apps/web/src/t4-native-selection.browser.test.tsx`
- **Non-Negotiable Invariants**:
  - `apps/web/src/t4-overrides.css` sets `user-select: none` on `html, body` and interactive chrome (`button`, `[role="button"]`, `[role="tab"]`, `[role="menuitem"]`, `[role="option"]`, `kbd`) inside `@layer base` so app UI chrome feels native rather than web-selectable, while Tailwind utilities (`select-none`, `select-text`) and unlayered rules in `index.css` still take precedence without `!important`.
  - Selectable content surfaces remain explicitly `user-select: text`: text inputs/textareas/`contenteditable`/`.composer-tiptap`/`.ProseMirror`, `.chat-markdown`, `[data-assistant-citation-source]`, `article`, `diffs-container` (so `@pierre/diffs` Shadow DOM inherits selectable text), `[data-preview-row]`, `pre`, non-control `code`, non-sidebar `[data-slot="alert-description"]`, interactive file-path tooltips (`MarkdownFileLink`, `ComposerPromptEditorTiptap`, `UserMessageContextChips`), revealed `RedactedSensitiveText`, command outputs, queued message previews, plain-text PR comments, file preview Select-All containers (`VirtualTablePreview`, `ChunkedMarkdown`, `BinaryViewer`), and Project Todo body previews.
