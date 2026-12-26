import pg from "pg";

const verifyOnly = process.argv.includes("--verify-only");
const adminConnectionString =
  process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const appRole = process.env.TOMATO_APP_DB_USER || "tomato_app";
const appPassword = process.env.TOMATO_APP_DB_PASSWORD;

if (!adminConnectionString) {
  console.error("Missing MIGRATION_DATABASE_URL or DATABASE_URL.");
  process.exit(1);
}
if (!verifyOnly && (!appPassword || appPassword.length < 16)) {
  console.error("Missing or weak TOMATO_APP_DB_PASSWORD (min 16 chars).");
  process.exit(1);
}
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(appRole)) {
  console.error("Invalid application role name.");
  process.exit(1);
}

const client = new pg.Client({ connectionString: adminConnectionString });
await client.connect();
try {
  const ident = client.escapeIdentifier(appRole);

  if (!verifyOnly) {
    const escapedPwd = client.escapeLiteral(appPassword);
    const existsRes = await client.query(
      "SELECT 1 FROM pg_roles WHERE rolname = $1",
      [appRole]
    );

    if (existsRes.rowCount && existsRes.rowCount > 0) {
      await client.query(
        `ALTER ROLE ${ident} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${escapedPwd}`
      );
      console.log(`UPDATED ROLE: ${appRole}`);
    } else {
      await client.query(
        `CREATE ROLE ${ident} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${escapedPwd}`
      );
      console.log(`CREATED ROLE: ${appRole}`);
    }

    await client.query(`GRANT USAGE ON SCHEMA public TO ${ident}`);
    await client.query(`REVOKE ALL ON TABLE schema_migrations FROM ${ident}`);
    await client.query(`REVOKE ALL ON TABLE teams FROM ${ident}`);
    await client.query(`REVOKE ALL ON TABLE api_keys FROM ${ident}`);
    await client.query(`GRANT SELECT, UPDATE ON TABLE teams TO ${ident}`);
    await client.query(`GRANT SELECT, UPDATE ON TABLE api_keys TO ${ident}`);

    // M3 tenant-owned usage, rate-limit, and ledger tables (RLS-forced)
    for (const tbl of [
      "api_key_rate_windows",
      "team_usage_periods",
      "usage_ledger",
      "semantic_cache_stats"
    ]) {
      const reg = await client.query("SELECT to_regclass($1) AS r", [`public.${tbl}`]);
      if (reg.rows[0]?.r) {
        await client.query(`REVOKE ALL ON TABLE ${tbl} FROM ${ident}`);
        await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE ${tbl} TO ${ident}`);
      }
    }

    // M6 tenant-owned prompt registry & evaluation tables (RLS-forced; prompt_versions immutable)
    const pvReg = await client.query("SELECT to_regclass('public.prompt_versions') AS r");
    if (pvReg.rows[0]?.r) {
      await client.query(`REVOKE ALL ON TABLE prompt_versions FROM ${ident}`);
      await client.query(`GRANT SELECT, INSERT ON TABLE prompt_versions TO ${ident}`);
    }
    for (const tbl of [
      "prompt_templates",
      "prompt_deployments",
      "eval_datasets",
      "eval_dataset_cases",
      "eval_runs",
      "eval_results"
    ]) {
      const reg = await client.query("SELECT to_regclass($1) AS r", [`public.${tbl}`]);
      if (reg.rows[0]?.r) {
        await client.query(`REVOKE ALL ON TABLE ${tbl} FROM ${ident}`);
        await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE ${tbl} TO ${ident}`);
      }
    }

    const cacheEntriesReg = await client.query("SELECT to_regclass('public.semantic_cache_entries') AS r");
    if (cacheEntriesReg.rows[0]?.r) {
      await client.query(`REVOKE ALL ON TABLE semantic_cache_entries FROM ${ident}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE semantic_cache_entries TO ${ident}`);
    }

    await client.query(`REVOKE ALL ON FUNCTION app_authenticate_api_key(TEXT) FROM PUBLIC`);
    await client.query(
      `GRANT EXECUTE ON FUNCTION app_authenticate_api_key(TEXT) TO ${ident}`
    );
    const has10Arg = await client.query(
      `SELECT 1 FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'app_provision_team_with_key' AND p.pronargs = 10`
    );
    if (has10Arg.rowCount && has10Arg.rowCount > 0) {
      await client.query(
        `REVOKE ALL ON FUNCTION app_provision_team_with_key(TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT, BIGINT, INTEGER) FROM PUBLIC`
      );
      await client.query(
        `GRANT EXECUTE ON FUNCTION app_provision_team_with_key(TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT, BIGINT, INTEGER) TO ${ident}`
      );
    } else {
      await client.query(
        `REVOKE ALL ON FUNCTION app_provision_team_with_key(TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT) FROM PUBLIC`
      );
      await client.query(
        `GRANT EXECUTE ON FUNCTION app_provision_team_with_key(TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT) TO ${ident}`
      );
    }

    // M7 append-only observability tables + narrowly scoped read-only admin aggregate functions
    for (const tbl of ["request_traces", "trace_events"]) {
      const reg = await client.query("SELECT to_regclass($1) AS r", [`public.${tbl}`]);
      if (reg.rows[0]?.r) {
        await client.query(`REVOKE ALL ON TABLE ${tbl} FROM ${ident}`);
        await client.query(`GRANT SELECT, INSERT ON TABLE ${tbl} TO ${ident}`);
      }
    }
    const fnCheck = await client.query(
      "SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'app_admin_observability_overview'"
    );
    if (fnCheck.rowCount && fnCheck.rowCount > 0) {
      const adminFnSignatures = [
        "app_admin_observability_overview(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT)",
        "app_admin_observability_teams(TIMESTAMPTZ, TIMESTAMPTZ, DATE)",
        "app_admin_observability_providers(TIMESTAMPTZ, TIMESTAMPTZ)",
        "app_admin_observability_models(TIMESTAMPTZ, TIMESTAMPTZ)",
        "app_admin_list_traces(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, INTEGER, TEXT, UUID, TIMESTAMPTZ, UUID, INTEGER)"
      ];
      for (const sig of adminFnSignatures) {
        await client.query(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC`);
        await client.query(`GRANT EXECUTE ON FUNCTION ${sig} TO ${ident}`);
      }
    }
  }

  const verifyRes = await client.query(
    "SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = $1",
    [appRole]
  );
  const roleRow = verifyRes.rows[0];
  console.log("ROLE_VERIFICATION:", JSON.stringify(roleRow));
  if (!roleRow || roleRow.rolsuper || roleRow.rolbypassrls || roleRow.rolcreaterole || roleRow.rolcreatedb) {
    throw new Error(
      `Application role "${appRole}" is missing or overly privileged (must be NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB).`
    );
  }

  const vecRes = await client.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
  console.log("PGVECTOR_VERSION:", vecRes.rows[0]?.extversion ?? "MISSING");
  if (!vecRes.rows[0]?.extversion) {
    throw new Error("pgvector extension ('vector') is not installed in this database.");
  }

  // Verify SECURITY DEFINER helper ownership & ACLs so FORCE RLS never silently breaks
  // auth, provisioning, or platform-admin queries on managed Postgres (e.g. Neon Free).
  const secDefRes = await client.query(
    `SELECT
       p.proname,
       pg_get_function_identity_arguments(p.oid) AS args,
       p.prosecdef,
       r.rolname AS owner_name,
       (r.rolsuper OR r.rolbypassrls) AS owner_can_bypass_rls,
       has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
       has_function_privilege($1, p.oid, 'EXECUTE') AS app_exec
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     JOIN pg_roles r ON r.oid = p.proowner
     WHERE n.nspname = 'public'
       AND p.proname = ANY($2::text[])
     ORDER BY p.proname`,
    [
      appRole,
      [
        "app_authenticate_api_key",
        "app_provision_team_with_key",
        "app_admin_observability_overview",
        "app_admin_observability_teams",
        "app_admin_observability_providers",
        "app_admin_observability_models",
        "app_admin_list_traces"
      ]
    ]
  );
  console.log("SECURITY_DEFINER_AUDIT:", JSON.stringify(secDefRes.rows));
  for (const fn of secDefRes.rows) {
    if (!fn.prosecdef) {
      throw new Error(`Function ${fn.proname} is missing SECURITY DEFINER.`);
    }
    if (fn.public_exec) {
      throw new Error(`Function ${fn.proname} still grants EXECUTE to PUBLIC.`);
    }
    if (!fn.app_exec) {
      throw new Error(`Function ${fn.proname} does not grant EXECUTE to ${appRole}.`);
    }
    if (!fn.owner_can_bypass_rls) {
      throw new Error(
        `Function ${fn.proname} owner "${fn.owner_name}" lacks SUPERUSER/BYPASSRLS; FORCE ROW LEVEL SECURITY will block its queries on this database.`
      );
    }
  }
} finally {
  await client.end();
}
