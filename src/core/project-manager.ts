/**
 * Project manager — create/list/resolve project directories.
 *
 * Each project lives in `~/.sqrl/projects/<name>/` with its own `sqrl.yml`
 * and `.env`. Projects never share state. The base directory can be
 * overridden with the SQRL_HOME environment variable (used in tests).
 */

import { homedir } from "os";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "fs";
import { join } from "path";
import { loadConfig } from "./config.js";
import type { SqrlConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class ProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectError";
  }
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export interface ProjectPaths {
  name: string;
  dir: string;
  configPath: string;
  envPath: string;
}

/** Base SQRL data directory (`~/.sqrl`, or `$SQRL_HOME` when set). */
export function sqrlHome(): string {
  return process.env["SQRL_HOME"] ?? join(homedir(), ".sqrl");
}

/** Directory containing all projects. */
export function projectsDir(): string {
  return join(sqrlHome(), "projects");
}

function pathsFor(name: string): ProjectPaths {
  const dir = join(projectsDir(), name);
  return {
    name,
    dir,
    configPath: join(dir, "sqrl.yml"),
    envPath: join(dir, ".env"),
  };
}

const PROJECT_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Check whether a project directory exists. */
export function projectExists(name: string): boolean {
  const dir = join(projectsDir(), name);
  return existsSync(dir) && statSync(dir).isDirectory();
}

/**
 * Create a new project folder. Throws if the name is invalid or taken.
 */
export function createProject(name: string): ProjectPaths {
  if (!PROJECT_NAME_REGEX.test(name)) {
    throw new ProjectError(
      `Invalid project name "${name}" — use letters, numbers, hyphens, and underscores`,
    );
  }
  if (projectExists(name)) {
    throw new ProjectError(`Project "${name}" already exists`);
  }

  const paths = pathsFor(name);
  mkdirSync(paths.dir, { recursive: true });
  return paths;
}

/** List all project names in `~/.sqrl/projects/`, sorted alphabetically. */
export function listProjects(): string[] {
  const dir = projectsDir();
  if (!existsSync(dir)) return [];

  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Return the paths for an existing project. Throws if it doesn't exist.
 */
export function resolveProject(name: string): ProjectPaths {
  if (!projectExists(name)) {
    const available = listProjects();
    const hint =
      available.length > 0
        ? `Available projects: ${available.join(", ")}`
        : "No projects yet — run `sqrl init` to create one";
    throw new ProjectError(`Project "${name}" not found. ${hint}`);
  }
  return pathsFor(name);
}

/**
 * Load a project's config. The project's `.env` is loaded into `process.env`
 * first (handled by loadConfig, which reads `.env` beside the config file).
 */
export function loadProject(name: string): SqrlConfig {
  const paths = resolveProject(name);
  return loadConfig(paths.configPath);
}

/**
 * Delete a project folder and everything in it.
 * Used by the init wizard to clean up after Ctrl+C.
 */
export function removeProject(name: string): void {
  if (!projectExists(name)) return;
  rmSync(pathsFor(name).dir, { recursive: true, force: true });
}
