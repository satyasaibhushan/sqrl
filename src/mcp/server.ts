/**
 * MCP server entry point.
 *
 * Registers tools (query, describe_table, explain, plan_write, ...) and wires
 * them to the core engine. PII never reaches the LLM: outbound results are
 * tokenized through the PII gate, and inbound SQL is de-tokenized before
 * execution.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { SqrlConfig } from "../core/config.js";
import { ConnectionManager } from "../core/connection.js";
import { PiiGate, buildColumnMap } from "../core/pii-gate.js";
import { QueryExecutor } from "../core/query-executor.js";
import { SchemaIntrospector } from "../core/schema-introspector.js";
import { SchemaChecker, formatSchemaReport } from "../core/schema-checker.js";
import { WriteGate } from "../core/write-gate.js";
import type { WritePermissions } from "../core/write-gate.js";
import { loadProject } from "../core/project-manager.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function errorResult(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

function buildInstructions(config: SqrlConfig): string {
  const lines = [
    "SQRL — PII-safe MySQL access.",
    "",
    "Query results have PII replaced with typed tokens like [EMAIL_1] or [USER_ID_3].",
    "Tokens are stable within this session: the same token always refers to the same",
    "underlying value, so you can use them in WHERE clauses and JOIN reasoning.",
    "Never try to guess the real value behind a token.",
  ];

  if (config.business_rules.length > 0) {
    lines.push("", "Business rules:");
    for (const rule of config.business_rules) lines.push(`- ${rule}`);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * Build a fully wired MCP server from a config and an (already connected)
 * ConnectionManager. Exported separately from startMcpServer so tests can
 * drive it over an in-memory transport.
 */
export function createMcpServer(
  config: SqrlConfig,
  connectionManager: ConnectionManager,
): McpServer {
  const server = new McpServer(
    { name: "sqrl", version: "0.1.0" },
    { instructions: buildInstructions(config) },
  );

  const piiGate = new PiiGate({ unclassifiedPolicy: config.unclassified_policy });
  const executor = new QueryExecutor(connectionManager, config.max_rows);

  const writePermissions: WritePermissions = {};
  for (const [name, connection] of Object.entries(config.connections)) {
    writePermissions[name] = connection.writes;
  }
  const writeGate = new WriteGate(connectionManager, writePermissions);

  const connectionNames = Object.keys(config.connections);

  /** Resolve the connection argument, defaulting when there's only one. */
  function resolveConnection(name?: string): string {
    if (name) {
      if (!config.connections[name]) {
        throw new Error(
          `Unknown connection "${name}". Available: ${connectionNames.join(", ")}`,
        );
      }
      return name;
    }
    if (connectionNames.length === 1 && connectionNames[0]) {
      return connectionNames[0];
    }
    throw new Error(
      `Multiple connections configured — specify one of: ${connectionNames.join(", ")}`,
    );
  }

  const connectionArg = z
    .string()
    .optional()
    .describe("Connection name. Optional when only one connection is configured.");

  // ---- query ----

  server.registerTool(
    "query",
    {
      description:
        "Run a read-only SELECT query. Results are returned with PII replaced by " +
        "session-stable tokens (e.g. [EMAIL_1]). Tokens from earlier results can be " +
        "used in the SQL and are resolved to real values before execution.",
      inputSchema: {
        sql: z.string().describe("The SELECT statement to run. May contain PII tokens."),
        connection: connectionArg,
      },
    },
    async ({ sql, connection }) => {
      try {
        const conn = resolveConnection(connection);
        const realSql = piiGate.detokenizeSQL(sql);
        const result = await executor.execute(conn, realSql);
        const columnMap = buildColumnMap(config, conn);
        const rows = piiGate.tokenizeRows(result.rows, columnMap);

        return jsonResult({
          columns: result.columns,
          rows,
          rowCount: result.rowCount,
          truncated: result.truncated,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- explain ----

  server.registerTool(
    "explain",
    {
      description: "Run EXPLAIN on a SELECT query and return the MySQL query plan.",
      inputSchema: {
        sql: z.string().describe("The SELECT statement to explain. May contain PII tokens."),
        connection: connectionArg,
      },
    },
    async ({ sql, connection }) => {
      try {
        const conn = resolveConnection(connection);
        const realSql = piiGate.detokenizeSQL(sql);
        const result = await executor.explain(conn, realSql);
        return jsonResult({ columns: result.columns, rows: result.rows });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- list_connections ----

  server.registerTool(
    "list_connections",
    {
      description:
        "List configured connections with their databases and capabilities. Never exposes credentials.",
      inputSchema: {},
    },
    () => {
      const connections = Object.entries(config.connections).map(([name, conn]) => ({
        name,
        host: conn.host,
        database: conn.database,
        ssh_required: conn.ssh !== undefined,
        tables_classified: Object.keys(conn.tables).length,
        writes:
          Object.keys(conn.writes).length > 0
            ? Object.entries(conn.writes).map(([table, ops]) => `${table}: ${ops.join("/")}`)
            : "none (read-only)",
      }));
      return jsonResult(connections);
    },
  );

  // ---- describe_connection ----

  server.registerTool(
    "describe_connection",
    {
      description:
        "Show details for one connection: host, database, SSH status, and write permissions. Never exposes credentials.",
      inputSchema: { connection: connectionArg },
    },
    ({ connection }) => {
      try {
        const conn = resolveConnection(connection);
        const cfg = config.connections[conn];
        if (!cfg) throw new Error(`Unknown connection "${conn}"`);

        return jsonResult({
          name: conn,
          host: cfg.host,
          port: cfg.port,
          database: cfg.database,
          ssh: cfg.ssh ? { enabled: true, host: cfg.ssh.host, user: cfg.ssh.user } : { enabled: false },
          tables: Object.keys(cfg.tables),
          writes: cfg.writes,
          unclassified_policy: config.unclassified_policy,
          max_rows: config.max_rows,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- list_tables ----

  server.registerTool(
    "list_tables",
    {
      description: "List tables known to sqrl.yml with their descriptions.",
      inputSchema: { connection: connectionArg },
    },
    ({ connection }) => {
      try {
        const conn = resolveConnection(connection);
        const cfg = config.connections[conn];
        if (!cfg) throw new Error(`Unknown connection "${conn}"`);

        const tables = Object.entries(cfg.tables).map(([name, table]) => ({
          name,
          description: table.description ?? null,
          columns: Object.keys(table.columns).length,
        }));
        return jsonResult(tables);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- describe_table ----

  server.registerTool(
    "describe_table",
    {
      description:
        "Describe a table: columns with PII classification, descriptions, and relationships (links_to). Metadata only — no row data.",
      inputSchema: {
        table: z.string().describe("Table name as it appears in sqrl.yml"),
        connection: connectionArg,
      },
    },
    ({ table, connection }) => {
      try {
        const conn = resolveConnection(connection);
        const tableConfig = config.connections[conn]?.tables[table];
        if (!tableConfig) {
          const known = Object.keys(config.connections[conn]?.tables ?? {});
          throw new Error(
            `Unknown table "${table}" on connection "${conn}". Known tables: ${known.join(", ")}`,
          );
        }

        return jsonResult({
          table,
          connection: conn,
          description: tableConfig.description ?? null,
          columns: Object.entries(tableConfig.columns).map(([name, col]) => ({
            name,
            pii: col.pii,
            token: col.token ?? null,
            type: col.type ?? null,
            description: col.description ?? null,
            links_to: col.links_to ?? null,
          })),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- plan_write ----

  server.registerTool(
    "plan_write",
    {
      description:
        "Validate a write statement (INSERT/UPDATE/DELETE) against the per-table write " +
        "permissions in sqrl.yml and create an execution plan. Nothing is executed. " +
        "Confirm the plan with the user, then run it with execute_write. " +
        "UPDATE/DELETE require a WHERE clause.",
      inputSchema: {
        sql: z.string().describe("The write statement. May contain PII tokens."),
        connection: connectionArg,
      },
    },
    ({ sql, connection }) => {
      try {
        const conn = resolveConnection(connection);
        const realSql = piiGate.detokenizeSQL(sql);
        const plan = writeGate.planWrite(conn, realSql);

        return jsonResult({
          plan_id: plan.id,
          summary: plan.summary,
          operation: plan.operation,
          table: plan.table,
          connection: plan.connection,
          note: "Confirm with the user before calling execute_write. Plans are single-use.",
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- execute_write ----

  server.registerTool(
    "execute_write",
    {
      description:
        "Execute a write previously created with plan_write, after user confirmation. Plans are single-use.",
      inputSchema: {
        plan_id: z.string().describe("The plan_id returned by plan_write."),
      },
    },
    async ({ plan_id }) => {
      try {
        const result = await writeGate.executeWrite(plan_id);
        return jsonResult({ ok: true, affectedRows: result.affectedRows });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- check_schema ----

  server.registerTool(
    "check_schema",
    {
      description:
        "Diff the live database schema against sqrl.yml. Reports unclassified columns " +
        "(in the DB but not classified — these are redacted in query results), stale " +
        "config entries, and type mismatches.",
      inputSchema: { connection: connectionArg },
    },
    async ({ connection }) => {
      try {
        const conn = resolveConnection(connection);
        const cfg = config.connections[conn];
        if (!cfg) throw new Error(`Unknown connection "${conn}"`);

        const introspector = new SchemaIntrospector(connectionManager, conn, cfg.database);
        const checker = new SchemaChecker(introspector, cfg.tables);
        const result = await checker.check();

        return textResult(formatSchemaReport(result, false));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

// ---------------------------------------------------------------------------
// stdio entry point
// ---------------------------------------------------------------------------

/**
 * Load a project, connect to its databases, and serve MCP over stdio.
 * This is what `sqrl serve --project <name>` runs.
 */
export async function startMcpServer(projectName: string): Promise<void> {
  const config = loadProject(projectName);

  const connectionManager = new ConnectionManager();
  await connectionManager.addConnections(config.connections);

  const server = createMcpServer(config, connectionManager);
  await server.connect(new StdioServerTransport());
}
