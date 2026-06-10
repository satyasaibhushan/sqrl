/**
 * Write gate — gated write path with per-table permissions.
 *
 * Writes are opt-in via `writes` in sqrl.yml and follow a plan/execute flow:
 * `planWrite()` validates a statement and returns a plan id; `executeWrite()`
 * runs a previously planned statement exactly once. UPDATE/DELETE without a
 * WHERE clause are always rejected, and DDL is never allowed.
 */

import { randomUUID } from "crypto";
import type { ConnectionManager } from "./connection.js";
import type { WriteOp } from "./config.js";

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class WriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteError";
  }
}

// ---------------------------------------------------------------------------
// Write statement parsing
// ---------------------------------------------------------------------------

export interface ParsedWrite {
  operation: WriteOp;
  table: string;
  hasWhere: boolean;
}

function stripComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--.*$/gm, "")
    .trim();
}

/** Extract an unquoted table name from a backtick-quoted or qualified identifier. */
function cleanIdentifier(raw: string): string {
  const unquoted = raw.replace(/`/g, "");
  // Use the last segment of db.table
  const parts = unquoted.split(".");
  return parts[parts.length - 1] ?? unquoted;
}

const IDENT = "((?:`[^`]+`|[A-Za-z0-9_$]+)(?:\\.(?:`[^`]+`|[A-Za-z0-9_$]+))?)";

const INSERT_RE = new RegExp(`^INSERT\\s+(?:IGNORE\\s+)?INTO\\s+${IDENT}`, "i");
const UPDATE_RE = new RegExp(`^UPDATE\\s+(?:IGNORE\\s+)?${IDENT}`, "i");
const DELETE_RE = new RegExp(`^DELETE\\s+FROM\\s+${IDENT}`, "i");

/**
 * Parse a write statement: identify the operation and target table.
 * Throws WriteError for anything that isn't a single INSERT/UPDATE/DELETE.
 */
export function parseWrite(sql: string): ParsedWrite {
  const stripped = stripComments(sql);

  if (stripped === "") {
    throw new WriteError("Empty SQL statement");
  }

  // Reject multi-statement SQL (a semicolon followed by anything else)
  if (/;\s*\S/.test(stripped)) {
    throw new WriteError("Multiple statements are not allowed in a single write");
  }

  const matchers: { op: WriteOp; re: RegExp }[] = [
    { op: "INSERT", re: INSERT_RE },
    { op: "UPDATE", re: UPDATE_RE },
    { op: "DELETE", re: DELETE_RE },
  ];

  for (const { op, re } of matchers) {
    const match = re.exec(stripped);
    if (match?.[1]) {
      return {
        operation: op,
        table: cleanIdentifier(match[1]),
        hasWhere: /\bWHERE\b/i.test(stripped),
      };
    }
  }

  const keyword = /^([A-Za-z]+)/.exec(stripped)?.[1]?.toUpperCase() ?? "?";
  throw new WriteError(
    `Only INSERT, UPDATE, and DELETE are allowed through the write gate (got: ${keyword})`,
  );
}

// ---------------------------------------------------------------------------
// Write plans
// ---------------------------------------------------------------------------

export interface WritePlan {
  /** Opaque id used to execute the plan. */
  id: string;
  connection: string;
  sql: string;
  operation: WriteOp;
  table: string;
  /** Human-readable description of what will run. */
  summary: string;
}

export interface WriteResult {
  affectedRows: number;
}

/** Per-connection write permissions: connection -> table -> allowed operations. */
export type WritePermissions = Record<string, Record<string, WriteOp[]>>;

// ---------------------------------------------------------------------------
// Write Gate
// ---------------------------------------------------------------------------

export class WriteGate {
  private connectionManager: ConnectionManager;
  private permissions: WritePermissions;
  private plans = new Map<string, WritePlan>();

  constructor(connectionManager: ConnectionManager, permissions: WritePermissions) {
    this.connectionManager = connectionManager;
    this.permissions = permissions;
  }

  /**
   * Validate a write statement against permissions and create a plan.
   *
   * 1. Statement must be a single INSERT/UPDATE/DELETE.
   * 2. The target table must allow the operation in `writes` config.
   * 3. UPDATE/DELETE must have a WHERE clause.
   */
  planWrite(connectionName: string, sql: string): WritePlan {
    const parsed = parseWrite(sql);

    const tablePerms = this.permissions[connectionName];
    const allowedOps = tablePerms?.[parsed.table] ?? [];

    if (!allowedOps.includes(parsed.operation)) {
      throw new WriteError(
        `${parsed.operation} on "${parsed.table}" is not allowed on connection "${connectionName}". ` +
          `Allowed writes: ${describePermissions(tablePerms)}`,
      );
    }

    if ((parsed.operation === "UPDATE" || parsed.operation === "DELETE") && !parsed.hasWhere) {
      throw new WriteError(`${parsed.operation} without a WHERE clause is not allowed`);
    }

    const plan: WritePlan = {
      id: randomUUID(),
      connection: connectionName,
      sql,
      operation: parsed.operation,
      table: parsed.table,
      summary: `${parsed.operation} on ${connectionName}.${parsed.table}`,
    };

    this.plans.set(plan.id, plan);
    return plan;
  }

  /**
   * Execute a previously planned write. Plans are single-use: the plan is
   * consumed whether or not execution succeeds.
   */
  async executeWrite(planId: string): Promise<WriteResult> {
    const plan = this.plans.get(planId);
    if (!plan) {
      throw new WriteError(
        `Unknown or already-executed plan id: ${planId}. Create a new plan with plan_write.`,
      );
    }
    this.plans.delete(planId);

    const result = (await this.connectionManager.query(plan.connection, plan.sql)) as unknown;
    const affectedRows =
      typeof result === "object" && result !== null && "affectedRows" in result
        ? Number((result as { affectedRows: unknown }).affectedRows)
        : 0;

    return { affectedRows };
  }

  /** Get a pending plan by id (without consuming it). */
  getPlan(planId: string): WritePlan | undefined {
    return this.plans.get(planId);
  }

  /** Number of pending plans. */
  get pendingCount(): number {
    return this.plans.size;
  }
}

function describePermissions(tablePerms: Record<string, WriteOp[]> | undefined): string {
  if (!tablePerms || Object.keys(tablePerms).length === 0) return "none";
  return Object.entries(tablePerms)
    .map(([table, ops]) => `${table}: ${ops.join("/")}`)
    .join(", ");
}
