/**
 * Shared interactive prompt helpers for the init wizard and config modifier.
 *
 * All DB access goes through a temporary ConnectionManager pointed at
 * information_schema, so the wizard can browse databases/tables/columns
 * before any sqrl.yml exists.
 */

import { checkbox, confirm, input, password as passwordPrompt, select } from "@inquirer/prompts";
import { ConnectionManager } from "../core/connection.js";
import type { ColumnConfig, ConnectionConfig, SshConfig, TableConfig } from "../core/config.js";

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface WizardCredentials {
  host: string;
  port: number;
  user: string;
  password: string;
  ssh?: SshConfig;
}

export async function promptCredentials(): Promise<WizardCredentials> {
  const host = await input({ message: "MySQL host:", default: "127.0.0.1" });
  const portStr = await input({
    message: "MySQL port:",
    default: "3306",
    validate: (v) => (/^\d+$/.test(v) ? true : "Port must be a number"),
  });
  const user = await input({ message: "MySQL user:", default: "root" });
  const password = await passwordPrompt({ message: "MySQL password:", mask: "*" });

  const useSsh = await confirm({ message: "Connect through an SSH tunnel?", default: false });

  let ssh: SshConfig | undefined;
  if (useSsh) {
    const sshHost = await input({ message: "SSH host:" });
    const sshPortStr = await input({
      message: "SSH port:",
      default: "22",
      validate: (v) => (/^\d+$/.test(v) ? true : "Port must be a number"),
    });
    const sshUser = await input({ message: "SSH user:" });
    const authMethod = await select({
      message: "SSH authentication:",
      choices: [
        { name: "Private key file", value: "key" },
        { name: "Password", value: "password" },
      ],
    });

    ssh = {
      host: sshHost,
      port: Number(sshPortStr),
      user: sshUser,
      ...(authMethod === "key"
        ? { privateKey: await input({ message: "Path to private key:", default: "~/.ssh/id_rsa" }) }
        : { password: await passwordPrompt({ message: "SSH password:", mask: "*" }) }),
    };
  }

  return { host, port: Number(portStr), user, password, ...(ssh ? { ssh } : {}) };
}

// ---------------------------------------------------------------------------
// Introspection connection
// ---------------------------------------------------------------------------

const WIZARD_CONNECTION = "__wizard__";

/**
 * Open a connection to information_schema with the given credentials and
 * verify it works. Caller must `closeAll()` the returned manager.
 */
export async function connectForIntrospection(
  creds: WizardCredentials,
): Promise<ConnectionManager> {
  const manager = new ConnectionManager();
  const config: ConnectionConfig = {
    host: creds.host,
    port: creds.port,
    database: "information_schema",
    user: creds.user,
    password: creds.password,
    tables: {},
    writes: {},
    ...(creds.ssh ? { ssh: creds.ssh } : {}),
  };

  try {
    await manager.addConnection(WIZARD_CONNECTION, config);
    await manager.ping(WIZARD_CONNECTION);
  } catch (err) {
    await manager.closeAll();
    throw err;
  }

  return manager;
}

const SYSTEM_SCHEMAS = new Set(["information_schema", "performance_schema", "mysql", "sys"]);

export async function listDatabases(manager: ConnectionManager): Promise<string[]> {
  const rows = await manager.query(WIZARD_CONNECTION, "SHOW DATABASES");
  return rows
    .map((row) => String(Object.values(row)[0]))
    .filter((db) => !SYSTEM_SCHEMAS.has(db));
}

export async function listTablesIn(manager: ConnectionManager, database: string): Promise<string[]> {
  const rows = await manager.query(WIZARD_CONNECTION, `SHOW TABLES FROM \`${database}\``);
  return rows.map((row) => String(Object.values(row)[0]));
}

export interface LiveColumnInfo {
  name: string;
  type: string;
}

export async function listColumnsIn(
  manager: ConnectionManager,
  database: string,
  table: string,
): Promise<LiveColumnInfo[]> {
  const rows = await manager.query(
    WIZARD_CONNECTION,
    `SHOW COLUMNS FROM \`${database}\`.\`${table}\``,
  );
  return rows.map((row) => ({
    name: String(row["Field"]),
    type: String(row["Type"]),
  }));
}

// ---------------------------------------------------------------------------
// Selection prompts
// ---------------------------------------------------------------------------

export async function selectDatabases(databases: string[]): Promise<string[]> {
  if (databases.length === 0) {
    throw new Error("No non-system databases found on this server");
  }
  return checkbox({
    message: "Select databases to include (each becomes a connection):",
    choices: databases.map((db) => ({ name: db, value: db })),
    validate: (selected) => (selected.length > 0 ? true : "Select at least one database"),
  });
}

export async function selectTables(database: string, tables: string[]): Promise<string[]> {
  if (tables.length === 0) return [];
  return checkbox({
    message: `[${database}] Select tables to classify:`,
    choices: tables.map((t) => ({ name: t, value: t })),
  });
}

// ---------------------------------------------------------------------------
// Column classification
// ---------------------------------------------------------------------------

export async function classifyColumn(
  column: LiveColumnInfo,
  existing?: ColumnConfig,
): Promise<ColumnConfig> {
  const tier = await select({
    message: `  ${column.name} (${column.type}) — PII tier:`,
    choices: [
      { name: "not PII (sent to LLM as-is)", value: "false" as const },
      { name: "direct (identifies a person — tokenized)", value: "direct" as const },
      { name: "indirect (joins to PII, e.g. user_id — tokenized)", value: "indirect" as const },
    ],
    default: existing ? (existing.pii === false ? "false" : existing.pii) : "false",
  });

  const config: ColumnConfig = {
    pii: tier === "false" ? false : tier,
    type: column.type,
  };

  if (config.pii !== false) {
    config.token = await input({
      message: `  Token prefix for ${column.name}:`,
      default: existing?.token ?? column.name.toUpperCase(),
      validate: (v) => (/^[A-Z][A-Z0-9_]*$/.test(v) ? true : "Use UPPER_SNAKE_CASE"),
    });
  }

  const description = await input({
    message: `  Description for ${column.name} (optional):`,
    default: existing?.description ?? "",
  });
  if (description.trim() !== "") config.description = description.trim();

  const linksTo = await input({
    message: `  links_to for ${column.name} (optional, e.g. users.id):`,
    default: existing?.links_to ?? "",
  });
  if (linksTo.trim() !== "") config.links_to = linksTo.trim();

  return config;
}

export async function classifyTable(
  manager: ConnectionManager,
  database: string,
  table: string,
): Promise<TableConfig> {
  console.log(`\nClassifying ${database}.${table}:`);

  const description = await input({
    message: `Table description for ${table} (optional):`,
    default: "",
  });

  const columns = await listColumnsIn(manager, database, table);
  const columnConfigs: Record<string, ColumnConfig> = {};
  for (const column of columns) {
    columnConfigs[column.name] = await classifyColumn(column);
  }

  return {
    ...(description.trim() !== "" ? { description: description.trim() } : {}),
    columns: columnConfigs,
  };
}

// ---------------------------------------------------------------------------
// Env var plumbing
// ---------------------------------------------------------------------------

/** Sanitize a name into an env-var-safe UPPER_SNAKE prefix. */
export function envPrefix(name: string): string {
  const cleaned = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned === "" || /^\d/.test(cleaned) ? `DB_${cleaned}` : cleaned;
}

/** Build .env lines for a credential set under a prefix. */
export function credsToEnvLines(prefix: string, creds: WizardCredentials): string[] {
  const lines = [
    `${prefix}_HOST=${creds.host}`,
    `${prefix}_USER=${creds.user}`,
    `${prefix}_PASSWORD=${creds.password}`,
  ];
  if (creds.ssh) {
    lines.push(`${prefix}_SSH_HOST=${creds.ssh.host}`, `${prefix}_SSH_USER=${creds.ssh.user}`);
    if (creds.ssh.password) lines.push(`${prefix}_SSH_PASSWORD=${creds.ssh.password}`);
    if (creds.ssh.privateKey) lines.push(`${prefix}_SSH_KEY=${creds.ssh.privateKey}`);
  }
  return lines;
}

/**
 * Build a ConnectionConfig that references `${PREFIX_*}` env vars instead of
 * raw secrets, suitable for writing to sqrl.yml.
 */
export function credsToConnectionConfig(
  prefix: string,
  creds: WizardCredentials,
  database: string,
  tables: Record<string, TableConfig>,
): ConnectionConfig {
  return {
    host: `\${${prefix}_HOST}`,
    port: creds.port,
    database,
    user: `\${${prefix}_USER}`,
    password: `\${${prefix}_PASSWORD}`,
    tables,
    writes: {},
    ...(creds.ssh
      ? {
          ssh: {
            host: `\${${prefix}_SSH_HOST}`,
            port: creds.ssh.port,
            user: `\${${prefix}_SSH_USER}`,
            ...(creds.ssh.password ? { password: `\${${prefix}_SSH_PASSWORD}` } : {}),
            ...(creds.ssh.privateKey ? { privateKey: `\${${prefix}_SSH_KEY}` } : {}),
          },
        }
      : {}),
  };
}

/** True when the user aborted an inquirer prompt with Ctrl+C. */
export function isPromptExit(err: unknown): boolean {
  return err instanceof Error && err.name === "ExitPromptError";
}
