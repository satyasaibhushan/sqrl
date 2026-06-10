import { describe, it, expect, vi } from "vitest";
import { SchemaIntrospector } from "./schema-introspector.js";
import type { ConnectionManager } from "./connection.js";
import type { TableConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Fixtures — information_schema style rows
// ---------------------------------------------------------------------------

const COLUMN_ROWS = [
  {
    TABLE_NAME: "users",
    COLUMN_NAME: "id",
    COLUMN_TYPE: "bigint unsigned",
    IS_NULLABLE: "NO",
    COLUMN_KEY: "PRI",
  },
  {
    TABLE_NAME: "users",
    COLUMN_NAME: "email",
    COLUMN_TYPE: "varchar(255)",
    IS_NULLABLE: "NO",
    COLUMN_KEY: "UNI",
  },
  {
    TABLE_NAME: "orders",
    COLUMN_NAME: "id",
    COLUMN_TYPE: "bigint unsigned",
    IS_NULLABLE: "NO",
    COLUMN_KEY: "PRI",
  },
  {
    TABLE_NAME: "orders",
    COLUMN_NAME: "user_id",
    COLUMN_TYPE: "bigint unsigned",
    IS_NULLABLE: "YES",
    COLUMN_KEY: "MUL",
  },
];

const FK_ROWS = [
  {
    TABLE_NAME: "orders",
    COLUMN_NAME: "user_id",
    REFERENCED_TABLE_NAME: "users",
    REFERENCED_COLUMN_NAME: "id",
  },
];

function createMockManager(rows: Record<string, unknown>[]): ConnectionManager {
  return {
    query: vi.fn().mockResolvedValue(rows),
  } as unknown as ConnectionManager;
}

// ---------------------------------------------------------------------------
// introspect
// ---------------------------------------------------------------------------

describe("SchemaIntrospector.introspect", () => {
  it("should build a table -> columns map from information_schema", async () => {
    const mgr = createMockManager(COLUMN_ROWS);
    const introspector = new SchemaIntrospector(mgr, "staging", "myapp");

    const schema = await introspector.introspect();

    expect([...schema.keys()]).toEqual(["users", "orders"]);
    expect(schema.get("users")).toEqual([
      { name: "id", type: "bigint unsigned", nullable: false, key: "PRI" },
      { name: "email", type: "varchar(255)", nullable: false, key: "UNI" },
    ]);
    expect(schema.get("orders")?.[1]?.nullable).toBe(true);
  });

  it("should query information_schema.COLUMNS scoped to the database", async () => {
    const mgr = createMockManager([]);
    const introspector = new SchemaIntrospector(mgr, "staging", "myapp");

    await introspector.introspect();

    const call = vi.mocked(mgr.query).mock.calls[0];
    expect(call?.[0]).toBe("staging");
    expect(call?.[1]).toContain("information_schema.COLUMNS");
    expect(call?.[2]).toEqual(["myapp"]);
  });

  it("should return an empty map for an empty database", async () => {
    const mgr = createMockManager([]);
    const introspector = new SchemaIntrospector(mgr, "staging", "empty_db");

    const schema = await introspector.introspect();
    expect(schema.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// getForeignKeys
// ---------------------------------------------------------------------------

describe("SchemaIntrospector.getForeignKeys", () => {
  it("should return foreign key relationships", async () => {
    const mgr = createMockManager(FK_ROWS);
    const introspector = new SchemaIntrospector(mgr, "staging", "myapp");

    const fks = await introspector.getForeignKeys();

    expect(fks).toEqual([
      { table: "orders", column: "user_id", referencedTable: "users", referencedColumn: "id" },
    ]);

    const call = vi.mocked(mgr.query).mock.calls[0];
    expect(call?.[1]).toContain("KEY_COLUMN_USAGE");
  });
});

// ---------------------------------------------------------------------------
// mergeWithConfig / findUnclassified
// ---------------------------------------------------------------------------

describe("SchemaIntrospector.mergeWithConfig", () => {
  const tables: Record<string, TableConfig> = {
    users: {
      description: "User accounts",
      columns: {
        id: { pii: "indirect", token: "USER_ID" },
        email: { pii: "direct", token: "EMAIL" },
      },
    },
  };

  it("should attach config annotations to live columns", async () => {
    const mgr = createMockManager(COLUMN_ROWS);
    const introspector = new SchemaIntrospector(mgr, "staging", "myapp");

    const merged = introspector.mergeWithConfig(await introspector.introspect(), tables);

    const users = merged.get("users");
    expect(users?.[0]?.classified).toBe(true);
    expect(users?.[0]?.config?.token).toBe("USER_ID");
    expect(users?.[1]?.config?.pii).toBe("direct");
  });

  it("should mark columns missing from config as unclassified", async () => {
    const mgr = createMockManager(COLUMN_ROWS);
    const introspector = new SchemaIntrospector(mgr, "staging", "myapp");

    const merged = introspector.mergeWithConfig(await introspector.introspect(), tables);

    // orders table is entirely absent from config
    expect(merged.get("orders")?.every((c) => !c.classified)).toBe(true);
    expect(introspector.findUnclassified(merged)).toEqual(["orders.id", "orders.user_id"]);
  });
});
