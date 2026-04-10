/**
 * Query executor — runs SQL against MySQL with safety checks.
 *
 * Enforces SELECT-only, row limits, and query timeouts.
 */

// TODO: Phase 1.4 — full implementation
export class QueryExecutor {
  private maxRows: number;

  constructor(maxRows = 1000) {
    this.maxRows = maxRows;
  }

  /** Validate that a SQL statement is SELECT-only. */
  validateSQL(_sql: string): boolean {
    throw new Error("Not implemented");
  }

  /** Execute a validated query and return structured results. */
  async execute(_sql: string): Promise<Record<string, unknown>[]> {
    throw new Error("Not implemented");
  }

  /** Get the configured max rows per query. */
  getMaxRows(): number {
    return this.maxRows;
  }
}
