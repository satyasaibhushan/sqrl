import { describe, it, expect, vi, beforeEach } from "vitest";
import { ConnectionManager, ConnectionError } from "./connection.js";
import type { ConnectionConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Mock mysql2/promise
// ---------------------------------------------------------------------------

const mockRelease = vi.fn();
const mockPing = vi.fn();
const mockGetConnection = vi.fn().mockResolvedValue({
  ping: mockPing,
  release: mockRelease,
});
const mockQuery = vi.fn().mockResolvedValue([[], []]);
const mockEnd = vi.fn().mockResolvedValue(undefined);

vi.mock("mysql2/promise", () => ({
  default: {
    createPool: vi.fn(() => ({
      getConnection: mockGetConnection,
      query: mockQuery,
      end: mockEnd,
    })),
  },
}));

// ---------------------------------------------------------------------------
// Mock ssh2 — prevent real SSH connections in tests
// ---------------------------------------------------------------------------

vi.mock("ssh2", () => {
  class MockSshClient {
    private handlers = new Map<string, (...args: unknown[]) => void>();

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    connect() {
      // Simulate successful connection on next tick
      setTimeout(() => this.handlers.get("ready")?.(), 0);
    }

    forwardOut(
      _srcIP: string,
      _srcPort: number,
      _dstIP: string,
      _dstPort: number,
      cb: (err: Error | null, stream: unknown) => void,
    ) {
      // Minimal mock stream — just needs pipe() to not throw
      const mockStream = {
        pipe() { return mockStream; },
        on() { return mockStream; },
        once() { return mockStream; },
        emit() { return false; },
      };
      cb(null, mockStream);
    }

    end() {
      // no-op in mock
    }
  }

  return { Client: MockSshClient };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DIRECT_CONFIG: ConnectionConfig = {
  host: "127.0.0.1",
  port: 3306,
  database: "myapp_staging",
  user: "root",
  password: "secret",
  tables: {},
};

const SSH_CONFIG: ConnectionConfig = {
  host: "database.vmock.com",
  port: 3306,
  database: "vmock_resume_fit",
  user: "live.read",
  password: "db-pass",
  ssh: {
    host: "ssh.vmock.com",
    port: 22,
    user: "limited-user",
    password: "ssh-pass",
  },
  tables: {},
};

const PROD_CONFIG: ConnectionConfig = {
  host: "db.prod.example.com",
  port: 3306,
  database: "myapp_prod",
  user: "admin",
  password: "prod-secret",
  tables: {},
};

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  mockPing.mockResolvedValue(undefined);
  mockGetConnection.mockResolvedValue({
    ping: mockPing,
    release: mockRelease,
  });
  mockQuery.mockResolvedValue([[], []]);
  mockEnd.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ConnectionManager", () => {
  // ---- addConnection ----

  describe("addConnection", () => {
    it("should register a direct connection", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      expect(mgr.hasConnection("staging")).toBe(true);
      expect(mgr.getConnectionNames()).toEqual(["staging"]);
    });

    it("should register an SSH-tunneled connection", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("live-read", SSH_CONFIG);

      expect(mgr.hasConnection("live-read")).toBe(true);
    });

    it("should throw on duplicate connection name", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      await expect(mgr.addConnection("staging", DIRECT_CONFIG)).rejects.toThrow(ConnectionError);
      await expect(mgr.addConnection("staging", DIRECT_CONFIG)).rejects.toThrow(
        'Connection "staging" already exists',
      );
    });
  });

  // ---- addConnections ----

  describe("addConnections", () => {
    it("should register multiple connections", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnections({
        staging: DIRECT_CONFIG,
        production: PROD_CONFIG,
      });

      expect(mgr.getConnectionNames()).toEqual(["staging", "production"]);
    });

    it("should handle a mix of direct and SSH connections", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnections({
        staging: DIRECT_CONFIG,
        "live-read": SSH_CONFIG,
      });

      expect(mgr.hasConnection("staging")).toBe(true);
      expect(mgr.hasConnection("live-read")).toBe(true);
    });
  });

  // ---- getPool ----

  describe("getPool", () => {
    it("should return the pool for a registered connection", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      const pool = mgr.getPool("staging");
      expect(pool).toBeDefined();
    });

    it("should throw for an unknown connection", () => {
      const mgr = new ConnectionManager();

      expect(() => mgr.getPool("nonexistent")).toThrow(ConnectionError);
      expect(() => mgr.getPool("nonexistent")).toThrow('Connection "nonexistent" not found');
    });
  });

  // ---- ping ----

  describe("ping", () => {
    it("should succeed when connection is healthy", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      await expect(mgr.ping("staging")).resolves.toBeUndefined();
      expect(mockGetConnection).toHaveBeenCalled();
      expect(mockPing).toHaveBeenCalled();
      expect(mockRelease).toHaveBeenCalled();
    });

    it("should throw ConnectionError when ping fails", async () => {
      mockPing.mockRejectedValue(new Error("ECONNREFUSED"));

      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      await expect(mgr.ping("staging")).rejects.toThrow(ConnectionError);
      expect(mockRelease).toHaveBeenCalled();
    });

    it("should include connection name in error message", async () => {
      mockPing.mockRejectedValue(new Error("ECONNREFUSED"));

      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      await expect(mgr.ping("staging")).rejects.toThrow('Ping failed for "staging"');
    });

    it("should throw for an unknown connection", async () => {
      const mgr = new ConnectionManager();
      await expect(mgr.ping("nonexistent")).rejects.toThrow(ConnectionError);
    });
  });

  // ---- pingAll ----

  describe("pingAll", () => {
    it("should return success for all healthy connections", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnections({
        staging: DIRECT_CONFIG,
        production: PROD_CONFIG,
      });

      const results = await mgr.pingAll();
      expect(results.get("staging")).toEqual({ ok: true });
      expect(results.get("production")).toEqual({ ok: true });
    });

    it("should capture errors instead of throwing", async () => {
      mockGetConnection.mockRejectedValue(new Error("ECONNREFUSED"));

      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      const results = await mgr.pingAll();
      expect(results.get("staging")?.ok).toBe(false);
      expect(results.get("staging")?.error).toContain("ECONNREFUSED");
    });
  });

  // ---- query ----

  describe("query", () => {
    it("should execute a query and return rows", async () => {
      const mockRows = [{ id: 1, name: "test" }];
      mockQuery.mockResolvedValueOnce([mockRows, []]);

      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      const rows = await mgr.query("staging", "SELECT * FROM users");
      expect(rows).toEqual(mockRows);
    });

    it("should pass params to the query", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      await mgr.query("staging", "SELECT * FROM users WHERE id = ?", [42]);

      expect(mockQuery).toHaveBeenCalledWith({
        sql: "SELECT * FROM users WHERE id = ?",
        timeout: 30_000,
        values: [42],
      });
    });

    it("should use custom query timeout", async () => {
      const mgr = new ConnectionManager({ queryTimeout: 5_000 });
      await mgr.addConnection("staging", DIRECT_CONFIG);

      await mgr.query("staging", "SELECT 1");

      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: 5_000 }),
      );
    });

    it("should throw for an unknown connection", async () => {
      const mgr = new ConnectionManager();
      await expect(mgr.query("nonexistent", "SELECT 1")).rejects.toThrow(ConnectionError);
    });
  });

  // ---- close / closeAll ----

  describe("close", () => {
    it("should close a direct connection pool", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("staging", DIRECT_CONFIG);

      await mgr.close("staging");

      expect(mockEnd).toHaveBeenCalled();
      expect(mgr.hasConnection("staging")).toBe(false);
    });

    it("should close an SSH-tunneled connection and its tunnel", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("live-read", SSH_CONFIG);

      await mgr.close("live-read");

      expect(mockEnd).toHaveBeenCalled();
      expect(mgr.hasConnection("live-read")).toBe(false);
    });

    it("should be a no-op for unknown connections", async () => {
      const mgr = new ConnectionManager();
      await expect(mgr.close("nonexistent")).resolves.toBeUndefined();
    });
  });

  describe("closeAll", () => {
    it("should close all connections and tunnels", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnections({
        staging: DIRECT_CONFIG,
        "live-read": SSH_CONFIG,
      });

      await mgr.closeAll();

      expect(mockEnd).toHaveBeenCalledTimes(2);
      expect(mgr.getConnectionNames()).toEqual([]);
    });
  });

  // ---- SSH config in sqrl.yml ----

  describe("SSH config shape", () => {
    it("should accept connection config with SSH fields", async () => {
      const mgr = new ConnectionManager();
      // This verifies the type system accepts the SSH config shape
      await mgr.addConnection("tunneled", {
        host: "database.internal",
        port: 3306,
        database: "app",
        user: "reader",
        password: "db-pass",
        ssh: {
          host: "bastion.example.com",
          port: 22,
          user: "deploy",
          password: "ssh-pass",
        },
        tables: {},
      });

      expect(mgr.hasConnection("tunneled")).toBe(true);
    });

    it("should accept SSH config with private key instead of password", async () => {
      const mgr = new ConnectionManager();
      await mgr.addConnection("key-auth", {
        host: "database.internal",
        port: 3306,
        database: "app",
        user: "reader",
        password: "db-pass",
        ssh: {
          host: "bastion.example.com",
          port: 22,
          user: "deploy",
          privateKey: "~/.ssh/id_rsa",
        },
        tables: {},
      });

      expect(mgr.hasConnection("key-auth")).toBe(true);
    });
  });
});
