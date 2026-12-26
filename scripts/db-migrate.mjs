import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationDir = path.resolve(__dirname, "../packages/db/migrations");
const migrationFiles = [
  "0001_teams_and_api_keys.sql",
  "0002_budgets_usage_and_rate_limits.sql",
  "0003_estimated_usage_accounting.sql",
  "0004_semantic_cache.sql",
  "0005_prompt_registry_evaluations.sql",
  "0006_observability_tracing.sql",
  "0007_m7_admin_function_permissions.sql"
];

const connectionString =
  process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;

if (!connectionString) {
  console.error(
    "Missing MIGRATION_DATABASE_URL or DATABASE_URL. Run migrations directly against PostgreSQL (never through Hyperdrive)."
  );
  process.exit(1);
}

const client = new pg.Client({ connectionString });
await client.connect();
try {
  for (const filename of migrationFiles) {
    const version = filename.replace(/\.sql$/, "");
    const existing = await client.query(
      "SELECT to_regclass('public.schema_migrations') AS reg"
    );
    if (existing.rows[0]?.reg) {
      const applied = await client.query(
        "SELECT 1 FROM schema_migrations WHERE version = $1",
        [version]
      );
      if (applied.rowCount && applied.rowCount > 0) {
        console.log(`SKIP (already applied): ${version}`);
        continue;
      }
    }

    const sql = await readFile(path.join(migrationDir, filename), "utf8");
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("COMMIT");
      console.log(`APPLIED: ${version}`);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
} finally {
  await client.end();
}
