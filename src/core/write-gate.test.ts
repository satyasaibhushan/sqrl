import { describe, it, expect, vi } from "vitest";
import { WriteGate, WriteError, parseWrite } from "./write-gate.js";
import type { WritePermissions } from "./write-gate.js";
import type { ConnectionManager } from "./connection.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockManager(result: unknown = { affectedRows: 1 }): ConnectionManager {
  return {
    query: vi.fn().mockResolvedValue(result),
  } as unknown as ConnectionManager;
}

const PERMISSIONS: WritePermissions = {
  staging: {
    audit_log: ["INSERT"],
    pending_jobs: ["INSERT", "UPDATE", "DELETE"],
    tool_failures: ["UPDATE"],
  },
};

// ---------------------------------------------------------------------------
// parseWrite
// ---------------------------------------------------------------------------

describe("parseWrite", () => {
  it("should parse INSERT statements", () => {
    expect(parseWrite("INSERT INTO audit_log (msg) VALUES ('x')")).toEqual({
      operation: "INSERT",
      table: "audit_log",
      hasWhere: false,
    });
  });

  it("should parse UPDATE statements with WHERE", () => {
    expect(parseWrite("UPDATE tool_failures SET resolved = 1 WHERE id = 5")).toEqual({
      operation: "UPDATE",
      table: "tool_failures",
      hasWhere: true,
    });
  });

  it("should parse DELETE statements", () => {
    expect(parseWrite("DELETE FROM pending_jobs WHERE id = 3")).toEqual({
      operation: "DELETE",
      table: "pending_jobs",
      hasWhere: true,
    });
  });

  it("should handle backtick-quoted and qualified table names", () => {
    expect(parseWrite("INSERT INTO `audit_log` (msg) VALUES ('x')").table).toBe("audit_log");
    expect(parseWrite("UPDATE mydb.tool_failures SET x = 1 WHERE id = 1").table).toBe(
      "tool_failures",
    );
    expect(parseWrite("DELETE FROM `mydb`.`pending_jobs` WHERE id = 1").table).toBe(
      "pending_jobs",
    );
  });

  it("should handle INSERT IGNORE", () => {
    expect(parseWrite("INSERT IGNORE INTO audit_log (msg) VALUES ('x')").table).toBe("audit_log");
  });

  it("should be case-insensitive", () => {
    expect(parseWrite("insert into audit_log values (1)").operation).toBe("INSERT");
    expect(parseWrite("update audit_log set x = 1 where id = 1").operation).toBe("UPDATE");
  });

  it("should ignore leading comments", () => {
    expect(parseWrite("-- comment\nINSERT INTO audit_log VALUES (1)").operation).toBe("INSERT");
  });

  it("should reject non-write statements", () => {
    expect(() => parseWrite("SELECT * FROM users")).toThrow(WriteError);
    expect(() => parseWrite("DROP TABLE users")).toThrow(WriteError);
    expect(() => parseWrite("TRUNCATE TABLE users")).toThrow(WriteError);
    expect(() => parseWrite("ALTER TABLE users ADD COLUMN x INT")).toThrow(WriteError);
    expect(() => parseWrite("REPLACE INTO users VALUES (1)")).toThrow(WriteError);
  });

  it("should reject multi-statement SQL", () => {
    expect(() => parseWrite("INSERT INTO audit_log VALUES (1); DROP TABLE users")).toThrow(
      "Multiple statements",
    );
  });

  it("should allow a single trailing semicolon", () => {
    expect(parseWrite("INSERT INTO audit_log VALUES (1);").operation).toBe("INSERT");
  });

  it("should reject empty SQL", () => {
    expect(() => parseWrite("")).toThrow(WriteError);
    expect(() => parseWrite("-- just a comment")).toThrow(WriteError);
  });
});

// ---------------------------------------------------------------------------
// WriteGate.planWrite
// ---------------------------------------------------------------------------

describe("WriteGate.planWrite", () => {
  it("should create a plan for an allowed write", () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    const plan = gate.planWrite("staging", "INSERT INTO audit_log (msg) VALUES ('x')");

    expect(plan.id).toBeTruthy();
    expect(plan.operation).toBe("INSERT");
    expect(plan.table).toBe("audit_log");
    expect(plan.connection).toBe("staging");
    expect(plan.summary).toBe("INSERT on staging.audit_log");
    expect(gate.pendingCount).toBe(1);
  });

  it("should reject operations not in the table's allowlist", () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    expect(() => gate.planWrite("staging", "DELETE FROM audit_log WHERE id = 1")).toThrow(
      WriteError,
    );
    expect(() => gate.planWrite("staging", "INSERT INTO tool_failures VALUES (1)")).toThrow(
      WriteError,
    );
  });

  it("should reject writes to tables with no permissions", () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    expect(() => gate.planWrite("staging", "INSERT INTO users (name) VALUES ('x')")).toThrow(
      'INSERT on "users" is not allowed',
    );
  });

  it("should reject writes on connections with no permissions", () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    expect(() => gate.planWrite("production", "INSERT INTO audit_log VALUES (1)")).toThrow(
      WriteError,
    );
  });

  it("should reject UPDATE without WHERE", () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    expect(() => gate.planWrite("staging", "UPDATE pending_jobs SET status = 'done'")).toThrow(
      "UPDATE without a WHERE clause",
    );
  });

  it("should reject DELETE without WHERE", () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    expect(() => gate.planWrite("staging", "DELETE FROM pending_jobs")).toThrow(
      "DELETE without a WHERE clause",
    );
  });

  it("should allow INSERT without WHERE", () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    expect(gate.planWrite("staging", "INSERT INTO pending_jobs (id) VALUES (1)")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// WriteGate.executeWrite
// ---------------------------------------------------------------------------

describe("WriteGate.executeWrite", () => {
  it("should execute a planned write and return affected rows", async () => {
    const mgr = createMockManager({ affectedRows: 3 });
    const gate = new WriteGate(mgr, PERMISSIONS);

    const plan = gate.planWrite("staging", "UPDATE pending_jobs SET status = 'x' WHERE id = 1");
    const result = await gate.executeWrite(plan.id);

    expect(result.affectedRows).toBe(3);
    expect(mgr.query).toHaveBeenCalledWith(
      "staging",
      "UPDATE pending_jobs SET status = 'x' WHERE id = 1",
    );
  });

  it("should reject unknown plan ids", async () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    await expect(gate.executeWrite("nope")).rejects.toThrow(WriteError);
  });

  it("should consume plans on execution (single-use)", async () => {
    const gate = new WriteGate(createMockManager(), PERMISSIONS);

    const plan = gate.planWrite("staging", "INSERT INTO audit_log VALUES (1)");
    await gate.executeWrite(plan.id);

    expect(gate.pendingCount).toBe(0);
    await expect(gate.executeWrite(plan.id)).rejects.toThrow("Unknown or already-executed");
  });

  it("should not execute anything at plan time", () => {
    const mgr = createMockManager();
    const gate = new WriteGate(mgr, PERMISSIONS);

    gate.planWrite("staging", "INSERT INTO audit_log VALUES (1)");

    expect(mgr.query).not.toHaveBeenCalled();
  });
});
