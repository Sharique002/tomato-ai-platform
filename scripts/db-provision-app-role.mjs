import pg from "pg";

const adminConnectionString =
  process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const appRole = process.env.TOMATO_APP_DB_USER || "tomato_app";
const appPassword = process.env.TOMATO_APP_DB_PASSWORD;

if (!adminConnectionString) {
  console.error("Missing MIGRATION_DATABASE_URL or DATABASE_URL.");
  process.exit(1);
}
if (!appPassword || appPassword.length < 16) {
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
  const escapedPwd = client.escapeLiteral(appPassword);
  const ident = client.escapeIdentifier(appRole);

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

  // Minimal least-privilege grants
  await client.query(`GRANT USAGE ON SCHEMA public TO ${ident}`);
  await client.query(`REVOKE ALL ON TABLE schema_migrations FROM ${ident}`);
  await client.query(`REVOKE ALL ON TABLE teams FROM ${ident}`);
  await client.query(`REVOKE ALL ON TABLE api_keys FROM ${ident}`);
  await client.query(`GRANT SELECT, UPDATE ON TABLE teams TO ${ident}`);
  await client.query(`GRANT SELECT, UPDATE ON TABLE api_keys TO ${ident}`);
  await client.query(
    `GRANT EXECUTE ON FUNCTION app_authenticate_api_key(TEXT) TO ${ident}`
  );
  await client.query(
    `GRANT EXECUTE ON FUNCTION app_provision_team_with_key(TEXT, INTEGER, NUMERIC, TEXT[], TEXT, TEXT, TEXT, TEXT) TO ${ident}`
  );

  const verifyRes = await client.query(
    "SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = $1",
    [appRole]
  );
  console.log("ROLE_VERIFICATION:", JSON.stringify(verifyRes.rows[0]));
} finally {
  await client.end();
}
