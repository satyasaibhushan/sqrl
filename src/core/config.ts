/**
 * sqrl.yml parser and type definitions.
 *
 * Loads YAML config, validates with Zod, resolves environment variables.
 * Can also serialize config back to YAML (for init wizard / config modifier).
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname, join } from "path";
import yaml from "js-yaml";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const PiiTierSchema = z.union([z.literal("direct"), z.literal("indirect"), z.literal(false)]);

const WriteOpSchema = z.enum(["INSERT", "UPDATE", "DELETE"]);

const ColumnConfigSchema = z.object({
  pii: PiiTierSchema,
  token: z.string().optional(),
  type: z.string().optional(),
  description: z.string().optional(),
  links_to: z.string().optional(),
});

const TableConfigSchema = z.object({
  description: z.string().optional(),
  columns: z.record(z.string(), ColumnConfigSchema),
});

const SshConfigSchema = z.object({
  host: z.string(),
  port: z.number().int().positive().default(22),
  user: z.string(),
  password: z.string().optional(),
  privateKey: z.string().optional(),
});

const ConnectionConfigSchema = z.object({
  host: z.string(),
  port: z.number().int().positive().default(3306),
  database: z.string(),
  user: z.string(),
  password: z.string(),
  ssh: SshConfigSchema.optional(),
  tables: z.record(z.string(), TableConfigSchema).default({}),
  writes: z.record(z.string(), z.array(WriteOpSchema)).default({}),
});

const SqrlConfigSchema = z.object({
  version: z.string(),
  connections: z.record(z.string(), ConnectionConfigSchema),
  unclassified_policy: z.enum(["redact", "passthrough"]).default("redact"),
  business_rules: z.array(z.string()).default([]),
  max_rows: z.number().int().positive().default(1000),
});

// ---------------------------------------------------------------------------
// Inferred TypeScript types
// ---------------------------------------------------------------------------

export type PiiTier = z.infer<typeof PiiTierSchema>;
export type WriteOp = z.infer<typeof WriteOpSchema>;
export type ColumnConfig = z.infer<typeof ColumnConfigSchema>;
export type TableConfig = z.infer<typeof TableConfigSchema>;
export type SshConfig = z.infer<typeof SshConfigSchema>;
export type ConnectionConfig = z.infer<typeof ConnectionConfigSchema>;
export type SqrlConfig = z.infer<typeof SqrlConfigSchema>;

// ---------------------------------------------------------------------------
// Environment variable interpolation
// ---------------------------------------------------------------------------

const ENV_VAR_REGEX = /\$\{([A-Za-z_][A-Za-z0-9_]*)}/g;

/**
 * Replace `${VAR_NAME}` placeholders with values from `process.env`.
 * Throws if a referenced variable is not set.
 */
function interpolateEnvVars(raw: string): string {
  return raw.replace(ENV_VAR_REGEX, (_match, varName: string) => {
    const value = process.env[varName];
    if (value === undefined) {
      throw new ConfigError(`Environment variable "${varName}" is not set`);
    }
    return value;
  });
}

// ---------------------------------------------------------------------------
// .env file loader
// ---------------------------------------------------------------------------

const ENV_LINE_REGEX = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

/**
 * Load a `.env` file into `process.env`.
 *
 * - Skips blank lines and comments (`#`).
 * - Strips surrounding quotes from values (`"val"` or `'val'` → `val`).
 * - Does NOT overwrite variables already set in `process.env`.
 *
 * @param dirPath — directory containing the `.env` file.
 * @returns The number of variables loaded.
 */
export function loadEnvFile(dirPath: string): number {
  const envPath = join(resolve(dirPath), ".env");

  if (!existsSync(envPath)) return 0;

  let content: string;
  try {
    content = readFileSync(envPath, "utf-8");
  } catch {
    return 0;
  }

  let loaded = 0;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const match = ENV_LINE_REGEX.exec(trimmed);
    if (!match) continue;

    const key = match[1] ?? "";
    let value = match[2] ?? "";

    // Strip surrounding quotes
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    // Don't overwrite existing env vars
    if (process.env[key] === undefined) {
      process.env[key] = value;
      loaded++;
    }
  }

  return loaded;
}

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// ---------------------------------------------------------------------------
// Public API — load
// ---------------------------------------------------------------------------

/**
 * Load and validate a `sqrl.yml` config file.
 *
 * If a `.env` file exists in the same directory as the config, its variables
 * are loaded into `process.env` first (without overwriting existing vars).
 *
 * @param path — absolute or relative path to the YAML file.
 *               Defaults to `sqrl.yml` in the current working directory.
 * @returns A fully validated `SqrlConfig` with env vars resolved.
 */
export function loadConfig(path?: string, options?: { interpolate?: boolean }): SqrlConfig {
  const resolved = resolve(path ?? "sqrl.yml");
  const interpolate = options?.interpolate ?? true;

  // 0. Load .env from the config file's directory
  loadEnvFile(dirname(resolved));

  // 1. Read file
  let rawYaml: string;
  try {
    rawYaml = readFileSync(resolved, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ConfigError(`Config file not found: ${resolved}`);
    }
    throw new ConfigError(`Failed to read config file: ${resolved} — ${String(err)}`);
  }

  // 2. Interpolate env vars (skipped when editing the config in place, so
  //    `${VAR}` placeholders survive a load -> modify -> write round trip)
  let interpolated: string;
  try {
    interpolated = interpolate ? interpolateEnvVars(rawYaml) : rawYaml;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`Failed to interpolate environment variables: ${String(err)}`);
  }

  // 3. Parse YAML
  let parsed: unknown;
  try {
    parsed = yaml.load(interpolated);
  } catch (err) {
    throw new ConfigError(`Invalid YAML in config file: ${String(err)}`);
  }

  // 4. Validate with Zod
  const result = SqrlConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Invalid config:\n${issues}`);
  }

  return result.data;
}

// ---------------------------------------------------------------------------
// Public API — write
// ---------------------------------------------------------------------------

/**
 * Serialize a `SqrlConfig` to YAML and write it to disk.
 *
 * Used by the init wizard and config modifier to create/update `sqrl.yml`.
 *
 * @param config — a valid `SqrlConfig` object.
 * @param path — absolute or relative path for the output file.
 */
export function writeConfig(config: SqrlConfig, path: string): void {
  const resolved = resolve(path);

  // Validate before writing
  const result = SqrlConfigSchema.safeParse(config);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new ConfigError(`Cannot write invalid config:\n${issues}`);
  }

  const yamlStr = yaml.dump(result.data, {
    indent: 2,
    lineWidth: 120,
    noRefs: true,
    sortKeys: false,
    quotingType: '"',
  });

  writeFileSync(resolved, yamlStr, "utf-8");
}
