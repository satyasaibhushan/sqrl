import { describe, it, expect } from "vitest";
import { PiiGate } from "./pii-gate.js";
import { QueryExecutor } from "./query-executor.js";
import { SchemaIntrospector } from "./schema-introspector.js";
import { SchemaChecker } from "./schema-checker.js";

describe("project setup", () => {
  it("should have vitest configured and running", () => {
    expect(true).toBe(true);
  });

  it("should export core classes", () => {
    expect(PiiGate).toBeDefined();
    expect(QueryExecutor).toBeDefined();
    expect(SchemaIntrospector).toBeDefined();
    expect(SchemaChecker).toBeDefined();
  });

  it("should instantiate PiiGate with empty vault", () => {
    const gate = new PiiGate();
    expect(gate.size).toBe(0);
  });

  it("should instantiate QueryExecutor with configurable max rows", () => {
    const executor = new QueryExecutor(500);
    expect(executor.getMaxRows()).toBe(500);
  });

  it("should instantiate SchemaIntrospector with database name", () => {
    const introspector = new SchemaIntrospector("test_db");
    expect(introspector.getDatabase()).toBe("test_db");
  });
});
