import { Client } from "pg";

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SqlQueryResult<Row extends Record<string, unknown>> {
  readonly rows: Row[];
  readonly rowCount: number | null;
}

export interface SqlQueryable {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[]
  ): Promise<SqlQueryResult<Row>>;
}

export type DbRunner = <T>(fn: (client: SqlQueryable) => Promise<T>) => Promise<T>;

/**
 * Opens a fresh per-operation `node-postgres` TCP client and always closes it.
 * Recommended for Cloudflare Workers + Hyperdrive because Hyperdrive provides the
 * global transaction-level connection pool and Workers disallow sharing sockets
 * across distinct isolate requests.
 */
export function createPgClientRunner(connectionString: string): DbRunner {
  return async <T>(fn: (client: SqlQueryable) => Promise<T>): Promise<T> => {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      return await fn({
        query: (text, params) =>
          client.query(text, params ? [...params] : undefined)
      });
    } finally {
      await client.end().catch(() => {
        // Ignore close errors after query execution has already settled.
      });
    }
  };
}

/**
 * Executes `fn` inside an explicit PostgreSQL transaction with transaction-local
 * `app.current_team_id` (`is_local = true`). PostgreSQL automatically resets this
 * setting at COMMIT or ROLLBACK, preventing cross-tenant context leakage on
 * pooled Hyperdrive or `pg.Pool` connections.
 */
export async function withTenantTransaction<T>(
  client: SqlQueryable,
  teamId: string,
  fn: (tx: SqlQueryable) => Promise<T>
): Promise<T> {
  if (!UUID_REGEX.test(teamId)) {
    throw new Error("Invalid teamId UUID for tenant transaction.");
  }

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.current_team_id', $1, true)", [
      teamId
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      // Preserve the original error if rollback fails on a broken connection.
    });
    throw err;
  }
}
