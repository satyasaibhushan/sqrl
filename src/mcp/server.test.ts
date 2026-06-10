/**
 * Integration tests — MCP server driven by a real MCP client over an
 * in-memory transport, with a mocked ConnectionManager underneath.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./server.js";
import type { ConnectionManager } from "../core/connection.js";
import type { SqrlConfig } from "../core/config.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CONFIG: SqrlConfig = {
  version: "1.0",
  unclassified_policy: "redact",
  business_rules: ["All timestamps UTC"],
  max_rows: 100,
  connections: {
    staging: {
      host: "db.example.com",
      port: 3306,
      database: "myapp",
      user: "root",
      password: "topsecret",
      writes: {
        audit_log: ["INSERT"],
      },
      tables: {
        users: {
          description: "User accounts",
          columns: {
            id: { pii: "indirect", token: "USER_ID" },
            email: { pii: "direct", token: "EMAIL" },
            plan_tier: { pii: false },
          },
        },
      },
    },
  },
};

const USER_ROWS = [
  { id: "usr_7xk2m", email: "jane@acme.com", plan_tier: "pro", internal_note: "vip" },
];

function createMockManager(): ConnectionManager {
  return {
    query: vi.fn().mockImplementation((_name: string, sql: string) => {
      if (sql.includes("information_schema.COLUMNS")) {
        return Promise.resolve([
          {
            TABLE_NAME: "users",
            COLUMN_NAME: "id",
            COLUMN_TYPE: "varchar(32)",
            IS_NULLABLE: "NO",
            COLUMN_KEY: "PRI",
          },
          {
            TABLE_NAME: "users",
            COLUMN_NAME: "ssn",
            COLUMN_TYPE: "varchar(11)",
            IS_NULLABLE: "YES",
            COLUMN_KEY: "",
          },
        ]);
      }
      if (sql.startsWith("EXPLAIN")) {
        return Promise.resolve([{ id: 1, select_type: "SIMPLE", table: "users" }]);
      }
      if (sql.startsWith("INSERT")) {
        return Promise.resolve({ affectedRows: 1 });
      }
      return Promise.resolve(USER_ROWS);
    }),
  } as unknown as ConnectionManager;
}

// ---------------------------------------------------------------------------
// Client/server plumbing
// ---------------------------------------------------------------------------

let client: Client;
let manager: ConnectionManager;

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  return { text: content[0]?.text ?? "", isError: result.isError === true };
}

async function callToolJson(name: string, args: Record<string, unknown> = {}) {
  const { text, isError } = await callTool(name, args);
  expect(isError).toBe(false);
  return JSON.parse(text) as never;
}

beforeEach(async () => {
  manager = createMockManager();
  const server = createMcpServer(CONFIG, manager);
  client = new Client({ name: "test-client", version: "1.0.0" });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("tool registration", () => {
  it("should expose all Phase 1 tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual([
      "check_schema",
      "describe_connection",
      "describe_table",
      "execute_write",
      "explain",
      "list_connections",
      "list_tables",
      "plan_write",
      "query",
    ]);
  });
});

describe("query tool", () => {
  it("should tokenize PII and redact unclassified columns", async () => {
    const result = (await callToolJson("query", {
      sql: "SELECT * FROM users",
    })) as {
      rows: Record<string, unknown>[];
      rowCount: number;
    };

    const row = result.rows[0];
    expect(row?.["id"]).toBe("[USER_ID_1]");
    expect(row?.["email"]).toBe("[EMAIL_1]");
    expect(row?.["plan_tier"]).toBe("pro"); // pii: false passthrough
    expect(row?.["internal_note"]).toBe("[REDACTED]"); // unclassified
    expect(result.rowCount).toBe(1);
  });

  it("should de-tokenize inbound SQL before executing", async () => {
    // Populate the vault
    await callToolJson("query", { sql: "SELECT * FROM users" });

    // Use the token in a follow-up query
    await callToolJson("query", {
      sql: "SELECT * FROM users WHERE id = '[USER_ID_1]'",
    });

    const lastSql = vi.mocked(manager.query).mock.calls.at(-1)?.[1];
    expect(lastSql).toContain("usr_7xk2m");
    expect(lastSql).not.toContain("[USER_ID_1]");
  });

  it("should reject write statements", async () => {
    const { isError, text } = await callTool("query", {
      sql: "DELETE FROM users WHERE id = 1",
    });

    expect(isError).toBe(true);
    expect(text).toContain("Blocked statement");
  });

  it("should reject unknown connections", async () => {
    const { isError, text } = await callTool("query", {
      sql: "SELECT 1",
      connection: "production",
    });

    expect(isError).toBe(true);
    expect(text).toContain("Unknown connection");
  });
});

describe("metadata tools", () => {
  it("list_connections should never expose credentials", async () => {
    const { text } = await callTool("list_connections");

    expect(text).toContain("staging");
    expect(text).toContain("myapp");
    expect(text).not.toContain("topsecret");
    expect(text).not.toContain("password");
  });

  it("describe_connection should show permissions but no credentials", async () => {
    const result = (await callToolJson("describe_connection", {})) as {
      writes: Record<string, string[]>;
      database: string;
    };

    expect(result.database).toBe("myapp");
    expect(result.writes).toEqual({ audit_log: ["INSERT"] });

    const { text } = await callTool("describe_connection", {});
    expect(text).not.toContain("topsecret");
  });

  it("list_tables should return tables with descriptions", async () => {
    const tables = (await callToolJson("list_tables", {})) as {
      name: string;
      description: string;
    }[];

    expect(tables).toHaveLength(1);
    expect(tables[0]?.name).toBe("users");
    expect(tables[0]?.description).toBe("User accounts");
  });

  it("describe_table should return column classifications", async () => {
    const result = (await callToolJson("describe_table", { table: "users" })) as {
      columns: { name: string; pii: unknown; token: string | null }[];
    };

    const email = result.columns.find((c) => c.name === "email");
    expect(email?.pii).toBe("direct");
    expect(email?.token).toBe("EMAIL");
  });

  it("describe_table should error on unknown tables", async () => {
    const { isError, text } = await callTool("describe_table", { table: "nope" });

    expect(isError).toBe(true);
    expect(text).toContain('Unknown table "nope"');
  });
});

describe("explain tool", () => {
  it("should run EXPLAIN and return the plan", async () => {
    const result = (await callToolJson("explain", {
      sql: "SELECT * FROM users",
    })) as { rows: { select_type: string }[] };

    expect(result.rows[0]?.select_type).toBe("SIMPLE");
    const sql = vi.mocked(manager.query).mock.calls.at(-1)?.[1];
    expect(sql).toBe("EXPLAIN SELECT * FROM users");
  });
});

describe("write path", () => {
  it("should plan and execute an allowed write", async () => {
    const plan = (await callToolJson("plan_write", {
      sql: "INSERT INTO audit_log (msg) VALUES ('hi')",
    })) as { plan_id: string; summary: string };

    expect(plan.summary).toBe("INSERT on staging.audit_log");

    const result = (await callToolJson("execute_write", {
      plan_id: plan.plan_id,
    })) as { ok: boolean; affectedRows: number };

    expect(result.ok).toBe(true);
    expect(result.affectedRows).toBe(1);
  });

  it("should not execute anything at plan time", async () => {
    await callToolJson("plan_write", { sql: "INSERT INTO audit_log (msg) VALUES ('hi')" });

    expect(manager.query).not.toHaveBeenCalled();
  });

  it("should reject writes outside the allowlist", async () => {
    const { isError, text } = await callTool("plan_write", {
      sql: "DELETE FROM users WHERE id = 1",
    });

    expect(isError).toBe(true);
    expect(text).toContain("not allowed");
  });

  it("should make plans single-use", async () => {
    const plan = (await callToolJson("plan_write", {
      sql: "INSERT INTO audit_log (msg) VALUES ('hi')",
    })) as { plan_id: string };

    await callToolJson("execute_write", { plan_id: plan.plan_id });
    const { isError } = await callTool("execute_write", { plan_id: plan.plan_id });

    expect(isError).toBe(true);
  });

  it("should reject unknown plan ids", async () => {
    const { isError, text } = await callTool("execute_write", { plan_id: "bogus" });

    expect(isError).toBe(true);
    expect(text).toContain("Unknown or already-executed");
  });
});

describe("check_schema tool", () => {
  it("should report unclassified and stale entries from the live diff", async () => {
    const { text } = await callTool("check_schema", {});

    // ssn exists in the (mocked) DB but not in config
    expect(text).toContain("users.ssn");
    // email/plan_tier exist in config but not in the mocked DB
    expect(text).toContain("users.email");
  });
});
