import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import {
  createProject,
  listProjects,
  loadProject,
  projectExists,
  projectsDir,
  removeProject,
  resolveProject,
  sqrlHome,
  ProjectError,
} from "./project-manager.js";

// ---------------------------------------------------------------------------
// Setup — point SQRL_HOME at a temp dir
// ---------------------------------------------------------------------------

const TMP_HOME = join(import.meta.dirname, "__test_sqrl_home__");

beforeEach(() => {
  process.env["SQRL_HOME"] = TMP_HOME;
  mkdirSync(TMP_HOME, { recursive: true });
});

afterEach(() => {
  delete process.env["SQRL_HOME"];
  rmSync(TMP_HOME, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("sqrlHome / projectsDir", () => {
  it("should respect SQRL_HOME", () => {
    expect(sqrlHome()).toBe(TMP_HOME);
    expect(projectsDir()).toBe(join(TMP_HOME, "projects"));
  });
});

describe("createProject", () => {
  it("should create the project directory and return paths", () => {
    const paths = createProject("my-app");

    expect(existsSync(paths.dir)).toBe(true);
    expect(paths.name).toBe("my-app");
    expect(paths.configPath).toBe(join(TMP_HOME, "projects", "my-app", "sqrl.yml"));
    expect(paths.envPath).toBe(join(TMP_HOME, "projects", "my-app", ".env"));
  });

  it("should reject duplicate names", () => {
    createProject("dup");
    expect(() => createProject("dup")).toThrow(ProjectError);
    expect(() => createProject("dup")).toThrow("already exists");
  });

  it("should reject invalid names", () => {
    expect(() => createProject("has space")).toThrow(ProjectError);
    expect(() => createProject("../escape")).toThrow(ProjectError);
    expect(() => createProject("")).toThrow(ProjectError);
  });
});

describe("listProjects / projectExists", () => {
  it("should list created projects sorted", () => {
    createProject("beta");
    createProject("alpha");

    expect(listProjects()).toEqual(["alpha", "beta"]);
    expect(projectExists("alpha")).toBe(true);
    expect(projectExists("gamma")).toBe(false);
  });

  it("should return an empty list when no projects dir exists", () => {
    rmSync(TMP_HOME, { recursive: true, force: true });
    expect(listProjects()).toEqual([]);
  });
});

describe("resolveProject", () => {
  it("should return paths for an existing project", () => {
    createProject("exists");
    expect(resolveProject("exists").name).toBe("exists");
  });

  it("should throw with a hint for unknown projects", () => {
    createProject("known");
    expect(() => resolveProject("unknown")).toThrow('Project "unknown" not found');
    expect(() => resolveProject("unknown")).toThrow("known");
  });
});

describe("loadProject", () => {
  it("should load sqrl.yml with .env applied", () => {
    const paths = createProject("with-env");
    writeFileSync(paths.envPath, "TEST_DB_PASS=supersecret\n");
    writeFileSync(
      paths.configPath,
      `
version: "1.0"
connections:
  main:
    host: localhost
    port: 3306
    database: myapp
    user: root
    password: \${TEST_DB_PASS}
`,
    );

    const config = loadProject("with-env");
    expect(config.connections["main"]?.password).toBe("supersecret");

    delete process.env["TEST_DB_PASS"];
  });
});

describe("removeProject", () => {
  it("should delete the project folder", () => {
    const paths = createProject("doomed");
    expect(existsSync(paths.dir)).toBe(true);

    removeProject("doomed");
    expect(existsSync(paths.dir)).toBe(false);
    expect(projectExists("doomed")).toBe(false);
  });

  it("should be a no-op for unknown projects", () => {
    expect(() => removeProject("never-existed")).not.toThrow();
  });
});
