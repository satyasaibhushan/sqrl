/**
 * PII Gate — Token Vault + tokenize/detokenize functions.
 *
 * In-memory bidirectional map for replacing PII with typed, sequential tokens.
 */

// TODO: Phase 1.5 — full implementation
export class PiiGate {
  private forward = new Map<string, string>();
  private reverse = new Map<string, string>();
  private counters = new Map<string, number>();

  /** Replace PII values with tokens in query result rows. */
  tokenizeRows(_rows: Record<string, unknown>[]): Record<string, unknown>[] {
    throw new Error("Not implemented");
  }

  /** Replace tokens in LLM-generated SQL with real values. */
  detokenizeSQL(_sql: string): string {
    throw new Error("Not implemented");
  }

  /** Replace tokens in LLM response text for user display. */
  detokenizeText(_text: string): string {
    throw new Error("Not implemented");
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
}
