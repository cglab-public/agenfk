```text
                     ______           ______   _  __
     /\             |  ____|         |  ____| | |/ /
    /  \      __ _  | |__     _ __   | |__    | ' /
   / /\ \    / _` | |  __|   | '_ \  |  __|   |  <
  / ____ \  | (_| | | |____  | | | | | |      | . \
 /_/    \_\  \__, | |______| |_| |_| |_|      |_|\_\
              __/ |
             |___/
```

# AgEnFK: Agentic Engineering Framework

Welcome to **AgEnFK**, a high-reliability, measurable, and visual framework designed to turn "Vibe Coding" into rigorous **Agentic Engineering**. AgEnFK enforces a structured workflow that bridges the gap between autonomous AI agents and professional software engineering practices.

---

## Table of Contents

- [Overview](#overview)
- [How do I use AgEnFK?](#how-do-i-use-agenfk)
- [Supported Platforms](#supported-platforms)
- [Installation & Setup](#installation--setup)
  - [Post-Install Steps](#post-install-steps)
  - [Rules Scope — Global vs Project](#rules-scope--global-vs-project)
  - [Pausing & Resuming Integrations](#pausing--resuming-integrations)
  - [Uninstalling AgEnFK](#uninstalling-agenfk)
- [Multi-Project Support](#multi-project-support)
- [GitHub Issues Sync](#github-issues-sync)
- [Corporate Hub](#corporate-hub)
- [Airlock (sandboxed agent sessions)](#airlock-sandboxed-agent-sessions)
- [Architecture Deep Dive](#architecture-deep-dive)
- [Release Channels (`beta` and `main`)](docs/RELEASES.md)
- [Custom Workflow Flows](#custom-workflow-flows)
- [Quick Start](#quick-start)
- [Operation Modes](#operation-modes)
- [Telemetry](#telemetry)
- [FAQ](#faq)

---

## Overview

AgEnFK is built on six core mandates to ensure your AI-assisted development is consistent and high-quality:

*   **Agile**: Uses Epics, Stories, Tasks, and Bugs as first-class workflow items.
*   **Measurable**: Automatically tracks input/output tokens and models used for every single unit of work.
*   **Visual**: A real-time, hierarchical Kanban board provides instant oversight of the entire project state.
*   **Repeatable**: Uses standardized tools, prompt protocols, and context engineering to make AI behavior deterministic.
*   **Reliable**: Enforces mandatory verification (build/lint/test) before any work is declared "Done".
*   **Flexible**: Plugin-based architecture with support for MCP (Model Context Protocol), usable across multiple AI coding agents.

## How do I use AgEnFK?

The core experience is simple: you describe what you want in plain language, and AgEnFK turns it into a structured, verified workflow. Here is what happens end-to-end using the default flow (TODO → IN_PROGRESS → REVIEW → TEST → DONE).

### 1. You make a request

Open your AI coding agent (Claude Code, [pi](https://pi.dev), Opencode, Gemini CLI, etc.) and invoke the skill followed by what you need — `/agenfk` in most clients, `/skill:agenfk` in pi, `$agenfk` in Codex:

```
/agenfk Add a retry mechanism to the API client with exponential backoff
```

The agent reads your request, classifies it (Task, Story, or Epic depending on complexity), and creates a card on the Kanban board in the **TODO** column.

### 2. The agent plans and codes

The agent advances the card to **IN_PROGRESS** and begins implementation. It explores your codebase, understands the context, writes the code, and logs progress comments on the card as it goes — giving you full visibility on the Kanban dashboard.

### 3. Build verification

Once the implementation is complete, the agent moves the card to **REVIEW** and performs a self-review of every file it modified. It then runs your project's build command (e.g. `npm run build`, `cargo build`) to verify the code compiles cleanly.

### 4. Test verification

The card advances to **TEST**, where AgEnFK runs your project's full test suite using the configured `verifyCommand`. If tests fail, the card does not reach DONE: it stays on TEST and the agent fixes the issues and verifies again — no manual intervention needed.

### 5. Done

When all verification passes, the card moves to **DONE**. The agent stages the work that belongs to the card, the server commits it, and the agent pushes the branch. You get a summary of everything that was implemented, and can choose to cut a release, start a new task, or keep iterating.

---

This default flow is the main workflow, but AgEnFK is designed to adapt to how **you** work — not the other way around.

**Define your own flows.** The default pipeline is just a starting point. You can create custom flows with any steps and exit criteria you need — for example, a BDD flow (TODO → WRITE_TESTS → IMPLEMENT → REVIEW → DONE) or a minimal flow (TODO → CODING → DONE). Share your flows with the community via the [AgEnFK Community Registry](https://github.com/cglab-public/agenfk-flows), and download flows published by other engineers — all from the Flow Editor in the Kanban UI. See [Custom Workflow Flows](#custom-workflow-flows) for details.

**Bring your own cards.** You don't have to start every task from a chat prompt. Import cards from **JIRA** or **GitHub Issues** to pull work items directly into your AgEnFK board (see [GitHub Issues Sync](#github-issues-sync)), or create and organise cards manually on the **Kanban dashboard** using drag-and-drop — then let the agent pick them up when you're ready.

## Supported Platforms

| Platform | Support Level | Enforcement | Notes |
|---|---|---|---|
| **Claude Code** | Fully Supported | PreToolUse hooks (mechanical) | Automatic blocking of workflow violations; gatekeeper + mcp-enforcer hooks install even in CLI-only mode |
| **[pi](https://pi.dev)** (0.79+) | Fully Supported | Native extension (mechanical) | `~/.pi/agent/extensions/agenfk.ts`, auto-loaded via jiti (no build, no `node_modules`). Full enforcement parity with Claude Code — pre-edit gatekeeper + bash mcp-enforcer + PR-sizing reminder, all delegating to the same `~/.agenfk/bin/*.mjs` scripts. Resolves the model deterministically — primarily from pi's `~/.pi/agent/settings.json` `defaultModel`, with `ctx.getModel()` when pi exposes it live — so PR events carry the real model id + `harness=pi` |
| **[Oh My Pi](https://omp.sh)** (`omp`) | Fully Supported | Native extension (mechanical) | `~/.omp/agent/extensions/agenfk.ts`: the pi extension, loaded from omp's own folder, with the same gatekeeper, mcp-enforcer and PR-sizing reminder. Sessions, subagents included, are reported as `omp` and their token usage is read from `~/.omp/agent/sessions` and each `--profile`'s (not from a folder moved with `PI_CODING_AGENT_DIR` or `XDG_DATA_HOME`). Airlock runs it with `agenfk airlock omp` |
| **Opencode** | Fully Supported | CLI + skill integration | Native slash commands and skill system; MCP optional (`--with-mcp`) |
| **Google Gemini CLI** | Fully Supported | CLI + workflow rules | Native slash commands and skill system; MCP optional (`--with-mcp`) |
| **Antigravity CLI** (`agy`) | Fully Supported | Plugin hooks (mechanical) | `~/.gemini/config/plugins/agenfk-plugin`: CLI-first rules, skills, and hooks that deny edits with no active task and the direct-DB / `curl localhost` routes; MCP optional (`--with-mcp`) |
| **Cursor** | Experimental | Instructional (`.mdc` rules) | `alwaysApply: true` rule file |
| **OpenAI Codex CLI** | Fully Supported | CLI + skills | Skills invoked via `$agenfk` (type `$` in Codex to browse); `AGENTS.md` workflow rules; MCP optional (`--with-mcp`) |

> All platforms drive the workflow through the **`agenfk` CLI** by default — MCP is opt-in everywhere via `--with-mcp` (see [Installation & Setup](#installation--setup)). **Claude Code**, **[pi](https://pi.dev)**, **[Oh My Pi](https://omp.sh)** and **Antigravity CLI** are the clients with *mechanical* enforcement: Claude Code via PreToolUse hooks, pi and Oh My Pi via a native in-process extension, Antigravity via its plugin's PreToolUse hooks. All four block edits when no AgEnFK task is active and block the direct-DB / `curl localhost` bypass routes. Cursor remains experimental because it relies on instructional rules without mechanical enforcement hooks. Codex CLI accesses skills with `$skill-name` (not `/`).

## Installation & Setup

AgEnFK installs with a single command — no cloning required:

```bash
npx github:cglab-public/agenfk
```

This will:
*   Download the framework directly from GitHub.
*   Install all dependencies and build the full stack.
*   Symlink the **`agenfk`** CLI to `~/.local/bin` for global access — this is the primary, fully server-enforced interface for the entire workflow.
*   Install **workflow rules** into each detected platform (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.mdc` for Cursor).
*   Install the **`/agenfk`** and **`/agenfk-release`** slash commands and the **Agent Skills** in your AI editors (including the universal skills at `~/.agents/skills/`, which [pi](https://pi.dev) loads natively).
*   Install the **[pi](https://pi.dev) native extension** to `~/.pi/agent/extensions/agenfk.ts` when pi is detected — auto-loaded via jiti, giving pi the same mechanical enforcement as Claude Code. [Oh My Pi](https://omp.sh) gets the same extension at `~/.omp/agent/extensions/agenfk.ts` when `omp` is detected.
*   Configure the **`start:services`** Node script to launch the API and Web UI.

> **AgEnFK is CLI-only by default.** The `agenfk` MCP server is **not** registered on install. MCP is opt-in:
> *   `npx github:cglab-public/agenfk --with-mcp` — also register the MCP server with every detected client.
> *   `npx github:cglab-public/agenfk --no-mcp` — force CLI-only (and unregister any previously registered agenfk MCP server).
>
> Your choice is persisted in `~/.agenfk/config.json` and honored on every upgrade, so you only need to pass the flag once. You can also flip it later per-platform with `agenfk integration install <platform> --with-mcp` / `--no-mcp`. When MCP tools are present, agents may use them interchangeably with the CLI — the CLI commands remain the canonical, equivalent path.

> **Requirements**: Node.js 22.13+ (23.5+ on the Node 23 line), git, and npm. To create GitHub releases, install the [gh CLI](https://cli.github.com/).

**To update**, run the same command again — npm will fetch the latest from GitHub and re-run setup. A default (no `--with-mcp`) upgrade cleanly unregisters any stale agenfk MCP server, so you never end up in a half-state.

### Post-Install Steps

After installation, complete the setup:

1.  **Restart your AI editor** (Opencode, Cursor, Codex, and Gemini CLI need a restart to pick up MCP if you opted in; [pi](https://pi.dev) needs a restart to load its native extension).
2.  **Start the services** in a dedicated terminal — this keeps the API and Web UI running in the background:
    ```bash
    agenfk up
    ```
    This launches the server on `http://localhost:3000`, which serves both the API and the Kanban board. The
    board starts, stops and restarts with it (an upgrade's restart included).

    To access the dashboard through a reverse proxy or tunnel, publish that one
    origin (for example, `https://agenfk.example.com` → `localhost:3000`). The
    dashboard uses same-origin API and WebSocket URLs. Protect remote access
    with authentication; the dashboard can modify workflow data.

    Allow the public hostname when starting or restarting the services:

    ```bash
    AGENFK_UI_ALLOWED_HOSTS=agenfk.example.com agenfk restart
    ```

    Multiple hostnames can be supplied as a comma-separated list.

    Set `VITE_API_URL` at build time only when the API is intentionally hosted
    on a separate origin.
3.  **Service Lifecycle**: Manage your installation with the following commands:
    *   `agenfk upgrade`: Fetch the latest release and auto-restart services.
    *   `agenfk upgrade --beta`: Opt-in to pre-release/beta versions.
    *   `agenfk restart`: Quickly cycle both the API and UI.
    *   `agenfk down`: Stop all running AgEnFK processes.
    *   `agenfk health`: Verify configuration, database, and connectivity.
    *   `agenfk integration list`: Show the supported editor and agent integrations.
    *   `agenfk pause <platform>`: Temporarily disable a specific integration (removes MCP config and skills). Use `all` to pause every integration.
    *   `agenfk resume <platform>`: Re-enable a previously paused integration. Use `all` to resume everything.
4.  **Initialize a project** — go to any repository and type `/agenfk` in your AI editor to link it to the framework.

### Rules Scope — Global vs Project

During first install, AgEnFK asks where workflow rules (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `agenfk.mdc`) should be installed:

*   **Global** (default) — rules go to `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, etc. They are picked up automatically by every AI coding tool, across all repositories — no per-repo setup needed.
*   **Project** — rules go to `.claude/CLAUDE.md`, `AGENTS.md` in the project root, etc. Scoped to the current repository only. You must install rules in each repo you want AgEnFK to manage.

Your choice is saved in `~/.agenfk/config.json` and respected on every upgrade. To manage rules after installation:

```bash
agenfk skills install            # install rules & skills globally (default)
agenfk skills install --project  # install into the current repo (uses git root)
agenfk skills uninstall          # remove global rules & skills (default)
agenfk skills uninstall --project  # remove project-scoped rules & skills
agenfk skills status             # show current scope (global, project, or none)
```

Switching automatically removes rules from the old location and installs them in the new one.

### Pausing & Resuming Integrations

You can temporarily disable one or all editor integrations without fully uninstalling AgEnFK. This is useful when you want to stop AgEnFK from appearing in a specific AI editor without losing your configuration or workflow data.

**Pause** removes the MCP server registration and all AgEnFK skills/slash commands from the target editor. The framework itself (server, database, CLI) continues running normally.

```bash
# Pause a single integration
agenfk pause claude
agenfk pause opencode
agenfk pause cursor
agenfk pause codex
agenfk pause gemini

# Pause all integrations at once
agenfk pause all

# Use --yes to skip the confirmation prompt
agenfk pause claude --yes
```

**Resume** re-installs the MCP registration and skills for the target editor, restoring it to fully operational state.

```bash
# Resume a single integration
agenfk resume claude
agenfk resume opencode

# Resume all previously paused integrations
agenfk resume all

# Use --yes to skip the confirmation prompt
agenfk resume all --yes
```

Paused integrations are tracked in `~/.agenfk/config.json` under `pausedIntegrations`. Resume respects your configured `rulesScope` (global or project) so rules are reinstalled in the correct location.

> **Supported platform IDs:** `claude`, `opencode`, `cursor`, `codex`, `gemini`, `pi`, `omp`, `agy`. You can also use the aliases `claude-code` for `claude`, `oh-my-pi` for `omp` and `antigravity` for `agy`.
>
> **Note on [pi](https://pi.dev) and [Oh My Pi](https://omp.sh):** for these two, install, uninstall, pause and resume add or remove one file, the native extension. Restart the client afterwards.

### Uninstalling AgEnFK

To fully remove AgEnFK from your system:

```bash
node ~/.agenfk-system/scripts/uninstall.mjs
```

(or `/agenfk-uninstall` from your AI client).

This removes:
- All slash commands and skills from Claude Code, Opencode, and Gemini CLI
- MCP server configuration from all editors (Claude Code, Opencode, Cursor, Codex CLI, Gemini CLI)
- Cursor workflow rules (`agenfk.mdc`)
- The native extension for pi (`~/.pi/agent/extensions/agenfk.ts`) and Oh My Pi (`~/.omp/agent/extensions/agenfk.ts`)
- Workflow rules from all scopes (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`)
- The AgEnFK PreToolUse hook from `~/.claude/settings.json`
- The `~/.agenfk-system` framework files
- The `agenfk` CLI symlink from `~/.local/bin`

Your data is **not** deleted by default, so you can reinstall later without losing your boards and history. That covers the board database (`~/.agenfk-system/.agenfk/` on a default install, or wherever `dbPath` in `~/.agenfk/config.json` points), the automatic backups in `~/.agenfk/backup/`, your hub enrolment (`~/.agenfk/hub.json`), `installation-id` and `config.json`. Only runtime files (the verify token, server port, active-work notes) are removed from `~/.agenfk`.

To delete your data as well, pass `--purge-data` to the uninstall script:

```bash
node ~/.agenfk-system/scripts/uninstall.mjs --purge-data
```

**To uninstall only a specific editor integration** (leaving all others intact):

```bash
agenfk pause claude    # removes Claude Code MCP + skills only
agenfk pause cursor    # removes Cursor MCP + rules only
```

**To uninstall framework files only** (rules and skills, without removing the CLI or database):

```bash
agenfk skills uninstall          # remove global rules & skills
agenfk skills uninstall --project  # remove project-scoped rules & skills
```

## Multi-Project Support

AgEnFK supports managing multiple distinct projects from a single unified backend.

*   **Local Linking**: Each local repository is linked to a database project by `agenfk init`, which writes the project id to `.agenfk/local.json`. That id is a row in *this machine's* database, so the file is git-ignored (`agenfk init` adds the rule). A fresh clone links with `agenfk init --project <id>`.
*   **Shared settings**: `.agenfk/project.json` carries what the repository declares for everyone (`verifyCommand`, `flow`, `setupCommand`, ...) and is committed. It never holds the project id; re-running `agenfk init` in a repository whose `project.json` still does moves it into `local.json` (when this machine's server has that project). A git worktree has no `local.json` of its own and uses its main checkout's.
    To commit `project.json` while keeping the rest of `.agenfk/` (the database, test reports, `local.json`) out of git, ignore the directory's contents rather than the directory, since a `!` rule cannot re-include a file under an ignored directory:
    ```
    .agenfk/*
    !.agenfk/project.json
    ```
*   **Automatic Context Switching**: When an AI Agent or a developer (via the `agenfk` CLI, or MCP when enabled) starts working on a task, the API server automatically detects the project context and broadcasts an event via WebSockets.
*   **Reactive Dashboard**: The Web UI instantly and automatically switches its Kanban view to the active project being worked on, keeping the developer perfectly in sync with the agent's actions.
*   **Cross-Browser Drag & Drop**: Easily reorganize priorities with robust drag-and-drop card reordering that syncs instantly via WebSockets and optimistic UI updates.
*   **Deep Type Filtering**: Toggle view filters (e.g., "Stories Only") without losing your custom priority order across hidden items.

## GitHub Issues Sync

AgEnFK supports **bidirectional sync with GitHub Issues**, letting you share your Kanban cards as GitHub Issues and pull external issues back into your board.

### Prerequisites

*   [GitHub CLI (`gh`)](https://cli.github.com/) installed and authenticated (`gh auth login`).
*   A git remote pointing to a GitHub repository.

### Setup

From inside your project repository, run:

```bash
agenfk github setup
```

This auto-detects the `owner/repo` from your git remote and links it to the active AgEnFK project. The configuration is stored in `~/.agenfk/config.json`.

### Usage

#### CLI

| Command | Description |
|---|---|
| `agenfk github setup` | Link the current repo to AgEnFK for sync. |
| `agenfk github status` | Show current config, auth state, and last sync time. |
| `agenfk github sync` | Push and pull all items (default: both directions). |
| `agenfk github sync --push` | Push local items to GitHub Issues only. |
| `agenfk github sync --pull` | Pull GitHub Issues into AgEnFK only. |
| `agenfk github sync --item-id <id>` | Sync a single item by ID. |
| `agenfk github disconnect` | Remove the GitHub link for the current project. |

#### MCP Tool

When MCP is enabled (`--with-mcp`), AI agents can also sync via the `github_sync` MCP tool:

```
github_sync(projectId, direction: "push" | "pull" | "both", itemId?)
```

#### Web UI

When GitHub sync is configured, the Kanban toolbar automatically shows:

*   **Issues** — Opens the GitHub Issues board in a new tab.
*   **Sync** — Triggers a full push + pull with a progress spinner and toast notification.
*   **Per-card links** — Cards linked to a GitHub Issue display a GitHub icon with the issue number (e.g., `#42`) that opens the issue directly.

### How It Works

*   **Outbound (Push)**: AgEnFK items are created/updated as GitHub Issues. Status maps to labels (`status:in-progress`, `status:done`, etc.) and open/closed state. Item type maps to labels (`type:bug`, `type:story`, etc.). Parent-child relationships render as markdown task lists.
*   **Inbound (Pull)**: GitHub Issues are matched by `externalId` or created as new AgEnFK items. Labels are reverse-mapped to AgEnFK statuses and types. Conflict detection uses timestamps — local wins when `updatedAt` is newer.
*   **Comments**: Synced bidirectionally with a `<!-- agenfk-sync -->` marker to prevent duplicates.

## Corporate Hub

AgEnFK ships an optional self-hosted **Corporate Hub** (`packages/hub` + `packages/hub-ui`) that aggregates activity across an entire fleet of installations and centralises governance. Engineers keep working locally; the local AgEnFK forwards events to the hub through a durable outbox, and admins get a fleet-wide view, central workflow definitions, and a one-button rollout for new versions.

### What it gives you

*   **Fleet metrics + timeline**. Every workflow event from every installation lands in the hub: items created, step transitions, validation passes/fails, test outcomes, token usage. The Hub UI renders an org-wide rollup, per-user timelines, and a project-faceted histogram. Filter selections (event type, project, item type) persist per page in `localStorage` so a refresh restores your view.
*   **Per-event reporting version**. Each event carries the agenfk version that delivered it (`reporting_version` column + green `v<x.y.z>` badge in the UI), so "the upgrade said success but this process is still stuck" is visible in real time.
*   **Plug-and-play onboarding** for fleet machines. Two flows depending on what suits the operator:
    *   **Device-code login** — `agenfk hub login --url https://hub.acme.com` prints a short code; an admin approves it from the browser; the CLI gets an installation token and writes `~/.agenfk/hub.json`. When the hub later refuses that token (expired or revoked), `agenfk` commands print `Unauthenticated`, exit 4 and change nothing until you run `agenfk hub login` again.
    *   **Magic-link invite** — admin generates one (or several) invites in **Admin → API keys**; each rendered command is fully self-contained: `agenfk hub join https://hub.acme.com <token>`. No env-var dance, no pre-existing config required.
    *   **Discovery**. `agenfk hub login` without `--url` finds the hub itself, and the installer offers the same sign-in when it finds one. It takes the first match in this order: `AGENFK_HUB_URL`, a managed file dropped by MDM (`/etc/agenfk/managed.json` on Linux and WSL, `/Library/Application Support/AgEnFK/managed.json` on macOS, `%ProgramFiles%\AgEnFK\managed.json` on Windows, writable by an admin only, holding `{"hubUrl": "https://...", "orgId": "<id>"}`), `~/.agenfk/hub.json`, then a DNS TXT record at `_agenfk-hub.<domain of your global git user.email>` with the value `v=agenfk1; url=https://...; org=<id>`. A candidate from the environment variable, the managed file, the user file or the DNS record counts only over https, and only when its `/healthz` answers 200 and identifies as agenfk-hub. `--url` skips discovery and is taken as given, so a local Hub over http still works with the flag; it still has to answer `/healthz` as agenfk-hub before anything is written. A DNS candidate must be on the email domain or a subdomain of it, and `hub login` asks before using it; with no terminal to ask on, pass it with `--url`. A source that names a URL is final: if `AGENFK_HUB_URL`, the managed file or `hub.json` points at a Hub that is refused, discovery stops and says why instead of trying the next source. `agenfk hub status` prints where the URL came from. `agenfk upgrade` never offers the sign-in. Pass `--no-hub` to the installer (or set `AGENFK_NO_HUB=1`) to skip the sign-in offer.
*   **Invite-required SSO, or automatic join**. Google Workspace and Microsoft Entra (Azure AD) OIDC sign-in are supported. With the join mode *Off* (the default) a successful IdP handshake on its own does **not** create a hub user: an admin must have already invited that email. With *Automatic*, the first sign-in creates a viewer, gated for Entra by the group assigned to the app and its app role, and for Google by the Workspace domains (HUB_ARCHITECTURE.md section 11.4). A member created that way is held to the same gates on every later sign-in, the app role included, so leaving the group ends sign-in (a session already open lasts until it expires); a member an admin invited is not held to the role. In the default mode, un-invited emails get a 403 even when the email allowlist passes; the allowlist remains as a defense-in-depth gate. The first SSO sign-in for a password-invited user upgrades their row in place (provider flips from `password` → `google`/`entra`, same id and role). Admins can pre-create SSO-only invitees from a single **Auth method** toggle on the invite form.
*   **Org isolation**. Every event, item, user, and api-key is scoped by `org_id`. A staging org and a production org can run on the same hub instance without bleeding into each other. The hub also supports an atomic **org rename** (`POST /v1/admin/orgs/rename` plus the `agenfk hub repoint` CLI on each spoke) for zero-touch staging→prod migration.
*   **Leak-proof tenancy boundary**. The `orgId` stamp on each event is enforced on both sides: the hub answers ingest with **per-event rejection reasons** (`org_mismatch`, `foreign_installation`, …), and a spoke never even queues another org's events for delivery — stale-stamped rows stay put and surface via `agenfk hub status`. Hub refusals are preserved in a local **deadletter file** (`agenfk hub deadletter`) instead of being deleted, stay visible (`agenfk hub status`, the CLI banner, the board) until they are dealt with, and can be sent again with their original ids and dates once the cause is fixed (`agenfk hub deadletter requeue`, which checks the hub binding first). The only way to move queued events across org stamps is `agenfk hub carry-over` — explicit, confirmed, and audited. See [`HUB_ARCHITECTURE.md`](./HUB_ARCHITECTURE.md) §5.6.
*   **Hub-managed workflow flows**. Define a flow once in **Admin → Flows**, assign it at org / project / installation scope, and every spoke reconciles to that definition on its next poll (per-project ETag-cached). Local writes to a hub-sourced flow are refused so the central definition stays canonical. Project-scoped overrides win over org-default; installation-scoped overrides win over both — useful for piloting a new flow with one team before rolling it out fleet-wide.
*   **Fleet upgrade orchestration**. Admins issue an upgrade directive against a target version (sourced from a fleet-floor-filtered list of public GitHub releases) and a chosen scope (org-wide or specific installations). Each spoke polls, runs `agenfk upgrade --version <x>`, reports the on-disk outcome, and the **Admin → Upgrades** page renders rollout state with auto-refresh and per-installation reporting versions. Single-pending guard, downgrade confirmation, and an audit log keep the rollout safe.
*   **CI reuses verified work (receipts)**. Per repository, the hub holds the authoritative verify command and a receipts mode (`off`, `shadow`, `enforce`). In `shadow`/`enforce` a root card's final gate runs that command fresh, and the run and any recorded independent review are published to the hub as write-once receipts. In CI, `agenfk ci check` (or the `actions/ci-check` GitHub Action) compares the PR's merge result with them through a read-only `ci_` token: a matching receipt from an allowed machine lets CI skip the test or review step (exit 0) and shows the original log or findings; anything else runs the step (exit 10). See [`HUB_ARCHITECTURE.md`](./HUB_ARCHITECTURE.md) §13.
*   **Storage** is SQLite by default (single binary, no external deps) and **Postgres** for enterprise rollouts (`AGENFK_HUB_DB=postgres` with `AGENFK_HUB_PG_URL=postgres://…`). Both backends share the same async `HubDb` interface and run identical test suites under pg-mem.
*   **User management**. Admins can issue/revoke installation api-keys, invite/promote/deactivate users, and **permanently delete** other users (self-row delete is blocked at the backend so the last admin can't lock themselves out).

### What it does not do

The hub does not own your code, your local database, or your editor. Everything you do day-to-day still happens on your machine through your usual AI client + CLI; the hub is a read-mostly observer plus a central place to govern flows and roll out upgrades.

### Administering the hub from the command line

Everything the hub's admin pages do is also available as `agenfk hub admin <area> <verb>`: users and invites, sign-in, API keys, flows, upgrades, Airlock, repositories, models, federation, JIRA, the audit log, and the fleet's events and data. Sign in once with `agenfk hub admin login` (you approve a code in the browser; the session lasts 12 hours), then script against `--json`. See [`docs/HUB_ADMIN_CLI.md`](./docs/HUB_ADMIN_CLI.md).

### Where to read more

[`HUB_ARCHITECTURE.md`](./HUB_ARCHITECTURE.md) is the operator-grade reference: data model, auth realms (admin sessions vs installation bearer keys), ingest contract, identity-provider setup walkthroughs for Google Cloud Console and Microsoft Entra, the full HTTP surface, and a quick-reference table for who-owns-what.

## Airlock (sandboxed agent sessions)

Airlock runs a pi, omp, OpenCode, Claude Code or Codex session inside a sandbox built from a policy a person sets on the board (or an org admin on the hub): `agenfk airlock pi ...`, `agenfk airlock omp ...`, `agenfk airlock opencode ...`, `agenfk airlock claude ...`, `agenfk airlock codex ...`.

*   **Required for pi, omp and OpenCode, optional for Claude Code and Codex.** When the policy enforces, a pi, omp or OpenCode session it covers has its tool calls refused unless it runs in Airlock. Claude Code and Codex have no such gate: outside Airlock they run as before, whatever the policy says. Inside it, each tool call is judged as pi's are (Claude Code gets the hook from the launcher, Codex from `~/.codex/hooks.json`, which the installer registers).
*   **Claude Code and Codex logins.** By default the login is host-held: the machine gets a stand-in, and the host puts the real token there on the way to the model. For Claude Code that is your own login on this machine (its Keychain entry on a Mac); a key in `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` is masked instead. `--login mount`, before the client's name, gives the machine its own copy of the login file instead: it starts as yours (or empty, for a /login inside the machine) and nothing written to it reaches yours. For Codex it is your ChatGPT login in `~/.codex/auth.json` (or `$CODEX_HOME`'s): the machine's `auth.json` is a stand-in, and the host answers Codex's token refresh itself. Airlock never refreshes the login on the host: if it has expired, run `codex` here once. A login kept in the OS keyring is not read. An `OPENAI_API_KEY` is masked instead, in either mode.
*   **omp's logins stay on this machine.** omp keeps them in a live database (`agent.db`), so its folder is never shared with the machine. The machine gets a copy of omp's settings, models, extensions, skills, commands and rules at each launch; its sessions folder is shared, so usage and cards work as usual. A provider you logged into with `/login` therefore needs its key as an env var, which is masked. What the session changes in omp's settings stays in the machine.

*   **Runtime: smolvm microVMs.** Each workspace (the folder Airlock is launched from) gets one persistent [smolvm](https://github.com/smol-machines/smolvm) machine, started for a session and stopped when the last one leaves. Sessions run in a Linux guest image: the AgEnFK base image, or the one the policy names. What a session installs there (its Linux `node_modules`, packages) stays on the machine's disk; `agenfk airlock reset` deletes the machine.
*   **Every connection is decided.** HTTPS, psql, ssh, raw TCP: the host decides each outbound flow before it is dialled, from its destination and first bytes (TLS SNI, HTTP Host) or the DNS lookup behind it. `enforce` allows only the policy's hosts and the session's inference host; `observe` lets everything through and reports what enforce would refuse. Metadata addresses and the host's loopback are never reachable; the AgEnFK server is reached only through the session's relay.
*   **Files.** The guest sees only the workspace and the client's own state, at their host paths. Credential stores are hidden, AgEnFK's files and git's hooks and config are read-only, and model keys stay on the host: the guest gets a placeholder that is swapped for the key on the way to the inference host.
*   **Verify and suite runs** of a card a sandboxed session touched run in the same machine (`agenfk airlock exec`), so they see the session's dependencies. A command run beside a live session can reach what that session can.
*   **Install.** `agenfk airlock install` installs exactly the smolvm version AgEnFK pins (checked against its recorded sha256) into `~/.agenfk/smolvm`; a launch installs it when missing, and install/upgrade do so where Airlock is on. smolvm needs Apple Silicon on macOS, or Linux with KVM; Airlock refuses elsewhere and says why. The desktop app bundles it.

## Architecture Deep Dive

AgEnFK utilizes a **Single Owner Architecture** to ensure data consistency and real-time reactivity. This architecture prevents "split brain" scenarios where the AI agent and the human developer are looking at different states.

*   **API Server (The Owner)**: The heart of the framework. Built with Node.js and Express. It is the exclusive manager of the storage layer and broadcasts real-time updates to all connected clients via **WebSockets**.
*   **CLI (The Primary Interface)**: A unified command-line tool (`agenfk`) written in TypeScript and the **default, fully server-enforced** way both humans and agents drive the workflow. It acts as a client to the API Server, so every command is logged and broadcast. Read commands accept `--json` (machine-readable) or `--toon` (compact TOON format, fewer tokens).
*   **MCP Server (The Optional Bridge)**: A lightweight Model Context Protocol client, **opt-in** via `--with-mcp`. When registered, it exposes the AgEnFK tools (`create_item`, `validate_progress`, `workflow_gatekeeper`, etc.) to AI Agents as an equivalent to the CLI. Like the CLI, it forwards all tool invocations to the API Server via HTTP rather than touching the database directly.
*   **Web Dashboard (The UI)**: A modern React/Vite application utilizing TanStack Query for state management. It provides a hierarchical Kanban board, token metrics, real-time progress logs (comments), detailed test results, and seamless context switching.
*   **Storage (The Memory)**: Defaults to a **SQLite** backend (`.agenfk/db.sqlite`) — a single file with no external dependencies. A legacy JSON database (`db.json`) is auto-detected at install and migrated into SQLite on the next server start. For enterprise rollouts the Corporate Hub additionally supports Postgres.

## Custom Workflow Flows

AgEnFK v0.2 ships with **Custom Workflow Flows** — one of the most requested features since launch.

You are no longer locked into the built-in TODO → IN_PROGRESS → REVIEW → TEST → DONE pipeline. Flows let you define exactly how you want to organise your personal Agentic Engineering flow: name the steps, write exit criteria for each one, and AgEnFK enforces them end-to-end.

### How Flows Work

A **Flow** is an ordered list of steps with a name and exit criteria per step. Two anchors are always present and cannot be removed:
- **TODO** — the entry point for all new work.
- **DONE** — the terminal state. The project's `verifyCommand` is enforced here by `validate_progress`.

Everything in between is yours to define. A TDD-focused developer might use `TODO → WRITE_TESTS → IMPLEMENT → REVIEW → DONE`. Someone who prefers to keep it lean might go with just `TODO → CODING → DONE`.

### Flow Editor

Open the **Flow Editor** from the Kanban toolbar to manage your flows visually:

![Flow Editor](docs/flow-editor.png)

- **Create** a new flow from scratch or **clone** an existing one as a starting point.
- **Drag to reorder** steps and edit the name and exit criteria inline.
- **Set as active** to switch your project to that flow — cards are automatically migrated to the nearest equivalent step.
- **Use Default Flow** to revert to the built-in AgEnFK workflow at any time.

The Kanban board columns update instantly to reflect the active flow.

### Agent Integration

Agents load the full flow at session start with the CLI (or the equivalent `get_flow` MCP tool when MCP is opted into):

```bash
agenfk flow show --project <id> --json   # → { steps: [{ name, exitCriteria }] }
```

Every forward step transition is flow-aware. The agent advances a step with `agenfk verify` (MCP: `validate_progress`), providing `evidence` describing how it satisfied the **current step's exit criteria**. On success, the response includes the **next step's exit criteria** as mandatory work instructions for the agent.

```bash
agenfk verify <itemId> --evidence "<text>" ["<command>"]   # → { nextStep, exitCriteria }
```

### Community Registry

Flows can be shared, discovered, and installed from the **AgEnFK Community Registry** ([cglab-public/agenfk-flows](https://github.com/cglab-public/agenfk-flows)).

**Browse & Install** — from the Flow Editor, open the Community tab to search flows by name or author and install with one click.

**Publish** — share your flow with the community directly from the editor:
- If you are the registry owner, your flow is pushed straight to `main`.
- Otherwise, AgEnFK forks the registry via `gh`, pushes your flow to a branch, and opens a PR — no token configuration needed.

**CLI commands:**

```bash
agenfk flow browse               # Search the community registry
agenfk flow install <filename>   # Install a flow by registry filename
agenfk flow publish <id>         # Publish a flow (by id) to the registry
```

---

## Quick Start

After installation, skills and slash commands are available in your AI editor:

| Command | Claude Code / OpenCode / Gemini / Cursor | [pi](https://pi.dev) | Codex |
|---|---|---|---|
| Start task | `/agenfk` | `/skill:agenfk` | `$agenfk` |
| Deep mode | `/agenfk-deep` | `/skill:agenfk-deep` | `$agenfk-deep` |
| Release | `/agenfk-release` | `/skill:agenfk-release` | `$agenfk-release` |
| Beta release | `/agenfk-release-beta` | `/skill:agenfk-release-beta` | `$agenfk-release-beta` |

> **[pi](https://pi.dev) note:** pi invokes skills with the `/skill:<name>` prefix (e.g. `/skill:agenfk`). They are auto-discovered from `~/.agents/skills/` (or load one explicitly with `pi --skill ~/.agents/skills/agenfk`). Its native extension enforces the workflow regardless of how a skill is invoked.
>
> **Codex note:** Codex uses `$skill-name` to invoke skills (type `$` to browse available skills). It does not support `/skill-name` slash commands.

Type `/agenfk` (or `/skill:agenfk` in pi, `$agenfk` in Codex) in any project to initialize the framework context. Use `/agenfk-deep` for complex features requiring maximum oversight.

## Operation Modes

AgEnFK operates in two distinct modes to balance speed and rigor:

### Standard Mode (`/agenfk`)
Designed for daily engineering tasks. The primary agent acts proactively, handling implementation, verification, and closure in a single streamlined session. No mandatory pauses for simple tasks.

### Deep Mode (`/agenfk-deep`)
Designed for complex architectural changes. The primary agent acts as a **Supervisor**, enforcing a strict multi-agent lifecycle:
1.  **Plan & Pause**: Decomposes the task into sub-items and waits for your approval.
2.  **Parallel Execution**: Deep Mode supports simultaneous execution of independent tasks. The supervisor can spawn multiple sub-agents using the `task` tool to work on different components concurrently.
3.  **Autonomous Handover**: Once approved, automatically spawns specialized sub-agents for Coding, Review (Security/Logic), and Testing (80% Coverage).
4.  **Final Summary**: A Closing Agent collates all work logs into a final report before completion.

## Telemetry

AgEnFK collects **anonymous usage telemetry** to help us understand how the tool is used and prioritise improvements. No personally identifiable information is ever collected.

### What is collected

| Surface | Event | When |
|---|---|---|
| Server | `server_started` | API server starts listening |
| Server | `project_created` | A new project is created |
| Server | `item_created` | A new item (Epic/Story/Task/Bug) is created |
| Server | `item_status_changed` | An item moves to a new workflow status |
| CLI | `cli_command` | Any `agenfk` command is invoked |
| CLI | `cli_db_switch` | The active database is switched |
| UI | `board_viewed` | The Kanban dashboard is opened |
| UI | `project_switched` | The user switches to a different project |
| UI | `card_opened` | A card detail modal is opened |

All events include a random, anonymous **installation ID** generated on first run and stored at `~/.agenfk/installation-id`. This ID cannot be linked to a person or machine.

### Opting out

```bash
agenfk config set telemetry false
```

This writes `"telemetry": false` to `~/.agenfk/config.json` and permanently disables all event collection.

---

## FAQ

### Does AgEnFK substitute agile management tools such as JIRA, Monday, ClickUp, etc.?

No — and it is not meant to. AgEnFK operates at a completely different level of granularity.

Tools like JIRA, Monday, or ClickUp manage work at the **team and product level**: sprints, epics, roadmaps, cross-team dependencies, stakeholder visibility. They answer questions like *"What is the team shipping this quarter?"* and *"Is this feature on track?"*

AgEnFK operates **inside** a single developer's workflow, specifically within the steps those tools mark as *"In Progress"*, *"Developing"*, or *"In Development"*. It answers a different question: *"How is the AI agent executing this specific task — and is it doing so correctly?"*

Think of it as the developer's own, customisable, **Agentic Engineering flow automation and enforcement tool**. When a ticket moves to *In Progress* in JIRA, that is where AgEnFK takes over — decomposing the work into granular steps, enforcing a TDD or custom flow, gating transitions with build/test verification, and producing a measurable audit trail of exactly what the AI agent did and why. When the work is done, AgEnFK closes its sub-workflow and the parent ticket advances in JIRA as normal.

In short: **JIRA manages the sprint. AgEnFK manages the agent.**

---

### Does AgEnFK work with any AI coding platform?

AgEnFK supports four clients with **mechanical** enforcement — Claude Code (via PreToolUse hooks), [pi](https://pi.dev) and [Oh My Pi](https://omp.sh) (via a native in-process extension) and Antigravity CLI (via its plugin's PreToolUse hooks) — plus Opencode, Google Gemini CLI, and OpenAI Codex CLI (all fully supported via the `agenfk` CLI + workflow rules, with MCP as an opt-in extra), and Cursor (experimental, via instructional `.mdc` rules). See the [Supported Platforms](#supported-platforms) table for details.

---

### Do I need an internet connection?

No. AgEnFK runs entirely on your local machine — the API server, Kanban UI, and database are all local. An internet connection is only needed for `agenfk upgrade` (fetching a new release from GitHub) and optional telemetry (which can be disabled).

---

### What happens if the AgEnFK server is not running?

The `agenfk` CLI commands (and the optional MCP tools) all talk to the API server, so they will fail and the workflow gatekeeper will block edits. Run `agenfk up` to start the services before beginning a session.

---

### Can I use AgEnFK across multiple projects?

Yes. Projects are independent records in the database. You can switch between them freely — the Kanban board shows all projects, and the CLI and MCP tools all accept a `--project` flag or read the id from the git-ignored `.agenfk/local.json`.

---

### Is my code or project data sent anywhere?

No. Your source code and project data never leave your machine. The only outbound data is anonymous usage telemetry (see [Telemetry](#telemetry)), which can be disabled with `agenfk config set telemetry false`.

---

### How do I pause AgEnFK in one editor without affecting others?

Use `agenfk pause <platform>` to disable a specific integration. For example, `agenfk pause cursor` removes AgEnFK's MCP config and rules from Cursor while leaving Claude Code, Opencode, and others untouched. Run `agenfk resume cursor` to re-enable it. See [Pausing & Resuming Integrations](#pausing--resuming-integrations) for full details.

---

![AgEnFK Dashboard](./docs/dashboard-screenshot.png)

---
## License

AgEnFK is licensed under the [Apache License 2.0](./LICENSE).

Copyright (c) 2026 CG/lab.

*Built with ❤️ by the CG/lab AgEnFK Platform Team.*
*CG/lab - a CAR Group company*
