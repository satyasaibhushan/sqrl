import { describe, it, expect, beforeEach } from "vitest";
import { PiiGate, buildColumnMap, REDACTED } from "./pii-gate.js";
import type { ColumnMap } from "./pii-gate.js";
import type { SqrlConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const USERS_COLUMNS: ColumnMap = {
  id: { pii: "indirect", token: "USER_ID" },
  email: { pii: "direct", token: "EMAIL" },
  name: { pii: "direct", token: "NAME" },
  plan_tier: { pii: false },
};

let gate: PiiGate;

beforeEach(() => {
  gate = new PiiGate();
});

// ---------------------------------------------------------------------------
// tokenizeRows
// ---------------------------------------------------------------------------

describe("tokenizeRows", () => {
  it("should tokenize direct PII columns with typed prefixes", () => {
    const rows = [{ email: "jane@acme.com", plan_tier: "pro" }];
    const result = gate.tokenizeRows(rows, USERS_COLUMNS);

    expect(result[0]?.["email"]).toBe("[EMAIL_1]");
    expect(result[0]?.["plan_tier"]).toBe("pro");
  });

  it("should tokenize indirect PII columns with typed prefixes", () => {
    const rows = [{ id: "usr_7xk2m" }];
    const result = gate.tokenizeRows(rows, USERS_COLUMNS);

    expect(result[0]?.["id"]).toBe("[USER_ID_1]");
  });

  it("should pass through pii: false columns", () => {
    const rows = [{ plan_tier: "enterprise" }];
    const result = gate.tokenizeRows(rows, USERS_COLUMNS);

    expect(result[0]?.["plan_tier"]).toBe("enterprise");
  });

  it("should redact unclassified columns by default", () => {
    const rows = [{ secret_col: "sensitive" }];
    const result = gate.tokenizeRows(rows, USERS_COLUMNS);

    expect(result[0]?.["secret_col"]).toBe(REDACTED);
  });

  it("should pass through unclassified columns when policy is passthrough", () => {
    const passthroughGate = new PiiGate({ unclassifiedPolicy: "passthrough" });
    const rows = [{ secret_col: "visible" }];
    const result = passthroughGate.tokenizeRows(rows, USERS_COLUMNS);

    expect(result[0]?.["secret_col"]).toBe("visible");
  });

  it("should assign sequential tokens per prefix", () => {
    const rows = [{ email: "a@x.com" }, { email: "b@x.com" }, { email: "c@x.com" }];
    const result = gate.tokenizeRows(rows, USERS_COLUMNS);

    expect(result.map((r) => r["email"])).toEqual(["[EMAIL_1]", "[EMAIL_2]", "[EMAIL_3]"]);
  });

  it("should tokenize the same value consistently across calls", () => {
    const first = gate.tokenizeRows([{ email: "jane@acme.com" }], USERS_COLUMNS);
    const second = gate.tokenizeRows([{ email: "jane@acme.com" }], USERS_COLUMNS);

    expect(first[0]?.["email"]).toBe("[EMAIL_1]");
    expect(second[0]?.["email"]).toBe("[EMAIL_1]");
    expect(gate.size).toBe(1);
  });

  it("should reuse the same token when a value appears in multiple columns (JOINs)", () => {
    const columns: ColumnMap = {
      id: { pii: "indirect", token: "USER_ID" },
      user_id: { pii: "indirect", token: "USER_ID" },
    };
    const result = gate.tokenizeRows([{ id: "usr_1", user_id: "usr_1" }], columns);

    expect(result[0]?.["id"]).toBe("[USER_ID_1]");
    expect(result[0]?.["user_id"]).toBe("[USER_ID_1]");
  });

  it("should derive a prefix from the column name when no token is configured", () => {
    const columns: ColumnMap = { phone: { pii: "direct" } };
    const result = gate.tokenizeRows([{ phone: "+15551234" }], columns);

    expect(result[0]?.["phone"]).toBe("[PHONE_1]");
  });

  it("should pass through NULL values in PII columns", () => {
    const result = gate.tokenizeRows([{ email: null }], USERS_COLUMNS);

    expect(result[0]?.["email"]).toBeNull();
    expect(gate.size).toBe(0);
  });

  it("should pass through empty strings in PII columns", () => {
    const result = gate.tokenizeRows([{ email: "" }], USERS_COLUMNS);

    expect(result[0]?.["email"]).toBe("");
    expect(gate.size).toBe(0);
  });

  it("should tokenize numeric PII values", () => {
    const columns: ColumnMap = { user_id: { pii: "indirect", token: "USER_ID" } };
    const result = gate.tokenizeRows([{ user_id: 42 }], columns);

    expect(result[0]?.["user_id"]).toBe("[USER_ID_1]");
  });

  it("should tokenize PII values that themselves look like tokens", () => {
    const result = gate.tokenizeRows([{ email: "[EMAIL_1]" }], USERS_COLUMNS);

    // The literal string "[EMAIL_1]" is treated as a value and gets its own token
    expect(result[0]?.["email"]).toBe("[EMAIL_1]");
    expect(gate.detokenizeText("[EMAIL_1]")).toBe("[EMAIL_1]");
  });

  it("should not mutate the input rows", () => {
    const rows = [{ email: "jane@acme.com" }];
    gate.tokenizeRows(rows, USERS_COLUMNS);

    expect(rows[0]?.["email"]).toBe("jane@acme.com");
  });
});

// ---------------------------------------------------------------------------
// detokenizeSQL / detokenizeText
// ---------------------------------------------------------------------------

describe("detokenizeSQL", () => {
  it("should replace tokens with real values", () => {
    gate.tokenizeRows([{ id: "usr_7xk2m", email: "jane@acme.com" }], USERS_COLUMNS);

    const sql = "SELECT * FROM orders WHERE user_id = '[USER_ID_1]'";
    expect(gate.detokenizeSQL(sql)).toBe("SELECT * FROM orders WHERE user_id = 'usr_7xk2m'");
  });

  it("should replace multiple tokens in one statement", () => {
    gate.tokenizeRows(
      [{ id: "usr_1", email: "a@x.com" }, { id: "usr_2" }],
      USERS_COLUMNS,
    );

    const sql = "SELECT * FROM orders WHERE user_id IN ('[USER_ID_1]', '[USER_ID_2]')";
    expect(gate.detokenizeSQL(sql)).toBe(
      "SELECT * FROM orders WHERE user_id IN ('usr_1', 'usr_2')",
    );
  });

  it("should leave unknown tokens untouched", () => {
    const sql = "SELECT * FROM users WHERE email = '[EMAIL_99]'";
    expect(gate.detokenizeSQL(sql)).toBe(sql);
  });

  it("should leave SQL without tokens untouched", () => {
    const sql = "SELECT count(*) FROM users";
    expect(gate.detokenizeSQL(sql)).toBe(sql);
  });
});

describe("detokenizeText", () => {
  it("should replace tokens in LLM response text", () => {
    gate.tokenizeRows([{ email: "jane@acme.com" }], USERS_COLUMNS);

    const text = "User [EMAIL_1] has 3 failed orders.";
    expect(gate.detokenizeText(text)).toBe("User jane@acme.com has 3 failed orders.");
  });
});

// ---------------------------------------------------------------------------
// tokenizeInput
// ---------------------------------------------------------------------------

describe("tokenizeInput", () => {
  it("should replace known PII values in user input with tokens", () => {
    gate.tokenizeRows([{ email: "jane@acme.com" }], USERS_COLUMNS);

    const input = "Why is jane@acme.com getting 500 errors?";
    expect(gate.tokenizeInput(input)).toBe("Why is [EMAIL_1] getting 500 errors?");
  });

  it("should leave unknown values untouched", () => {
    gate.tokenizeRows([{ email: "jane@acme.com" }], USERS_COLUMNS);

    const input = "Why is bob@other.com failing?";
    expect(gate.tokenizeInput(input)).toBe(input);
  });

  it("should replace longer values before shorter overlapping ones", () => {
    const columns: ColumnMap = { name: { pii: "direct", token: "NAME" } };
    gate.tokenizeRows([{ name: "Jane" }, { name: "Jane Doe" }], columns);

    expect(gate.tokenizeInput("Jane Doe logged in")).toBe("[NAME_2] logged in");
  });
});

// ---------------------------------------------------------------------------
// Vault management
// ---------------------------------------------------------------------------

describe("vault", () => {
  it("should track size and clear", () => {
    gate.tokenizeRows([{ email: "a@x.com", id: "usr_1" }], USERS_COLUMNS);
    expect(gate.size).toBe(2);

    gate.clear();
    expect(gate.size).toBe(0);
    expect(gate.detokenizeText("[EMAIL_1]")).toBe("[EMAIL_1]");
  });
});

// ---------------------------------------------------------------------------
// buildColumnMap
// ---------------------------------------------------------------------------

describe("buildColumnMap", () => {
  const config: SqrlConfig = {
    version: "1.0",
    unclassified_policy: "redact",
    business_rules: [],
    max_rows: 1000,
    connections: {
      main: {
        host: "localhost",
        port: 3306,
        database: "myapp",
        user: "root",
        password: "x",
        writes: {},
        tables: {
          users: {
            columns: {
              id: { pii: "indirect", token: "USER_ID" },
              email: { pii: "direct", token: "EMAIL" },
              status: { pii: false },
            },
          },
          orders: {
            columns: {
              id: { pii: false },
              user_id: { pii: "indirect", token: "USER_ID" },
            },
          },
        },
      },
      analytics: {
        host: "localhost",
        port: 3306,
        database: "analytics",
        user: "root",
        password: "x",
        writes: {},
        tables: {
          events: {
            columns: {
              payload: { pii: "direct", token: "PAYLOAD" },
            },
          },
        },
      },
    },
  };

  it("should collect columns from all tables of a connection", () => {
    const map = buildColumnMap(config, "main");

    expect(map["email"]?.pii).toBe("direct");
    expect(map["user_id"]?.token).toBe("USER_ID");
    expect(map["status"]?.pii).toBe(false);
    expect(map["payload"]).toBeUndefined();
  });

  it("should collect columns from all connections when none is specified", () => {
    const map = buildColumnMap(config);

    expect(map["email"]).toBeDefined();
    expect(map["payload"]).toBeDefined();
  });

  it("should keep the most restrictive tier when column names collide", () => {
    // users.id is indirect, orders.id is false -> indirect wins
    const map = buildColumnMap(config, "main");

    expect(map["id"]?.pii).toBe("indirect");
  });

  it("should return an empty map for an unknown connection", () => {
    const map = buildColumnMap(config, "nope");
    expect(Object.keys(map)).toHaveLength(0);
  });
});
