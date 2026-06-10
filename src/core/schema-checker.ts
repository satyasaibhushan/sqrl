/**
 * Schema checker — diffs live DB schema against sqrl.yml.
 *
 * Reports unclassified columns, stale config entries, and type mismatches.
 */

import type { TableConfig } from "./config.js";
import type { SchemaIntrospector } from "./schema-introspector.js";

export interface SchemaDiffResult {
  /** "table.column" present in the DB but missing from sqrl.yml — potential PII risk. */
  unclassified: string[];
  /** "table" or "table.column" present in sqrl.yml but missing from the DB. */
  stale: string[];
  /** Columns whose configured `type` differs from the live DB type. */
  typeMismatches: string[];
}

export class SchemaChecker {
  private introspector: SchemaIntrospector;
  private tables: Record<string, TableConfig>;

  constructor(introspector: SchemaIntrospector, tables: Record<string, TableConfig>) {
    this.introspector = introspector;
    this.tables = tables;
  }

  /** Run the diff and return a structured result. */
  async check(): Promise<SchemaDiffResult> {
    const live = await this.introspector.introspect();

    const unclassified: string[] = [];
    const stale: string[] = [];
    const typeMismatches: string[] = [];

    // DB -> config: unclassified columns and type mismatches
    for (const [tableName, columns] of live) {
      const tableConfig = this.tables[tableName];

      for (const column of columns) {
        const columnConfig = tableConfig?.columns[column.name];

        if (!columnConfig) {
          unclassified.push(`${tableName}.${column.name}`);
          continue;
        }

        if (
          columnConfig.type !== undefined &&
          columnConfig.type.toLowerCase() !== column.type.toLowerCase()
        ) {
          typeMismatches.push(
            `${tableName}.${column.name}: config says "${columnConfig.type}", DB says "${column.type}"`,
          );
        }
      }
    }

    // config -> DB: stale tables and columns
    for (const [tableName, tableConfig] of Object.entries(this.tables)) {
      const liveColumns = live.get(tableName);

      if (!liveColumns) {
        stale.push(tableName);
        continue;
      }

      const liveNames = new Set(liveColumns.map((c) => c.name));
      for (const columnName of Object.keys(tableConfig.columns)) {
        if (!liveNames.has(columnName)) {
          stale.push(`${tableName}.${columnName}`);
        }
      }
    }

    return { unclassified, stale, typeMismatches };
  }
}

// ---------------------------------------------------------------------------
// CLI report formatting
// ---------------------------------------------------------------------------

const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const MAGENTA = "\x1b[35m";
const GREEN = "\x1b[32m";
const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";

/** Format a diff result for terminal display (color-coded, with counts). */
export function formatSchemaReport(result: SchemaDiffResult, useColor = true): string {
  const c = (code: string, text: string) => (useColor ? `${code}${text}${RESET}` : text);
  const lines: string[] = [];

  if (
    result.unclassified.length === 0 &&
    result.stale.length === 0 &&
    result.typeMismatches.length === 0
  ) {
    return c(GREEN, "✓ Schema is in sync — no unclassified columns, no stale config.");
  }

  if (result.unclassified.length > 0) {
    lines.push(
      c(BOLD + RED, `Unclassified columns (${result.unclassified.length}) — potential PII risk:`),
    );
    for (const item of result.unclassified) lines.push(c(RED, `  - ${item}`));
    lines.push("");
  }

  if (result.stale.length > 0) {
    lines.push(c(BOLD + YELLOW, `Stale config entries (${result.stale.length}) — not in the DB:`));
    for (const item of result.stale) lines.push(c(YELLOW, `  - ${item}`));
    lines.push("");
  }

  if (result.typeMismatches.length > 0) {
    lines.push(c(BOLD + MAGENTA, `Type mismatches (${result.typeMismatches.length}):`));
    for (const item of result.typeMismatches) lines.push(c(MAGENTA, `  - ${item}`));
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}
