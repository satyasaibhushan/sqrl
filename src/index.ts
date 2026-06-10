/**
 * SQRL — An agentic database tool for MySQL.
 *
 * Shared core engine: config parsing, MySQL connections,
 * PII-safe tokenization, query execution, and schema introspection.
 */

// Core
export { loadConfig, writeConfig, loadEnvFile, ConfigError } from "./core/config.js";
export type {
  SqrlConfig,
  ConnectionConfig,
  TableConfig,
  ColumnConfig,
  PiiTier,
  WriteOp,
  SshConfig,
} from "./core/config.js";
export { ConnectionManager, ConnectionError } from "./core/connection.js";
export { PiiGate, buildColumnMap, REDACTED } from "./core/pii-gate.js";
export type { ColumnMap } from "./core/pii-gate.js";
export { QueryExecutor, QueryError, validateSQL } from "./core/query-executor.js";
export type { QueryResult } from "./core/query-executor.js";
export { WriteGate, WriteError, parseWrite } from "./core/write-gate.js";
export type { WritePlan, WritePermissions } from "./core/write-gate.js";
export { SchemaIntrospector } from "./core/schema-introspector.js";
export type { LiveSchema, LiveColumn, MergedSchema, ForeignKey } from "./core/schema-introspector.js";
export { SchemaChecker, formatSchemaReport } from "./core/schema-checker.js";
export type { SchemaDiffResult } from "./core/schema-checker.js";
export {
  createProject,
  listProjects,
  loadProject,
  projectExists,
  removeProject,
  resolveProject,
  sqrlHome,
  projectsDir,
  ProjectError,
} from "./core/project-manager.js";
export type { ProjectPaths } from "./core/project-manager.js";

// MCP
export { createMcpServer, startMcpServer } from "./mcp/server.js";
