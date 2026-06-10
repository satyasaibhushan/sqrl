/**
 * PII Gate — Token Vault + tokenize/detokenize functions.
 *
 * In-memory bidirectional map for replacing PII with typed, sequential tokens.
 * Session-scoped: a new vault per session, never persisted.
 */

import type { ColumnConfig, SqrlConfig } from "./config.js";

/** Placeholder for columns that exist in the DB but are not classified in sqrl.yml. */
export const REDACTED = "[REDACTED]";

/** Map of column name -> column config, used to decide how each result column is handled. */
export type ColumnMap = Record<string, ColumnConfig>;

/** Matches typed sequential tokens like [EMAIL_1] or [USER_ID_42]. */
const TOKEN_REGEX = /\[([A-Z][A-Z0-9_]*?)_(\d+)\]/g;

const TIER_RANK = { direct: 2, indirect: 1, false: 0 } as const;

function tierRank(pii: ColumnConfig["pii"]): number {
  return pii === false ? TIER_RANK.false : TIER_RANK[pii];
}

/**
 * Build a column-name -> config map for a connection (or the whole config).
 *
 * Query results from arbitrary SQL don't say which table a column came from,
 * so we classify by column name. If the same column name appears in multiple
 * tables with different PII tiers, the most restrictive tier wins.
 */
export function buildColumnMap(config: SqrlConfig, connectionName?: string): ColumnMap {
  const map: ColumnMap = {};

  const connections = connectionName
    ? { [connectionName]: config.connections[connectionName] }
    : config.connections;

  for (const connection of Object.values(connections)) {
    if (!connection) continue;
    for (const table of Object.values(connection.tables)) {
      for (const [columnName, columnConfig] of Object.entries(table.columns)) {
        const existing = map[columnName];
        if (!existing || tierRank(columnConfig.pii) > tierRank(existing.pii)) {
          map[columnName] = columnConfig;
        }
      }
    }
  }

  return map;
}

export interface PiiGateOptions {
  /** What to do with columns not present in the column map. Default: "redact". */
  unclassifiedPolicy?: "redact" | "passthrough";
}

export class PiiGate {
  private forward = new Map<string, string>();
  private reverse = new Map<string, string>();
  private counters = new Map<string, number>();
  private unclassifiedPolicy: "redact" | "passthrough";

  constructor(options?: PiiGateOptions) {
    this.unclassifiedPolicy = options?.unclassifiedPolicy ?? "redact";
  }

  /**
   * Get (or create) the token for a raw value.
   *
   * The same value always maps to the same token, regardless of which column
   * it appeared in — this keeps JOIN relationships followable for the LLM.
   */
  tokenize(value: string, prefix: string): string {
    const existing = this.forward.get(value);
    if (existing) return existing;

    const next = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, next);

    const token = `[${prefix}_${next}]`;
    this.forward.set(value, token);
    this.reverse.set(token, value);
    return token;
  }

  /** Replace PII values with tokens in query result rows. */
  tokenizeRows(
    rows: Record<string, unknown>[],
    columns: ColumnMap,
  ): Record<string, unknown>[] {
    return rows.map((row) => {
      const out: Record<string, unknown> = {};

      for (const [columnName, value] of Object.entries(row)) {
        const columnConfig = columns[columnName];

        // Unclassified column — apply policy
        if (!columnConfig) {
          out[columnName] = this.unclassifiedPolicy === "redact" ? REDACTED : value;
          continue;
        }

        // Not PII — passthrough
        if (columnConfig.pii === false) {
          out[columnName] = value;
          continue;
        }

        // PII — tokenize. NULL and empty values carry no PII; pass through.
        if (value === null || value === undefined || value === "") {
          out[columnName] = value;
          continue;
        }

        const prefix = columnConfig.token ?? columnName.toUpperCase();
        out[columnName] = this.tokenize(stringify(value), prefix);
      }

      return out;
    });
  }

  /** Replace tokens in LLM-generated SQL with real values. */
  detokenizeSQL(sql: string): string {
    return this.replaceTokens(sql);
  }

  /** Replace tokens in LLM response text for user display. */
  detokenizeText(text: string): string {
    return this.replaceTokens(text);
  }

  /**
   * Retroactive input reconciliation — replace known raw PII values in user
   * input (or earlier conversation messages) with their tokens, so subsequent
   * LLM calls don't see values the vault already knows about.
   */
  tokenizeInput(input: string): string {
    // Longest values first so overlapping values can't partially clobber each other
    const values = [...this.forward.keys()].sort((a, b) => b.length - a.length);

    let out = input;
    for (const value of values) {
      if (value === "") continue;
      const token = this.forward.get(value);
      if (token) out = out.split(value).join(token);
    }
    return out;
  }

  /** Get vault size for debugging. */
  get size(): number {
    return this.forward.size;
  }

  /** Clear all vault entries (used in tests). */
  clear(): void {
    this.forward.clear();
    this.reverse.clear();
    this.counters.clear();
  }

  // ---- Private ----

  /** Replace every known token in a string with its raw value. Unknown tokens are left as-is. */
  private replaceTokens(text: string): string {
    return text.replace(TOKEN_REGEX, (match) => this.reverse.get(match) ?? match);
  }
}

/** Convert a DB value to its string form for vault storage. */
function stringify(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
