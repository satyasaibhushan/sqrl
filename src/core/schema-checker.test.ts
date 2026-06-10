import { describe, it, expect, vi } from "vitest";
import { SchemaChecker, formatSchemaReport } from "./schema-checker.js";
import { SchemaIntrospector } from "./schema-introspector.js";
import type { ConnectionManager } from "./connection.js";
import type { TableConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createIntrospector(rows: Record<string, unknown>[]): SchemaIntrospector {
  const mgr = {
    query: vi.fn().mockResolvedValue(rows),
  } as unknown as ConnectionManager;
  return new SchemaIntrospector(mgr, "staging", "myapp");
}

function col(table: string, name: string, type = "varchar(255)") {
  return {
    TABLE_NAME: table,
    COLUMN_NAME: name,
    COLUMN_TYPE: type,
    IS_NULLABLE: "YES",
    COLUMN_KEY: "",
  };
}

const TABLES: Record<string, TableConfig> = {
  users: {
    columns: {
      id: { pii: "indirect", token: "USER_ID", type: "bigint" },
      email: { pii: "direct", token: "EMAIL" },
    },
  },
};

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

describe("SchemaChecker.check", () => {
  it("should report a clean result when schema and config match", async () => {
    const introspector = createIntrospector([
      col("users", "id", "bigint"),
      col("users", "email"),
    ]);
    const checker = new SchemaChecker(introspector, TABLES);

    const result = await checker.check();

    expect(result).toEqual({ unclassified: [], stale: [], typeMismatches: [] });
  });

  it("should report columns in DB but not in config as unclassified", async () => {
    const introspector = createIntrospector([
      col("users", "id", "bigint"),
      col("users", "email"),
      col("users", "ssn"),
      col("payments", "card_number"),
    ]);
    const checker = new SchemaChecker(introspector, TABLES);

    const result = await checker.check();

    expect(result.unclassified).toEqual(["users.ssn", "payments.card_number"]);
  });

  it("should report config entries missing from the DB as stale", async () => {
    const introspector = createIntrospector([col("users", "id", "bigint")]);
    const tables: Record<string, TableConfig> = {
      ...TABLES,
      legacy_table: { columns: { old_col: { pii: false } } },
    };
    const checker = new SchemaChecker(introspector, tables);

    const result = await checker.check();

    expect(result.stale).toContain("users.email"); // column gone from DB
    expect(result.stale).toContain("legacy_table"); // whole table gone
  });

  it("should report type mismatches when config declares a type", async () => {
    const introspector = createIntrospector([
      col("users", "id", "int"), // config says bigint
      col("users", "email", "text"), // config has no type -> no mismatch
    ]);
    const checker = new SchemaChecker(introspector, TABLES);

    const result = await checker.check();

    expect(result.typeMismatches).toHaveLength(1);
    expect(result.typeMismatches[0]).toContain("users.id");
    expect(result.typeMismatches[0]).toContain("bigint");
    expect(result.typeMismatches[0]).toContain("int");
  });

  it("should compare types case-insensitively", async () => {
    const introspector = createIntrospector([
      col("users", "id", "BIGINT"),
      col("users", "email"),
    ]);
    const checker = new SchemaChecker(introspector, TABLES);

    const result = await checker.check();
    expect(result.typeMismatches).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// formatSchemaReport
// ---------------------------------------------------------------------------

describe("formatSchemaReport", () => {
  it("should print a success message for a clean diff", () => {
    const report = formatSchemaReport(
      { unclassified: [], stale: [], typeMismatches: [] },
      false,
    );
    expect(report).toContain("in sync");
  });

  it("should include counts and entries per section", () => {
    const report = formatSchemaReport(
      {
        unclassified: ["users.ssn"],
        stale: ["legacy_table"],
        typeMismatches: ['users.id: config says "bigint", DB says "int"'],
      },
      false,
    );

    expect(report).toContain("Unclassified columns (1)");
    expect(report).toContain("- users.ssn");
    expect(report).toContain("Stale config entries (1)");
    expect(report).toContain("- legacy_table");
    expect(report).toContain("Type mismatches (1)");
  });

  it("should emit ANSI colors only when enabled", () => {
    const result = { unclassified: ["users.ssn"], stale: [], typeMismatches: [] };

    expect(formatSchemaReport(result, true)).toContain("\x1b[31m");
    expect(formatSchemaReport(result, false)).not.toContain("\x1b[");
  });
});
