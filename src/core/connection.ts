/**
 * MySQL connection pool management.
 *
 * Supports direct TCP and SSH-tunneled connections, health checks,
 * query timeouts, and graceful teardown on process exit.
 */

import { createServer } from "net";
import type { Server } from "net";
import { readFileSync } from "fs";
import mysql from "mysql2/promise";
import type { Pool, PoolOptions, RowDataPacket } from "mysql2/promise";
import { Client as SshClient } from "ssh2";
import type { ConnectionConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class ConnectionError extends Error {
  constructor(
    message: string,
    public readonly connectionName: string,
  ) {
    super(message);
    this.name = "ConnectionError";
  }
}

// ---------------------------------------------------------------------------
// SSH Tunnel
// ---------------------------------------------------------------------------

interface Tunnel {
  ssh: SshClient;
  server: Server;
  localPort: number;
}

/**
 * Open an SSH tunnel that forwards a random local port to the remote MySQL host.
 * Returns the local port to connect mysql2 to.
 */
function openTunnel(
  sshConfig: NonNullable<ConnectionConfig["ssh"]>,
  remoteHost: string,
  remotePort: number,
): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const ssh = new SshClient();

    ssh.on("ready", () => {
      // Create a local TCP server that forwards to the remote MySQL via SSH
      const server = createServer((sock) => {
        ssh.forwardOut(
          "127.0.0.1",
          0,
          remoteHost,
          remotePort,
          (err, stream) => {
            if (err) {
              sock.destroy();
              return;
            }
            sock.pipe(stream).pipe(sock);
          },
        );
      });

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to get tunnel local address"));
          return;
        }
        resolve({ ssh, server, localPort: addr.port });
      });
    });

    ssh.on("error", (err) => reject(err));

    // Build auth config — support password or private key
    const authConfig: Record<string, unknown> = {
      host: sshConfig.host,
      port: sshConfig.port,
      username: sshConfig.user,
    };

    if (sshConfig.privateKey) {
      try {
        authConfig["privateKey"] = readFileSync(sshConfig.privateKey, "utf-8");
      } catch {
        authConfig["privateKey"] = sshConfig.privateKey;
      }
    }

    if (sshConfig.password) {
      authConfig["password"] = sshConfig.password;
    }

    ssh.connect(authConfig);
  });
}

// ---------------------------------------------------------------------------
// Global teardown — one set of process listeners for all managers
// ---------------------------------------------------------------------------

const activeManagers = new Set<ConnectionManager>();
let teardownRegistered = false;

function registerGlobalTeardown(): void {
  if (teardownRegistered) return;
  teardownRegistered = true;

  const cleanup = () => {
    for (const mgr of activeManagers) {
      void mgr.closeAll();
    }
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("beforeExit", cleanup);
}

// ---------------------------------------------------------------------------
// Connection Manager
// ---------------------------------------------------------------------------

export interface ConnectionManagerOptions {
  /** Query timeout in milliseconds. Default: 30_000 (30s). */
  queryTimeout?: number;
  /** Max connections per pool. Default: 10. */
  connectionLimit?: number;
}

const DEFAULT_QUERY_TIMEOUT = 30_000;
const DEFAULT_CONNECTION_LIMIT = 10;

export class ConnectionManager {
  private pools = new Map<string, Pool>();
  private tunnels = new Map<string, Tunnel>();
  private options: Required<ConnectionManagerOptions>;

  constructor(options?: ConnectionManagerOptions) {
    this.options = {
      queryTimeout: options?.queryTimeout ?? DEFAULT_QUERY_TIMEOUT,
      connectionLimit: options?.connectionLimit ?? DEFAULT_CONNECTION_LIMIT,
    };
  }

  /**
   * Create a connection pool for a named connection.
   * If the connection config includes `ssh`, an SSH tunnel is opened first.
   */
  async addConnection(name: string, config: ConnectionConfig): Promise<void> {
    if (this.pools.has(name)) {
      throw new ConnectionError(`Connection "${name}" already exists`, name);
    }

    let host = config.host;
    let port = config.port;

    // Open SSH tunnel if configured
    if (config.ssh) {
      try {
        const tunnel = await openTunnel(config.ssh, config.host, config.port);
        this.tunnels.set(name, tunnel);
        host = "127.0.0.1";
        port = tunnel.localPort;
      } catch (err) {
        throw new ConnectionError(
          `SSH tunnel failed for "${name}": ${err instanceof Error ? err.message : String(err)}`,
          name,
        );
      }
    }

    const poolOptions: PoolOptions = {
      host,
      port,
      database: config.database,
      user: config.user,
      password: config.password,
      connectionLimit: this.options.connectionLimit,
      waitForConnections: true,
      enableKeepAlive: true,
    };

    const pool = mysql.createPool(poolOptions);
    this.pools.set(name, pool);
    activeManagers.add(this);
    registerGlobalTeardown();
  }

  /**
   * Create pools for all connections in a config's `connections` record.
   */
  async addConnections(connections: Record<string, ConnectionConfig>): Promise<void> {
    for (const [name, config] of Object.entries(connections)) {
      await this.addConnection(name, config);
    }
  }

  /**
   * Health check — ping a named connection to verify it's reachable.
   */
  async ping(name: string): Promise<void> {
    const pool = this.getPool(name);
    let conn: mysql.PoolConnection | undefined;
    try {
      conn = await pool.getConnection();
      await conn.ping();
    } catch (err) {
      throw new ConnectionError(
        `Ping failed for "${name}": ${err instanceof Error ? err.message : String(err)}`,
        name,
      );
    } finally {
      conn?.release();
    }
  }

  /**
   * Ping all registered connections. Returns a map of name -> result.
   */
  async pingAll(): Promise<Map<string, { ok: boolean; error?: string }>> {
    const results = new Map<string, { ok: boolean; error?: string }>();

    const entries = [...this.pools.keys()];
    await Promise.all(
      entries.map(async (name) => {
        try {
          await this.ping(name);
          results.set(name, { ok: true });
        } catch (err) {
          results.set(name, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    return results;
  }

  /**
   * Execute a raw SQL query on a named connection.
   */
  async query(name: string, sql: string, params?: unknown[]): Promise<RowDataPacket[]> {
    const pool = this.getPool(name);

    const [rows] = await pool.query<RowDataPacket[]>({
      sql,
      timeout: this.options.queryTimeout,
      values: params,
    });

    return rows;
  }

  /**
   * Get the underlying pool for a named connection.
   */
  getPool(name: string): Pool {
    const pool = this.pools.get(name);
    if (!pool) {
      throw new ConnectionError(`Connection "${name}" not found`, name);
    }
    return pool;
  }

  /** Get all registered connection names. */
  getConnectionNames(): string[] {
    return [...this.pools.keys()];
  }

  /** Check whether a named connection is registered. */
  hasConnection(name: string): boolean {
    return this.pools.has(name);
  }

  /**
   * Gracefully close a single connection pool and its SSH tunnel.
   */
  async close(name: string): Promise<void> {
    const pool = this.pools.get(name);
    if (pool) {
      await pool.end();
      this.pools.delete(name);
    }

    const tunnel = this.tunnels.get(name);
    if (tunnel) {
      tunnel.server.close();
      tunnel.ssh.end();
      this.tunnels.delete(name);
    }
  }

  /**
   * Gracefully close all connection pools and SSH tunnels.
   */
  async closeAll(): Promise<void> {
    const names = [...this.pools.keys()];
    await Promise.all(names.map((name) => this.close(name)));
    activeManagers.delete(this);
  }
}
