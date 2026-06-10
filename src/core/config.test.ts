import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { loadConfig, writeConfig, loadEnvFile, ConfigError } from "./config.js";
import type { SqrlConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TMP_DIR = join(import.meta.dirname, "__test_fixtures__");

function writeFixture(filename: string, content: string): string {
  const filepath = join(TMP_DIR, filename);
  writeFileSync(filepath, content, "utf-8");
  return filepath;
}

/** New format: tables nested under connections. */
const VALID_YAML = `
version: "1.0"

unclassified_policy: redact

connections:
  staging:
    host: 127.0.0.1
    port: 3306
    database: myapp_staging
    user: root
    password: secret
    tables:
      users:
        description: "User accounts"
        columns:
          id:    { pii: indirect, token: USER_ID, description: "PK" }
          email: { pii: direct,   token: EMAIL }
          name:  { pii: direct,   token: NAME }
          tier:  { pii: false,    description: "free | pro" }
          org_id: { pii: false,   links_to: organizations.id }

      organizations:
        description: "B2B accounts"
        columns:
          id:   { pii: false }
          name: { pii: false }

business_rules:
  - "All timestamps UTC"
`;

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// loadConfig
// ---------------------------------------------------------------------------

describe("loadConfig", () => {
  it("should parse a valid sqrl.yml", () => {
    const path = writeFixture("valid.yml", VALID_YAML);
    const config = loadConfig(path);

    expect(config.version).toBe("1.0");
    expect(config.unclassified_policy).toBe("redact");
    expect(config.business_rules).toEqual(["All timestamps UTC"]);
  });

  it("should parse connections correctly", () => {
    const path = writeFixture("valid.yml", VALID_YAML);
    const config = loadConfig(path);

    const staging = config.connections["staging"];
    expect(staging).toBeDefined();
    expect(staging?.host).toBe("127.0.0.1");
    expect(staging?.port).toBe(3306);
    expect(staging?.database).toBe("myapp_staging");
    expect(staging?.user).toBe("root");
    expect(staging?.password).toBe("secret");
  });

  it("should parse tables nested under connections", () => {
    const path = writeFixture("valid.yml", VALID_YAML);
    const config = loadConfig(path);

    const staging = config.connections["staging"];
    const users = staging?.tables["users"];
    expect(users).toBeDefined();
    expect(users?.description).toBe("User accounts");

    const emailCol = users?.columns["email"];
    expect(emailCol?.pii).toBe("direct");
    expect(emailCol?.token).toBe("EMAIL");

    const tierCol = users?.columns["tier"];
    expect(tierCol?.pii).toBe(false);
    expect(tierCol?.description).toBe("free | pro");
  });

  it("should resolve links_to references", () => {
    const path = writeFixture("valid.yml", VALID_YAML);
    const config = loadConfig(path);

    const orgIdCol = config.connections["staging"]?.tables["users"]?.columns["org_id"];
    expect(orgIdCol?.links_to).toBe("organizations.id");
  });

  it("should support multiple connections with separate tables", () => {
    const multiConn = `
version: "1.0"
connections:
  main:
    host: localhost
    port: 3306
    database: myapp
    user: root
    password: pass
    tables:
      users:
        columns:
          id: { pii: false }
  analytics:
    host: localhost
    port: 3306
    database: analytics_db
    user: root
    password: pass
    tables:
      events:
        columns:
          id: { pii: false }
          user_id: { pii: indirect, token: USER_ID }
`;
    const path = writeFixture("multi.yml", multiConn);
    const config = loadConfig(path);

    expect(Object.keys(config.connections)).toEqual(["main", "analytics"]);
    expect(config.connections["main"]?.tables["users"]).toBeDefined();
    expect(config.connections["analytics"]?.tables["events"]).toBeDefined();
    expect(config.connections["analytics"]?.tables["events"]?.columns["user_id"]?.pii).toBe(
      "indirect",
    );
  });

  // ---- Environment variable interpolation ----

  it("should interpolate environment variables", () => {
    process.env["TEST_SQRL_HOST"] = "db.example.com";
    process.env["TEST_SQRL_PASS"] = "s3cret";

    const yamlWithEnv = `
version: "1.0"
connections:
  prod:
    host: \${TEST_SQRL_HOST}
    port: 3306
    database: myapp
    user: admin
    password: \${TEST_SQRL_PASS}
`;
    const path = writeFixture("env.yml", yamlWithEnv);
    const config = loadConfig(path);

    expect(config.connections["prod"]?.host).toBe("db.example.com");
    expect(config.connections["prod"]?.password).toBe("s3cret");

    delete process.env["TEST_SQRL_HOST"];
    delete process.env["TEST_SQRL_PASS"];
  });

  it("should throw when an env var is not set", () => {
    delete process.env["DOES_NOT_EXIST"];

    const yamlWithMissingEnv = `
version: "1.0"
connections:
  prod:
    host: \${DOES_NOT_EXIST}
    port: 3306
    database: myapp
    user: admin
    password: pass
`;
    const path = writeFixture("missing-env.yml", yamlWithMissingEnv);

    expect(() => loadConfig(path)).toThrow(ConfigError);
    expect(() => loadConfig(path)).toThrow('Environment variable "DOES_NOT_EXIST" is not set');
  });

  // ---- Error handling ----

  it("should throw ConfigError for missing file", () => {
    expect(() => loadConfig("/nonexistent/path/sqrl.yml")).toThrow(ConfigError);
    expect(() => loadConfig("/nonexistent/path/sqrl.yml")).toThrow("Config file not found");
  });

  it("should throw ConfigError for invalid YAML", () => {
    const path = writeFixture("bad.yml", "{{{{not yaml at all");

    expect(() => loadConfig(path)).toThrow(ConfigError);
    expect(() => loadConfig(path)).toThrow("Invalid YAML");
  });

  it("should throw ConfigError for missing required fields", () => {
    const incomplete = `
version: "1.0"
`;
    const path = writeFixture("incomplete.yml", incomplete);

    expect(() => loadConfig(path)).toThrow(ConfigError);
    expect(() => loadConfig(path)).toThrow("Invalid config");
  });

  it("should throw ConfigError for invalid pii tier value", () => {
    const badPii = `
version: "1.0"
connections:
  staging:
    host: localhost
    port: 3306
    database: test
    user: root
    password: pass
    tables:
      users:
        columns:
          email: { pii: "not_a_real_tier" }
`;
    const path = writeFixture("bad-pii.yml", badPii);

    expect(() => loadConfig(path)).toThrow(ConfigError);
    expect(() => loadConfig(path)).toThrow("Invalid config");
  });

  // ---- Defaults ----

  it("should default unclassified_policy to 'redact'", () => {
    const noPolicy = `
version: "1.0"
connections:
  staging:
    host: localhost
    port: 3306
    database: test
    user: root
    password: pass
`;
    const path = writeFixture("no-policy.yml", noPolicy);
    const config = loadConfig(path);

    expect(config.unclassified_policy).toBe("redact");
  });

  it("should default business_rules to empty array", () => {
    const noRules = `
version: "1.0"
connections:
  staging:
    host: localhost
    port: 3306
    database: test
    user: root
    password: pass
`;
    const path = writeFixture("no-rules.yml", noRules);
    const config = loadConfig(path);

    expect(config.business_rules).toEqual([]);
  });

  it("should default port to 3306", () => {
    const noPort = `
version: "1.0"
connections:
  staging:
    host: localhost
    database: test
    user: root
    password: pass
`;
    const path = writeFixture("no-port.yml", noPort);
    const config = loadConfig(path);

    expect(config.connections["staging"]?.port).toBe(3306);
  });

  it("should default tables to empty object when omitted", () => {
    const noTables = `
version: "1.0"
connections:
  staging:
    host: localhost
    port: 3306
    database: test
    user: root
    password: pass
`;
    const path = writeFixture("no-tables.yml", noTables);
    const config = loadConfig(path);

    expect(config.connections["staging"]?.tables).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// writeConfig
// ---------------------------------------------------------------------------

describe("writeConfig", () => {
  it("should write a valid config to YAML", () => {
    const config: SqrlConfig = {
      version: "1.0",
      unclassified_policy: "redact",
      connections: {
        staging: {
          host: "localhost",
          port: 3306,
          database: "test_db",
          user: "root",
          password: "pass",
          tables: {
            users: {
              description: "User accounts",
              columns: {
                id: { pii: false },
                email: { pii: "direct", token: "EMAIL" },
              },
            },
          },
        },
      },
      business_rules: ["All timestamps UTC"],
    };

    const outPath = join(TMP_DIR, "output.yml");
    writeConfig(config, outPath);

    expect(existsSync(outPath)).toBe(true);

    // Round-trip: read it back and verify
    const reloaded = loadConfig(outPath);
    expect(reloaded.version).toBe("1.0");
    expect(reloaded.connections["staging"]?.database).toBe("test_db");
    expect(reloaded.connections["staging"]?.tables["users"]?.description).toBe("User accounts");
    expect(reloaded.connections["staging"]?.tables["users"]?.columns["email"]?.pii).toBe("direct");
    expect(reloaded.business_rules).toEqual(["All timestamps UTC"]);
  });

  it("should round-trip a full config without data loss", () => {
    const path = writeFixture("valid.yml", VALID_YAML);
    const original = loadConfig(path);

    const outPath = join(TMP_DIR, "roundtrip.yml");
    writeConfig(original, outPath);
    const reloaded = loadConfig(outPath);

    expect(reloaded).toEqual(original);
  });

  it("should reject invalid config objects", () => {
    const badConfig = { version: "1.0" } as unknown as SqrlConfig;
    const outPath = join(TMP_DIR, "bad-output.yml");

    expect(() => writeConfig(badConfig, outPath)).toThrow(ConfigError);
    expect(() => writeConfig(badConfig, outPath)).toThrow("Cannot write invalid config");
  });

  it("should handle multiple connections", () => {
    const config: SqrlConfig = {
      version: "1.0",
      unclassified_policy: "redact",
      connections: {
        main: {
          host: "db1.example.com",
          port: 3306,
          database: "myapp",
          user: "admin",
          password: "pass1",
          tables: {
            users: { columns: { id: { pii: false } } },
          },
        },
        analytics: {
          host: "db2.example.com",
          port: 3307,
          database: "analytics",
          user: "reader",
          password: "pass2",
          tables: {
            events: { columns: { id: { pii: false } } },
          },
        },
      },
      business_rules: [],
    };

    const outPath = join(TMP_DIR, "multi.yml");
    writeConfig(config, outPath);

    const reloaded = loadConfig(outPath);
    expect(Object.keys(reloaded.connections)).toEqual(["main", "analytics"]);
    expect(reloaded.connections["main"]?.host).toBe("db1.example.com");
    expect(reloaded.connections["analytics"]?.port).toBe(3307);
  });
});

// ---------------------------------------------------------------------------
// loadEnvFile
// ---------------------------------------------------------------------------

describe("loadEnvFile", () => {
  it("should load variables from .env file", () => {
    writeFileSync(join(TMP_DIR, ".env"), "TEST_ENV_A=hello\nTEST_ENV_B=world\n", "utf-8");

    delete process.env["TEST_ENV_A"];
    delete process.env["TEST_ENV_B"];

    const loaded = loadEnvFile(TMP_DIR);

    expect(loaded).toBe(2);
    expect(process.env["TEST_ENV_A"]).toBe("hello");
    expect(process.env["TEST_ENV_B"]).toBe("world");

    delete process.env["TEST_ENV_A"];
    delete process.env["TEST_ENV_B"];
  });

  it("should not overwrite existing env vars", () => {
    process.env["TEST_ENV_EXISTING"] = "original";
    writeFileSync(join(TMP_DIR, ".env"), "TEST_ENV_EXISTING=overwritten\n", "utf-8");

    loadEnvFile(TMP_DIR);

    expect(process.env["TEST_ENV_EXISTING"]).toBe("original");

    delete process.env["TEST_ENV_EXISTING"];
  });

  it("should skip comments and blank lines", () => {
    const envContent = `
# This is a comment
TEST_ENV_C=value

  # Another comment
TEST_ENV_D=other
`;
    writeFileSync(join(TMP_DIR, ".env"), envContent, "utf-8");

    delete process.env["TEST_ENV_C"];
    delete process.env["TEST_ENV_D"];

    const loaded = loadEnvFile(TMP_DIR);

    expect(loaded).toBe(2);
    expect(process.env["TEST_ENV_C"]).toBe("value");
    expect(process.env["TEST_ENV_D"]).toBe("other");

    delete process.env["TEST_ENV_C"];
    delete process.env["TEST_ENV_D"];
  });

  it("should strip surrounding quotes from values", () => {
    const envContent = `TEST_ENV_QUOTED_D="double quoted"
TEST_ENV_QUOTED_S='single quoted'
TEST_ENV_UNQUOTED=no quotes
`;
    writeFileSync(join(TMP_DIR, ".env"), envContent, "utf-8");

    delete process.env["TEST_ENV_QUOTED_D"];
    delete process.env["TEST_ENV_QUOTED_S"];
    delete process.env["TEST_ENV_UNQUOTED"];

    loadEnvFile(TMP_DIR);

    expect(process.env["TEST_ENV_QUOTED_D"]).toBe("double quoted");
    expect(process.env["TEST_ENV_QUOTED_S"]).toBe("single quoted");
    expect(process.env["TEST_ENV_UNQUOTED"]).toBe("no quotes");

    delete process.env["TEST_ENV_QUOTED_D"];
    delete process.env["TEST_ENV_QUOTED_S"];
    delete process.env["TEST_ENV_UNQUOTED"];
  });

  it("should return 0 when .env file does not exist", () => {
    const loaded = loadEnvFile("/nonexistent/path");
    expect(loaded).toBe(0);
  });

  it("should integrate with loadConfig", () => {
    // Write a .env file alongside the config
    writeFileSync(
      join(TMP_DIR, ".env"),
      "TEST_SQRL_INTEGRATED_HOST=db.from-env.com\nTEST_SQRL_INTEGRATED_PASS=env-secret\n",
      "utf-8",
    );

    delete process.env["TEST_SQRL_INTEGRATED_HOST"];
    delete process.env["TEST_SQRL_INTEGRATED_PASS"];

    const yamlContent = `
version: "1.0"
connections:
  prod:
    host: \${TEST_SQRL_INTEGRATED_HOST}
    port: 3306
    database: myapp
    user: admin
    password: \${TEST_SQRL_INTEGRATED_PASS}
`;
    const configPath = writeFixture("with-env.yml", yamlContent);
    const config = loadConfig(configPath);

    expect(config.connections["prod"]?.host).toBe("db.from-env.com");
    expect(config.connections["prod"]?.password).toBe("env-secret");

    delete process.env["TEST_SQRL_INTEGRATED_HOST"];
    delete process.env["TEST_SQRL_INTEGRATED_PASS"];
  });
});

// ---------------------------------------------------------------------------
// Type-level sanity check
// ---------------------------------------------------------------------------

describe("write permissions, column types, max_rows", () => {
  const EXTENDED_YAML = `
version: "1.0"
max_rows: 500
connections:
  staging:
    host: 127.0.0.1
    port: 3306
    database: myapp_staging
    user: root
    password: secret
    tables:
      users:
        columns:
          id:    { pii: false, type: "bigint" }
          email: { pii: direct, token: EMAIL, type: "varchar(255)" }
    writes:
      audit_log: [INSERT]
      users: [UPDATE, DELETE]
`;

  it("should parse per-connection write permissions", () => {
    const path = writeFixture("extended.yml", EXTENDED_YAML);
    const config = loadConfig(path);

    const writes = config.connections["staging"]?.writes;
    expect(writes).toEqual({
      audit_log: ["INSERT"],
      users: ["UPDATE", "DELETE"],
    });
  });

  it("should default writes to an empty record", () => {
    const path = writeFixture("valid.yml", VALID_YAML);
    const config = loadConfig(path);

    expect(config.connections["staging"]?.writes).toEqual({});
  });

  it("should reject invalid write operations", () => {
    const bad = EXTENDED_YAML.replace("[INSERT]", "[DROP]");
    const path = writeFixture("bad-writes.yml", bad);

    expect(() => loadConfig(path)).toThrow(ConfigError);
  });

  it("should parse optional column types", () => {
    const path = writeFixture("extended.yml", EXTENDED_YAML);
    const config = loadConfig(path);

    const users = config.connections["staging"]?.tables["users"];
    expect(users?.columns["id"]?.type).toBe("bigint");
    expect(users?.columns["email"]?.type).toBe("varchar(255)");
  });

  it("should parse max_rows and default it to 1000", () => {
    const extPath = writeFixture("extended.yml", EXTENDED_YAML);
    expect(loadConfig(extPath).max_rows).toBe(500);

    const defaultPath = writeFixture("valid.yml", VALID_YAML);
    expect(loadConfig(defaultPath).max_rows).toBe(1000);
  });
});

describe("SqrlConfig types", () => {
  it("should satisfy the expected shape", () => {
    const path = writeFixture("valid.yml", VALID_YAML);
    const config: SqrlConfig = loadConfig(path);

    const _version: string = config.version;
    const _policy: "redact" | "passthrough" = config.unclassified_policy;
    const _rules: string[] = config.business_rules;
    const _tables: Record<string, { description?: string; columns: Record<string, unknown> }> =
      config.connections["staging"]?.tables ?? {};

    expect(_version).toBeDefined();
    expect(_policy).toBeDefined();
    expect(_rules).toBeDefined();
    expect(_tables).toBeDefined();
  });
});
