#!/usr/bin/env node

/**
 * SQRL CLI entry point.
 *
 * Commands:
 *   sqrl init                      — Interactive wizard: create a project
 *   sqrl serve --project <name>    — Start MCP server (stdio transport for Claude Code)
 *   sqrl config --project <name>   — Modify an existing project
 *   sqrl check --project <name>    — Diff live DB schema vs sqrl.yml
 *   sqrl projects                  — List all projects
 */

import { Command } from "commander";
import { ConnectionManager } from "../core/connection.js";
import { loadProject, listProjects } from "../core/project-manager.js";
import { SchemaIntrospector } from "../core/schema-introspector.js";
import { SchemaChecker, formatSchemaReport } from "../core/schema-checker.js";
import { startMcpServer } from "../mcp/server.js";
import { runInitWizard } from "./init-wizard.js";
import { runConfigModifier } from "./config-modifier.js";

const program = new Command();

program
  .name("sqrl")
  .description("An agentic MySQL tool with PII-safe tokenization for Claude Code")
  .version("0.1.0");

program
  .command("init")
  .description("Create a new project: connect to MySQL, pick tables, classify columns")
  .action(() => run(runInitWizard));

program
  .command("serve")
  .description("Start the MCP server for a project (stdio transport)")
  .requiredOption("--project <name>", "project name")
  .action((options: { project: string }) => run(() => startMcpServer(options.project)));

program
  .command("config")
  .description("Modify an existing project (connections, tables, classifications)")
  .requiredOption("--project <name>", "project name")
  .action((options: { project: string }) => run(() => runConfigModifier(options.project)));

program
  .command("check")
  .description("Diff the live DB schema against sqrl.yml and report drift")
  .requiredOption("--project <name>", "project name")
  .action((options: { project: string }) => run(() => runSchemaCheck(options.project)));

program
  .command("projects")
  .description("List all projects")
  .action(() =>
    run(() => {
      const projects = listProjects();
      if (projects.length === 0) {
        console.log("No projects yet — run `sqrl init` to create one.");
        return;
      }
      for (const name of projects) console.log(name);
    }),
  );

program.parse();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function run(fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

async function runSchemaCheck(projectName: string): Promise<void> {
  const config = loadProject(projectName);
  const manager = new ConnectionManager();

  try {
    await manager.addConnections(config.connections);

    let exitCode = 0;
    for (const [name, connection] of Object.entries(config.connections)) {
      const introspector = new SchemaIntrospector(manager, name, connection.database);
      const checker = new SchemaChecker(introspector, connection.tables);
      const result = await checker.check();

      console.log(`\n=== ${name} (${connection.database}) ===`);
      console.log(formatSchemaReport(result, process.stdout.isTTY === true));

      if (result.unclassified.length > 0) exitCode = 1;
    }
    process.exitCode = exitCode;
  } finally {
    await manager.closeAll();
  }
}
