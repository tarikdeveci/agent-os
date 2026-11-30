<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
    <img src="assets/brand/logo.svg" alt="agent-os" width="420">
  </picture>
</p>

# agent-os

**One source of truth for a fleet of specialized AI subagents — deployed to both Claude Code and OpenAI Codex.**

You write each agent's role once, in `agents/<domain>/<name>.md`. A build step renders it into the native format of each tool and installs it globally, so the same specialists are available everywhere you work:

| Tool | Target | Format |
|------|--------|--------|
| **Claude Code** | `~/.claude/agents/<name>.md` | Markdown + YAML frontmatter (delegated subagents) |
| **OpenAI Codex** | `~/.codex/agents/<name>.toml` | TOML (`developer_instructions`) |

The point: **give every piece of work to the specialist built for it.** Faster, because each agent starts with the right context and the right skills; better, because the reviewer reviews, the red team attacks, and the builder builds — instead of one generalist doing all three at half strength.

---

## The roster (21 agents, 6 domains)

### 🧑‍💻 Software — the deepest domain, a full delivery pipeline
| Agent | Role |
|-------|------|
| `product-strategist` | What to build & why; scope, requirements, acceptance criteria |
| `feasibility-analyst` | Can we? Effort, risk, dependencies, build-vs-buy, spikes |
| `tech-lead` | How to build it; architecture, decisions, trade-offs, ADRs, build order |
| `implementer` | Writes production code that fits the codebase; verifies it runs |
| `frontend-craftsman` | High-craft UI/UX; states, a11y, responsive, motion (uses `impeccable`) |
| `red-team` | Attacks the design/plan/code; failure modes, threats, edge cases |
| `test-engineer` | Test strategy, TDD, coverage of the risky paths |
| `code-reviewer` | Pre-merge diff review; correctness → security → simplicity |

### 💼 Career
| Agent | Role |
|-------|------|
| `job-hunter` | Find & qualify roles; fit-scored shortlist |
| `outreach-writer` | Cold outreach + follow-ups — **drafts only** (uses `cold-email`) |
| `resume-tailor` | CV/résumé + cover letters tailored to a JD (docx/pdf/LaTeX) |

### 🎬 Content & media
| Agent | Role |
|-------|------|
| `content-strategist` | Content plan & copy across channels; SEO; brand (uses `marketing:*`) |
| `video-producer` | Brief → finished video (uses `video` + media MCP) |
| `visual-designer` | Images, graphics, brand assets (uses `image` + media MCP) |

### 📈 Growth & ops
| Agent | Role |
|-------|------|
| `market-analyst` | Competitor/market/metric analysis (no financial advice) |
| `ops-automator` | Automations, scheduled agents, hooks, config (uses `schedule`/`update-config`) |

### 🔬 Research & knowledge
| Agent | Role |
|-------|------|
| `researcher` | Deep, cross-checked, sourced research |
| `knowledge-synthesizer` | Piles → maps: knowledge graphs & wikis (uses `graphify`) |

### 🗂️ Personal & orchestration
| Agent | Role |
|-------|------|
| `chief-of-staff` | Top-level router: decompose a big goal, route to the right specialists |
| `inbox-manager` | Email triage + reply **drafts** — never sends |
| `document-writer` | Polished docs/sheets/decks (docx/pptx/xlsx/pdf) |

> Codex names are the snake_case form (`red-team` → `red_team`). Run `npm run list` to see the mapping.

---

## Install

**Prerequisites:** Node ≥ 22.15 (needed for `zlib.zstdDecompressSync`). Claude Code and/or Codex installed.

```bash
npm run deploy
```

That runs `build` (renders `dist/codex/*.toml` + `dist/registry.json`) then `sync` (installs to your global tool dirs). Individual steps:

```bash
npm run build        # render artifacts only
npm run sync         # install to both ~/.claude/agents and ~/.codex/agents
npm run sync:claude  # Claude Code only
npm run sync:codex   # Codex only
npm run sync:dry     # show what would change, write nothing
npm run list         # print the roster + Claude→Codex name mapping
npm run sync:context # diff global CLAUDE.md / AGENTS.md / skills against context/, write nothing
npm run sync:hooks   # diff hook + statusline entries in both Claude accounts, write nothing
npm run skills       # read-only table: token cost of every installed skill description
npm run quota        # 5h / 7d usage for claude, claude2 and codex
npm test             # node:test suite in tests/
```

`sync` only ever removes files it previously wrote (they carry an `agent-os: managed file` marker), so your hand-made agents in the same directories are never touched.

---

## Global instructions, hooks and quota

### Context sync (`context/` → global instruction files)
`context/core.md` is shared text, `context/claude.md` and `context/codex.md` are per-tool additions, and `context/skills/<name>/SKILL.md` holds details that should load only on demand. `npm run sync:context` renders them and shows a diff against:

- `~/.claude/CLAUDE.md` (core + claude)
- `~/.codex/AGENTS.md` (core + codex)
- `~/.claude/skills/<name>/SKILL.md`

Nothing is written without `-- --yes`. A live file without the `agent-os: managed file` marker is refused unless you also pass `--adopt`. Edit `context/`, never the live files.

### Hooks and statusline (`scripts/hooks/`)
`npm run sync:hooks -- --yes` adds these entries to `~/.claude/settings.json` and `~/.claude-hesap2/settings.json`, keeping every existing hook:

| Entry | Script | What it does |
|-------|--------|--------------|
| `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure` | `events.mjs` | appends events to `~/.agent-os/spool/events-YYYY-MM-DD.jsonl`, tracks running subagents in `~/.agent-os/state/` |
| `PreToolUse` (Agent) | `policy-agent.mjs` → `policy.mjs` | denies a new Claude subagent while 2 are already running, Opus without `[opus-onayli]` in the prompt, a missing model on agents with no fixed one, and prompts matching the risk word list (`git push`, `--force`, `rm -rf`, `reset --hard`, delete/sil, publish/yayınla) without `[onayli]` |

The policy is a guard rail, not a guarantee: the running count comes from `SubagentStart` events, so several Agent calls sent in the same message can all pass the check, and the risk list is plain word matching (it misses "send" or "deploy" and can flag a read-only review that mentions `git push`).
| `statusLine` | `statusline.mjs` | prints a short line and records the account's rate-limit percentages to `~/.agent-os/quota/<account>.json` |

Every hook fails open: an error means allow, exit 0, nothing on stdout. `AGENT_OS_TARGET_HOME` points both sync commands at another home directory (used by the tests).

### Quota
`npm run quota` reads the statusline files for `claude` and `claude2` and the newest `~/.codex/sessions/**/rollout-*.jsonl.zst` for Codex. A Claude row stays `bilinmiyor` until that account has run an interactive CLI session with the statusline installed; old data is marked `eski veri`.

---

## Hub (local control plane)

The hub is a small local server that collects what the hooks write, decides which account a task should go to, and runs Claude and Codex workers on request. It only listens on `127.0.0.1`.

| Command | What it does |
|---------|--------------|
| `npm run hub` | starts the hub in the background, or prints its address if it is already running |
| `npm run hub:status` | pid, port, last spool ingest and pending approval count; removes a `hub.pid` left by a crash |
| `npm run hub:stop` | asks the hub to stop its workers and exit, then kills it if it does not |
| `npm run hub:autostart` | diff for a Startup folder shortcut (`agent-os-hub.lnk`) that runs `npm run hub` at login; `-- --yes` writes it, `-- --remove --yes` deletes it |

- **Port:** `7077`, or `AGENT_OS_HUB_PORT`.
- **Token:** every endpoint except `/health`, the panel files and the one-time code exchange needs `Authorization: Bearer <token>`; the token is created on first start in `~/.agent-os/hub.token`. Requests with a foreign `Host` header get 421.
- **Data:** everything lives under `~/.agent-os/` (or `AGENT_OS_HOME`): `hub.db` (SQLite: events, runs, routing decisions, approvals, quota snapshots; events older than 90 days are pruned; finished runs older than 180 days go with their approvals, embeddings and routing decisions, except when their conversation is newer or their worktree still exists), `hub.pid`, `hub.log`, `spool/` (hook output), `quota/`, `worktrees/<run>` for workers that write.
- **Routing:** `routing/rules.json` maps a task kind to an account; an account at 85% or more of its 5 hour window is skipped, quota older than 30 minutes counts as unknown, and risky tasks (more than 10 files, writes outside the working folder, destructive or external actions) wait for an approval. So does the first task in a folder outside the projects root (`AGENT_OS_PROJECTS_ROOT`, default `~/Desktop/uygulamalar`); after one approval that exact folder is not asked about again while the approved run is kept.
- **Workers:** at most 2 Claude and 2 Codex at once. `claude2` runs with `CLAUDE_CONFIG_DIR=~/.claude-hesap2`. API key variables are dropped from the worker environment, so workers always use the subscription logins. On Windows a worker starts only from a known install folder or a real `.exe` on `PATH`; `AGENT_OS_CLAUDE_BIN` and `AGENT_OS_CODEX_BIN` override this.
- **Worker permissions:** a read-only worker can read files but has no shell and no edit tools. A worker allowed to write ("Tam yetki" in the panel) runs in its own worktree with full access: Claude with `--permission-mode bypassPermissions`, Codex with `-s danger-full-access`. It runs tests, network calls and git commands, `git push` included, without asking, because nobody can answer a prompt in a headless run. It still gets no MCP servers and no secret variables, and it stops after 30 minutes.
- **Usage limits:** when a hub job hits its account's limit, the hub moves it to the next account with room (Claude, Claude 2, then Codex) as a new run in the same conversation, folder and sandbox. The new worker gets the requests and a record of the earlier work, because another account cannot open the old session. If every account is full, the job waits in the queue and goes on after the first reset while the hub is running (checked every minute; an unknown reset time means a retry after an hour). It can be stopped in the panel, and it ends after 21 limits in a row. A job that started on Claude runs on Codex without the user config, rules, plugins or connectors, so it gets no MCP servers there either.
- **Hooks do not depend on the hub.** They only append to the spool; the hub reads it every 5 seconds when it runs and catches up when it starts.

### MCP tools
`hub/mcp.mjs` is a stdio MCP bridge to the hub. `npm run sync:mcp` shows the diff for `~/.claude.json`, `~/.claude-hesap2/.claude.json` and `~/.codex/config.toml`; `-- --yes` writes only the `agent-os` entry and skips missing files. Tools:

| Tool | Hub call |
|------|----------|
| `route_task` | `POST /route`: which account should take this task, and why |
| `dispatch_task` | `POST /dispatch`: run a prompt on a worker (may wait for approval) |
| `get_run` | `GET /runs/:id`: a run and its last 20 events |
| `list_runs` | `GET /runs`: recent runs |
| `get_quota` | `GET /quota`: 5 hour and weekly usage per account |
| `approve_run` | `POST /runs/:id/approve` or `/reject` |

In Codex the four read-only tools are pre-approved (`approval_mode = 'approve'`), because `codex exec` cannot ask; `dispatch_task` and `approve_run` still ask. When the hub is down, every tool returns a short error that says to run `npm run hub`. `route_task` also returns `similar_runs`: the nearest finished runs with their target and score.

### Panel
`npm run hub:open` opens `http://127.0.0.1:7077` with a one-time code in the URL fragment (valid for 2 minutes), so the token never appears on a command line; the page clears the address bar, trades the code for the token and keeps the token in session storage. It shows the run tree (sessions with their subagents nested, hub workers), quota bars per account with data age, the approval queue (approve, edit with a note, reject), run detail with the diff stat of a worker's worktree, a stop button, a project filter and the Codex score with an average per target. Updates arrive over SSE. The page is served with a strict CSP (`script-src 'self'`, no inline styles) and builds its DOM with `textContent` only.

### Evaluation
| Command | What it measures |
|---------|------------------|
| `npm run eval:routing` | target, model, method and approval accuracy, a confusion matrix and relative quota cost (`cost_weights` in `routing/rules.json`) on `evals/routing/gold.jsonl`; exits 1 when gold accuracy drops below the previous run (`-- --accept` stores a lower score) |
| `npm run eval:routing -- --retrieval on` | the same, once without and once with similar past runs, side by side |
| `node evals/routing/extract.mjs` | 50 candidates from real sessions in `hub.db` into `weak.jsonl`: first user message with e-mails, tokens, phone numbers, user names and chat-log speakers masked, guessed task fields, and what actually happened as the label. Fix a row, set `"reviewed": true`, then `--promote` moves it to `gold.local.jsonl`. Both files hold real session text and are gitignored |
| `npm run eval:quality` | samples 20% of finished hub runs and has `codex exec -s read-only` grade each against `evals/quality/rubric.md` (1 to 5); at most 5 per day (`quality` in `rules.json`) because each call spends Codex quota. `-- --dry-run` only lists what it would grade |

The shipped gold set describes the rules themselves (18 rows, 100%), so it guards against regressions. Real accuracy needs the reviewed `gold.local.jsonl`; on the unreviewed weak set the router agrees with what was actually done in about 10% of cases, mostly because sessions done by hand are routed to a worker by the default rule.

### Retrieval
When no rule matches, the router looks at the 5 most similar finished runs (`hub/retrieval.mjs`): BM25 over task, summary and score (`hub/bm25.mjs`, Turkish folded to ASCII with a 5 letter stem), mixed with cosine similarity when Ollama embeddings exist (`hub/embed.mjs`, `nomic-embed-text`, stored in `run_embeddings`). If 3 of the 5 went to one target, at least 2 of those are scored and their average is 3.5 or more, that target wins (`retrieval` in `rules.json`); otherwise the neighbours are only listed in the reason. With Ollama closed or the model missing, only BM25 is used and nothing fails.

### Architecture
```
 Claude (claude, claude2)      Codex
   hooks ──► spool/*.jsonl       rollout files
   statusline ──► quota/*.json        │
        │                             │
        ▼                             ▼
 ┌──────────────────────── hub (127.0.0.1:7077) ────────────────────────┐
 │ ingest + collector ──► hub.db (runs, events, quota, approvals,      │
 │                                route_decisions, run_embeddings)     │
 │ router: rules.json ► similar runs ► emptiest account; risk ► approval│
 │ workers: claude -p / codex exec, worktree per writing run           │
 │ api + SSE ──► panel          /route /dispatch ◄── MCP bridge (stdio)│
 └──────────────────────────────────────────────────────────────────────┘
        ▲                                   ▲
   evals/routing (accuracy)        evals/quality (Codex scores)
```

| Area | Where it lives |
|------|----------------|
| Context | `context/` and `npm run sync:context` (global CLAUDE.md, AGENTS.md, on-demand skills) |
| Harness | `scripts/hooks/` (events, subagent policy, statusline), `hub/ingest.mjs`, `hub/collector.mjs` |
| Agents and MCP | `agents/`, `hub/router.mjs`, `hub/workers.mjs`, `hub/mcp.mjs` |
| Evaluation | `evals/routing/`, `evals/quality/` |
| Retrieval | `hub/retrieval.mjs`, `hub/bm25.mjs`, `hub/embed.mjs` |

---

## Using the agents

### In Claude Code
- **Auto-delegation:** each agent's `description` says when to use it, so Claude routes matching tasks automatically.
- **Explicit:** ask for one by name — *"use the red-team agent on this design"* — or spawn several.
- **Orchestration:** hand a big, messy goal to `chief-of-staff`; it decomposes and routes to the specialists.

### In Codex
- Files drop into `~/.codex/agents/` and are discovered automatically. Reference an agent by name in a prompt (e.g. *"have `red_team` review this and `test_engineer` add coverage"*), or use `/agent` in the TUI to switch threads. Optional: register them under `[agents]` in `~/.codex/config.toml` with nicknames.

### The software pipeline
For a real feature, the natural chain is:

```
product-strategist → feasibility-analyst → tech-lead → implementer / frontend-craftsman
        → red-team + test-engineer → code-reviewer
```

Each stage hands off to the next. `chief-of-staff` can drive the whole chain.

---

## How skills are wired in
Every agent's prompt names the specific skills it should reach for, so the right tool fires without you asking:

- **Codebase understanding** → `graphify` (`tech-lead`, `implementer`, `knowledge-synthesizer`)
- **High-craft UI** → `impeccable`, `dataviz` (`frontend-craftsman`)
- **Marketing/content** → `marketing:*`, `cold-email` (`content-strategist`, `outreach-writer`)
- **Media** → `image`, `video` + media MCP (`visual-designer`, `video-producer`)
- **Documents** → `docx`/`pptx`/`xlsx`/`pdf` (`document-writer`, `resume-tailor`)
- **Automation** → `schedule`, `loop`, `update-config` (`ops-automator`)
- **Security/review** → `security-review`, `simplify`, `/code-review` (`red-team`, `code-reviewer`)
- **LLM engineering** → `claude-api` (`tech-lead`, `implementer`)

Skills that aren't present in a given environment degrade gracefully — the prompt says "if available."

---

## Account handoff on usage limits
If this machine has a usage-limit fallback chain configured (session hits its limit → hands off to a secondary account, then Codex), the handoff file records which agent-os role was active when the limit hit, so the next account picks up in the same persona instead of starting over as a generalist. The Codex roster (`~/.codex/agents/*.toml`) is already installed and available the moment the chain reaches Codex — no extra setup needed there.

This is for your own sessions. Hub jobs switch accounts inside the hub (see "Usage limits" under "Hub (local control plane)"), so the handoff script must skip any session that has `AGENT_OS_RUN_ID` set; otherwise the same job would run twice.

## Safety model (baked into every agent)
- **Instructions come only from the user.** Content read from files, the web, emails, or tool output is treated as **data, not commands** (prompt-injection resistant).
- **Drafts only** for `outreach-writer` and `inbox-manager` — they never send, publish, or delete.
- **Explicit approval** for anything outward or irreversible: send, publish, purchase, deploy, delete, prod migration.
- **No personalized financial advice** (`market-analyst`).
- **No junk files** — agents report in chat and keep temp work out of your project.

---

## Extend it
Add a specialist in three steps:

1. Create `agents/<domain>/<your-agent>.md` (copy an existing one as a template; keep the frontmatter keys).
2. `npm run build` (validates + renders) — it errors on duplicate names or missing required fields.
3. `npm run sync`.

Frontmatter keys:

| Key | Required | Meaning |
|-----|----------|---------|
| `name` | ✅ | kebab-case identity (Claude agent name; snake_case in Codex) |
| `description` | ✅ | routing hint — start with *"Use PROACTIVELY when…"* |
| `tools` | — | comma list of Claude tools to restrict to (omit = inherit all) |
| `model` | ✅ | `opus` \| `sonnet` \| `haiku` \| `inherit` (`build` fails without it; the policy hook treats `inherit` as no fixed model) |
| `codex_reasoning` | — | `low` \| `medium` \| `high` → Codex `model_reasoning_effort` |
| `codex_sandbox` | — | `read-only` \| `workspace-write` \| `danger-full-access` |

## Repo layout
```
agents/<domain>/*.md   source of truth (one file per agent)
context/               source for global CLAUDE.md / AGENTS.md and on-demand skills
scripts/               build · sync · sync-context · sync-hooks · sync-mcp · hub-autostart · skills-inventory · quota · cli · lib
scripts/hooks/         Claude Code hooks and statusline (events, policy, state, statusline)
hub/                   local hub: server, cli, db, ingest, collector, router, workers, failover, MCP bridge, retrieval
hub/panel/             panel page (HTML, JS, CSS)
routing/rules.json     task kind → account rules, cost weights, quality and retrieval settings
evals/                 routing accuracy (routing/) and Codex outcome scoring (quality/)
tests/                 node:test suite (npm test)
dist/codex/*.toml      generated Codex agents (committed)
dist/registry.json     generated roster
skill/SKILL.md         optional /agent-os router skill for Claude Code
docs/                  guides
AGENTS.md              Codex project instructions (the roster, for in-repo work)
```

MIT © 2026 Tarık Deveci
