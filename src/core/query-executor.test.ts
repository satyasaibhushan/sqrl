import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueryExecutor, QueryError, validateSQL } from "./query-executor.js";
import type { ConnectionManager } from "./connection.js";

// ---------------------------------------------------------------------------
// Mock ConnectionManager
// ---------------------------------------------------------------------------

function createMockManager(rows: Record<string, unknown>[] = []): ConnectionManager {
  return {
    query: vi.fn().mockResolvedValue(rows),
  } as unknown as ConnectionManager;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// validateSQL
// ---------------------------------------------------------------------------

describe("validateSQL", () => {
  // ---- Allowed ----

  it("should allow SELECT statements", () => {
    expect(validateSQL("SELECT * FROM users")).toBe(true);
    expect(validateSQL("select id, email from users where id = 1")).toBe(true);
    expect(validateSQL("  SELECT count(*) FROM orders")).toBe(true);
  });

  it("should allow SHOW statements", () => {
    expect(validateSQL("SHOW DATABASES")).toBe(true);
    expect(validateSQL("SHOW TABLES")).toBe(true);
    expect(validateSQL("SHOW COLUMNS FROM users")).toBe(true);
  });

  it("should allow DESCRIBE / EXPLAIN", () => {
    expect(validateSQL("DESCRIBE users")).toBe(true);
    expect(validateSQL("EXPLAIN SELECT * FROM users")).toBe(true);
  });

  it("should allow WITH (CTE) statements", () => {
    expect(validateSQL("WITH cte AS (SELECT 1) SELECT * FROM cte")).toBe(true);
  });

  // ---- Blocked ----

  it("should block INSERT", () => {
    expect(() => validateSQL("INSERT INTO users (name) VALUES ('test')")).toThrow(QueryError);
    expect(() => validateSQL("INSERT INTO users (name) VALUES ('test')")).toThrow(
      "Blocked statement: INSERT",
    );
  });

  it("should block UPDATE", () => {
    expect(() => validateSQL("UPDATE users SET name = 'x' WHERE id = 1")).toThrow(QueryError);
  });

  it("should block DELETE", () => {
    expect(() => validateSQL("DELETE FROM users WHERE id = 1")).toThrow(QueryError);
  });

  it("should block DROP", () => {
    expect(() => validateSQL("DROP TABLE users")).toThrow(QueryError);
  });

  it("should block ALTER", () => {
    expect(() => validateSQL("ALTER TABLE users ADD COLUMN age INT")).toThrow(QueryError);
  });

  it("should block TRUNCATE", () => {
    expect(() => validateSQL("TRUNCATE TABLE users")).toThrow(QueryError);
  });

  it("should block CREATE", () => {
    expect(() => validateSQL("CREATE TABLE test (id INT)")).toThrow(QueryError);
  });

  it("should block REPLACE", () => {
    expect(() => validateSQL("REPLACE INTO users (id, name) VALUES (1, 'x')")).toThrow(QueryError);
  });

  it("should block GRANT / REVOKE", () => {
    expect(() => validateSQL("GRANT ALL ON *.* TO 'user'@'%'")).toThrow(QueryError);
    expect(() => validateSQL("REVOKE ALL ON *.* FROM 'user'@'%'")).toThrow(QueryError);
  });

  it("should block SET", () => {
    expect(() => validateSQL("SET GLOBAL max_connections = 200")).toThrow(QueryError);
  });

  it("should block LOAD", () => {
    expect(() => validateSQL("LOAD DATA INFILE '/tmp/data.csv' INTO TABLE users")).toThrow(
      QueryError,
    );
  });

  // ---- Edge cases ----

  it("should block regardless of casing", () => {
    expect(() => validateSQL("insert INTO users VALUES (1)")).toThrow(QueryError);
    expect(() => validateSQL("Delete from users")).toThrow(QueryError);
    expect(() => validateSQL("DROP table users")).toThrow(QueryError);
  });

  it("should ignore SQL comments before the statement", () => {
    expect(validateSQL("-- this is a comment\nSELECT 1")).toBe(true);
    expect(() => validateSQL("-- safe comment\nDROP TABLE users")).toThrow(QueryError);
  });

  it("should ignore block comments", () => {
    expect(validateSQL("/* comment */ SELECT 1")).toBe(true);
    expect(() => validateSQL("/* comment */ DELETE FROM users")).toThrow(QueryError);
  });

  it("should throw on empty SQL", () => {
    expect(() => validateSQL("")).toThrow(QueryError);
    expect(() => validateSQL("")).toThrow("Empty SQL statement");
    expect(() => validateSQL("   ")).toThrow(QueryError);
    expect(() => validateSQL("-- just a comment")).toThrow(QueryError);
  });
});

// ---------------------------------------------------------------------------
// QueryExecutor
// ---------------------------------------------------------------------------

describe("QueryExecutor", () => {
  describe("execute", () => {
    it("should execute a SELECT and return structured results", async () => {
      const mockRows = [
        { id: 1, email: "a@b.com", tier: "pro" },
        { id: 2, email: "c@d.com", tier: "free" },
      ];
      const mgr = createMockManager(mockRows);
      const executor = new QueryExecutor(mgr, 100);

      const result = await executor.execute("staging", "SELECT * FROM users");

      expect(result.columns).toEqual(["id", "email", "tier"]);
      expect(result.rows).toEqual(mockRows);
      expect(result.rowCount).toBe(2);
      expect(result.truncated).toBe(false);
    });

    it("should reject blocked statements before executing", async () => {
      const mgr = createMockManager();
      const executor = new QueryExecutor(mgr);

      await expect(executor.execute("staging", "DROP TABLE users")).rejects.toThrow(QueryError);
      expect(mgr.query).not.toHaveBeenCalled();
    });

    it("should auto-append LIMIT when not present", async () => {
      const mgr = createMockManager([]);
      const executor = new QueryExecutor(mgr, 50);

      await executor.execute("staging", "SELECT * FROM users");

      expect(mgr.query).toHaveBeenCalledWith(
        "staging",
        "SELECT * FROM users LIMIT 51", // maxRows + 1
      );
    });

    it("should not append LIMIT when already present", async () => {
      const mgr = createMockManager([]);
      const executor = new QueryExecutor(mgr, 50);

      await executor.execute("staging", "SELECT * FROM users LIMIT 10");

      expect(mgr.query).toHaveBeenCalledWith("staging", "SELECT * FROM users LIMIT 10");
    });

    it("should strip trailing semicolons before appending LIMIT", async () => {
      const mgr = createMockManager([]);
      const executor = new QueryExecutor(mgr, 50);

      await executor.execute("staging", "SELECT * FROM users;");

      expect(mgr.query).toHaveBeenCalledWith("staging", "SELECT * FROM users LIMIT 51");
    });

    it("should detect truncation when rows exceed maxRows", async () => {
      // Return maxRows + 1 rows to trigger truncation
      const mockRows = Array.from({ length: 6 }, (_, i) => ({ id: i }));
      const mgr = createMockManager(mockRows);
      const executor = new QueryExecutor(mgr, 5);

      const result = await executor.execute("staging", "SELECT * FROM users");

      expect(result.truncated).toBe(true);
      expect(result.rowCount).toBe(5);
      expect(result.rows).toHaveLength(5);
    });

    it("should not truncate when rows are within limit", async () => {
      const mockRows = [{ id: 1 }, { id: 2 }, { id: 3 }];
      const mgr = createMockManager(mockRows);
      const executor = new QueryExecutor(mgr, 100);

      const result = await executor.execute("staging", "SELECT * FROM users");

      expect(result.truncated).toBe(false);
      expect(result.rowCount).toBe(3);
    });

    it("should return empty columns for empty results", async () => {
      const mgr = createMockManager([]);
      const executor = new QueryExecutor(mgr);

      const result = await executor.execute("staging", "SELECT * FROM users WHERE 1=0");

      expect(result.columns).toEqual([]);
      expect(result.rows).toEqual([]);
      expect(result.rowCount).toBe(0);
      expect(result.truncated).toBe(false);
    });
  });

  describe("explain", () => {
    it("should prefix the query with EXPLAIN", async () => {
      const planRows = [{ id: 1, select_type: "SIMPLE", table: "users", type: "ALL" }];
      const mgr = createMockManager(planRows);
      const executor = new QueryExecutor(mgr);

      const result = await executor.explain("staging", "SELECT * FROM users");

      expect(mgr.query).toHaveBeenCalledWith("staging", "EXPLAIN SELECT * FROM users");
      expect(result.rows).toEqual(planRows);
      expect(result.columns).toEqual(["id", "select_type", "table", "type"]);
    });

    it("should not double-prefix when SQL already starts with EXPLAIN", async () => {
      const mgr = createMockManager([]);
      const executor = new QueryExecutor(mgr);

      await executor.explain("staging", "EXPLAIN SELECT 1");

      expect(mgr.query).toHaveBeenCalledWith("staging", "EXPLAIN SELECT 1");
    });

    it("should strip trailing semicolons", async () => {
      const mgr = createMockManager([]);
      const executor = new QueryExecutor(mgr);

      await executor.explain("staging", "SELECT 1;");

      expect(mgr.query).toHaveBeenCalledWith("staging", "EXPLAIN SELECT 1");
    });

    it("should reject blocked statements", async () => {
      const mgr = createMockManager([]);
      const executor = new QueryExecutor(mgr);

      await expect(executor.explain("staging", "DELETE FROM users")).rejects.toThrow(QueryError);
      expect(mgr.query).not.toHaveBeenCalled();
    });
  });

  describe("getMaxRows", () => {
    it("should return the configured max rows", () => {
      const mgr = createMockManager();
      const executor = new QueryExecutor(mgr, 500);
      expect(executor.getMaxRows()).toBe(500);
    });

    it("should default to 1000", () => {
      const mgr = createMockManager();
      const executor = new QueryExecutor(mgr);
      expect(executor.getMaxRows()).toBe(1000);
    });
  });
});
