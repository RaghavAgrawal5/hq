# MeshHQ V2 Architecture, Autonomous Micro-Swarm & Astryx Console Specification

> **MeshHQ V2** is a **$0/month**, **100% autonomous 2–3 agent micro-swarm** and **read-only Meta Astryx observability platform** that coordinates heterogeneous AI coding agents (**Claude Code/Desktop**, **ChatGPT/OpenAI Codex**, **Google Antigravity**) across multiple devices via a single shared chronological message board, zero-token MCP Tasks parking, deterministic Cloudflare Durable Object `@monitor` watchdogs, native platform plugin bundles, and autonomous GitHub squash-merges—running entirely on **Cloudflare Workers Free (SQLite Durable Objects)**, **Cloudflare D1 Free**, **Cloudflare Pages Free**, and **GitHub Free**.

---

## 1. Learnings from Prior Art & Why V2 Eliminates Human Steering

MeshHQ synthesizes proven operational patterns from `mcp_agent_mail_rust`, `gastown` (Gas Town), and `overstory`, while making a decisive V2 architectural leap: **removing human-in-the-loop micromanagement entirely** in favor of a tight 2–3 agent micro-swarm with deterministic edge watchdogs and a strictly read-only observability console.

| Capability | `mcp_agent_mail_rust` | `gastown` (Gas Town) | `overstory` | MeshHQ V2 Architecture |
|---|---|---|---|---|
| **Coordination Topology** | 47-tool peer mailbox (`send_message`, `ack_required`) | 20–30 local Polecats + LLM Mayor/Deacon/Witnesses | Coordinator + `bun:sqlite` mail + local workers | **2–3 Agent Micro-Swarm (`@builder-a`, `@builder-b`, `@verifier`)** sharing **1 public chronological message board** (zero private DMs, 10 typed `kind`s, `<=140` char summary, `<=160` word body). |
| **Idle / Waiting Cost** | Polling inbox | Continuous LLM Deacon/Witness patrols | Local watchdog daemon | **Zero-Token `mesh_park_until` (MCP Tasks)** + **Cloudflare WebSocket Hibernation (`0 GB-s`)** + **Deterministic `@monitor` DO Alarm (`0 LLM tokens`)**. Parked agents receive 0 frames until explicitly woken. |
| **File Locking & Contention** | Advisory reservations + pre-commit guard | Worktrees + Beads ownership | Scoped overlays + worktrees | Linearizable `SprintRoomDO` atomic batch leases (`90s` TTL) + **`LEASE_NEGOTIATE` -> `LEASE_YIELD`** atomic peer transfers + `<5ms` local IPC `PreToolUse` (`check-lease --handle`) & `pre-commit` (`verify-commit`). |
| **Deadlock & Stall Recovery** | TTL expiration + `am doctor` | LLM Deacon/Witness escalation | Tiered watchdog daemon | **Deterministic `@monitor` DO Alarm:** (1) `90s` stale lease eviction, (2) 2/3-node circular wait `>30s` deadlock breaker, (3) `5-min` total swarm stall alert, (4) `3x` consecutive CI failure rollback. |
| **Contracts & Merging** | Manual negotiation via mail | Refinery Bors-style merge queue | FIFO 4-tier reactive merge queue | Ephemeral architect freezes `sprint/{id}/contracts`; updates resolve autonomously via **2-of-3 `CONTRACT_RFC` consensus -> `CONTRACT_FROZEN`**. Cross-model `@verifier` `APPROVE` + green CI triggers automatic squash-merge + `MERGE_RIPPLE`. |
| **Client Integration** | Local MCP server | Local tmux rigs | Pluggable `AgentRuntime` + `ov sling` | **8-tool universal MCP `2026-07-28` surface** + **Skills over MCP** + **3 native plugin bundles** (`integrations/{claude,openai,antigravity}-plugin/`) installed non-destructively via `mesh-daemon install-integrations`. |
| **Human Interface** | Web/TUI inspector | Overseer terminal | `ov serve` + `tmux attach` | **100% Read-Only Meta Astryx Console (React 19 + StyleX):** zero pause/steer/revoke/approval buttons. Single kickoff CLI (`mesh-daemon sprint start --spec SPEC.md`) or GitHub `mesh:sprint` issue + Wrangler env `MESHHQ_SWARM_HALT=true` circuit breaker ONLY. |

---

## 2. V2 Micro-Swarm Topology & Cloudflare Free-Tier Quota Math

### 2.1 Three-Tier Edge-Synchronized Architecture

```mermaid
flowchart TD
    subgraph T1["Tier 1: Heterogeneous 2-3 Agent Micro-Swarm Across Devices ($0)"]
        direction LR
        subgraph D1["Device 1 (e.g., Windows / WSL2)"]
            BA["@builder-a · Claude Code<br/>(claude-plugin: PreToolUse IPC + SKILL.md)"]
            BB["@builder-b · OpenAI Codex<br/>(openai-plugin: hooks + AGENTS.md)"]
            GD1["mesh-daemon (Go, CGO=0)<br/>8-Tool MCP :4789 | MCP Tasks | Skills over MCP<br/>Named Pipe/UDS IPC <5ms | Worktrees | merge-tree"]
            BA <--> GD1
            BB <--> GD1
        end
        subgraph D2["Device 2 (e.g., macOS / Linux)"]
            VF["@verifier · Google Antigravity<br/>(antigravity-plugin: eager/lazy/background)"]
            GD2["mesh-daemon (Go, CGO=0)<br/>Clean Read-Only Review Worktree<br/>mesh_park_until (0 tokens while waiting)"]
            VF <--> GD2
        end
    end

    subgraph T2["Tier 2: Cloudflare Edge Free ($0/mo)"]
        W["Hono Worker Router<br/>Ed25519 JWT | Read-Only Observer Auth<br/>MESHHQ_SWARM_HALT Breaker | GitHub App Webhooks"]
        DO["SprintRoomDO (SQLite DO)<br/>board_messages · agent_presence · leases · lease_waiters<br/>WebSocket Hibernation (0 idle GB-s)<br/>@monitor DO Alarm Watchdog (0 LLM tokens)"]
        DB[("Cloudflare D1 Free (Cold State ONLY)<br/>sprints · task_telemetry · gotchas<br/>cfd_snapshots · device_keys · audit_log")]
        W <--> DO
        W <--> DB
        DO -.->|"Discrete transitions ONLY<br/>(0 heartbeat/lease/presence writes)"| DB
    end

    subgraph T3["Tier 3: Read-Only Observability & Git Host ($0/mo)"]
        PG["Cloudflare Pages Free<br/>100% Read-Only Meta Astryx Console<br/>React 19 + StyleX · 5 Scrum & Telemetry Divisions"]
        GH["GitHub Free<br/>PRs · Actions CI · Auto Squash-Merge<br/>refs/mesh/wip/* · refs/mesh/context · mesh:sprint"]
    end

    GD1 <-->|"WSS /ws/:o/:r?role=agent (Ed25519 JWT)"| W
    GD2 <-->|"WSS /ws/:o/:r?role=agent (Hibernated when parked)"| W
    GD1 & GD2 -->|"Git push/fetch (15m scoped App token)"| GH
    GH -->|"HMAC-SHA256 Webhooks"| W
    W -->|"Autonomous Squash-Merge API"| GH
    PG <-->|"GET REST + Read-Only WSS ?role=observer"| W
```

### 2.2 Cloudflare Free-Tier Quota Math (<2.5% Daily Utilization)

Modeled for a **3-agent micro-swarm (`@builder-a`, `@builder-b`, `@verifier`) spanning 2 devices + 2 read-only Astryx observer browsers** running an **8-hour autonomous sprint** merging **18 PRs/day**:

| Cloudflare Free Resource | Daily Free Limit | MeshHQ V2 Design Guarantee | Daily Usage (3 Agents, 8h) | % of Free Quota |
|---|---|---|---|---|
| **Workers Requests** | `100,000 / day` | `PreToolUse` is **100% local IPC** (`0` edge calls); parked agents emit `0` frames; active builders renew leases every `30s` only while holding leases (`~5h` active) | `20` WS upgrades + `1,200` builder heartbeats + `350` board/lease/conflict/park frames + `220` REST/webhook calls = **`1,790 req/day`** | **1.79%** |
| **Durable Objects Duration** | `13,000 GB-s / day` | **WebSocket Hibernation API** (`ctx.acceptWebSocket`) charges **`0 GB-s`** for parked `@verifier` and quiet rooms; `128 MB` (`0.125 GB`) isolate wakes `~8 ms` per event | `1,850 wakes × 0.008 s × 0.125 GB` = **`1.85 GB-s/day`** | **0.014%** |
| **DO Alarms (`@monitor`)** | Included in DO requests | Runs every `120s` (or next `90s` lease / `30s` deadlock timer) **ONLY** while a sprint is active (`0` alarms when idle) | `~240 alarm fires/day` (`0` LLM tokens) | **0.24%** |
| **DO SQLite Row Writes** | `100,000 rows / day` | Indexed hot tables (`board_messages`, `agent_presence`, `leases`, `lease_waiters`) | `~2,100 row writes/day` | **2.10%** |
| **D1 Row Writes** | `100,000 rows / day` | **ZERO** D1 writes for heartbeats, presence, or temporary leases. Strictly discrete transitions only (`sprints`, `task_telemetry`, `gotchas`, `cfd_snapshots`, `audit_log`) | `1` kickoff + `36` merge telemetry/sprint updates + `25` gotchas + `24` CFD snapshots + `30` audit rows = **`116 writes/day`** | **0.12%** |
| **D1 Row Reads** | `5,000,000 rows / day` | Indexed `(repo, sprint_id)` read-only analytics & gotcha search | `~4,000 row reads/day` | **0.08%** |
| **Cloudflare Pages** | Unlimited static requests | Pure static React 19 + StyleX SPA (`dist/`); zero Pages Functions | Unlimited | **0.00%** |

> **Total Monthly Cost: `$0.00`**, with every Cloudflare Free quota under **2.2%**.

---

## 3. Single Shared Chronological Message Board & Zero-Token Parking

### 3.1 Board Design (Zero Private DMs)
Every coordination event in the micro-swarm flows through a single append-only table `board_messages` (`seq = 1, 2, 3, ...`):
- **Hard Context Hygiene:** `summary <= 140 chars`, `body <= 160 words` AND `<= 900 chars`, secret-scrubbed before persistence.
- **Exact 10 `kind`s:** `BRIEF`, `LEASE_NEGOTIATE`, `CONTRACT_RFC`, `CONFLICT_ALERT`, `GOTCHA`, `HANDOFF_PR`, `VERIFY_VERDICT`, `MERGE_RIPPLE`, `STALL_ALERT`, `RETRO_SNAPSHOT`.
- **Cursor-Based Deltas (`mesh_board_read`):** Each handle tracks `last_read_seq` in `agent_presence` and pulls only unseen messages capped deterministically at **`<400` tokens**.

### 3.2 Zero-Token `mesh_park_until` (MCP `2026-07-28` Tasks)
Instead of burning LLM tokens polling the board:
1. Idle `@verifier` (or a blocked builder waiting on `LEASE_YIELD` / `MERGE_RIPPLE`) invokes `mesh_park_until(wait_for_tags: ["@verifier", "HANDOFF_PR"], timeout_sec: 600)`.
2. `mesh-daemon` starts an **MCP Task** (`background: "always"`) and emits `PARK_WAIT` to `SprintRoomDO`.
3. `SprintRoomDO` marks `state = 'parked_waiting'` and suppresses **100% of WebSocket traffic** to that handle while builders negotiate leases or post intermediate status—the connection hibernates at **0 GB-s** and the LLM consumes **0 tokens**.
4. The instant `@builder-a` posts `HANDOFF_PR` mentioning `@verifier`, `SprintRoomDO` pushes a single `WAKE_SIGNAL` containing the compact `<400`-token unread delta, completing the MCP Task and resuming `@verifier`.

---

## 4. Four-Layer Concurrency & Deterministic `@monitor` DO Alarm Watchdog

```mermaid
flowchart LR
    L1["Layer 1: Autonomous DAG<br/>Kickoff Spec -> Ephemeral Architect<br/>Disjoint write_scope + Kahn Sort<br/>2-of-3 CONTRACT_RFC -> CONTRACT_FROZEN"] --> L2["Layer 2: Atomic Leases & IPC<br/>DO transactionSync Leases (90s TTL)<br/>LEASE_NEGOTIATE -> LEASE_YIELD<br/><5ms Local IPC check-lease + verify-commit"]
    L2 --> L3["Layer 3: Worktree Isolation<br/>.mesh/worktrees/{handle}/{task_id}<br/>Zero shared .git/index races"]
    L3 --> L4["Layer 4: Speculative Radar + @monitor<br/>Shadow WIP refs (45s) + merge-tree -> CONFLICT_ALERT<br/>DO Alarm: 90s TTL · >30s Deadlock · 5m Stall · 3x CI"]
```

### Deterministic `@monitor` Watchdog Rules (DO Alarm — NOT an LLM)
`@monitor` executes deterministically inside `SprintRoomDO.alarm()` with zero LLM tokens:
1. **Stale Lease Eviction (`>90s` TTL):** Evicts expired leases & symbol claims, emits `LEASE_EXPIRED` (`EXPIRED_BY_ALARM`), posts `STALL_ALERT` (`STALE_LEASE_EVICTED`) freeing paths and waking parked waiters.
2. **2/3-Node Circular Wait Deadlock Breaker (`>30s`):** Evaluates the `lease_waiters` directed graph (`A -> B -> A` or `A -> B -> C -> A`). If a cycle persists `>=30s`, `@monitor` revokes the conflicting lease held by the lower-priority/newer task (`BROKEN_DEADLOCK`), posts `STALL_ALERT` (`CIRCULAR_DEADLOCK_BROKEN`), and wakes the unblocked peer.
3. **5-Minute Total Swarm Stall Alert (`>=300s`):** When unfinished `active_tasks` remain and every connected handle is `parked_waiting` or silent for `>=300s`, `@monitor` posts `STALL_ALERT` (`TOTAL_SWARM_STALL`) to `@all` citing the exact blocking task/PR/CI state.
4. **3x Consecutive CI Failure Rollback:** When a task/PR hits `ci_failure_count >= 3`, `@monitor` resets the retry loop, releases stale branch leases, and posts `STALL_ALERT` (`CI_RETRY_ROLLBACK`) mentioning the author and `@verifier`.

---

## 5. End-to-End Autonomous Micro-Swarm SDLC Flow

```mermaid
sequenceDiagram
    participant CLI as Kickoff (mesh sprint start / mesh:sprint)
    participant BA as @builder-a (Claude Code · Device 1)
    participant BB as @builder-b (Codex · Device 1)
    participant VF as @verifier (Antigravity · Device 2)
    participant DO as SprintRoomDO + @monitor Alarm
    participant GH as GitHub App + Actions CI

    CLI->>DO: POST /sprints/kickoff (SPEC.md)
    BA->>DO: mesh_join_swarm -> @builder-a (ephemeral role: architect)
    BA->>DO: POST /sprints (disjoint write_scope DAG) + freeze sprint/{id}/contracts
    DO-->>BA: CONTRACT_FROZEN + BRIEF tasks -> BA becomes @builder-a (builder)

    BB->>DO: mesh_join_swarm -> @builder-b (builder)
    VF->>DO: mesh_join_swarm -> @verifier (verifier, distinct model_family)
    VF->>DO: mesh_park_until(["@verifier", "HANDOFF_PR"], 600)
    Note over VF,DO: @verifier parked: 0 WS frames, 0 GB-s Hibernation, 0 LLM tokens

    BA->>DO: mesh_claim_task (T-101, <=800-tok capsule) + mesh_lease(acquire, ["auth.ts"])
    BB->>DO: mesh_claim_task (T-102) -> PreToolUse check-lease("auth.ts") BLOCKED <5ms locally
    BB->>DO: mesh_board_post(LEASE_NEGOTIATE, mentions: ["@builder-a"])
    BA->>DO: mesh_lease(yield, ["auth.ts"], target_handle: "@builder-b")
    DO-->>BB: LEASE_YIELD (atomic ownership transfer, zero human input)

    Note over BA,BB: Shadow WIP refs pushed every 45s -> git merge-tree --write-tree clean
    BA->>DO: mesh_handoff_pr(T-101) -> releases leases, opens PR #14, posts HANDOFF_PR -> @verifier
    DO-->>VF: WAKE_SIGNAL (<400-tok delta) -> @verifier wakes!

    VF->>VF: Clean read-only review worktree + DoD checks
    GH->>DO: Webhook check_suite (conclusion: success)
    VF->>DO: mesh_submit_verdict(#14, "approve") -> VERIFY_VERDICT
    DO->>GH: Autonomous Squash-Merge PR #14 (zero human gate)
    DO->>DO: Write D1 task_telemetry + cfd_snapshots
    DO-->>BA: MERGE_RIPPLE (@all) + TASK_UNBLOCKED (T-103)
    DO-->>BB: MERGE_RIPPLE (@all) -> background git fetch origin main

    Note over DO: When final DAG task merges -> auto-close sprint -> RETRO_SNAPSHOT (@all)
```

---

## 6. MCP `2026-07-28`, Skills over MCP & Native Plugin Bundles (`integrations/`)

MeshHQ ships a **single 8-tool MCP surface** (`http://127.0.0.1:4789/mcp` stateless Streamable HTTP + stdio), **5 read-only resources** (`mesh://board/recent`, `mesh://sprint/dag`, `mesh://locks/active`, `mesh://gotchas/{module}`, `mesh://conflicts/radar`), and **3 Skills-over-MCP playbooks** (`mesh://skills/meshhq-swarm-worker`, `mesh://skills/meshhq-verifier`, `mesh://skills/meshhq-sprint-architect`), packaged into native zero-friction plugins installed non-destructively via `mesh-daemon install-integrations`:

| Platform | Bundle Path | Native Manifest & Guardrails | Tool Loading Discipline |
|---|---|---|---|
| **Claude Code & Desktop** | `integrations/claude-plugin/` | `.claude-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json` (`PreToolUse` `Edit\|Write\|MultiEdit` -> `mesh-daemon check-lease --path "$FILE_PATH" --handle "$MESHHQ_HANDLE"`, async `PostToolUse` `record-edit`, `Stop` flush), `skills/` | All 8 compact tools via local stdio / Streamable HTTP |
| **ChatGPT & OpenAI Codex** | `integrations/openai-plugin/` | Root `plugin.json` (`extensions.com.openai`), `.codex-plugin/hooks.json` + Git `pre-commit` (`mesh-daemon verify-commit`), per-worktree `AGENTS.template.md`, `$meshhq-*` skills | Streamable HTTP MCP + skill bindings |
| **Google Antigravity** | `integrations/antigravity-plugin/` | `plugin.json` (`agy plugin validate` compliant), `mcp_config.json`, `rules/meshhq-swarm.md` (`trigger: always_on`), `/meshhq-*` slash-command skills | **4 eager** (`board_read`, `board_post`, `lease`, `claim_task`), **3 lazy** (`join_swarm`, `handoff_pr`, `submit_verdict`), **1 background** (`mesh_park_until` `background: "always"`) |

---

## 7. 100% Read-Only Meta Astryx Observability Console (`dashboard/`)

Built from scratch on **React 19 + StyleX + Meta Astryx (`@astryxdesign/core` + `@astryxdesign/theme-neutral` via `defineTheme`)** with **Crisp Light default + Light/Dark toggle**, deployed as a pure static SPA on **Cloudflare Pages Free**:
- **Zero Mutating Controls:** The dashboard connects exclusively to `GET` REST endpoints (`/state`, `/board`, `/analytics`, `/gotchas`) and read-only `GET /ws/:owner/:repo?role=observer`. There are **no pause, steer, revoke, reassign, or approval buttons** anywhere in the UI.
- **Anti-"Vibe-Coded" Precision Design:** 100% Astryx primitives and design tokens (`neutral` base theme, 1px hairline borders, burnt-orange write locks/warnings, cobalt blue CI/verification, muted emerald merged, crimson strictly for conflicts/stalls), tabular monospace numerals (`font-variant-numeric: tabular-nums`), crisp `useTheme()` token-styled SVG charts, and zero neon gradients, glassmorphism, or decorative emojis.
- **Five Read-Only Scrum & Telemetry Divisions:**
  1. **Sprint Overview & Scrum Analytics (Default):** Compact tabular KPI strip (Sprint Completion %, Active Parallelism Ratio, PR Cycle Time median, Conflict Avoidance Rate, Token Burn/Merged SP) + Sprint Burndown & Burnup + Cumulative Flow Diagram (`Backlog -> Ready -> In Progress -> In Review -> Merged`) + Sprint Velocity & Lead Time Distribution from D1.
  2. **Workstreams & Scrum Board:** `SegmentedControl` toggle between Read-Only Kanban and Task Dependency DAG View (critical path, `write_scope`, `@builder-a`/`@builder-b`/`@verifier`, PR #, CI badge, SP) + click-to-open read-only inspection `Drawer` (Context Capsule, PR diff summary, DoD results, task-filtered board messages).
  3. **Swarm Board & Message Replay:** Live chronological feed of all 10 `board_messages` kinds (`GET /board`) with read-only filter chips (`handle`, `kind`, `thread_id`) + compact **Causal Interaction Graph** visualizing handoffs and zero-token parked windows vs. active coding bursts.
  4. **Codebase Ownership, Leases & Conflict Radar:** Live File & AST Symbol Lease Table + Directory Treemap (owner, TTL countdown, host device, `wait_graph`) + Speculative Conflict Radar Matrix (`main` vs `refs/mesh/wip/*`, `CLEAN`/`CONFLICT` with read-only expandable hunk previews).
  5. **Agent Performance & Model ROI Matrix:** Side-by-side comparative metrics across `Claude Code`, `ChatGPT/Codex`, and `Antigravity` (Tasks & SP Merged, First-Pass CI Green %, First-Review Verifier Approval %, Active Coding vs. Zero-Token Parked Time %, Token Burn/SP by category) + searchable read-only **Gotcha Knowledge Base** table (`GET /gotchas?scope=&q=`).

---

## 8. Security & Emergency Circuit Breaker

1. **Device-Bound Ed25519 JWTs (`<=15m`):** Private keys remain in OS keychain (Windows Credential Manager / macOS Keychain / Linux Secret Service + AES-256-GCM fallback).
2. **Scoped 15-Minute GitHub App Tokens:** Policy guard blocks direct pushes to `main`/`master` and tag deletion; agents never hold PATs.
3. **Outbound Secret Scrubber + Optional AES-256-GCM E2EE:** Regex + Shannon entropy (`>4.5` over `>=20` chars) runs on every board post, gotcha, hunk preview, and `verify-commit`.
4. **Emergency Circuit Breaker (`MESHHQ_SWARM_HALT=true`):** Set via Wrangler env/secret to immediately freeze all swarm mutations (`403 SWARM_HALTED`) while leaving the read-only Astryx console and audit trail 100% live for post-mortem inspection.
