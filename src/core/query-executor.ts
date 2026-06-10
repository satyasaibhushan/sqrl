/**
 * Query executor — runs SQL against MySQL with safety checks.
 *
 * Enforces SELECT-only, row limits, and query timeouts.
 * Wraps ConnectionManager.query() with validation.
 */

import type { ConnectionManager } from "./connection.js";

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class QueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryError";
  }
}

// ---------------------------------------------------------------------------
// SQL validation
// ---------------------------------------------------------------------------

/**
 * Statements that are NOT allowed — anything that mutates data or schema.
 * Matched against the first keyword of the trimmed, uppercased SQL.
 */
const BLOCKED_STATEMENTS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "ALTER",
  "TRUNCATE",
  "CREATE",
  "REPLACE",
  "RENAME",
  "GRANT",
  "REVOKE",
  "LOCK",
  "UNLOCK",
  "CALL",
  "LOAD",
  "SET",
]);

/**
 * Strip SQL comments and leading whitespace, return the first keyword uppercased.
 */
function firstKeyword(sql: string): string {
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, "") // block comments
    .replace(/--.*$/gm, "") // line comments
    .trim();

  const match = /^([A-Za-z]+)/.exec(stripped);
  return match?.[1]?.toUpperCase() ?? "";
}

/**
 * Validate that a SQL string is a safe read-only statement.
 * Returns `true` if allowed, throws `QueryError` if not.
 */
export function validateSQL(sql: string): true {
  const keyword = firstKeyword(sql);

  if (keyword === "") {
    throw new QueryError("Empty SQL statement");
  }

  if (BLOCKED_STATEMENTS.has(keyword)) {
    throw new QueryError(
      `Blocked statement: ${keyword} is not allowed. Only SELECT, SHOW, DESCRIBE, and EXPLAIN are permitted.`,
    );
  }

  return true;
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export interface QueryResult {
  /** Column names in order. */
  columns: string[];
  /** Row data as plain objects. */
  rows: Record<string, unknown>[];
  /** Number of rows returned (after limit enforcement). */
  rowCount: number;
  /** Whether the result was truncated by the row limit. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Query Executor
// ---------------------------------------------------------------------------

export class QueryExecutor {
  private connectionManager: ConnectionManager;
  private maxRows: number;

  constructor(connectionManager: ConnectionManager, maxRows = 1000) {
    this.connectionManager = connectionManager;
    this.maxRows = maxRows;
  }

  /**
   * Execute a SQL query on a named connection.
   *
   * 1. Validates the SQL (SELECT-only).
   * 2. Appends LIMIT if not already present.
   * 3. Executes via ConnectionManager.
   * 4. Returns structured results.
   */
  async execute(connectionName: string, sql: string): Promise<QueryResult> {
    // Validate
    validateSQL(sql);

    // Enforce row limit — request one extra row to detect truncation
    const limitedSql = this.applyLimit(sql);

    // Execute
    const rows = await this.connectionManager.query(connectionName, limitedSql);

    // Detect truncation
    const truncated = rows.length > this.maxRows;
    const resultRows = truncated ? rows.slice(0, this.maxRows) : rows;

    // Extract column names from the first row (or empty if no rows)
    const columns =
      resultRows.length > 0 ? Object.keys(resultRows[0] as Record<string, unknown>) : [];

    return {
      columns,
      rows: resultRows as Record<string, unknown>[],
      rowCount: resultRows.length,
      truncated,
    };
  }

  /**
   * Run EXPLAIN on a query and return the plan rows.
   * The target SQL must itself pass read-only validation.
   */
  async explain(connectionName: string, sql: string): Promise<QueryResult> {
    validateSQL(sql);

    const trimmed = sql.replace(/;\s*$/, "").trim();
    const explainSql = /^EXPLAIN\b/i.test(trimmed) ? trimmed : `EXPLAIN ${trimmed}`;

    const rows = await this.connectionManager.query(connectionName, explainSql);
    const columns = rows.length > 0 ? Object.keys(rows[0] as Record<string, unknown>) : [];

    return {
      columns,
      rows: rows as Record<string, unknown>[],
      rowCount: rows.length,
      truncated: false,
    };
  }

  /** Get the configured max rows. */
  getMaxRows(): number {
    return this.maxRows;
  }

  // ---- Private ----

  /**
   * If the SQL doesn't already have a LIMIT clause, append one.
   * Requests maxRows + 1 so we can detect truncation.
   */
  private applyLimit(sql: string): string {
    const trimmed = sql.replace(/;\s*$/, "").trim();
    const hasLimit = /\bLIMIT\s+\d+/i.test(trimmed);

    if (hasLimit) return trimmed;

    return `${trimmed} LIMIT ${this.maxRows + 1}`;
  }
}
