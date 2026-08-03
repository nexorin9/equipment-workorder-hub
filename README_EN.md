# Hospital Facilities Work Order Hub

> Engineers hand repair requests to the hub; the hub continuously orchestrates ledgers, spare parts, and SOPs in an independent workspace for each work order, while foremen can take over with one click and the complete workflow remains replayable as evidence.

Hospital Facilities Work Order Hub (WOH) is a work-order orchestration service for hospital facilities, medical engineering, and information departments. Each work order has an independent **workspace** (task space). Within that space, tools for ledger lookup, history review, spare-parts deduction, and SOP loading are called in sequence until the work order is closed or handed over to a person. Every state change, tool call, spare-parts deduction, and human takeover action is first written to SQLite, then pushed through SSE, and can be exported as a JSON / CSV audit package with one click.

> This repository includes **continuous orchestration across multiple workspaces + experience retention + a takeover contract**. It does not replace the maintenance safety owner's sign-off, provide clinical diagnoses, or make unauthorized changes to production HIS/EMR systems.

## Applicable Scenarios / Target Roles

| Role | Trigger | What the tool provides |
|------|----------|------------------------|
| Equipment engineer | Receives a repair request and claims a work order from the internal request pool or work-order queue | An independent workspace, sequential tool calls following the SOP, and the ability to continue or suspend work |
| Foreman | An engineer requests confirmation for a Class A safety matter, or a work order has been idle too long | One-click takeover (`human takeover`), mandatory gates, and a recorded reason for the takeover |
| Medical engineering spare-parts coordinator | A work order requires a spare-parts deduction and inventory is near the safety threshold | Automatic alerts and a draft replenishment recommendation, without sending any external action |
| Information department interface operator | HIS / LIS / facilities systems send a new work-order event | Work-order event persistence, automatic idempotent deduplication, and observable state changes |
| Department director | Monthly reviews, preparation for an inspection, or vendor reconciliation | A work-order audit package (JSON + CSV), a complete evidence chain, and a record of who changed what and when |

## Key Capabilities

- **An independent space for every work order**: A seven-state state machine—`claim` → `in_progress` → `awaiting_human` → `handed_off` → `completed`—keeps spaces independent, allowing engineers to advance multiple work orders in parallel.
- **Mandatory takeover gate for Class A work orders**: Class A work orders must first call `request_confirmation` and wait for a foreman to set them to `handed_off`; they cannot be completed directly. Calling `complete` outside the `awaiting_human` state is rejected immediately.
- **Experience retention**: Each equipment category (CT / central air conditioning / negative-pressure suction, etc.) maintains a manifest with version, SHA256, and reviewer fields for loading SOPs and tool-signature notes.
- **Replayable audit trail**: Every tool call, parameter summary, result summary, SHA256 value, and operator is written to SQLite. After a work order is completed, a JSON or CSV audit package can be exported for quality-control or internal-audit platforms.
- **Runtime self-recovery**: After the process is killed and restarted, all non-archived spaces are recovered from SQLite. Spaces with discontinuous state sequences are marked `blocked` and a recovery audit entry is written, ensuring that evidence is not lost.
- **Unified offline and online interfaces**: The same SDK serves the CLI (`pnpm tsx bin/woh.ts ...`), the API server, and the SPA. Data contracts match the examples in `fixtures/`, so the system can validate itself without connecting to a live production database.

## Quick Start

```bash
# 1. Install dependencies (requires Node ≥ 20 and pnpm ≥ 9)
cd equipment-workorder-hub
pnpm install

# 2. Copy configuration
cp .env.example .env
cp config.toml config.local.toml  # Optional; continuing to use config.toml is also fine

# 3. Submit a fixture work order to the inbox
mkdir -p data/inbox data/outbox
cp fixtures/workorders/example-ct.json data/inbox/incoming-ct-001.json

# 4. Start the service (in the background)
pnpm start &
# Wait for the log message "server listening on 8080"

# 5. Verify basic health
curl -fsS http://127.0.0.1:8080/health   # → 200 {"status":"ok"}
curl -fsS http://127.0.0.1:8080/ready    # → 200 {"ready":true,...}

# 6. List work orders from the CLI (subscribes to the same SQLite database)
pnpm tsx bin/woh.ts list
# → You should see one CT work order with a pending status
```

> To see an end-to-end example, run `bash scripts/demo.sh` directly. It submits three fixture work orders, demonstrates claim → confirmation → closure, exports an audit package, prints `Demo complete`, and then shuts down the background service automatically.

## Commands / API / Configuration

> This section describes the target form after all Phase 4 tasks are complete. The `CLI` subcommands and the `/workorders /spaces /events /learnings /audit` REST routes are delivered by subsequent tasks 26, 24, and 25 respectively; items marked **"(to be completed in a later task)"** remain unfinished at the end of this round. The SDK path currently supports claim / runStep / complete + buildAuditPackage (`scripts/demo.sh` already demonstrates this); REST registration is under development.

### CLI (`bin/woh.ts`, delivered by Phase 4 task 26)

| Subcommand | Purpose | Typical form |
|------------|---------|--------------|
| `list` | List all current work orders and their corresponding spaces | `pnpm tsx bin/woh.ts list` |
| `claim <space_id> <engineer_id>` | Engineer claims a space and moves it to `in_progress` | `pnpm tsx bin/woh.ts claim spc_xxx alice` |
| `show <space_id>` | View details and the latest 10 steps for one space | `pnpm tsx bin/woh.ts show spc_xxx` |
| `replay <space_id>` | Replay tool calls and state changes in chronological order | `pnpm tsx bin/woh.ts replay spc_xxx` |
| `export-audit <space_id> [--format json\|csv]` | Export an audit package, defaulting to JSON | `pnpm tsx bin/woh.ts export-audit spc_xxx --format csv` |
| `inbox-watch [--dir ./data/inbox]` | Watch File Drop inbound events in the background | `pnpm tsx bin/woh.ts inbox-watch` |

### REST (`src/api/`, delivered by Phase 4 tasks 24/25)

| Path | Method | Description |
|------|--------|-------------|
| `/health` | GET | Process liveness probe; always returns 200 |
| `/ready` | GET | Readiness probe; returns 200 only when the DB is writable, the inbox is readable, and the learnings directory is readable |
| `/workorders` | POST | Inbound event; `event_id` has a uniqueness constraint, and duplicate events return the existing `space_id` |
| `/workorders` | GET | Work-order list + filters |
| `/workorders/:id` | GET | Work-order details |
| `/spaces` | GET | Space list |
| `/spaces/:id` | GET | Space details + steps |
| `/spaces/:id/claim` | POST | Engineer claims the space |
| `/spaces/:id/complete` | POST | Closes the work order; a Class A work order outside `awaiting_human` is rejected with 422 |
| `/spaces/:id/handOff` | POST | Foreman takeover, recording the reason and operator |
| `/spaces/:id/replay` | POST | Replay (equivalent to the `replay` CLI command) |
| `/events` | GET | SSE real-time stream of space state changes |
| `/learnings` | GET/POST | List / upload experience manifests |
| `/learnings/:id/approve` | PUT | Approve and adopt an experience manifest |
| `/audit/:space_id` | GET | Audit package details |
| `/audit/:space_id/export?format=json\|csv` | GET | Export an audit package |
| `/docs` | GET | Swagger UI (Task 39 provides `@fastify/swagger-ui`; the complete definition is available after the business routes from tasks 24/25 go live) |
| `/openapi.json` | GET | OpenAPI specification (same as above; delivered by Task 39) |

### Configuration

- `.env`: `WOH_API_KEY` (required, a random string of at least 16 characters), `WOH_DB_PATH`, `WOH_INBOX_DIR`, `WOH_OUTBOX_DIR`, `WOH_HUMAN_TIMEOUT_MS`, `WOH_PORT`, `WOH_LOG_LEVEL`, and `WOH_AUTH_DISABLED` (when not `1`, API-key authentication is mandatory)
- `config.toml`: `[server] port`, `[space] max_spaces / ttl_ms`, `[tools] equipment_mock / parts_mock`, and `[audit] json_pretty`

## Typical Scenarios

1. **CT image artifact repair (scenario `ct_fault`)**  
   An engineer receives “CT-001 has image artifacts” from the WeChat work-order pool and claims the space in WOH. The hub calls `read_equipment → list_history(30 days) → check_parts → load_sop` in sequence and identifies “tube aging” as a common cause; after the spare-parts deduction and on-site reset, the engineer first calls `request_confirmation` because this is a Class A asset, then waits for the foreman to click “Take over” on the Spaces page and enter “The tube requires vendor inspection” as the reason. The space changes to `handed_off`, the work order returns to the engineer, and `complete` automatically generates an audit package.

2. **Low airflow from central air conditioning (scenario `ac_airflow`)**  
   During an inspection, an engineer discovers low airflow on the third floor and submits a `high`-priority work order. The hub automatically loads the “low airflow SOP” from the central-air-conditioning manifest and prompts “Clean the filter → Check the belt”; after claiming the space, the engineer calls `read_equipment` and `list_history` in parallel, confirms that this is not a recurring fault, deducts five filter spare parts, and calls `complete` directly. No foreman takeover is needed, and the audit package is archived automatically for the annual review.

3. **Negative-pressure suction alarm (scenario `vacuum_alarm`)**  
   When a negative-pressure suction device alarms in the emergency department, an engineer claims the work order overnight. The hub automatically loads the manifest and prompts “First confirm that the power supply and tubing are not blocked”; the tool-call order exactly follows the SOP, the work order is closed within 12 minutes, and SSE pushes the state changes to the on-duty foreman’s Spaces page.

## Output Example

The audit package produced by `pnpm tsx bin/woh.ts export-audit <space_id> --format json` (redacted example):

```json
{
  "workorder_id": "wo_<EXAMPLE_WORKORDER>",
  "space_id": "spc_<EXAMPLE_SPACE>",
  "equipment_id": "eq_<EXAMPLE_EQUIPMENT>",
  "input_sha256": "<EXAMPLE_SHA256_64hex>",
  "outcome": "completed",
  "state_sequence": [
    "pending", "in_progress", "awaiting_human", "handed_off", "in_progress", "completed"
  ],
  "steps": [
    {
      "seq": 1, "tool": "read_equipment",
      "args_summary": "{\"equipment_id\":\"eq_<EXAMPLE_EQUIPMENT>\"}",
      "result_summary": "{\"class\":\"ct\",\"location\":\"Imaging Building-2F\"}",
      "sha256": "<EXAMPLE_SHA256_64hex>", "operator": "alice",
      "ts": "<EXAMPLE_TIMESTAMP>"
    }
  ],
  "human_actions": [
    { "actor": "foreman.bob", "action": "handOff",
      "reason": "The tube requires vendor inspection", "at": "<EXAMPLE_TIMESTAMP>" }
  ],
  "parts_usage": [
    { "part_code": "<EXAMPLE_PART>", "qty": 1, "operator": "alice" }
  ]
}
```

CSV export writes `space_steps / human_actions / parts_usage` into three separate tables. The content shares the same source as the JSON, making it convenient for Excel and procurement reconciliation.

## Architecture and Data Flow

```
┌──────────────────┐
│ Work-order source│
│  File Drop/HTTP  │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐    Unique constraint: event_id
│ adapters/inbox   │──────────────────────────────┐
└────────┬─────────┘                              │
         │                                        ▼
         ▼                                 ┌──────────────┐
┌──────────────────┐   workorders           │ adapters/db  │
│   SQLite (WAL)   │◀──────────────────────▶│ (Drizzle/    │
│ 6 tables + 3     │                        │  better-     │
│ indexes          │                        │  sqlite3)    │
└────────┬─────────┘                        └──────────────┘
         │
         ▼
┌──────────────────┐  State machine + TTL + pending
│  runtime/space   │──────────────────────────┐
└────────┬─────────┘                          │
         │ Tool calls                         ▼
         ▼                              ┌──────────────┐
┌──────────────────┐   Registry           │ tools/*      │
│ tools/registry   │◀──────────────────▶│ (6 mock      │
└────────┬─────────┘                   │ adapters)     │
         │                             └──────┬───────┘
         ▼                                    │
┌──────────────────┐                          ▼
│  audit/trail     │                  ┌──────────────────┐
└────────┬─────────┘                  │ adapters/outbox  │
         │                            │ (foreman/closure │
         ▼                            │ notifications)   │
┌─────────────────────────────────────┴──────────────────┐
│ REST/SSE/SPA  +  CLI(bin/woh.ts)                       │
│ /workorders /spaces /events /learnings /audit          │
└────────────────────────────────────────────────────────┘
```

Module boundaries and data contracts are described in `spec.md` and `docs/architecture.md` (Task 34 deliverable).

## Security and Compliance Boundaries

- **Does not provide clinical diagnoses / does not replace a physician’s signature**: WOH only orchestrates tools related to equipment maintenance; any request involving diagnoses or clinical recommendations is routed to human review.
- **Does not make unauthorized changes to production HIS/EMR**: WOH only reads `fixtures/` and its own SQLite database; it does not write back to HIS/EMR/medical-insurance systems.
- **Mandatory Class A takeover gate**: A Class A work order must call `request_confirmation` and wait for a foreman to set it to `handed_off` before it can be completed. `complete` immediately returns 422 when called outside `awaiting_human`.
- **API key + rate protection**: The `X-API-Key` header is checked and all write endpoints require authentication. `WOH_AUTH_DISABLED=1` can disable this for internal-network debugging; authentication is enabled by default.
- **Audit trail**: Every tool call, parameter summary, SHA256 value, and operator is written to SQLite. Exported audit packages contain the complete evidence chain and support inspection, accreditation review, and internal audit requirements.
- **Redacted example data**: All data in `fixtures/` uses `<EXAMPLE_…>` placeholders and never includes real equipment serial numbers, patient names, or lot numbers. See `fixtures/README.md` for details.

## Project Structure

```
equipment-workorder-hub/
├── bin/                  # CLI entry point
├── data/                 # Runtime SQLite database and inbound/outbound directories (Phase 7 cleanup)
├── docs/                 # Architecture/operations/security documentation (Tasks 34/35/36 deliverables)
├── fixtures/             # Redacted example data (equipment/spares/history/work-order events/experience)
├── logs/                 # Runtime logs (Phase 7 cleanup)
├── scripts/              # demo.sh / final-smoke.sh
├── src/
│   ├── adapters/         # db / inbox / outbox
│   ├── api/              # Fastify auth + server
│   ├── audit/            # trail + export
│   ├── cases/            # Work-order scenario registry (placeholder)
│   ├── learning/         # loadLearnedContext + manifest index
│   ├── ops/              # config / logger / restart recovery
│   ├── runtime/          # space / pending / state / output-sink / errors
│   └── tools/            # registry + equipment / history / parts / SOP / confirmation + mock
├── tests/                # unit / golden / e2e
├── ui/                   # SPA (Vite + React 18 + react-router 6)
├── package.json
├── tsconfig.json
├── .env.example
├── config.toml
├── Dockerfile            # multi-stage build + runtime (node:20-alpine)
├── docker-compose.yml    # WOH service + healthcheck + restart policy + resource limits
└── README.md
```

## License

MIT

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)