/**
 * Config modifier — `sqrl config --project <name>`.
 *
 * Edits an existing project's sqrl.yml: add connections, reclassify columns,
 * pull in newly discovered tables, remove stale entries.
 *
 * The config is loaded WITHOUT env interpolation so `${VAR}` placeholders
 * survive the round trip; a separately loaded resolved copy is used for
 * live DB access.
 */

import { appendFileSync } from "fs";
import { checkbox, confirm, select } from "@inquirer/prompts";
import { loadConfig, writeConfig } from "../core/config.js";
import type { ColumnConfig, SqrlConfig, TableConfig } from "../core/config.js";
import { ConnectionManager } from "../core/connection.js";
import { SchemaIntrospector } from "../core/schema-introspector.js";
import { resolveProject } from "../core/project-manager.js";
import {
  classifyColumn,
  classifyTable,
  connectForIntrospection,
  credsToConnectionConfig,
  credsToEnvLines,
  envPrefix,
  isPromptExit,
  listDatabases,
  listTablesIn,
  promptCredentials,
  selectDatabases,
  selectTables,
} from "./prompts.js";

export async function runConfigModifier(projectName: string): Promise<void> {
  const paths = resolveProject(projectName);

  // Raw copy (placeholders intact) is what we edit and write back.
  const raw = loadConfig(paths.configPath, { interpolate: false });
  // Resolved copy is only used to open live DB connections.
  const resolved = loadConfig(paths.configPath);

  let dirty = false;

  try {
    for (;;) {
      const action = await select({
        message: "What do you want to change?",
        choices: [
          { name: "Add a new connection", value: "add-connection" },
          { name: "Reclassify columns in an existing table", value: "reclassify" },
          { name: "Add newly discovered tables", value: "add-tables" },
          { name: "Remove connections or tables", value: "remove" },
          { name: dirty ? "Save and exit" : "Exit", value: "exit" },
        ],
      });

      if (action === "exit") break;
      if (action === "add-connection") dirty = (await addConnection(raw, paths.envPath)) || dirty;
      if (action === "reclassify") dirty = (await reclassifyColumns(raw)) || dirty;
      if (action === "add-tables") dirty = (await addNewTables(raw, resolved)) || dirty;
      if (action === "remove") dirty = (await removeEntries(raw)) || dirty;
    }
  } catch (err) {
    if (isPromptExit(err)) {
      console.log("\nCancelled — no changes written.");
      return;
    }
    throw err;
  }

  if (dirty) {
    writeConfig(raw, paths.configPath);
    console.log(`✓ Updated ${paths.configPath}`);
  } else {
    console.log("No changes made.");
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function addConnection(raw: SqrlConfig, envPath: string): Promise<boolean> {
  const creds = await promptCredentials();

  let manager;
  try {
    manager = await connectForIntrospection(creds);
  } catch (err) {
    console.error(`✗ Connection failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }

  try {
    const existing = new Set(Object.keys(raw.connections));
    const databases = (await selectDatabases(await listDatabases(manager))).filter((db) => {
      if (existing.has(db)) {
        console.log(`  Skipping "${db}" — a connection with that name already exists`);
        return false;
      }
      return true;
    });
    if (databases.length === 0) return false;

    let added = false;
    for (const database of databases) {
      const prefix = envPrefix(database);
      const tableNames = await selectTables(database, await listTablesIn(manager, database));

      const tables: Record<string, TableConfig> = {};
      for (const table of tableNames) {
        tables[table] = await classifyTable(manager, database, table);
      }

      raw.connections[database] = credsToConnectionConfig(prefix, creds, database, tables);
      appendFileSync(envPath, credsToEnvLines(prefix, creds).join("\n") + "\n");
      added = true;
    }
    return added;
  } finally {
    await manager.closeAll();
  }
}

async function reclassifyColumns(raw: SqrlConfig): Promise<boolean> {
  const connection = await pickConnection(raw);
  if (!connection) return false;
  const connConfig = raw.connections[connection];
  if (!connConfig) return false;

  const tableNames = Object.keys(connConfig.tables);
  if (tableNames.length === 0) {
    console.log("This connection has no classified tables yet.");
    return false;
  }

  const table = await select({
    message: "Table:",
    choices: tableNames.map((t) => ({ name: t, value: t })),
  });
  const tableConfig = connConfig.tables[table];
  if (!tableConfig) return false;

  const columns = await checkbox({
    message: "Columns to reclassify:",
    choices: Object.entries(tableConfig.columns).map(([name, col]) => ({
      name: `${name} (pii: ${String(col.pii)}${col.token ? `, token: ${col.token}` : ""})`,
      value: name,
    })),
  });

  for (const columnName of columns) {
    const current = tableConfig.columns[columnName];
    tableConfig.columns[columnName] = await classifyColumn(
      { name: columnName, type: current?.type ?? "unknown" },
      current,
    );
  }

  return columns.length > 0;
}

async function addNewTables(raw: SqrlConfig, resolved: SqrlConfig): Promise<boolean> {
  const connection = await pickConnection(raw);
  if (!connection) return false;
  const rawConn = raw.connections[connection];
  const resolvedConn = resolved.connections[connection];
  if (!rawConn || !resolvedConn) return false;

  // Connect with resolved credentials to see what's live
  const manager = new ConnectionManager();
  try {
    await manager.addConnection(connection, resolvedConn);

    const introspector = new SchemaIntrospector(manager, connection, resolvedConn.database);
    const live = await introspector.introspect();

    const known = new Set(Object.keys(rawConn.tables));
    const discovered = [...live.keys()].filter((t) => !known.has(t));
    if (discovered.length === 0) {
      console.log("No unclassified tables — config already covers every table in the DB.");
      return false;
    }

    const selected = await checkbox({
      message: `Unclassified tables in ${resolvedConn.database}:`,
      choices: discovered.map((t) => ({ name: t, value: t })),
    });

    for (const table of selected) {
      const columns = live.get(table) ?? [];
      const columnConfigs: Record<string, ColumnConfig> = {};
      console.log(`\nClassifying ${table}:`);
      for (const column of columns) {
        columnConfigs[column.name] = await classifyColumn({
          name: column.name,
          type: column.type,
        });
      }
      rawConn.tables[table] = { columns: columnConfigs };
    }

    return selected.length > 0;
  } finally {
    await manager.closeAll();
  }
}

async function removeEntries(raw: SqrlConfig): Promise<boolean> {
  const mode = await select({
    message: "Remove what?",
    choices: [
      { name: "Tables from a connection", value: "tables" },
      { name: "A whole connection", value: "connection" },
    ],
  });

  if (mode === "connection") {
    const connection = await pickConnection(raw);
    if (!connection) return false;
    const sure = await confirm({
      message: `Remove connection "${connection}" and all its table classifications?`,
      default: false,
    });
    if (!sure) return false;
    raw.connections = Object.fromEntries(
      Object.entries(raw.connections).filter(([name]) => name !== connection),
    );
    return true;
  }

  const connection = await pickConnection(raw);
  if (!connection) return false;
  const connConfig = raw.connections[connection];
  if (!connConfig) return false;

  const tables = await checkbox({
    message: "Tables to remove from config:",
    choices: Object.keys(connConfig.tables).map((t) => ({ name: t, value: t })),
  });
  const removed = new Set(tables);
  connConfig.tables = Object.fromEntries(
    Object.entries(connConfig.tables).filter(([name]) => !removed.has(name)),
  );
  return tables.length > 0;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function pickConnection(raw: SqrlConfig): Promise<string | undefined> {
  const names = Object.keys(raw.connections);
  if (names.length === 0) {
    console.log("No connections in this project yet.");
    return undefined;
  }
  if (names.length === 1) return names[0];

  return select({
    message: "Connection:",
    choices: names.map((n) => ({ name: n, value: n })),
  });
}
