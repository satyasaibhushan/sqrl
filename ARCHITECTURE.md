# SQRL Architecture

> An agentic database tool that deeply understands your MySQL schema — usable as a Claude Code MCP server and as a standalone Electron workbench.

## Overview

SQRL has two interfaces powered by a shared core:

1. **MCP Server** — a tool for Claude Code that lets the AI query, explore, and debug your MySQL database with full schema context and PII-safe tokenization.
2. **Electron Workbench** — a desktop SQL client with an agentic chat panel, visual schema annotations, and gesture-based data exploration.

The unifying piece is `sqrl.yml` — a config file (checked into your repo) that describes your connections, table/column meanings, relationships, business rules, and PII classifications.

## Stack

| Layer | Technology | Why |
|---|---|---|
| Language | TypeScript | MCP SDK is TS-first. Anthropic SDK is TS-first. One language everywhere. |
| Runtime | Node.js | mysql2 driver, fast iteration, huge ecosystem |
| MCP SDK | @modelcontextprotocol/sdk | Anthropic's official reference implementation |
| LLM SDK | @anthropic-ai/sdk | First-class Claude API support |
| MySQL | mysql2 | Battle-tested, supports prepared statements, connection pooling |
| Config | js-yaml | Parse sqrl.yml |
| Desktop | Electron | Same language as backend. No Rust bridge needed. |
| Frontend | React | For the Electron renderer (workbench UI) |

## System Architecture

```
+-------------------------------------------------------+
|                      SQRL App                          |
|                                                        |
|  +--------------+  +------------+  +-----------------+ |
|  |  Workbench   |  |  Agent     |  |  MCP Server     | |
|  |  UI          |  |  Chat      |  |  (Claude Code)  | |
|  |  (Electron)  |  |  Panel     |  |                 | |
|  |              |  |            |  |                 | |
|  |  - Query tab |  |  Anthropic |  |  Exposes:       | |
|  |  - Script tab|  |  SDK       |  |  - query        | |
|  |  - Results   |  |            |  |  - describe     | |
|  |  - Gestures  |  |            |  |  - explain      | |
|  |   (opt+click |  |            |  |  - find_related | |
|  |    cmd+hover)|  |            |  |  - search       | |
|  +------+-------+  +-----+------+  +-------+---------+ |
|         |                |                  |           |
|  +------v----------------v------------------v---------+ |
|  |                 Core Engine                         | |
|  |                                                     | |
|  |  +-------------------+  +--------------------------+| |
|  |  | MySQL Connection  |  | sqrl.yml Parser          || |
|  |  | Pool (mysql2)     |  | (schema + metadata)      || |
|  |  +--------+----------+  +------------+-------------+| |
|  |           |                          |              | |
|  |  +--------v--------------------------v------------+ | |
|  |  |              PII Gate                           | | |
|  |  |                                                 | | |
|  |  |  - Token Vault (in-memory Map<string,string>)  | | |
|  |  |  - Outbound: tokenize DB results for LLM       | | |
|  |  |  - Inbound: de-tokenize LLM SQL for DB         | | |
|  |  |  - Display: de-tokenize LLM text for user      | | |
|  |  |  - Unclassified columns: auto-redact            | | |
|  |  +-------------------------------------------------+ | |
|  +-----------------------------------------------------+ |
+-----------------------------------------------------------+
```

## Core Concepts

### 1. sqrl.yml — The Config File

The single source of truth for everything SQRL knows about your database. Lives in your project root, checked into git.

```yaml
version: "1.0"

connections:
  production:
    host: ${PROD_DB_HOST}
    port: 3306
    database: myapp_prod
    user: ${PROD_DB_USER}
    password: ${PROD_DB_PASS}

  staging:
    host: 127.0.0.1
    port: 3306
    database: myapp_staging
    user: root
    password: ${STAGING_DB_PASS}

# Columns that exist in the DB but are NOT listed here
# get fully redacted in any LLM context. Safe by default.
unclassified_policy: redact

tables:
  users:
    description: "One row per registered user. Soft-deleted via deleted_at."
    columns:
      id:          { pii: indirect, token: USER_ID, description: "PK, UUID v4" }
      email:       { pii: direct,   token: EMAIL,   description: "Login email, unique, lowercase" }
      name:        { pii: direct,   token: NAME,    description: "Display name" }
      phone:       { pii: direct,   token: PHONE,   description: "Optional, E.164 format" }
      plan_tier:   { pii: false,    description: "free | pro | enterprise" }
      org_id:      { pii: false,    links_to: organizations.id }
      created_at:  { pii: false }
      deleted_at:  { pii: false,    description: "NULL = active" }

  organizations:
    description: "B2B accounts. Users belong via org_members."
    columns:
      id:            { pii: false }
      name:          { pii: false }
      billing_email: { pii: direct, token: BILLING_EMAIL }

  orders:
    description: "Immutable purchase records. Corrections via refunds table."
    columns:
      id:               { pii: false }
      user_id:          { pii: indirect, token: USER_ID, links_to: users.id }
      status:           { pii: false, description: "pending|confirmed|shipped|delivered|cancelled" }
      total:            { pii: false, description: "USD" }
      shipping_address: { pii: direct,  token: ADDRESS }
      created_at:       { pii: false }

business_rules:
  - "Users belong to orgs via org_members, not directly"
  - "enterprise plan_tier implies org_id IS NOT NULL"
  - "Orders are immutable — corrections via refunds table"
  - "All timestamps UTC"
  - "Exclude soft-deleted users (deleted_at IS NOT NULL) from most queries"
```

### 2. PII Classification Tiers

| Tier | Meaning | Example | LLM Behavior |
|---|---|---|---|
| `direct` | Directly identifies a person | email, phone, name | Tokenized: `jane@acme.com` -> `[EMAIL_1]` |
| `indirect` | Opaque key that joins to direct PII | user_id, org_id | Tokenized: `usr_7xk2m` -> `[USER_ID_1]` |
| `false` | Not PII | plan_tier, status, created_at | Passthrough — sent to LLM as-is |
| (unclassified) | Column exists in DB but not in config | any new column | Redacted: `[REDACTED]` — never reaches LLM |

### 3. Token Vault

An in-memory bidirectional map, scoped to a single session. Never persisted to disk.

```
Forward:  value -> token
  "jane@acme.com"  -> "[EMAIL_1]"
  "usr_7xk2m"      -> "[USER_ID_1]"

Reverse:  token -> value
  "[EMAIL_1]"      -> "jane@acme.com"
  "[USER_ID_1]"    -> "usr_7xk2m"
```

**Token naming convention**: Tokens are typed and sequential (`[EMAIL_1]`, `[EMAIL_2]`) rather than random hashes. This lets the LLM reason about data semantics (it knows `[EMAIL_1]` is an email) without seeing the actual value.

**Consistency**: The same value always maps to the same token within a session. This means JOINs work — if `users.id` and `orders.user_id` both contain `usr_7xk2m`, they both become `[USER_ID_1]`, and the LLM can follow the relationship.

### 4. The Bidirectional Flow

```
Step 1: User asks "Why is jane@acme.com getting 500 errors?"

Step 2: LLM generates SQL
        SELECT id, email, plan_tier FROM users WHERE email = 'jane@acme.com'

Step 3: Query executes against MySQL, returns raw results
        { id: "usr_7xk2m", email: "jane@acme.com", plan_tier: "pro" }

Step 4: PII Gate tokenizes results before sending to LLM
        { id: "[USER_ID_1]", email: "[EMAIL_1]", plan_tier: "pro" }
        Vault now knows: [EMAIL_1] = jane@acme.com, [USER_ID_1] = usr_7xk2m

Step 5: LLM generates follow-up SQL using tokens
        SELECT id, user_id, status FROM orders WHERE user_id = '[USER_ID_1]'

Step 6: PII Gate de-tokenizes SQL before executing
        SELECT id, user_id, status FROM orders WHERE user_id = 'usr_7xk2m'

Step 7: Results tokenized again, sent to LLM, loop continues...

Step 8: LLM's final answer: "User [EMAIL_1] has 3 failed orders..."
        PII Gate de-tokenizes for display to user:
        "User jane@acme.com has 3 failed orders..."
```

**Edge case — first message leaks PII**: When the user types `jane@acme.com` directly, the vault is empty and the first LLM call sees the raw email. After Step 4 populates the vault, all subsequent LLM calls have the email replaced with `[EMAIL_1]` in the conversation context. One leak on call 1, clean from call 2 onward.

**Optional input scanning**: Set `input_scanning: true` in sqrl.yml to pre-scan user input for patterns matching PII columns (email regex, phone regex, etc.) and tokenize before the first call. Off by default (config-driven philosophy).

### 5. MCP Server Tools

The MCP server exposes these tools to Claude Code:

| Tool | Arguments | Returns | PII Handling |
|---|---|---|---|
| `query` | `{ sql: string, connection?: string }` | Tokenized query results | All PII columns tokenized |
| `describe_table` | `{ table: string }` | Schema + column descriptions + PII flags from sqrl.yml | No PII (metadata only) |
| `explain_column` | `{ table: string, column: string }` | Description, PII tier, business meaning, relationships | No PII (metadata only) |
| `find_related` | `{ table: string, column: string, value: string }` | All rows in linked tables matching this value (via links_to) | All PII columns tokenized |
| `search_data` | `{ description: string }` | AI-guided search — interprets the description, picks tables, runs queries | All PII columns tokenized |
| `list_tables` | `{}` | All tables with descriptions from sqrl.yml | No PII (metadata only) |
| `check_schema` | `{}` | Diff between live DB schema and sqrl.yml — lists unclassified columns | No PII (metadata only) |

### 6. Workbench Features

#### Tabs
- **Query** — Ad-hoc SQL editor with syntax highlighting and autocomplete
- **Agent** — Natural language chat panel. Uses Anthropic SDK. Full tokenization loop.
- **Scripts** — Saved .sql files with template variables

#### Gestures
- **Option+Click** on cell/row — Selects it. Option+drag for multi-select. Floating toolbar: "Filter by these", "Count matching", "Ask AI about these". Generates a WHERE clause scoped to selection.
- **Cmd+Hover** on any FK cell — Shows a popover with the linked row's data (follows `links_to` in sqrl.yml). E.g., hovering on `user_id = usr_7xk2m` shows that user's name, email, plan_tier.

#### Schema Annotator
- Visual editor for sqrl.yml — click a column to add/edit its description, PII tier, token prefix, and links_to relationship.
- Changes write back to sqrl.yml on disk.

### 7. Safety Defaults

| Concern | Default Behavior |
|---|---|
| Unclassified columns | Fully redacted in LLM context |
| DML/DDL statements | Rejected by query parser (SELECT only) |
| Token vault | In-memory only, destroyed on session end |
| Credentials | Read from environment variables |
| Input scanning | Off (opt-in via `input_scanning: true`) |

## Directory Structure

```
sqrl/
  package.json
  tsconfig.json
  sqrl.yml                          # example config
  src/
    core/
      config.ts                     # sqrl.yml parser + types
      connection.ts                 # MySQL connection pool (mysql2)
      pii-gate.ts                   # Token vault + tokenize/detokenize
      query-executor.ts             # Runs SQL, enforces SELECT-only
      schema-introspector.ts        # Reads live DB schema (information_schema)
      schema-checker.ts             # Diffs live schema vs sqrl.yml
    mcp/
      server.ts                     # MCP server entry point
      tools/
        query.ts                    # query tool
        describe-table.ts           # describe_table tool
        explain-column.ts           # explain_column tool
        find-related.ts             # find_related tool
        search-data.ts              # search_data tool
        list-tables.ts              # list_tables tool
        check-schema.ts             # check_schema tool
    cli/
      index.ts                      # CLI entry: sqrl serve, sqrl check
    electron/                       # Phase 2
      main.ts                       # Electron main process
      renderer/
        App.tsx
        components/
          TableBrowser.tsx
          QueryEditor.tsx
          AgentChat.tsx             # Phase 3
          SchemaAnnotator.tsx
          LinkedDataPopover.tsx     # Phase 3
```

## Configuration for Claude Code

Once Phase 1 is built, add to `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "sqrl": {
      "command": "npx",
      "args": ["sqrl", "serve", "--config", "/path/to/your/project/sqrl.yml"]
    }
  }
}
```

Then in Claude Code, you can say:
- "Describe the users table"
- "Why might user X be getting 500 errors on checkout?"
- "Find all orders linked to this user"
- "Check if there are any unclassified columns in the DB"
