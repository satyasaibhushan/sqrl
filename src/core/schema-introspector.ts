/**
 * Schema introspector — reads live DB schema from information_schema.
 *
 * Merges live schema with sqrl.yml annotations.
 */

// TODO: Phase 1.6 — full implementation
export class SchemaIntrospector {
  private database: string;

  constructor(database: string) {
    this.database = database;
  }

  /** Query information_schema for live table/column metadata. */
  async introspect(): Promise<Map<string, string[]>> {
    throw new Error("Not implemented");
  }

  /** Get the database this introspector targets. */
  getDatabase(): string {
    return this.database;
  }
}
