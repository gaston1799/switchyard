# Switchyard — coding-agent harness

Decision Management v1 adds durable shared decisions with worker/coordinator/human
authority, auditable history, task dependency blocking and revision conflicts.
Model tools: `decision_create`, `decision_list`, `decision_get`, `decision_propose`,
`decision_resolve`, `decision_escalate`, and `decision_history`. Operators use
`switchyard decisions list|get|history|resolve`; human approvals are recorded
through the operator CLI. See the [specification](docs/decision-management-v1.md),
[workflow and examples](docs/decision-management-implementation.md), and
[swarm guidance](skills/dsw-multi-agent/SKILL.md). Legacy aliases and data paths
remain supported.

External harnesses can receive structured board events with `switchyard events
watch|poll|ack`. The [Claude Code adapter/plugin](integrations/claude-code/README.md)
uses native Monitor notifications; heartbeat remains independent. Other harnesses
use supported callbacks, waits or polling through the same watcher. See the
[integration plan and replay contract](docs/external-harness-integration.md).

> A local coding-agent harness for DeepSeek, GLM, Claude, GPT, and Reflection Beam. Streams responses, calls workspace tools, resumes sessions, and coordinates detached agents.

`switchyard` opens the Electron desktop app with no arguments and forwards CLI arguments to the terminal harness. Use `d` or `dsw` for the interactive CLI; `dsd` and `dswait` remain available. Existing configuration and session paths are preserved. The npm package identifier remains `deepseek-detached-agent`.

[![Node.js ≥ 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows-lightgrey)]()

---

## Features

- **Extended thinking** — streams DeepSeek's reasoning chain live as it works
- **File tools** — read by line range, write new files, patch existing ones
- **Web search** — search current external information from the agent loop
- **Shell tools** — run `cmd.exe` and PowerShell with per-session permission controls
- **Session memory** — every conversation is saved; resume any previous session
- **Multi-agent coordination** — stable IDs, durable peer messages, task claims, handoffs, and parked wait/wake sessions
- **Electron UI** — launch `d -ui` for a desktop chat surface with a local control API and CDP port
- **Unlimited tool turns** — no cap on how many tool-call loops it can make
- **Detached mode** — fire a prompt in the background and poll for the output file
- **Claude fallback** — `dsd` falls back to `claude -p` if DeepSeek is unavailable
- **Dependency-light CLI** — core agent tools use built-in Node APIs; Electron is used only for `d -ui`
- **OpenAI-compatible** — point at any compatible endpoint via `--base-url`
- **Local Bonsai** — select `--provider local` for a llama.cpp Chat Completions server, optional authentication, and deployment-specific context limits. See [local model setup](docs/local-models.md).
- **Provider adapters** — DeepSeek/GLM/Reflection chat completions, Claude Messages, and GPT Responses; use `--provider deepseek|glm|anthropic|openai|reflection`. `claude` and `gpt` are accepted aliases.
- **Automatic prompt caching** — Claude automatic cache control, implicit caching on the other providers, and normalized input/cache-read/cache-write/output usage.
- **Automatic context compaction** — provider/model budgets, a replaced prefix summary, 15 complete tool-safe turns, and bounded deterministic fallback.
- **MCP servers** — connect local stdio and remote Streamable HTTP Model Context Protocol servers to API-backed sessions; calls follow Switchyard permission prompts.

### Model picker pricing

The startup and `/model` API pickers show USD per million input, cached-input,
and output text tokens, with cache-write rates where applicable. Known prices sort
by an example of 10,000 uncached input + 1,000 output tokens; this is a comparison,
not a budget cap or prediction of total agent cost. Tool schemas, history, reasoning,
and repeated requests add tokens. Tool fees, long-context premiums, and other billing
modifiers can add cost. DeepSeek shows peak reference rates (off-peak is half).

The bundled reference table was checked **2026-10-06**, and is not fetched live. Reflection's Beam API is in beta and has no published token price yet, so its price stays unknown.
Unverified IDs (including snapshots without a verified entry) show **Price unknown**.
Custom endpoints show vendor reference prices only. Codex/Claude Code account
connections show plan/usage-limit labels and preserve provider credit notices.
Sources: [OpenAI](https://developers.openai.com/api/docs/pricing) and its individual
model pages, [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing),
[Z.AI](https://docs.z.ai/guides/overview/pricing), and
[DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/), and
[Reflection model/API docs](https://developers.reflection.ai/models).

---

## Context compaction

Before model requests, the harness estimates messages, provider state, tool definitions,
and the reserved completion budget. At 90% of the available input budget it replaces
the older prefix with one summary. Both in-memory context and the atomically saved
session contain the replacement; folded raw messages are not retained in that file.

- **Keep 15 complete turns:** a turn is one assistant response plus every matching
  tool result, together with preceding user input. Parallel calls are kept together.
  Any active, unfinished turn is also retained. This works during a single long task.
- **Preserve recent content:** the retained tail and provider-specific reasoning
  state stay verbatim. System instructions remain at the front. Repeated compaction
  replaces the earlier summary instead of adding another summary to the prefix.
- **Separate summary request:** the compactor uses its own prompt and output budget,
  disables tools, and uses the selected provider's wire format. It defaults to the
  session provider/model; overrides can select a separate summarizer.
- **Bounded fallback:** `auto` and `llm` attempt at most two summary requests, each
  with a 30-second timeout. Missing credentials, empty/oversized summaries, timeouts,
  and exhausted retries fall back to a deterministic roll-up. `truncate` skips the API.
- **Budget errors are explicit:** if the 15 retained turns plus the active turn cannot
  fit, compaction stops without changing the session. Choose a larger supported
  context window or explicitly lower `--compact-keep-recent`; no tool pair is split.
- **Audit:** `session.compactions[]` records folded/retained turns and messages,
  summary provider/model, method, and measured post-compaction estimates.

```powershell
d --provider anthropic -p "Inspect this repository"
d --provider openai --model gpt-5 -p "Inspect this repository"
d --provider deepseek --compact-provider openai --compact-model gpt-5 -p "Work on the task"
```

Options: `--compact-at <fraction>` (0.9), `--compact-keep-recent <turns>` (15),
`--compact-limit <tokens|auto>`, `--compact-method <auto|llm|truncate|detached|off>`,
`--compact-provider`, `--compact-model`, and `--compact-base-url`.
`--no-compact` disables automatic compaction. `detached` uses the same provider-aware
compactor in a child process. Recent-turn semantics apply to all methods.

`DSW_COMPACT_KEEP_RECENT`, `DSW_COMPACT_PROVIDER`, `DSW_COMPACT_MODEL`, and
`DSW_COMPACT_BASE_URL` configure these defaults. Existing `DEEPSEEK_COMPACT_*`
and `DEEPSEEK_CONTEXT_LIMIT` settings still work. Existing keep-recent settings
now count complete turns, rather than individual messages.

To compact a saved session into a separate result file:

```powershell
node scripts/compact-session.mjs .deepseek-watch/sessions/<file>.json --method auto
```

The CLI inherits the session provider, model, and endpoint. See
[provider support](docs/providers.md) for configuration, protocols, and limits.

**Coordination-level compaction** — agents get two extra tools:
- `compact_session` — an agent compacts *its own* session on demand (`force: true` even below the auto threshold).
- `agent_compact <agent_id>` — the coordinator (or any agent) compacts another agent: if the target is **live** it receives an inbox `compact` request it applies mechanically on its next wake/turn and replies with the result (deterministic, no LLM involvement in the mechanics); if the target is **stopped/failed** its session file is compacted directly (with a `.compact-bak`) so its next launch resumes compacted.

---

## Install

### Windows — one-liner

```powershell
irm https://raw.githubusercontent.com/gaston1799/switchyard/master/install.ps1 | iex
```

Or download [`install.bat`](install.bat) and double-click it.

The installer checks for **Git** and **Node.js ≥ 20**, installs missing dependencies via `winget`, clones or updates the repo, downloads Electron, and builds both the desktop app and terminal executables. It installs the Electron app under `%LOCALAPPDATA%\Programs\Switchyard`, creates a branded Start Menu shortcut, and adds the app and CLI folders to `PATH`.

### Manual

```bash
git clone https://github.com/gaston1799/switchyard
cd switchyard
npm install -g .
```

The npm-only setup installs the terminal commands `d` and `dsw`. Run the Windows installer to add the Electron app, the `switchyard` command, and the Start Menu shortcut.

---

## Quick start

```bash
# Save your API key once
switchyard config set-key sk-xxxxxxxxxxxxxxxx

# Ask a question
switchyard -p "explain this codebase"

# Open the TUI dashboard
switchyard --tui

# Open the Electron desktop app
switchyard

# Open the Electron desktop UI with a CLI-managed workspace
d -ui

# Resume a previous session
switchyard --resume
```

---

## Startup and local commands

### Optional toolpacks

API sessions expose `list_toolpacks` and `load_toolpack`. Load `development`
for `project_checks` (discover/run npm scripts, including builds), `git_review`
(branch/status, staged and unstaged summaries, recent commits), `service_inspect`
(managed process logs and local HTTP readiness), and `session_diagnostics`
(context estimates, token/cost estimates, cached provider budget, heartbeat
states, inbox counts, and recent tool errors). Loaded packs persist on resume;
their schemas are included only after loading. Existing Codex/Claude skills
remain reusable through normal skill discovery.

`process_manage` start/stop and project-check execution follow command
permissions. Managed stops verify process creation identity as well as PID;
legacy records without that identity require manual inspection. Readiness
checks report endpoint responses, not proof of which process owns a port.

Load `slack` for the `slack` tool with `status`, `read`, and `send` actions.
Configure `SWITCHYARD_SLACK_BOT_TOKEN` locally (or `SLACK_BOT_TOKEN`); never
provide a token through model tool arguments. Reads return one bounded page
and a continuation cursor. Sends require interactive confirmation, are blocked
in review/headless sessions, and are never automatically retried. Your bot
needs the appropriate Slack scopes and access to the conversation. This does
not deploy the hosted relay, OAuth installation, or mobile pairing service.

Load `computer` for native Windows desktop control. It compiles a bundled C#
helper (`src/computer_use_helper/`) on first use into
`~/.switchyard/bin/computer-use-helper-<hash>.exe` and keeps one helper process
per session, so UI Automation element indexes stay valid between an observation
and the action that follows it. Tools: `computer_windows`, `computer_observe`,
`computer_ui_tree`, `computer_doctor`, `computer_focus`, `computer_click`,
`computer_type`, `computer_key`, `computer_scroll`, `computer_drag`,
`computer_set_value`, `computer_invoke`, and `computer_launch`. Capture uses
`PrintWindow` with a screen-copy fallback, input uses `SendInput`, and structure
comes from UI Automation. Snapshots are compact by default: the walk starts at the
page content root and emits `@eN` refs, which map straight to `element_index`.
For browser page content prefer `pbc`, which reads the DOM over CDP; Computer Use
covers native windows and surfaces pbc cannot reach. Requires Windows PowerShell
5.1 with .NET Framework 4.x reference assemblies. Review sessions block it, and mutating calls confirm unless
the session is `full`/`yolo`. `npm run test:computer` verifies the runtime; set
`COMPUTER_USE_INPUT_TEST=1` to include the focus/click/type self-test.

Native Codex/Claude backends retain their CLI's own tools; these toolpacks apply
to Switchyard API sessions.

Run `switchyard` with no arguments. The styled startup screens guide you through:

1. **New run** (option 1), **Resume session** (option 2), or agent messages.
2. **Connection**: ChatGPT/Codex login, Claude Code login, or a provider API key.
3. **Model**: a live catalog from that connection, including model descriptions.
4. **Permissions**, then the chat input. No separate initial `Prompt>` is needed.

Use arrows and Enter, type a number, or type to filter. Page Up/Down navigates
long lists; Escape goes back. Model catalogs reflect the provider/CLI response,
not a guarantee of entitlement. If discovery fails, the picker labels the error
and offers manual model entry instead of inventing an available-model list.
Sign-in uses the existing `switchyard login codex|claude` commands; API keys use
`switchyard config set-<provider>-key` (`set-key` for DeepSeek).

The desktop model menu includes **Refresh models** to reload the selected
connection without changing its current model. New catalog IDs remain selectable
even when their price is unknown. Native Codex/Claude catalogs depend on the
installed CLI version and signed-in account; keep those CLIs updated if a model
is missing. API pricing and context references were refreshed on 2026-11-03 for
GPT-6.1 Terra, Claude Haiku 5.5, GLM-5.3 FlashX Legal, and Beam 1.0. The picker
shows long-context pricing thresholds where published. Catalog checks do not
make billed completion requests.

Type `/` for command hints; Tab completes a command. These are handled locally:

| Command | Action |
| --- | --- |
| `/commands`, `/help` | Show local commands |
| `/model` | Open the model picker for this connection |
| `/model <id>` | Select a model directly |
| `/provider` | Switch an API session to another API provider and model |
| `/usage` | Show token usage or native account limits when available |
| `/session` | Show the session location and connection |
| `/exit` | Save and quit |

Commands entered during a response are queued and processed after the current
turn/task. Unknown slash commands show help and are not sent to a model.

**Sessions belong to conversations, not individual models.** API sessions retain
messages and tool-call/result pairs when switching between DeepSeek, GLM, OpenAI, Reflection,
and Anthropic. Provider-specific reasoning state is discarded on a switch and
the context budget is recalculated. Switching API provider sends the saved
conversation to that provider. Resume offers a saved-model option, a new model,
and (for API sessions) a new API provider.

### MCP servers

Choose **MCP servers** from the startup TUI, or use `switchyard mcp add` to
configure a local stdio process or remote Streamable HTTP endpoint. Check
connections with `switchyard mcp test <name>`, list them with `switchyard mcp
list`, and remove them with `switchyard mcp remove <name>`. Servers connect in
API-backed runs; native Codex and Claude CLI sessions keep their own tool
systems.

Within an API session, the agent can use `mcp_server_list`, `mcp_server_add`,
and `mcp_server_remove`. Successful setup updates the live tool list on the
next model request, so the new server is usable without restarting the session.
The `dsw-mcp-setup` skill guides agents through this flow.

Credentials are referenced from the environment in the user config, never
stored there as literal secrets. For example:

```json
{
  "type": "http",
  "url": "https://example.com/mcp",
  "headers": { "Authorization": "${env:EXAMPLE_MCP_TOKEN}" }
}
```

In `ask` permission, Switchyard prompts before every MCP call. In `review`, it
offers only tools whose server metadata says `readOnlyHint: true`; this is a
server-provided hint and not a security boundary. Use `full` only with servers
you trust. Tool names shown to the model are namespaced as `mcp_<server>_<tool>`.

Codex sessions can change Codex models; Claude Code sessions can change Claude
models. Their native conversation IDs and tool histories are engine-specific:
crossing between native engines, or between native and API, requires a new
session with an explicit context handoff. Automatic cross-engine handoff is not
implemented yet; the original native session remains with its engine.

## ChatGPT and Claude subscription connections

Use your installed, signed-in Codex or Claude Code CLI as the execution backend:

```powershell
switchyard --backend codex --tui
switchyard --backend claude --tui
```

The dashboard also offers these connections when starting a new run. If needed:

```powershell
switchyard login codex
switchyard login claude
switchyard auth codex
switchyard auth claude
```

These commands delegate login to the official CLI. Switchyard does not copy its
credentials. Subscription backends remove inherited API-key/proxy variables from
the child environment and check the native account login before starting work.
API-key billing remains available through `--backend api --provider openai` or
`--backend api --provider anthropic`; there is no automatic billing fallback.

- The native engine owns tools, instruction discovery, context compaction, and
  provider caching. Switchyard's API tools, agent coordination, custom scope,
  and compactor flags do not configure those engines.
- `--permission ask` routes native approval requests into the TUI. Codex starts
  in its read-only sandbox with untrusted-command approvals; Claude uses Manual
  mode and its existing rules. `review` uses Codex's read-only sandbox with no
  approvals, or Claude's Read/Glob/Grep tools with no MCP tools. `full` explicitly
  selects native unrestricted execution, subject to managed CLI policies.
- `--permission yolo` also starts native sessions with automatic approvals and
  unrestricted execution. API sessions can switch modes with `/permission`
  or `/permission <review|ask|full|yolo>`; the change is saved into the chat
  transcript for the model's next turn. Native CLI policies are fixed at start,
  so their `/permission` command explains how to restart with another mode. In
  API YOLO sessions, coordinators can access paths outside the workspace;
  workers remain workspace-confined and task-scope checks still apply.
- The TUI streams replies and tool activity. Escape interrupts generation.
  Enter queues a follow-up. Native sessions open straight into the input box.
- `/model` opens the connection model picker; `/model <name>` changes it for later turns.
  Without `--model`, each CLI chooses its configured default.
- Provider budget state appears in the status row and is sent to the active
  model with safe stopping guidance. Codex supplies subscription windows and
  reset times; `/usage` refreshes them. DeepSeek API sessions refresh the
  official dollar balance at most once per minute. Claude subscription sessions
  use rate-limit events emitted by Claude Code. GLM, Claude API, and OpenAI API
  sessions show an explicit unknown state because those adapters do not expose a
  supported account balance endpoint. Switchyard never guesses missing credit.
- Switchyard saves a transcript plus the native conversation ID. `switchyard
  --resume` restores the matching backend; keep the native CLI's session files.
  API sessions and native sessions cannot be converted by switching backends.
  Resume from the original workspace. `--no-save-session` disables Switchyard's
  copy, not the native CLI's own history.
- `--timeout` also bounds each native turn. Interrupted/failed turns are saved;
  model requests are not automatically retried, to avoid repeating tool actions.

Requires an installed Codex app-server CLI or Claude Code with bidirectional
stream-json support. Verified here with Codex 0.150.1 and Claude Code 2.1.278.
For nonstandard installations, set `SWITCHYARD_CODEX_CLI` or
`SWITCHYARD_CLAUDE_CLI` to an executable or JavaScript entrypoint (not a shell shim).
`SWITCHYARD_BACKEND=codex|claude|api` sets the default for command-line runs;
a saved session retains its own backend.

## Commands

| Command | Alias | Description |
|---------|-------|-------------|
| `switchyard` | Start Menu shortcut | Electron desktop app; command-line arguments are forwarded to the harness |
| `d`, `dsw` | — | Interactive agent — streams thinking, calls tools, saves sessions |
| `d -ui` | `switchyard -ui` | Electron desktop UI with HTTP control API and CDP debugging port |
| `switchyard balance` | — | Read DeepSeek credit; `--minimum <usd>` exits 2 below the reserve floor |
| `dsd` | — | Fire-and-forget: prompt → Markdown file, optional Claude fallback |
| `dswait` | — | Poll until a detached output file appears |

---

## Permission levels

| Level | What DeepSeek can do |
|-------|----------------------|
| `review` | Read files and list directories only |
| `ask` *(default)* | Same + prompts before writing files or running shell commands |
| `full` | All tools run automatically without prompting |
| `yolo` | Automatically approves tool and command requests; prominently marked in the TUI |

```bash
switchyard --permission review -p "audit the auth module"
switchyard --permission full   -p "refactor utils.js to use ES modules"
switchyard --permission yolo   -p "run the authorized task without approval prompts"
```

### Unattended, scoped work

For an authorized task that may run unattended, seed the task scope at launch and use full permission:

```powershell
switchyard --provider glm --permission full --allow-target example.com,api.example.com --agent-id recon
```

Repeat `--allow-target` for additional authorized assets, or comma-separate them. While a session is running, the agent can use `scope_add_assets` or `scope_remove_assets`; no replacement agent is needed. For a complete policy, use `--scope-file scope.json`; it accepts the same `allowed_assets`, `excluded_assets`, `allowed_classes`, `excluded_classes`, and `restrictions` fields as `scope_set`.

For HackerOne work, give the coordinator a target first. It should use the existing signed-in PBC profile for a cheap viability pass, record `CONTINUE`, `ESCALATE`, or `DROP`, and only then wake deeper workers.

---

## Desktop UI

Launch the Electron UI instead of the terminal dashboard:

```bash
d -ui
```

Useful options:

```bash
d -ui --ui-port 17891 --ui-cdp-port 9223
```

- UI control API: `http://127.0.0.1:17891`
- Dashboard snapshot: `GET /dashboard` (session and agent counts, recent activity, health, and usage analytics)
- CDP / remote debugging: `http://127.0.0.1:9223`
- Health check: `GET /health`
- List saved sessions: `GET /sessions`
- Read a saved session: `GET /sessions/<url-encoded-session-path>`
- Start a run: `POST /chat` with `{"prompt":"...","permission":"review"}` or `{"permission":"full"}`
- Resume a session from the API: include `{"sessionPath":"C:\\path\\to\\session.json"}` in `POST /chat`
- Inspect runs: `GET /runs` and `GET /runs/<id>`

The UI delegates chat execution to its bundled `d.exe`, reads saved sessions from Switchyard's central data directory (`%USERPROFILE%\.switchyard\sessions` by default), renders chat history/tool calls/tool results, and writes per-run output under the current workspace's `.deepseek-watch/ui/<run-id>/`. The chat composer discovers configured API providers and signed-in Codex/Claude models, shows published token pricing where known, and lets you select a model for the next run. Paste an image into the composer or use the attachment button; the image is saved with that run and the model is directed to use its available image inspection tool. Existing API chats can switch API provider/model; native Codex and Claude chats stay on their native backend.

Assistant messages render sanitized Markdown, including headings, lists, tables, blockquotes, and fenced code with a copy button. Reasoning stays hidden; tool activity uses expandable rows with local SVG category icons. The final response includes a files-touched card with three initial paths, an expandable list, and read-only Review. File paths come from the session's recorded edits; Git counts and diffs compare the current working tree with HEAD and may include earlier edits. They are not per-response edit counts, and no Undo operation is offered. Files outside the workspace or without an available diff are labeled accordingly.

Run `npm run build:ui` after updating the Markdown dependencies or SVG icon sources. The generated browser bundle and icon registry are shipped locally; `npm run build:exe` rebuilds them automatically. `npm run test:ui` checks renderer syntax, transcript grouping, and file-review behavior. The browser checks in `scripts/self-test-ui-browser.js` are for an isolated fixture preview.

The desktop overview links coordination agents by stable agent ID while showing their display names and coordinator/worker hierarchy. Analytics totals come from saved session usage. Cost is shown only as an estimate for API turns with a known Switchyard price; subscription sessions, custom endpoints, and unknown prices are excluded and counted as unpriced.

When a saved session belongs to a coordination agent, the Electron chat also shows messages addressed to that agent, including messages already acknowledged by the agent. Each agent still keeps its own session file; the UI combines the coordinator's session transcript with its coordination inbox history for monitoring.

New API-backed chats receive a one-time model-generated title before normal tools become available. The naming turn exposes only `name_chat`; interrupted naming remains pending, and providers that cannot complete the tool call fall back to a short title derived from the first prompt. Native Codex and Claude sessions use a prompt-based title because their CLIs own the tool loop. Existing sessions without a title use the same fallback. Titles can be renamed in the Electron session list.

![Electron UI showing saved session history](docs/images/electron-session-history.png)

![Electron UI with independently scrollable chat history](docs/images/electron-scrollable-chat.png)

---

## Workspace tools

In terminals that support OSC-8 hyperlinks, the TUI turns exact workspace file paths shown in tool calls/results into clickable file links. Set `DEEPSEEK_NO_FILE_LINKS=1` to disable terminal file links.

### Read-only (all permission levels)

| Tool | Description |
|------|-------------|
| `get_runtime_context` | OS, shell, Node version, git branch, date |
| `list_workspace_files` | List files/dirs — now supports `recursive`, `glob`, `exclude_glob`, `include_metadata`, pagination |
| `read_text_file` | Read a file by line range or byte offset; `structured: true` returns cursor JSON |
| `read_text_files` | Batch-read multiple files in one call; per-file errors don't abort the batch |
| `view_image` | Attach a workspace image as native image content for a vision-capable active model |
| `analyze_image_openai` | Textual OpenAI vision fallback, offered when the active model cannot receive images |
| `generate_image` | Generate/edit through OpenAI's image-generation tool and attach the result to a capable GPT session |
| `generate_image_openai` | OpenAI generation fallback for providers without native image output; saves the result in the workspace |
| `search_code` | Regex/literal search across workspace files with glob filter and context lines |
| `artifact_list` / `artifact_read_range` / `artifact_search` | Bounded retrieval from task-scoped analysis artifacts |
| `artifact_index` / `artifact_search_all` | Task-wide artifact metadata and bounded cross-artifact search |
| `sandbox_execute` / `sandbox_manage` | Bounded Docker execution using named ephemeral environments |
| `scope_get` / `scope_set` / `scope_check` | Structured task authorization state and target checks |
| `hypothesis_record` / `viability_set` / `roi_record` | Persist negative findings, viability decisions, and task economics |
| `net_capture_start` / `net_capture_stop` / `net_capture_status` | Bounded ring-buffer capture in the isolated network environment |
| `model_escalation_get` / `model_escalation_set` / `model_escalation_decide` | Configurable cheap/specialist/verifier routing |
| `glob` | Discover paths matching a glob pattern (no shell) |
| `stat_file` | Size, modification time, type, and binary flag for any path |
| `path_exists` | Check whether a path exists |
| `is_text_file` | Sniff whether a file is text or binary |
| `get_related_files` | Scan import/require/include statements to find referenced files |
| `tree` | Visual directory tree output |
| `git_status` | `git status --short --branch` |
| `git_diff` | Staged or unstaged diff, optionally vs a branch |
| `git_log` | Commit log (one-line format) |
| `git_blame` | Line-range blame |
| `cache_set` / `cache_get` | Session key-value store persisted with saved session files |
| `list_skills` / `read_skill` / `install_skill` | Discover and read local skills; persist a skill from Switchyard's bundled catalog |
| `create_goal` / `get_goal` / `update_goal` | Persistent session goal state for long-running work |
| `update_plan` / `get_plan` | Persistent visible plan steps with statuses |
| `session_health` | Session integrity, progress, touched files, and repair-needs summary |
| `checkpoint_session` | Append a compact checkpoint to the saved session |
| `summarize_session` | Compact recent session summary |
| `handoff_status` / `handoff_wait` | Inspect or wait for delegated handoff output files |
| `web_search` | Web search via Google Custom Search when configured, then Brave, then DuckDuckGo HTML/Lite |
| `web_fetch` | Fetch a URL and return readable page text with chunk offsets |
| `web_find` | Fetch a URL and run a JavaScript regexp over readable page text |
| `classify_url` | Check an unfamiliar URL for known scam, tracker, wall, executable, and shortener signatures without opening it |
| `verify_download` | Quarantine and statically inspect a permitted local file or non-flagged URL; never executes it |
| `watch_downloads` | List recent Downloads files and identify `.crdownload` files still in progress |
| `file_watch` | Compare workspace file snapshots and report created, modified, and deleted files |
| `project_memory` | Durable workspace conventions/decisions in `.deepseek-watch/project-memory.json` (never secrets) |
| `track_bypass_state` | Persist defensive research state such as suspicious domains and verified hashes |
| `scan_download_hash` / `virus_total` | Optional VirusTotal lookup when `VT_API_KEY` is configured |
| `whois_lookup` / `dns_lookup` / `cert_logs` | Read-only domain registration, DNS, and Certificate Transparency reconnaissance |
| `file_analyze` | Static file inspection: SHA-256, entropy, printable strings, and basic PE heuristics |
| `semantic_search` | Rank workspace text files by local lexical relevance to a natural-language query |
| `plan_review` | Git status/diff summary, whitespace check, and a compact pre-handoff checklist |
| `agent_identity` / `agent_list` | Inspect this agent and discover live peers, roles, missions, and workspaces |
| `agent_send` / `agent_check_inbox` / `agent_wait` | Durable peer messaging plus safe parked wait/wake behavior |
| `agent_task_create` / `agent_task_list` / `agent_claim` / `agent_handoff` | Coordinator task contracts, atomic ownership leases, and result handoffs |

### Write tools (ask, full)

| Tool | Description |
|------|-------------|
| `write_text_file` | Create or overwrite a file |
| `patch_files` | Atomic multi-file patch — all `old_string` values must match before any file is written; edits to the same file apply in order; CRLF/LF normalized for matching |
| `patch_text_file` | Single-file search-and-replace (first occurrence, or all with `replace_all`); CRLF/LF normalized for matching |
| `run_cmd` | Run a `cmd.exe` command |
| `run_powershell` | Run a PowerShell command |
| `run_bash` | Run a Bash command through `bash.exe` (WSL or Git Bash) |
| `functions_shell_command` | PowerShell with optional workspace-relative `workdir` |
| `handoff_start` | Start a bounded delegated CLI handoff with prompt, output, and log files |
| `process_manage` | Start/stop/status/list named detached processes; records persist in `.deepseek-watch/processes.json` so a later wrapper session can stop them; each process has separate logs and optional HTTP readiness checks |
| `diagnostics` | Run available npm `lint`, `typecheck`, and `check` scripts |
| `run_tests` | Run the workspace npm `test` script when configured |

### Reading by line range

DeepSeek can target specific lines without loading the whole file:

```
read lines 40–80 of src/auth.js
```

Internally: `read_text_file { "path": "src/auth.js", "start_line": 40, "end_line": 80 }`

### Searching across files

```
search_code { "pattern": "TODO", "glob": "**/*.ts", "context_lines": 2 }
```

### Atomic multi-file patching

`patch_files` preflights all `old_string` values first — if any don't match, no files are written:

```json
{
  "edits": [
    { "path": "src/a.ts", "old_string": "foo", "new_string": "bar" },
    { "path": "src/b.ts", "old_string": "baz", "new_string": "qux" }
  ]
}
```

Two properties worth knowing:

- **Multiple edits to the same file apply in order.** Each edit's `old_string` is
  matched against the file content *as modified by the previous edit in the same
  call*, so a multi-hunk edit to one file works in a single call.
- **Line endings are normalized for matching.** On Windows checkouts (CRLF files),
  an `old_string` written with `\n` still matches. Inserted text adopts the file's
  dominant line ending, so a patch never rewrites the whole file's EOL style.
  `patch_text_file` shares the same matching behavior.

### Terminal UI

Interactive chats now use a full-screen view with one renderer, a pinned input
and status row, live tool cards, and terminal resize handling. Start it with
`d --tui -p "your task"` or from the interactive dashboard. Type during a response
to queue a follow-up; it runs after the current task returns.

- Enter sends; Alt+Enter inserts a newline. Bracketed paste stays in the draft.
- Escape interrupts generation; during tools it stops after the current batch.
- Page Up / Page Down scroll history; Ctrl+End follows the latest output.
- Ctrl+R toggles reasoning; Ctrl+E toggles tool arguments and results.
- Ctrl+L forces a redraw. `/exit` quits; Ctrl+C quits when idle.
- Permission questions get their own input and preserve your draft.

The screen restores the previous terminal view on exit. Saved sessions retain
the conversation. `--tui-quiet`, redirected output, and `TERM=dumb` keep the
plain-output path. One-shot commands keep their existing rendering unless
`--tui` is supplied. The full-screen view uses colored message labels, compact tool rows, word-wrapped
answers, and a bordered composer. Token/cache statistics stay in the status bar.
Headings, bold text, inline code, and fenced code receive basic terminal styling.
`--no-color` or `NO_COLOR` disables colors while preserving the layout.

Interactive sessions render with a Claude Code-style terminal UI (pure ANSI, no
dependencies):

- streaming **markdown-lite** output: headings, bold, inline code, fenced code
  blocks, bullets, numbered lists, task checkboxes, blockquotes, horizontal
  rules, and terminal links for known workspace files
- Claude Code-style **padding + word wrapping**: content is indented 2 columns
  on each side and wraps at word boundaries (never mid-word), re-flowing live
  as the line streams; unbreakable over-long tokens (URLs, code) hard-split
- a live **spinner status line** (model · phase · token count · elapsed time)
  that stays animated during thinking/tool phases and clears before output;
  interactive sessions also set the terminal window title (`Switchyard · <folder>`)
- compact **tool-call trace**: each call prints `▹ name {args}` when it starts
  and `✓ name (duration)` / `✗ failed` when it finishes, before the result

Everything degrades to plain text when stdout is not a TTY or `--no-color` is
set. For clean terminal copies, use `--tui-quiet` (or
`DEEPSEEK_TUI_QUIET=1`): it disables the status line and in-place line
rewriting, so streamed text never duplicates or leaves status artifacts when
selected/copied mid-run. `npm run test:tui` runs the renderer self-tests.

### Security tooling (allowlisted targets only)Web-app security tools for testing **your own properties** (`switchyard security allow
<domain>` registers a target; anything else is refused):

- `sec_http_request` — raw HTTP(S) requests (method/headers/body/redirect control)
- `sec_fuzz_paths` — polite, rate-limited path discovery (wordlists: `small`/`common`)
- `sec_crt_subdomains` — passive cert-transparency subdomain enum + dangling-DNS takeover candidates
- `sec_encode` — base64/hex/url/rot13/SHA1/SHA256/MD5/JWT/XOR workbench
- `sec_extract_iocs` — URLs/IPv4/emails/hashes/domains out of text or files
- `sec_scan_adware` — injected adware/miner/obfuscation/hidden-iframe/popup scanner with a clean/suspicious/infected verdict
- `sec_headers_audit` — security-header scoring (HSTS/CSP/XFO/nosniff/Referrer-Policy), CORS origin-reflection test, cookie flags, version-disclosure notes

Safety model: active tools require the target host in
`~/.deepseek-watch/security-allowlist.json` (managed via
`switchyard security allow <domain>` / `remove` / `list`). Requests are rate-limited,
and the tools are request primitives and passive analyzers — no
auto-exploitation or weaponization. `npm run test:security` runs the offline
self-tests.

---

## dsw options

```
  -p, --prompt <text>              Prompt text
  --prompt-file <file>             Read prompt from file
  --stdin                          Read prompt from stdin
  --system <text>                  Override system prompt
  --system-file <file>             System prompt file (default: prompts/default-system.md)
  --print-system                   Print rendered system prompt and exit
  --skill <name-or-path>           Load a local skill's SKILL.md into the system prompt; repeatable
  --skills <a,b>                   Comma-separated skills to load
  --skill-root <dir>               Directory containing skill folders; repeatable
  --list-skills                    List discovered local skills and exit
  --provider <name>                deepseek, glm, anthropic, openai, reflection (default: deepseek)
  --model <name>                   Model (selected provider default)
  --base-url <url>                 Provider API base URL
  --effort <effort>                Reasoning effort; Reflection accepts low|medium|high|xhigh|max
  --thinking <enabled|disabled>    Thinking toggle (default: enabled)
  --max-tokens <n>                 Max output tokens (default: 16384)
  --timeout <ms>                   Per-turn timeout ms (default: 600000)
  --max-tool-turns <n>             Cap tool-call loops (default: unlimited); when reached, request a tools-disabled final report instead of discarding the handoff
  --tool-mode <parallel|sequential>
                                   parallel = concurrent tool calls (default)
                                   sequential = run in order
  --permission <review|ask|full|yolo> Session permission level
  --session <file>                 Session JSON file
  --resume                         Resume from --session or pick from list
  --no-save-session                Don't persist session to disk
  -o, --output <file>              Write a Markdown result file
  --outfile <file>                 Alias for --output
  --no-output                      Suppress terminal output; requires --output/--outfile
  --full-chat                      Write full transcript instead of final answer + touched files
  --dangerously-auto-run-commands  Auto-approve all commands and file writes
  --no-tools                       Disable all workspace tools
  --no-color                       Disable ANSI colors
  -h, --help                       Show help
```

### Doctor

Run a local readiness check:

```powershell
d doctor
```

Doctor reports DeepSeek key status, OpenAI vision status, selected vision model, CLI availability, and discovered skills. It does not print full API keys.

### Local skills

`dsw` can load Codex-style local skills by appending their `SKILL.md` files to the system prompt:

```powershell
switchyard -p "use PBC to inspect the page" --skill pbc --permission full
```

Skill discovery checks, in order:

- directories passed with `--skill-root`
- directories from `DEEPSEEK_SKILLS_DIR` (path-delimited)
- `~/.deepseek/skills`
- `~/.codex/skills`, including Codex hidden grouping folders such as `.system`
- `.deepseek-watch/skills` in the current workspace
- Switchyard's bundled `skills/` catalog (available in source and packaged installs)

Use `--list-skills` to see discovered skills. During a session, call `list_skills` and `read_skill` to inspect/load a skill immediately. Use `install_skill` to copy a bundled skill into the persistent `~/.deepseek/skills/` directory; ask-mode sessions request confirmation, and review-only sessions cannot install. Model-facing installation is limited to Switchyard's shipped catalog. For an explicit path or GitHub repo, use `switchyard skill install <path-or-repo>` in the CLI.

When you resume with a skill, the wrapper refreshes the saved system message and persists the skill list in the session JSON:

```powershell
switchyard --resume --skill pbc -p "continue"
```

Future resumes of that session reuse the saved skills automatically unless you pass a different `--skill` / `--skills` set.

### Image understanding

Image tools are selected from the active provider and model. Vision-capable GPT,
Claude, DeepSeek Vision, and GLM vision models receive `view_image`; its result is
translated to a GPT `input_image`, Claude base64 image block, or the compatible
chat image shape. Text-only models do not see that tool and receive
`analyze_image_openai` instead. That fallback makes a separate OpenAI vision
request and returns text, so it requires an OpenAI API key.

`deepseek-flash` is currently DeepSeek V4.1 Flash and receives `view_image`;
`analyze_image_openai` is hidden and rejected for vision-capable models. The
retired `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` IDs still route to
the current Flash model. Native viewing sends images to the active provider
and needs no OpenAI key. Pasted images already attached to a message do not
need a tool call; `view_image` loads images from workspace files.

Image output follows the same rule. Supported GPT sessions receive
`generate_image`; other providers receive `generate_image_openai`. Both use the
OpenAI Responses image-generation tool, save the PNG at the requested workspace
path, and require write permission. Claude can inspect images directly but its
Messages API does not currently supply Switchyard with an image-output tool.
Native `--backend codex` and `--backend claude` sessions continue to use their
CLI's own tool set; this capability gating applies to Switchyard's API backend.

```powershell
switchyard --provider openai -p "Inspect screenshot.png, then explain the UI problem" --permission review
switchyard --provider deepseek -p "Generate a logo at out/logo.png" --permission ask
```

For the text-only fallback, configure an OpenAI key:

```powershell
$env:OPENAI_API_KEY = "sk-..."
switchyard --provider deepseek -p "read the code in screenshot.png" --permission review
```

To persist the OpenAI key for future terminals on Windows:

```powershell
d config set-openai-key sk-proj-your-full-key
```

This writes `OPENAI_API_KEY` to your Windows user environment. Open a new terminal after running it.

Use `OPENAI_VISION_MODEL` to override the default OpenAI vision model:

```powershell
$env:OPENAI_VISION_MODEL = "gpt-4.1-mini"
```

Quiet outfile mode is meant for detached subagent workflows where console text costs tokens:

```bash
switchyard -p "inspect this repo and write findings" --permission full --no-output --outfile result.md
```

By default the Markdown file contains only the final assistant response and files touched by edit tools. Add `--full-chat` when you want the whole conversation, tool calls, tool results, and reasoning transcript written to the outfile.

---

## dsd — detached runner

```bash
# Foreground — writes result to out.md when done
dsd -p "summarise the last 10 commits" -o out.md

# Background — exits immediately, worker runs detached
dsd -p "..." -o out.md --detach
dswait out.md --timeout 120000   # wait up to 2 min
```

```
  -p, --prompt <text>
  --prompt-file <file>
  --stdin
  -o, --output <file>         Output Markdown file (default: deepseek-result.md)
  --model / --base-url / --effort / --thinking / --max-tokens / --timeout
  --detach                    Spawn background worker and exit
  --no-fallback               Don't fall back to claude -p on error
  --claude-cmd <cmd>          Claude CLI path (default: CLAUDE_CMD or claude)
```

---

## Configuration

```bash
switchyard config set-key <key>   # save to %APPDATA%\deepseek-detached-agent\config.json
switchyard config set-glm-key <key> # save a Z.AI GLM key in the same config file
switchyard config set-anthropic-key <key> # Claude API key
switchyard config set-openai-key <key> # GPT and OpenAI image tools
switchyard config set-reflection-key <key> # Reflection Beam API
switchyard config set-google-search-key <key>
switchyard config set-google-search-engine-id <engine-id>
switchyard config path            # show config file location
```

## Support

Switchyard can occasionally offer an optional link to Gaston's personal portfolio
support page, which supports work across his projects. The reminder appears at
most once every 30 days. Choose **Sure** to open the page, **Ask me later** to
delay it for 30 days, or **I already donated** to stop reminders. You can open
the page any time with `switchyard support`. Reminder state is stored locally
in the user config and is skipped for non-interactive runs.

DeepSeek publishes a read-only balance endpoint but no supported payment or
automatic top-up API. Use a one-shot guard in scripts or Task Scheduler:

```powershell
switchyard balance --minimum 10
switchyard balance --minimum 10 --json
```

For long-running agents, an explicitly configured provider can take over when
DeepSeek returns HTTP 402:

```powershell
$env:DSW_BALANCE_FALLBACK_PROVIDER = "glm"
switchyard --resume --agent-id my-worker
```

The fallback is opt-in, requires its own API key, and uses that provider's normal
API billing. It does not automate a payment page or charge a card. The Z.AI
Coding Plan endpoint has separate eligibility and usage restrictions; this
harness continues to use the general GLM API endpoint.

Environment variables (take priority over saved config):

```env
DEEPSEEK_API_KEY=sk-...
DEEPSEEK_MODEL=deepseek-v4-flash
DEEPSEEK_BASE_URL=https://api.deepseek.com
GLM_API_KEY=your-z-ai-key
ANTHROPIC_API_KEY=your-anthropic-key
OPENAI_API_KEY=your-openai-key
REFLECTION_API_KEY=your-reflection-key
DSW_PROVIDER=deepseek
DSW_BALANCE_FALLBACK_PROVIDER=glm
GOOGLE_SEARCH_API_KEY=...
GOOGLE_SEARCH_ENGINE_ID=...
WEB_SEARCH_PROVIDER=auto
BRAVE_SEARCH_API_KEY=...
CLAUDE_CMD=claude
NO_COLOR=1
```

`WEB_SEARCH_PROVIDER=auto` uses Google when `GOOGLE_SEARCH_API_KEY` and `GOOGLE_SEARCH_ENGINE_ID` are set, then Brave when `BRAVE_SEARCH_API_KEY` is set, then DuckDuckGo as the no-key fallback. Use `WEB_SEARCH_PROVIDER=google` to force Google and fail clearly when it is not configured.

If Google returns an access error such as `This project does not have the access to Custom Search JSON API`, `auto` mode reports the Google failure and continues with the next provider. This can happen even after the API is enabled if Google has not granted the project access to Custom Search JSON API.

---

## Session memory

New sessions are stored centrally under `~/.switchyard/sessions` (Windows: `%USERPROFILE%\.switchyard\sessions`). Set `SWITCHYARD_DATA_DIR` to choose another data root. Coordination boards are stored separately under `~/.switchyard/coordination/workspaces/<workspace-id>` by default, so agents from different workspaces do not join the same board. Explicit `--coord-dir` paths still select a shared board.

Migrate legacy session and coordination data without deleting the originals:

```sh
switchyard migrate --dry-run
switchyard migrate --copy
```

The scanner searches every accessible mounted drive for `.deepseek-watch` and `.deepseek-watch-agent` folders. It copies session JSON and coordination data to the central store, updates copied sessions and agent records to the new paths, and writes `~/.switchyard/migration-manifest.json` with source-to-destination mappings. Working directories remain at their original project paths. Active sessions and coordination boards are left in place; copied sessions continue to reference the original board path. Junctions and symlinks are skipped; inaccessible paths are reported. Existing source folders are never removed.

Sessions are saved to `.deepseek-watch/sessions/` in the working directory.

```bash
switchyard --resume                        # arrow-key picker, sorted by last used
switchyard --session path/to/session.json  # explicit file
switchyard --no-save-session               # ephemeral — nothing written
```

---

## Troubleshooting

### Desktop projects and agent messages

Desktop navigation lives in the window title bar. Use **New project** to choose
a working directory; projects are saved in `~/.switchyard/projects.json`.
New chat keeps the selected project. Every chat and spawned worker uses that
project's working directory and shared coordination board. Existing saved
workspace/board pairs are discovered without moving or merging sessions.

Each project has a flat chat list with coordinator/worker indicators. A spinning
circle means the process is live; hover to distinguish working from waiting for
a message. Parked agents make no model requests while waiting. Sending directly
to a live worker queues an inbox message and informs its coordinator; sending to
a stopped worker resumes its saved session. The composer reports queued,
received, or failed delivery. Retrying a failed send preserves its message ID.

Run `node scripts/self-test-project-routing.mjs` for the offline integration
test. Its explicit `--live` mode uses DeepSeek, checks the balance, and refuses
requests that could reduce the remaining balance below USD 3.

| Error | Cause | Fix |
|-------|-------|-----|
| `HTTP 401: Authentication Fails` | Invalid API key | `switchyard config set-key sk-...` |
| `HTTP 402: Insufficient Balance` | Account needs credit | Top up on DeepSeek Platform |
| `No DeepSeek API key found` | No key set | Set `DEEPSEEK_API_KEY` or run `switchyard config set-key` |

---

## License

MIT © 2026 [gaston1799](https://github.com/gaston1799)
# Jev decisions and automatic worker models

Jev uses the official TypeSafe endpoint, `https://api.typesafe.ai/v1/systemone`.
Get a token from https://console.typesafe.ai/. Set `TYPESAFE_API_KEY` locally and
run `switchyard config set-jev-key` to test and save it without placing a secret
in a command argument. Each new API session tests the token again. Missing,
rejected, malformed or unavailable responses disable Jev; runtime context reports
the state. A failed decision call disables it until the next session startup.

With a tested token, `jev_request_decision` accepts project, question, category,
options and optional affected_tasks. Recommendations become durable decision
records and route to a live coordinator on the same board, or to the operator
when there is no coordinator, the requester is a coordinator, or human authority
is required. Operators inspect these with `switchyard decisions list --authority
human`. Normal decision tools continue to work without Jev.

Routine auto approval defaults off. `switchyard config jev-auto-approve-routine
on` enables approval only for the requester's routine decisions with confidence
at least 0.95. Technical and human-authority decisions retain existing approval
requirements. Use `off` to disable; restart running sessions after config changes.

Coordinators can use `spawn_agent` with `model: "auto"` for fresh workers. Explicit
model choices remain unchanged. Auto selection considers authenticated provider
catalogs, known context windows, vision requirements and reference input/output
prices. Unknown context/pricing candidates are excluded. The fit estimate counts
the system prompt, tool schemas, handoff, output reserve and safety margin. Jev
receives a bounded task/plan packet and candidate metadata, never the full parent
transcript. Confidence below 0.8 requires review. Automatic selection on resume
is refused to avoid inheriting an oversized saved transcript.

This integration does not yet learn task success/latency profiles or enforce
aggregate swarm spending. See durable orchestration below for dependency dispatch.
Native account backends do not yet expose these new Jev tools. Validate with
`node --test scripts/self-test-jev.mjs` and the decision/coordination suites.

## Durable orchestration (initial implementation)

API coordinators can call `orchestration_create` with an id and a bounded task
list. Each task has id, prompt, optional provider/model and dependsOn task IDs.
Model `auto` uses the tested Jev integration. Plans reject cycles, duplicate IDs
and missing dependencies. Default maxConcurrency is 2; maxStarts defaults to the
number of tasks. These are admission limits, not a dollar spending cap. Workers
launched by this dispatcher have at most eight tool turns under the existing
harness semantics (including its final wrap-up request).

The coordinator reconciles active plans at turn boundaries and while parked.
Ready tasks launch with deterministic worker IDs and durable launch intents.
Handoffs enter review. Use `orchestration_get`, inspect the worker's changes and
test evidence, then call `orchestration_verify` with id, taskId, expectedRevision
and concrete evidence. Only verified prerequisites unblock dependent tasks.
Manual `agent_claim` now enforces task prerequisites too; `agent_handoff` cannot
self-assign verified status. Existing independent tasks are unaffected.

`orchestration_tick` explicitly reconciles a run. Reloading the same coordinator
identity continues its active plans. An ambiguous launch is held as
launch_unknown and consumes its slot/start reservation; inspect it rather than
retrying automatically. A replacement coordinator can inspect/tick the run, but
automatic adoption by a different coordinator identity is not implemented yet.
Coordinator exit stops scheduling, not already running workers. This iteration
does not add process cancellation, isolated worktrees, plan decomposition,
monetary accounting, or automatic retry/replanning. Test the deterministic engine
with `node --test scripts/self-test-orchestration.mjs`; full live swarm validation
remains on TODO.md before release.
