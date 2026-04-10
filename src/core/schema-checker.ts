/**
 * Schema checker — diffs live DB schema against sqrl.yml.
 *
 * Reports unclassified columns, stale config entries, and type mismatches.
 */

export interface SchemaDiffResult {
  unclassified: string[];
  stale: string[];
  typeMismatches: string[];
}

// TODO: Phase 1.7 — full implementation
export class SchemaChecker {
  /** Run the diff and return a structured result. */
  async check(): Promise<SchemaDiffResult> {
    throw new Error("Not implemented");
  }
}
