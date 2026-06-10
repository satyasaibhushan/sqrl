# SQRL — Task Tracker

## Phase 1: MCP Server + PII Gate (2-3 weeks)

The immediately useful piece — a tool for Claude Code that understands your MySQL schema and keeps PII out of LLM context.

### 1.1 Project Setup
- [x] Initialize npm project (`package.json`, `tsconfig.json`)
- [x] Set up ESLint + Prettier
- [x] Install core dependencies: `@modelcontextprotocol/sdk`, `mysql2`, `js-yaml`, `zod`
- [x] Set up project directory structure (`src/core/`, `src/mcp/`, `src/cli/`)
- [x] Create example `sqrl.yml` with sample schema

### 1.2 Config Parser (`src/core/config.ts`)
- [x] Define TypeScript types for `sqrl.yml` schema
  - [x] `SqrlConfig` (root)
  - [x] `ConnectionConfig` (host, port, db, credentials, tables)
  - [x] `TableConfig` (description, columns)
  - [x] `ColumnConfig` (pii tier, token prefix, links_to, description)
- [x] Implement YAML parser with Zod validation
- [x] Support environment variable interpolation (`${VAR_NAME}`)
- [x] Handle missing/malformed config with clear error messages
- [x] Unit tests for config parsing
- [x] Tables nested under connections (new format)
- [x] `writeConfig()` — serialize `SqrlConfig` back to YAML (for init wizard)
- [x] `.env` file loading from project directory (`loadEnvFile()`)

### 1.3 MySQL Connection (`src/core/connection.ts`)
- [x] Connection pool setup using `mysql2/promise`
- [x] Support multiple named connections (production, staging, etc.)
- [x] SSH tunnel support (`ssh2`) — password and private key auth
- [x] Connection health check (ping on startup)
- [x] Query timeout configuration
- [x] Graceful connection teardown on process exit (pools + tunnels)

### 1.4 Query Executor (`src/core/query-executor.ts`)
- [x] SQL statement parser — allow SELECT only, reject INSERT/UPDATE/DELETE/DROP/ALTER/TRUNCATE
- [x] Execute queries via connection pool
- [x] Row limit enforcement (configurable max rows per query)
- [x] Query timeout handling (via ConnectionManager)
- [x] Return structured results (column names + rows)
- [x] Unit tests for SQL statement validation

### 1.4b Write Gate (`src/core/write-gate.ts`) — DB-MCP parity
- [x] Per-connection write permissions in `sqrl.yml` (`writes: { table: [INSERT, UPDATE, DELETE] }`)
- [x] Parse write statements — identify operation + target table
- [x] Reject writes to tables/operations not in the allowlist
- [x] Reject UPDATE/DELETE without a WHERE clause
- [x] Always block DDL and admin statements (ALTER, DROP, CREATE, TRUNCATE, GRANT, ...)
- [x] Plan/execute flow: `planWrite()` returns a plan id + summary, `executeWrite(planId)` runs it
- [x] Plans are session-scoped and single-use
- [x] Unit tests for all validation paths

### 1.4c EXPLAIN support — DB-MCP parity
- [x] `QueryExecutor.explain()` — run `EXPLAIN <sql>` and return structured results
- [x] Unit tests

### 1.5 PII Gate (`src/core/pii-gate.ts`)
- [x] Token Vault implementation
  - [ ] Forward map: `Map<string, string>` (value -> token)
  - [ ] Reverse map: `Map<string, string>` (token -> value)
  - [ ] Counter map: `Map<string, number>` (prefix -> next sequence)
  - [ ] Session-scoped (new vault per session, never persisted)
- [x] `tokenizeRows(rows, tableConfig)` — replace PII values with tokens in query results
  - [ ] `pii: direct` columns -> tokenized with typed prefix (`[EMAIL_1]`)
  - [ ] `pii: indirect` columns -> tokenized with typed prefix (`[USER_ID_1]`)
  - [ ] `pii: false` columns -> passthrough
  - [ ] Unclassified columns -> `[REDACTED]` (per `unclassified_policy`)
  - [ ] Consistent tokenization (same value = same token across calls)
- [x] `detokenizeSQL(sql)` — replace tokens in LLM-generated SQL with real values
  - [ ] Regex scan for `[PREFIX_N]` patterns
  - [ ] Look up in reverse map
  - [ ] Return de-tokenized SQL ready for MySQL execution
- [x] `detokenizeText(text)` — replace tokens in LLM response text for user display
- [x] `tokenizeInput(userInput)` — retroactive reconciliation
  - [ ] After vault is populated, scan for known PII values in conversation history
  - [ ] Replace with corresponding tokens for subsequent LLM calls
- [x] Unit tests for all tokenization paths
- [x] Edge case tests:
  - [ ] Same value appearing in multiple columns
  - [ ] Token patterns appearing in non-PII data (e.g., a column value that looks like `[EMAIL_1]`)
  - [ ] NULL values in PII columns
  - [ ] Empty strings in PII columns

### 1.6 Schema Introspector (`src/core/schema-introspector.ts`)
- [x] Query `information_schema.COLUMNS` for live DB schema
- [x] Query `information_schema.KEY_COLUMN_USAGE` for foreign keys
- [x] Build a map of `table -> columns` with types from live DB
- [x] Merge live schema with `sqrl.yml` annotations (descriptions, PII flags)
- [x] Identify unclassified columns (exist in DB, not in config)

### 1.7 Schema Checker (`src/core/schema-checker.ts`)
- [x] Diff live DB schema against `sqrl.yml`
- [x] Report: columns in DB but not in config (unclassified — potential PII risk)
- [x] Report: columns in config but not in DB (stale config)
- [x] Report: type mismatches between config and DB
- [x] Formatted output for CLI (color-coded, counts)

### 1.8 Project Manager (`src/core/project-manager.ts`)
- [x] Define project directory structure (`~/.sqrl/projects/<name>/`)
- [x] `createProject(name)` — create project folder
- [x] `listProjects()` — list all projects in `~/.sqrl/projects/`
- [x] `resolveProject(name)` — return paths to `sqrl.yml` and `.env` for a project
- [x] `projectExists(name)` — check if a project exists
- [x] Load `.env` from project directory into `process.env` before config parsing
- [x] Unit tests

### 1.9 Init Wizard (`src/cli/init-wizard.ts`)
- [x] Interactive prompts (use `@inquirer/prompts`)
- [x] Step 1: Project name — validate uniqueness, create folder
- [x] Step 2: Connection credentials — host, port, user, password
- [x] Step 3: Connect and `SHOW DATABASES` — display list with checkboxes
- [x] Step 4: For each selected DB, `SHOW TABLES` — display list with checkboxes
  - [ ] Each selected DB becomes a connection entry (same creds, different `database` field)
- [x] Step 5: For each selected table, `SHOW COLUMNS` — display columns
  - [ ] User classifies each column: PII tier, token prefix, description, links_to
- [x] Step 6: Write `sqrl.yml` + `.env` to project folder
- [x] Handle connection failures gracefully (retry prompt)
- [x] Handle Ctrl+C cleanly (remove partial project folder)

### 1.10 Config Modifier (`sqrl config`)
- [x] Load existing project config
- [x] Add new connections (same wizard steps 2-5)
- [x] Reclassify columns in existing tables
- [x] Add newly discovered tables (re-introspect DB, show only unclassified tables)
- [x] Remove stale connections/tables
- [x] Write updated `sqrl.yml` back to disk

### 1.11 MCP Server (`src/mcp/server.ts`)
- [x] MCP server setup using `@modelcontextprotocol/sdk`
- [x] Register all tools with Zod schemas for arguments
- [x] Wire tools to core engine (connection, executor, PII gate)
- [x] `query` tool — execute SQL, return tokenized results (de-tokenize inbound SQL first)
- [x] `list_connections` tool — connection names + database labels, never secrets (DB-MCP parity)
- [x] `describe_connection` tool — host, database, SSH status, write permissions, never secrets (DB-MCP parity)
- [x] `list_tables` tool — tables with descriptions from sqrl.yml
- [x] `describe_table` tool — columns, PII flags, descriptions, links_to
- [x] `explain` tool — EXPLAIN a query (DB-MCP parity)
- [x] `plan_write` tool — validate a write against permissions, return plan id + summary (DB-MCP parity)
- [x] `execute_write` tool — execute a previously planned write by id (DB-MCP parity)
- [x] `check_schema` tool — diff live DB vs sqrl.yml
- [x] Include `business_rules` in system context for all tool calls
- [x] Error handling for invalid SQL, connection failures, unknown tables

### 1.12 CLI (`src/cli/index.ts`)
- [x] `sqrl init` — run init wizard (1.9)
- [x] `sqrl serve --project <name>` — start MCP server for a project
- [x] `sqrl config --project <name>` — run config modifier (1.10)
- [x] `sqrl check --project <name>` — run schema checker, print diff report
- [x] `sqrl projects` — list all projects
- [x] Argument parsing (use `commander`)
- [x] Helpful error messages for missing project, bad credentials, etc.

### 1.13 Integration Testing
- [x] End-to-end test: load config -> connect to test DB -> run query -> verify tokenization
- [x] Test MCP server with mock client
- [x] Test schema checker against a test database
- [ ] Test with real Claude Code (manual)

### 1.14 Documentation & Distribution
- [x] Write README with setup instructions
- [x] Document sqrl.yml format with all options
- [x] Add Claude Code configuration snippet
- [ ] Publish to npm as `sqrl` (or scoped `@sqrl/cli`)

---

## Phase 2: Electron Workbench (4-5 weeks)

Desktop SQL client with visual schema annotations. Shares the core engine with the MCP server.

### 2.1 Electron Setup
- [ ] Initialize Electron app with React renderer
- [ ] Set up electron-builder for packaging
- [ ] Configure IPC bridge between main process and renderer
- [ ] Import core engine into Electron main process
- [ ] Hot reload for development

### 2.2 Connection Manager UI
- [ ] Connection list sidebar (read from sqrl.yml)
- [ ] Connect/disconnect toggle per connection
- [ ] Connection status indicator (connected, disconnected, error)
- [ ] Environment variable resolution display (show which vars are set/missing)

### 2.3 Table Browser
- [ ] Left panel: list of tables with descriptions from sqrl.yml
- [ ] Click table -> show columns with types, descriptions, PII badges
- [ ] FK indicators on columns with `links_to`
- [ ] Unclassified column warnings (highlighted differently)
- [ ] Search/filter tables

### 2.4 Query Editor
- [ ] SQL editor with syntax highlighting (CodeMirror or Monaco)
- [ ] Autocomplete for table names, column names
- [ ] Multiple query tabs
- [ ] Execute query (Cmd+Enter)
- [ ] Results table below editor
- [ ] Row count, execution time display
- [ ] Export results to CSV

### 2.5 Schema Annotator
- [ ] Click any column in Table Browser -> open annotation panel
- [ ] Edit fields: description, PII tier (dropdown: direct/indirect/false), token prefix, links_to
- [ ] Save writes back to sqrl.yml on disk
- [ ] Validation: warn if token prefix conflicts with existing prefix
- [ ] Batch annotate: select multiple columns, set PII tier for all

### 2.6 Results Viewer
- [ ] Tabular display of query results
- [ ] Full real data (no tokenization — it's your screen)
- [ ] Column headers show PII badges (direct = red, indirect = yellow)
- [ ] Click column header to sort
- [ ] Pagination for large result sets
- [ ] NULL value display styling

### 2.7 Script Tab
- [ ] Saved .sql files browser
- [ ] Template variable support (e.g., `{{user_id}}` prompts for input)
- [ ] Run script with variable substitution
- [ ] Save current query as script

---

## Phase 3: Agent Chat + Gestures (3-4 weeks)

The agentic layer — natural language debugging with full tokenization, plus gesture-based exploration.

### 3.1 Agent Chat Panel
- [ ] Chat panel UI (right sidebar, resizable)
- [ ] Message input with send button
- [ ] Message history display (user messages + agent responses)
- [ ] Streaming responses from Claude API
- [ ] Code blocks for SQL in responses (syntax highlighted)
- [ ] "Thinking" indicator while agent works

### 3.2 Anthropic SDK Integration
- [ ] Configure Claude API key (stored in system keychain or env var)
- [ ] System prompt construction:
  - [ ] Include all table descriptions from sqrl.yml
  - [ ] Include business_rules
  - [ ] Include available tools (query, describe_table, etc.)
  - [ ] Instruct model about tokenization (tokens are placeholders, reason about them)
- [ ] Tool use loop: Claude generates SQL -> execute -> tokenize results -> feed back
- [ ] Conversation context management (sliding window for long sessions)

### 3.3 Full Tokenization Loop
- [ ] Outbound: tokenize all query results before including in LLM messages
- [ ] Inbound: de-tokenize any SQL generated by LLM before executing
- [ ] Display: de-tokenize LLM response text before showing to user in chat
- [ ] Retroactive input reconciliation:
  - [ ] After first query populates vault, scan earlier user messages
  - [ ] Replace raw PII with tokens in conversation context for subsequent LLM calls
- [ ] Token vault shared between chat session and any MCP server calls

### 3.4 Option+Click Gesture (Row Selection)
- [ ] Option+Click on cell selects the row
- [ ] Option+Click on additional rows adds to selection
- [ ] Option+Drag to select range of rows
- [ ] Floating toolbar appears near selection with actions:
  - [ ] "Filter by these" — generates WHERE clause matching selected values
  - [ ] "Count matching" — generates COUNT query for matching rows
  - [ ] "Ask AI about these" — sends selected rows as context to agent chat
- [ ] Visual highlight on selected rows

### 3.5 Cmd+Hover Gesture (Linked Data)
- [ ] Cmd+Hover on any cell in a column with `links_to` defined
- [ ] Popover appears showing the linked row's data
  - [ ] E.g., hovering on `user_id = usr_7xk2m` shows users row: name, email, plan_tier
- [ ] Popover displays real data (local UI, no LLM involvement)
- [ ] Click on popover to navigate to that table/row in the Table Browser
- [ ] Nested links: if the linked row has its own FK columns, show them as clickable

### 3.6 Chat + Workbench Integration
- [ ] "Explain this query" — select SQL in Query Editor, send to agent
- [ ] "Optimize this query" — agent suggests index or rewrite
- [ ] Agent-generated SQL can be sent to Query Editor with one click
- [ ] Agent can reference results currently displayed in Results Viewer

---

## Future Ideas (Unscheduled)

- [ ] Query history with search
- [ ] Saved prompts / prompt templates for common debugging workflows
- [ ] Multiple agent chat sessions
- [ ] Dark mode / theme customization
- [ ] Database diagram view (ER diagram generated from sqrl.yml links_to)
- [ ] VS Code extension (alternative to Electron for lighter-weight use)
- [ ] Support for PostgreSQL (second driver)
- [ ] Plugin system for custom MCP tools
