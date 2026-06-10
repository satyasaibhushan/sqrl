/**
 * Interactive init wizard — `sqrl init`.
 *
 * Creates a project folder, walks the user through connecting to MySQL,
 * selecting databases and tables, classifying columns, and writes
 * sqrl.yml (with ${VAR} placeholders) plus .env (with the real secrets).
 */

import { writeFileSync } from "fs";
import { confirm, input } from "@inquirer/prompts";
import { writeConfig } from "../core/config.js";
import type { SqrlConfig, TableConfig } from "../core/config.js";
import type { ConnectionManager } from "../core/connection.js";
import { createProject, projectExists, removeProject } from "../core/project-manager.js";
import {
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
import type { WizardCredentials } from "./prompts.js";

export async function runInitWizard(): Promise<void> {
  // Step 1: project name
  let projectName: string;
  try {
    projectName = await input({
      message: "Project name:",
      validate: (name) => {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
          return "Use letters, numbers, hyphens, and underscores";
        }
        if (projectExists(name)) return `Project "${name}" already exists`;
        return true;
      },
    });
  } catch (err) {
    if (isPromptExit(err)) return;
    throw err;
  }

  const paths = createProject(projectName);
  let manager: ConnectionManager | undefined;

  try {
    // Steps 2-3: credentials + connect, with retry on failure
    let creds: WizardCredentials;
    for (;;) {
      creds = await promptCredentials();
      try {
        manager = await connectForIntrospection(creds);
        console.log("✓ Connected");
        break;
      } catch (err) {
        console.error(`✗ Connection failed: ${err instanceof Error ? err.message : String(err)}`);
        const retry = await confirm({ message: "Try again?", default: true });
        if (!retry) throw new Error("Aborted: could not connect to MySQL", { cause: err });
      }
    }

    // Step 4: select databases — each becomes a connection entry
    const databases = await selectDatabases(await listDatabases(manager));

    // Steps 5: per database, select tables and classify columns
    const prefix = envPrefix(projectName);
    const config: SqrlConfig = {
      version: "1.0",
      unclassified_policy: "redact",
      business_rules: [],
      max_rows: 1000,
      connections: {},
    };

    for (const database of databases) {
      const tableNames = await selectTables(database, await listTablesIn(manager, database));

      const tables: Record<string, TableConfig> = {};
      for (const table of tableNames) {
        tables[table] = await classifyTable(manager, database, table);
      }

      config.connections[database] = credsToConnectionConfig(prefix, creds, database, tables);
    }

    // Step 6: write sqrl.yml + .env
    writeConfig(config, paths.configPath);
    writeFileSync(paths.envPath, credsToEnvLines(prefix, creds).join("\n") + "\n", {
      mode: 0o600,
    });

    console.log(`\n✓ Project "${projectName}" created at ${paths.dir}`);
    console.log(`  Start the MCP server with: sqrl serve --project ${projectName}`);
  } catch (err) {
    // Clean up the partial project on Ctrl+C or hard failure
    removeProject(projectName);
    if (isPromptExit(err)) {
      console.log("\nCancelled — partial project removed.");
      return;
    }
    throw err;
  } finally {
    await manager?.closeAll();
  }
}
