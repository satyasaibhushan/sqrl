# SQRL 🐿️

**PII-safe MySQL access for AI agents.**

SQRL is an MCP server that lets Claude (or any MCP client) query your MySQL databases without ever seeing personally identifiable information. PII is replaced with stable, typed tokens — the LLM can still reason about the data, join across tables, and filter by specific values, but the real values never leave your machine's memory.

```
DB row:      { id: "usr_7xk2m", email: "jane@acme.com", plan_tier: "pro" }
LLM sees:    { id: "[USER_ID_1]", email: "[EMAIL_1]", plan_tier: "pro" }
```

Tokens are session-stable: the same value always maps to the same token, so JOINs and follow-up queries work naturally. When the LLM sends SQL containing a token (`WHERE id = '[USER_ID_1]'`), SQRL swaps the real value back in before execution.

## Features

- **PII tokenization** — classified columns are tokenized per `sqrl.yml`; the token vault lives only in process memory and dies with the session
- **Safe by default** — columns that exist in the DB but aren't classified in your config come back as `[REDACTED]`
- **Read-only by default** — only `SELECT`/`SHOW`/`DESCRIBE`/`EXPLAIN` pass the query gate; multi-statement SQL is rejected
- **Gated writes** — opt-in per table and per operation, with a two-step plan → confirm → execute flow; `UPDATE`/`DELETE` without `WHERE` are always rejected, DDL is never allowed
- **Schema drift detection** — `sqrl check` diffs the live database against your config and reports unclassified columns, stale entries, and type mismatches
- **SSH tunnels** — connect to databases behind a bastion host (key or password auth)
- **Multiple connections & projects** — one project per context, each with its own `sqrl.yml` and `.env` under `~/.sqrl/projects/`
- **Credentials never exposed** — secrets live in `.env`, are interpolated at load time, and no MCP tool ever returns them

## Quick start

Requires Node 20+.

```bash
npm install -g sqrl

# Interactive wizard: connect to MySQL, pick databases/tables, classify columns
sqrl init
```

The wizard creates `~/.sqrl/projects/<name>/` containing:

- `sqrl.yml` — your schema classification (placeholders like `${MYAPP_HOST}`, no secrets)
- `.env` — credentials, written with mode `0600`

Then hook it up to Claude Code:

```bash
claude mcp add sqrl -- sqrl serve --project <name>
```

Or add it to `.mcp.json` / `claude_desktop_config.json` manually:

```json
{
  "mcpServers": {
    "sqrl": {
      "command": "sqrl",
      "args": ["serve", "--project", "<name>"]
    }
  }
}
```

## CLI commands

| Command | What it does |
| --- | --- |
| `sqrl init` | Interactive wizard — create a project, classify columns |
| `sqrl serve --project <name>` | Start the MCP server (stdio transport) |
| `sqrl config --project <name>` | Modify a project: add connections, reclassify, add/remove tables |
| `sqrl check --project <name>` | Diff live DB schema vs `sqrl.yml`; exits 1 if unclassified columns exist |
| `sqrl projects` | List all projects |

`sqrl check` works well in CI or a cron job — it catches new columns added by migrations before they silently get redacted.

## MCP tools

| Tool | Description |
| --- | --- |
| `query` | Run a `SELECT`. Results are tokenized; inbound tokens are resolved before execution |
| `explain` | Run `EXPLAIN` on a query and return the MySQL plan |
| `list_connections` | List configured connections and capabilities (never credentials) |
| `describe_connection` | One connection's host, database, SSH status, write permissions |
| `list_tables` | Tables known to `sqrl.yml` with descriptions |
| `describe_table` | Column classifications, types, descriptions, relationships |
| `plan_write` | Validate an `INSERT`/`UPDATE`/`DELETE` against permissions; returns a single-use plan id — nothing executes |
| `execute_write` | Execute a previously planned write, after user confirmation |
| `check_schema` | Diff live schema vs config from inside the session |

## sqrl.yml reference

```yaml
version: "1.0"

# What happens to columns in query results that aren't classified below:
#   redact      → returned as [REDACTED]  (default, safe)
#   passthrough → returned as-is
unclassified_policy: redact

# Row cap applied to every query result (default 1000)
max_rows: 1000

connections:
  myapp-prod:
    host: ${DB_HOST}          # ${VAR} placeholders resolve from the project .env
    port: 3306
    database: myapp_prod
    user: ${DB_USER}
    password: ${DB_PASS}

    # Optional: SSH tunnel for databases behind a bastion
    ssh:
      host: ${SSH_HOST}
      port: 22
      user: ${SSH_USER}
      password: ${SSH_PASS}
      # privateKey: ~/.ssh/id_rsa   # alternative to password

    # Optional: per-table write permissions. Omit entirely for read-only.
    # Allowed operations: INSERT, UPDATE, DELETE. DDL is never allowed.
    writes:
      audit_log: [INSERT]
      users: [UPDATE]

    tables:
      users:
        description: "One row per registered user. Soft-deleted via deleted_at."
        columns:
          id:         { pii: indirect, token: USER_ID, description: "PK, UUID v4" }
          email:      { pii: direct,   token: EMAIL }
          plan_tier:  { pii: false,    description: "free | pro | enterprise" }
          org_id:     { pii: false,    links_to: organizations.id }
          created_at: { pii: false,    type: datetime }

# Free-text rules injected into the MCP server instructions
business_rules:
  - "All timestamps UTC"
  - "Exclude soft-deleted users (deleted_at IS NOT NULL) from most queries"
```

### Column options

| Option | Values | Meaning |
| --- | --- | --- |
| `pii` | `direct` \| `indirect` \| `false` | `direct` = identifies a person on its own (email, name); `indirect` = identifying in combination (user id, IP); `false` = not PII, passed through |
| `token` | `UPPER_SNAKE` string | Token prefix used for this column (`EMAIL` → `[EMAIL_1]`). Defaults to the column name uppercased |
| `type` | MySQL type string | Optional; lets `sqrl check` flag type drift |
| `description` | string | Shown to the LLM via `describe_table` |
| `links_to` | `table.column` | Documents relationships within the same connection |

When the same column name appears in multiple tables with different tiers, query tokenization uses the most restrictive classification.

## How writes work

1. The LLM calls `plan_write` with the statement. SQRL parses it, checks the table's allowlist in `writes`, rejects `UPDATE`/`DELETE` without `WHERE`, and returns a plan id. **Nothing is executed.**
2. The LLM is instructed to confirm the plan with you.
3. On confirmation it calls `execute_write` with the plan id. Plans are single-use — replaying an id fails.

A connection with no `writes` block is fully read-only.

## Library usage

The core engine is importable independently of the CLI/MCP layer:

```ts
import { loadConfig, ConnectionManager, QueryExecutor, PiiGate, buildColumnMap } from "sqrl";

const config = loadConfig("sqrl.yml");
const manager = new ConnectionManager();
await manager.addConnections(config.connections);

const executor = new QueryExecutor(manager, config.max_rows);
const gate = new PiiGate({ unclassifiedPolicy: config.unclassified_policy });

const result = await executor.execute("myapp-prod", "SELECT * FROM users LIMIT 5");
const safeRows = gate.tokenizeRows(result.rows, buildColumnMap(config, "myapp-prod"));
```

## Development

```bash
npm install
npm test            # vitest
npm run typecheck
npm run lint
npm run build       # tsc + vite → dist/
npm run dev -- init # run the CLI from source
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the module layout and [TASKS.md](TASKS.md) for the roadmap.

## License

MIT
