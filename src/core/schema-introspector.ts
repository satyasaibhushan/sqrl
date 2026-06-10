/**
 * Schema introspector — reads live DB schema from information_schema.
 *
 * Merges live schema with sqrl.yml annotations.
 */

import type { ConnectionManager } from "./connection.js";
import type { ColumnConfig, TableConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LiveColumn {
  name: string;
  /** Full MySQL column type, e.g. "varchar(255)" or "bigint unsigned". */
  type: string;
  nullable: boolean;
  /** COLUMN_KEY from information_schema: "PRI", "UNI", "MUL", or "". */
  key: string;
}

/** table name -> columns, from the live database. */
export type LiveSchema = Map<string, LiveColumn[]>;

export interface ForeignKey {
  table: string;
  column: string;
  referencedTable: string;
  referencedColumn: string;
}

export interface MergedColumn extends LiveColumn {
  /** Annotation from sqrl.yml, if the column is classified. */
  config?: ColumnConfig;
  /** False when the column exists in the DB but not in sqrl.yml. */
  classified: boolean;
}

/** table name -> merged columns (live schema + sqrl.yml annotations). */
export type MergedSchema = Map<string, MergedColumn[]>;

// ---------------------------------------------------------------------------
// Schema Introspector
// ---------------------------------------------------------------------------

export class SchemaIntrospector {
  private connectionManager: ConnectionManager;
  private connectionName: string;
  private database: string;

  constructor(connectionManager: ConnectionManager, connectionName: string, database: string) {
    this.connectionManager = connectionManager;
    this.connectionName = connectionName;
    this.database = database;
  }

  /** Query information_schema for live table/column metadata. */
  async introspect(): Promise<LiveSchema> {
    const rows = await this.connectionManager.query(
      this.connectionName,
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [this.database],
    );

    const schema: LiveSchema = new Map();
    for (const row of rows) {
      const table = String(row["TABLE_NAME"]);
      const column: LiveColumn = {
        name: String(row["COLUMN_NAME"]),
        type: String(row["COLUMN_TYPE"]),
        nullable: String(row["IS_NULLABLE"]).toUpperCase() === "YES",
        key: String(row["COLUMN_KEY"] ?? ""),
      };

      const columns = schema.get(table);
      if (columns) {
        columns.push(column);
      } else {
        schema.set(table, [column]);
      }
    }

    return schema;
  }

  /** Query information_schema for foreign key relationships. */
  async getForeignKeys(): Promise<ForeignKey[]> {
    const rows = await this.connectionManager.query(
      this.connectionName,
      `SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY TABLE_NAME, COLUMN_NAME`,
      [this.database],
    );

    return rows.map((row) => ({
      table: String(row["TABLE_NAME"]),
      column: String(row["COLUMN_NAME"]),
      referencedTable: String(row["REFERENCED_TABLE_NAME"]),
      referencedColumn: String(row["REFERENCED_COLUMN_NAME"]),
    }));
  }

  /**
   * Merge a live schema with sqrl.yml table annotations.
   * Columns present in the DB but missing from config are marked unclassified.
   */
  mergeWithConfig(live: LiveSchema, tables: Record<string, TableConfig>): MergedSchema {
    const merged: MergedSchema = new Map();

    for (const [tableName, columns] of live) {
      const tableConfig = tables[tableName];

      merged.set(
        tableName,
        columns.map((column) => {
          const columnConfig = tableConfig?.columns[column.name];
          return {
            ...column,
            ...(columnConfig ? { config: columnConfig } : {}),
            classified: columnConfig !== undefined,
          };
        }),
      );
    }

    return merged;
  }

  /** List "table.column" identifiers that exist in the DB but not in config. */
  findUnclassified(merged: MergedSchema): string[] {
    const unclassified: string[] = [];
    for (const [tableName, columns] of merged) {
      for (const column of columns) {
        if (!column.classified) unclassified.push(`${tableName}.${column.name}`);
      }
    }
    return unclassified;
  }

  /** Get the database this introspector targets. */
  getDatabase(): string {
    return this.database;
  }
}
