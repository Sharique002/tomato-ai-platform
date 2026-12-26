import pg from "pg";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const daysIdx = args.indexOf("--days");
const teamIdx = args.indexOf("--team-id");
const retentionDays = daysIdx >= 0 ? Number(args[daysIdx + 1]) : 30;
const teamId = teamIdx >= 0 ? args[teamIdx + 1] : null;

if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
  console.error("Invalid --days value (must be integer 1..3650).");
  process.exit(1);
}
if (teamId && !/^[0-9a-f-]{36}$/i.test(teamId)) {
  console.error("Invalid --team-id UUID.");
  process.exit(1);
}

const connectionString =
  process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) {
  console.error("Missing MIGRATION_DATABASE_URL (owner role required for retention pruning).");
  process.exit(1);
}

const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
const client = new pg.Client({ connectionString });
await client.connect();
try {
  // Prunes request_traces (trace_events cascades). NEVER modifies usage_ledger or team_usage_periods.
  if (dryRun) {
    const res = teamId
      ? await client.query(
          "SELECT COUNT(*)::integer AS count FROM request_traces WHERE created_at < $1::timestamptz AND team_id = $2::uuid",
          [cutoff, teamId]
        )
      : await client.query(
          "SELECT COUNT(*)::integer AS count FROM request_traces WHERE created_at < $1::timestamptz",
          [cutoff]
        );
    console.log(JSON.stringify({ dryRun: true, retentionDays, cutoff, teamId, wouldDelete: res.rows[0]?.count ?? 0 }));
  } else {
    const res = teamId
      ? await client.query(
          "DELETE FROM request_traces WHERE created_at < $1::timestamptz AND team_id = $2::uuid",
          [cutoff, teamId]
        )
      : await client.query(
          "DELETE FROM request_traces WHERE created_at < $1::timestamptz",
          [cutoff]
        );
    console.log(JSON.stringify({ dryRun: false, retentionDays, cutoff, teamId, deletedTraces: res.rowCount ?? 0 }));
  }
} finally {
  await client.end();
}
