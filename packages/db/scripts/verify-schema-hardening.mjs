/**
 * Verifies prisma/schema-hardening.sql and the migrations that carry it.
 *
 * Source checks (always): the file's transaction shape, one up-front LOCK covering every table
 * it names, the generated registry block equal to scripts/registry-checks.mjs output, every
 * required hardening object, the newest migration's `-- section hardening` block equal to the
 * file (scripts/db/generate-initial-migrations.mjs), and the deploy wiring (the entrypoint runs
 * the migration runner; nothing runs `prisma db push`).
 *
 * PostgreSQL integration (with SCHEMA_VALIDATION_DATABASE_URL): applies 0_init (the released
 * 0.4.3 schema) into a throwaway schema, seeds 0.4.3 data, applies every later migration, checks
 * the upgrade backfills, re-applies the hardening (it must be idempotent), then exercises each
 * object: ownership, shapes, uniques, fences, and the delete-rule cases. The schema is dropped
 * afterwards.
 */
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  readLastSection,
  upgradeHardening,
} from "../../../scripts/db/generate-initial-migrations.mjs";
import { hardeningSqlBody } from "./hardening-sql.mjs";
import { currentBlock, registryChecksSql } from "./registry-checks.mjs";

/**
 * One text row per schema object, schema-independent: the reading session's
 * search_path is the inspected schema, so pg_get_* print names unqualified.
 * $1 = schema name. Column order, ownership, privileges, statistics and
 * sequence positions are deliberately ignored.
 */
const CATALOG_SQL = `
WITH ns AS (SELECT oid, nspname FROM pg_catalog.pg_namespace WHERE nspname = $1),
extension_members AS (
  SELECT classid, objid FROM pg_catalog.pg_depend WHERE deptype = 'e'
)
SELECT item FROM (
  SELECT 'relation ' || c.relname || ' kind=' || c.relkind::text
         || ' persistence=' || c.relpersistence::text || ' rls=' || c.relrowsecurity::text AS item
    FROM pg_catalog.pg_class c JOIN ns ON c.relnamespace = ns.oid
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relname NOT IN ('_prisma_migrations')
     AND c.relname NOT LIKE '\\_wmp\\_%'
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = c.oid)
  UNION ALL
  SELECT 'column ' || c.relname || '.' || a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod)
         || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
         || coalesce(' default ' || pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')
         || CASE WHEN a.attidentity <> '' THEN ' identity=' || a.attidentity::text ELSE '' END
         || CASE WHEN a.attgenerated <> '' THEN ' generated=' || a.attgenerated::text ELSE '' END
         || CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation
                 THEN ' collate ' || co.collname ELSE '' END
    FROM pg_catalog.pg_class c JOIN ns ON c.relnamespace = ns.oid
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relname NOT IN ('_prisma_migrations')
     AND c.relname NOT LIKE '\\_wmp\\_%'
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = c.oid)
  UNION ALL
  SELECT 'constraint ' || coalesce(c.relname, '-') || '.' || k.conname || ' ' || pg_catalog.pg_get_constraintdef(k.oid)
         || CASE WHEN k.convalidated THEN '' ELSE ' not valid' END
    FROM pg_catalog.pg_constraint k JOIN ns ON k.connamespace = ns.oid
    LEFT JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
   WHERE coalesce(c.relname, '') NOT IN ('_prisma_migrations') AND coalesce(c.relname, '') NOT LIKE '\\_wmp\\_%'
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_constraint'::regclass AND x.objid = k.oid)
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = c.oid)
  UNION ALL
  -- pg_get_indexdef always qualifies the table.
  SELECT 'index ' || replace(pg_catalog.pg_get_indexdef(i.indexrelid), ' ON ' || quote_ident($1) || '.', ' ON ')
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
    JOIN ns ON ic.relnamespace = ns.oid JOIN pg_catalog.pg_class tc ON tc.oid = i.indrelid
   WHERE tc.relname NOT IN ('_prisma_migrations') AND tc.relname NOT LIKE '\\_wmp\\_%'
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = ic.oid)
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = tc.oid)
  UNION ALL
  SELECT 'trigger ' || replace(pg_catalog.pg_get_triggerdef(t.oid), ' ON ' || quote_ident($1) || '.', ' ON ')
         || ' enabled=' || t.tgenabled::text
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN ns ON c.relnamespace = ns.oid
   WHERE NOT t.tgisinternal
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_trigger'::regclass AND x.objid = t.oid)
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = c.oid)
  UNION ALL
  SELECT 'routine ' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ') '
         || md5(regexp_replace(pg_catalog.pg_get_functiondef(p.oid),
                  '^CREATE OR REPLACE (FUNCTION|PROCEDURE) [^(]*\\(', 'CREATE OR REPLACE \\1 ' || p.proname || '('))
    FROM pg_catalog.pg_proc p JOIN ns ON p.pronamespace = ns.oid
   WHERE p.prokind IN ('f', 'p') AND p.proname <> 'wmp_schema_hardening_state'
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_proc'::regclass AND x.objid = p.oid)
  UNION ALL
  SELECT 'enum ' || t.typname || ' (' || string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) || ')'
    FROM pg_catalog.pg_type t JOIN ns ON t.typnamespace = ns.oid
    JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid
   WHERE NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_type'::regclass AND x.objid = t.oid)
   GROUP BY t.typname
  UNION ALL
  SELECT 'type ' || t.typname || ' kind=' || t.typtype::text
    FROM pg_catalog.pg_type t JOIN ns ON t.typnamespace = ns.oid
   WHERE NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_type'::regclass AND x.objid = t.oid)
     AND t.typtype IN ('d', 'c') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid AND c.relkind <> 'c')
  UNION ALL
  SELECT 'sequence ' || c.relname || ' ' || pg_catalog.format_type(s.seqtypid, NULL)
         || ' start=' || s.seqstart || ' increment=' || s.seqincrement || ' min=' || s.seqmin
         || ' max=' || s.seqmax || ' cycle=' || s.seqcycle::text
         || coalesce(' owned by ' || oc.relname || '.' || oa.attname, '')
    FROM pg_catalog.pg_class c JOIN ns ON c.relnamespace = ns.oid
    JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid
    LEFT JOIN pg_catalog.pg_depend dep ON dep.objid = c.oid AND dep.classid = 'pg_catalog.pg_class'::regclass
         AND dep.refclassid = 'pg_catalog.pg_class'::regclass AND dep.deptype IN ('a', 'i')
    LEFT JOIN pg_catalog.pg_class oc ON oc.oid = dep.refobjid
    LEFT JOIN pg_catalog.pg_attribute oa ON oa.attrelid = dep.refobjid AND oa.attnum = dep.refobjsubid
   WHERE NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = c.oid)
  UNION ALL
  SELECT 'policy ' || c.relname || '.' || pol.polname || ' ' || pol.polcmd::text || ' '
         || coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '') || ' '
         || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '')
    FROM pg_catalog.pg_policy pol JOIN pg_catalog.pg_class c ON c.oid = pol.polrelid
    JOIN ns ON c.relnamespace = ns.oid
   WHERE NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_policy'::regclass AND x.objid = pol.oid)
     AND NOT EXISTS (SELECT 1 FROM extension_members x WHERE x.classid = 'pg_catalog.pg_class'::regclass AND x.objid = c.oid)
  UNION ALL
  SELECT 'extension ' || x.extname
    FROM pg_catalog.pg_extension x JOIN ns ON x.extnamespace = ns.oid
) items ORDER BY item`;

/**
 * Read the catalog rows of `schema`, with search_path set to it for the
 * duration of the caller's transaction (SET LOCAL).
 * @param {import("pg").Client} client inside an open transaction
 */
async function readSchemaCatalog(client, schema) {
  await client.query(`SET LOCAL search_path TO ${client.escapeIdentifier(schema)}`);
  const { rows } = await client.query(CATALOG_SQL, [schema]);
  return rows.map((row) => row.item);
}

/** Pure: what only one side has. */
function diffCatalogs(expected, live) {
  const want = new Set(expected);
  const have = new Set(live);
  return {
    missing: expected.filter((item) => !have.has(item)),
    // Provider-installed extensions are allowed; an extension required by the
    // baseline must still be present (the missing side remains strict).
    unexpected: live.filter((item) => !want.has(item) && !item.startsWith("extension ")),
  };
}

const sqlPath = fileURLToPath(new URL("../prisma/schema-hardening.sql", import.meta.url));
const schemaDir = fileURLToPath(new URL("../prisma/schema/", import.meta.url));
const migrationsDir = fileURLToPath(new URL("../prisma/migrations/", import.meta.url));
const sql = await readFile(sqlPath, "utf8");
const prismaSources = (
  await Promise.all(
    (
      await readdir(schemaDir)
    )
      .filter((name) => name.endsWith(".prisma"))
      .map((name) => readFile(`${schemaDir}${name}`, "utf8")),
  )
).join("\n");
const migrations = await Promise.all(
  (await readdir(migrationsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map(async (name) => ({
      name,
      sql: await readFile(`${migrationsDir}${name}/migration.sql`, "utf8"),
    })),
);
const [packageJson, rootPackageJson, agentCompose, entrypoint] = await Promise.all([
  readFile(new URL("../package.json", import.meta.url), "utf8"),
  readFile(new URL("../../../package.json", import.meta.url), "utf8"),
  readFile(new URL("../../../docker-compose.agent.yml", import.meta.url), "utf8"),
  readFile(new URL("../../../scripts/docker-entrypoint.sh", import.meta.url), "utf8"),
]);

// ── Source checks ──

hardeningSqlBody(sql);

const generated = currentBlock(sql);
if (generated === null) throw new Error("schema-hardening.sql lost its generated registry block");
if (generated !== registryChecksSql())
  throw new Error(
    "The registry block is stale: run `node scripts/registry-checks.mjs --write` in packages/db",
  );

/** Required shapes, ownership checks, fences and delete rules. */
const REQUIRED_OBJECTS = [
  // shared and auth
  "wsmp_registry_ok",
  "reject_immutable_history_mutation",
  "session_refuse_deleting_user",
  "user_deletion_marker_guard",
  "mcp_grant_scopes_read",
  // nodes
  "node_shape_check",
  "node_port_range_check",
  "node_trust_lower_shape",
  "node_frozen_fabrics_shape",
  "node_temporary_shape",
  "node_hold_shape",
  "node_hold_profile_owner",
  "node_owner_immutable",
  "node_command_max_check",
  "node_command_shape",
  "node_command_transition",
  "profile_node_hold_shape",
  "wsmp_is_fabric_ip",
  "fabric_member_in_use",
  "fabric_shape",
  "fabric_member_shape",
  "node_metric_commands_shape",
  "node_credential_one_active",
  "node_enrollment_code_shape",
  "node_enrollment_code_use",
  "node_enrollment_use_shape",
  "node_delete_release",
  "node_audit_event_shape",
  "node_audit_event_append_only",
  "queued_node_command_shape",
  "queued_node_command_transition",
  // runtimes
  "runtime_kind_shape_check",
  "runtime_version_derived_columns",
  "runtime_version_immutable",
  "runtime_current_version_consistency",
  "runtime_version_advanced_check",
  "runtime_version_limits_check",
  "runtime_one_always_on_instance",
  "runtime_instance_shape",
  "runtime_instance_notify_failures",
  "runtime_instance_operator_shape",
  "runtime_instance_launch_version",
  "runtime_instance_operation_owner",
  "runtime_operation_profile",
  "runtime_operation_owner_immutable",
  "instance_rank_bounds",
  "instance_rank_reserved_port",
  "instance_rank_claim_shape",
  "instance_rank_held_unknown_check",
  "claim_release_request_shape",
  "claim_release_request_transition",
  "instance_rank_node_owner",
  "instance_reservation_node_owner",
  "instance_reservation_current_index",
  "instance_step_node_owner",
  "instance_run_order",
  "runtime_instance_run_positive",
  "instance_step_run_order",
  "instance_step_shape",
  "instance_step_operator_shape",
  "instance_step_operator_hold",
  "instance_step_may_have_run",
  "execution_target_kind_source_xor_check",
  "execution_target_identity_immutable",
  // profiles
  "profile_owner_consistency",
  // pools
  "pool_create_children",
  "pool_owner_immutable",
  "pool_routing_policy_check",
  "pool_advanced_overrides_check",
  "pool_member_kind_shape_check",
  "pool_member_cloud_order_unique",
  "pool_member_source",
  "pool_sidecar_target_check",
  "pool_routing_rule_shape_check",
  "pool_routing_rule_member",
  "pool_routing_rule_on_member_delete",
  // access
  "share_shape",
  "share_permission_shape",
  "share_consistency",
  "share_delete_cleanup",
  "share_invite_shape",
  "share_invite_transition",
  "share_invite_starts_pending",
  "share_invite_one_pending",
  "share_invite_one_pending_runtime",
  "share_invite_target_shape",
  "share_invite_expiry",
  "api_key_pool_access",
  // providers and spend
  "provider_account_shape_check",
  "provider_credential_one_active_per_account",
  "provider_pricing_version_immutable",
  "provider_credential_account_consistency",
  "provider_account_current_credential_consistency",
  "spend_cap_shape_check",
  "spend_cap_scope_check",
  "spend_reservation_transition",
  "spend_settlement_immutable",
  "usage_ledger_immutable",
  // hot path (S0d)
  "wsmp_priority_class_rank",
  "capacity_scheduler_check",
  "admission_request_shape_check",
  "admission_request_priority_share_check",
  "capacity_waiter_shape_check",
  "capacity_lease_shape_check",
  "capacity_waiter_one_admitted_winner",
  "capacity_waiter_unique_test_candidate",
  "capacity_lease_one_live_attempt",
  "enforce_capacity_reference_consistency",
  "admission_history_identity",
  "capacity_lease_history_identity",
  "capacity_kv_eviction_shape_check",
  "cache_affinity_record_shape_check",
  "cache_affinity_node_shape_check",
  "cache_affinity_observer_shape",
  "cache_affinity_residency_bound",
  "wsmp_affinity_generation",
  "wsmp_affinity_generation_ready",
  "cache_affinity_owner",
  "cache_affinity_identity_immutable",
  "cache_affinity_generation_insert",
  "cache_affinity_residency_insert",
  "response_stickiness_provider_binding_check",
  "response_stickiness_provider_binding_immutable",
  "relay_request_execution_telemetry_check",
  "a_relay_request_resource_owner",
  "relay_request_execution_target_consistency",
  // telemetry and misc
  "attempt_event_immutable",
  "runtime_load_minute_shape_check",
  "node_metrics_minute_shape_check",
  "audit_event_immutable",
  // fences
  "wsmp_acquire_fences",
  "wsmp_require_fence",
  "wsmp_graph_row_owners",
  "enforce_graph_write_fence",
  "install_graph_write_fences",
];
for (const name of REQUIRED_OBJECTS)
  if (!new RegExp(`\\b${name}\\b`).test(sql))
    throw new Error(`schema-hardening.sql is missing ${name}`);

// The newest migration that carries the hardening holds exactly this file's body.
const carriers = migrations.filter((migration) =>
  migration.sql.includes("\n-- section hardening\n"),
);
const carrier = carriers.at(-1);
if (!carrier) throw new Error("no migration carries a `-- section hardening` block");
if (readLastSection(carrier.sql, "hardening") !== upgradeHardening(hardeningSqlBody(sql)).trim())
  throw new Error(
    `schema-hardening.sql differs from the hardening in migration ${carrier.name}: run \`node scripts/db/generate-initial-migrations.mjs\` (before 1.0.0 ships) or add a migration with the new body`,
  );
for (const [name, contents, fragment] of [
  ["container entrypoint", entrypoint, "scripts/db/migrate-runtime.mjs"],
  ["agent compose", agentCompose, "prisma migrate deploy"],
]) {
  if (!contents.includes(fragment)) throw new Error(`${name} bypasses ${fragment}`);
}
for (const [name, contents] of [
  ["packages/db package.json", packageJson],
  ["root package.json", rootPackageJson],
  ["container entrypoint", entrypoint],
  ["agent compose", agentCompose],
]) {
  if (/\bdb push\b|\bdb:push\b/.test(contents))
    throw new Error(`${name} still runs \`prisma db push\`; schema changes ship as migrations`);
}

// DL-1: the first statement locks every repository table named outside comments and literals.
function stripSqlCommentsAndLiterals(source) {
  return source
    .replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/g, (body) => body.replace(/'(?:[^']|'')*'/g, "''"))
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, "''");
}
const tables = [...prismaSources.matchAll(/@@map\("([a-z_]+)"\)/g)].map((match) => match[1]);
const code = stripSqlCommentsAndLiterals(sql);
const locks = [
  ...code.matchAll(/\bLOCK\s+TABLE\s+([\s\S]*?)\s+IN\s+ACCESS\s+EXCLUSIVE\s+MODE\s+NOWAIT\s*;/gi),
];
if (locks.length !== 1)
  throw new Error(`expected one LOCK TABLE ... NOWAIT, found ${locks.length}`);
const firstStatement = code.slice(code.search(/\bBEGIN\s*;/i) + 6).trimStart();
if (!/^LOCK\s+TABLE\b/i.test(firstStatement))
  throw new Error("the LOCK TABLE must be the first statement after BEGIN");
const locked = new Set(
  (locks[0]?.[1] ?? "").split(",").map((name) => name.trim().replace(/^"|"$/g, "")),
);
const missing = tables.filter(
  (table) =>
    new RegExp(`(?<![A-Za-z0-9_."])"?${table}"?(?![A-Za-z0-9_"])`).test(code) && !locked.has(table),
);
if (missing.length > 0) throw new Error(`LOCK TABLE misses: ${missing.join(", ")}`);
for (const table of locked)
  if (!tables.includes(table)) throw new Error(`LOCK TABLE names an unknown table: ${table}`);

const baseUrl = process.env.SCHEMA_VALIDATION_DATABASE_URL;
if (!baseUrl) {
  process.stdout.write(
    "Schema-hardening source validation complete; PostgreSQL integration skipped (set SCHEMA_VALIDATION_DATABASE_URL).\n",
  );
  process.exit(0);
}

// ── PostgreSQL integration ──

const schema = `schema_validation_${randomBytes(8).toString("hex")}`;
const schemaUrl = new URL(baseUrl);
schemaUrl.searchParams.set("options", `-c search_path=${schema}`);
schemaUrl.search = schemaUrl.searchParams.toString().replace(/\+/g, "%20");
const admin = new pg.Client({ connectionString: baseUrl });
const client = new pg.Client({ connectionString: schemaUrl.toString() });
const app = new pg.Client({ connectionString: schemaUrl.toString() });

const migrationSql = (name) => {
  const found = migrations.find((migration) => migration.name === name);
  if (!found) throw new Error(`missing migration ${name}`);
  return found.sql;
};

/** Apply migration files the way Prisma does (one wrapped transaction each), in this schema. */
async function applyMigrations(names) {
  const session = new pg.Client({ connectionString: schemaUrl.toString() });
  await session.connect();
  try {
    await session.query("SET client_min_messages = warning");
    for (const name of names) await session.query(migrationSql(name));
  } finally {
    await session.end().catch(() => undefined);
  }
}

/** Re-apply the newest hardening body on its own session: it must be idempotent. */
async function reapplyHardening() {
  const session = new pg.Client({ connectionString: schemaUrl.toString() });
  await session.connect();
  try {
    await session.query("SET client_min_messages = warning");
    await session.query("BEGIN");
    await session.query(readLastSection(carrier.sql, "hardening"));
    await session.query("COMMIT");
  } catch (error) {
    await session.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await session.end().catch(() => undefined);
  }
}

let failures = 0;
/**
 * The statement must fail with `code`. `message` (optional) must match the error's message too:
 * a generic code such as 23514 is raised by many checks, so the pattern proves which one fired.
 */
async function expectFailure(name, statement, code, message) {
  try {
    await client.query(statement);
  } catch (error) {
    if (error?.code === code && (message === undefined || message.test(error?.message ?? "")))
      return;
    failures += 1;
    const wanted = message === undefined ? code : `${code} ${message}`;
    process.stderr.write(`✗ ${name}: expected ${wanted}, got ${error?.code} ${error?.message}\n`);
    return;
  }
  failures += 1;
  process.stderr.write(`✗ ${name}: expected ${code}, but it succeeded\n`);
}
async function expectValue(name, statement, expected) {
  const { rows } = await client.query(statement);
  const actual = rows[0] ? Object.values(rows[0])[0] : undefined;
  if (String(actual) !== String(expected)) {
    failures += 1;
    process.stderr.write(`✗ ${name}: expected ${expected}, got ${actual}\n`);
  }
}

const HEX = (char) => `repeat('${char}', 64)`;
const STARTABLE = `'{"api":"openai","engine":"vllm","modelType":"llm","launch":{}}'::jsonb`;
const ALWAYS_ON = `'{"api":"openai","engine":"llama_cpp","modelType":"llm","address":{"baseUrl":"http://127.0.0.1:8080/v1"}}'::jsonb`;

try {
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  // The released 0.4.3 schema first; the pre-upgrade rows go in under its hardening.
  await applyMigrations(["0_init"]);
  await client.connect();
  // 0.4.3's run-order trigger refuses a new step outside the current run; these steps predate it.
  await client.query("SET wsmp.fences = ',*,'");
  await client.query("ALTER TABLE instance_step DISABLE TRIGGER instance_step_run_order");
  await client.query(`
    INSERT INTO "user" (id, name, email, slug) VALUES ('upgrade-owner', 'Upgrade', 'upgrade@example.test', 'upgrade-owner');
    INSERT INTO node (id, "userId", slug, trust) VALUES ('upgrade-node', 'upgrade-owner', 'upgrade', 'FULL');
    INSERT INTO runtime (id, "userId", slug, name, kind, origin)
      VALUES ('upgrade-runtime', 'upgrade-owner', 'upgrade', 'Upgrade', 'STARTABLE', 'SERVER');
    INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType") VALUES
      ('upgrade-version', 'upgrade-runtime', 1, 'USER', 'upgrade-owner', ${HEX("1")},
        ${HEX("a")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM');
    UPDATE runtime SET "currentVersionId" = 'upgrade-version' WHERE id = 'upgrade-runtime';
    INSERT INTO runtime_operation (id, "userId", kind, actor, "actorUserId", summary, fingerprint)
      VALUES ('upgrade-operation', 'upgrade-owner', 'RESTART', 'USER', 'upgrade-owner', '{}', ${HEX("f")});
    INSERT INTO runtime_instance (id, "userId", "runtimeId", "versionId", "launchVersionId", handle,
      "startedBy", "desiredState", phase, "operationId", "runGeneration")
    SELECT 'upgrade-' || name, 'upgrade-owner', 'upgrade-runtime', 'upgrade-version', 'upgrade-version',
      'i-' || lpad(index::text, 12, '0'), 'USER', 'RUNNING', phase::"InstancePhase", operation, run
    FROM (VALUES
      ('empty', 1, 'READY', NULL, 0),
      ('latest', 2, 'READY', NULL, 0),
      ('starting', 3, 'STARTING', 'upgrade-operation', 0),
      ('unavailable', 4, 'UNAVAILABLE', 'upgrade-operation', 0),
      ('prepared', 5, 'STARTING', 'upgrade-operation', 0),
      ('current', 6, 'STARTING', 'upgrade-operation', 9)
    ) AS cases(name, index, phase, operation, run);
    INSERT INTO instance_step (id, "instanceId", "nodeId", rank, phase, sequence, generation, intent, "intentHash")
    SELECT 'upgrade-step-' || name, 'upgrade-' || name, 'upgrade-node', 0, 'START', 500, 5,
      CASE WHEN name = 'prepared' THEN '{"operationId":"upgrade-operation"}'::jsonb ELSE '{}'::jsonb END,
      ${HEX("b")} FROM (VALUES ('latest'), ('starting'), ('unavailable'), ('prepared'), ('current')) AS cases(name);
    INSERT INTO instance_step (id, "instanceId", "nodeId", rank, phase, sequence, generation, intent, "intentHash")
      VALUES ('upgrade-health', 'upgrade-latest', 'upgrade-node', 0, 'HEALTH', 9900, 99, '{}', ${HEX("b")});
    INSERT INTO provider_account (id, "userId", "providerType", label, "baseUrl", "endpointIdentity", "authType")
      VALUES ('upgrade-account', 'upgrade-owner', 'generic', 'Upgrade', 'https://upstream.example.test', 'https://upstream.example.test', 'API_KEY');
    INSERT INTO provider_model (id, "userId", "providerAccountId", "upstreamModelId", type,
      "capabilityMetadata", "nativeCapabilities") VALUES
      ('upgrade-model', 'upgrade-owner', 'upgrade-account', 'model', 'LLM',
       '{"version":1,"protocol":"openai-compatible","completions":{"supported":true},"chatCompletions":{"supported":true}}',
       '{"version":4,"protocol":"openai-compatible","surfaces":{"openaiCompletions":{"operations":["create"]},"openaiChatCompletions":{"operations":["create"]}}}');
    INSERT INTO provider_model (id, "userId", "providerAccountId", "upstreamModelId", type, "nativeCapabilities") VALUES
      ('upgrade-array', 'upgrade-owner', 'upgrade-account', 'array-model', 'LLM',
       '{"surfaces":["openai-chat"],"streaming":true,"completions":true}');
  `);
  await client.query("ALTER TABLE instance_step ENABLE TRIGGER instance_step_run_order");
  await client.query(`INSERT INTO mcp_grant (id, "userId", "clientId", "referenceId", level) VALUES
    ('upgrade-read-grant', 'upgrade-owner', 'upgrade-read', 'r', 'READ'),
    ('upgrade-full-grant', 'upgrade-owner', 'upgrade-full', 'f', 'FULL')`);
  await client.query("RESET wsmp.fences");
  await applyMigrations(migrations.slice(1).map((migration) => migration.name));
  await expectValue(
    "READ grant preserves read-only access",
    `SELECT scopes::text || ':' || "allNodes"::text FROM mcp_grant WHERE id = 'upgrade-read-grant'`,
    "{READ}:true",
  );
  await expectValue(
    "FULL grant preserves all seven scopes",
    `SELECT scopes::text || ':' || "allNodes"::text FROM mcp_grant WHERE id = 'upgrade-full-grant'`,
    "{READ,POOLS,RUNTIMES,NODES_MANAGE,COMMANDS,FILES,MODELS_TEST}:true",
  );
  await expectValue(
    "upgrade run backfill",
    `SELECT string_agg("runGeneration"::text, ',' ORDER BY id)
    FROM runtime_instance WHERE "userId" = 'upgrade-owner'`,
    "9,1,5,5,6,6",
  );
  await expectValue(
    "upgrade strips only retired capability keys",
    `SELECT
    "capabilityMetadata" = '{"version":1,"protocol":"openai-compatible","chatCompletions":{"supported":true}}'::jsonb
    AND "nativeCapabilities" = '{"version":4,"protocol":"openai-compatible","surfaces":{"openaiChatCompletions":{"operations":["create"]}}}'::jsonb
    FROM provider_model WHERE id = 'upgrade-model'`,
    true,
  );
  await expectValue(
    "upgrade preserves an array surface inventory",
    `SELECT "nativeCapabilities" = '{"surfaces":["openai-chat"],"streaming":true}'::jsonb
      FROM provider_model WHERE id = 'upgrade-array'`,
    true,
  );
  // The deploy delta must already install every invariant. Reapplying the
  // canonical snapshot may repair data, but must not create/change catalog
  // objects that the migrations omitted.
  const deployedCatalog = await readSchemaCatalog(client, schema);
  await reapplyHardening();
  const hardeningDelta = diffCatalogs(deployedCatalog, await readSchemaCatalog(client, schema));
  if (hardeningDelta.missing.length || hardeningDelta.unexpected.length)
    throw new Error(
      `Migrations do not install the canonical hardening: ${JSON.stringify(hardeningDelta)}`,
    );

  await expectValue(
    "reapplying leaves upgraded runs unchanged",
    `SELECT string_agg("runGeneration"::text, ',' ORDER BY id)
    FROM runtime_instance WHERE "userId" = 'upgrade-owner'`,
    "9,1,5,5,6,6",
  );
  await client.query("SET wsmp.fences = ',*,'");
  await expectFailure(
    "positive run on insert",
    `INSERT INTO runtime_instance (id, "userId", "runtimeId", "versionId", "launchVersionId", handle,
    "startedBy", "desiredState", phase, "runGeneration") VALUES ('upgrade-zero', 'upgrade-owner', 'upgrade-runtime', 'upgrade-version', 'upgrade-version',
    'i-000000000007', 'USER', 'RUNNING', 'READY', 0)`,
    "23514",
    /runtime_instance_run_positive/,
  );
  await client.query(`DELETE FROM runtime_instance WHERE "userId" = 'upgrade-owner'; -- policy: bounded-delete
    UPDATE runtime SET "currentVersionId" = NULL WHERE id = 'upgrade-runtime';
    DELETE FROM runtime WHERE id = 'upgrade-runtime'; -- policy: bounded-delete
    DELETE FROM "user" WHERE id = 'upgrade-owner'`); // policy: bounded-delete
  // Fixture writer: the deploy/fixture marker satisfies every graph-write fence.
  await client.query("SET wsmp.fences = ',*,'");
  await client.query(`
    INSERT INTO "user" (id, name, email, slug) VALUES
      ('owner-a', 'A', 'a@example.test', 'owner-a'),
      ('owner-b', 'B', 'b@example.test', 'owner-b');
    INSERT INTO node (id, "userId", slug, trust) VALUES
      ('node-a1', 'owner-a', 'na1', 'FULL'), ('node-a2', 'owner-a', 'na2', 'FULL'),
      ('node-a3', 'owner-a', 'na3', 'FULL'), ('node-b1', 'owner-b', 'nb1', 'FULL');
    -- startable runtime with two versions sharing a launch hash, one with another
    INSERT INTO runtime (id, "userId", slug, name, kind, origin) VALUES
      ('rt-s', 'owner-a', 'qwen', 'Qwen', 'STARTABLE', 'SERVER');
    INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType") VALUES
      ('v-s1', 'rt-s', 1, 'USER', 'owner-a', ${HEX("1")}, ${HEX("a")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM'),
      ('v-s2', 'rt-s', 2, 'USER', 'owner-a', ${HEX("2")}, ${HEX("a")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM'),
      ('v-s3', 'rt-s', 3, 'USER', 'owner-a', ${HEX("3")}, ${HEX("b")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM');
    UPDATE runtime SET "currentVersionId" = 'v-s3' WHERE id = 'rt-s';
    INSERT INTO runtime_model (id, "userId", "runtimeId", "upstreamModelId", type) VALUES
      ('rm-s', 'owner-a', 'rt-s', 'Qwen/Qwen3-32B', 'LLM');
    -- a second startable runtime whose version is current nowhere
    INSERT INTO runtime (id, "userId", slug, name, kind, origin) VALUES
      ('rt-c', 'owner-a', 'other', 'Other', 'STARTABLE', 'SERVER');
    INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType") VALUES
      ('v-c1', 'rt-c', 1, 'USER', 'owner-a', ${HEX("0")}, ${HEX("0")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM');
    -- always-on runtime on node-a1
    INSERT INTO runtime (id, "userId", slug, name, kind, origin, "nodeId") VALUES
      ('rt-a', 'owner-a', 'llama', 'Llama', 'ALWAYS_ON', 'SERVER', 'node-a1');
    INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType") VALUES
      ('v-a1', 'rt-a', 1, 'USER', 'owner-a', ${HEX("4")}, ${HEX("c")}, ${ALWAYS_ON}, 'OPENAI', 'LLAMA_CPP', 'LLM');
    UPDATE runtime SET "currentVersionId" = 'v-a1' WHERE id = 'rt-a';
    INSERT INTO runtime_model (id, "userId", "runtimeId", "upstreamModelId", type) VALUES
      ('rm-a', 'owner-a', 'rt-a', 'llama3', 'LLM');
    INSERT INTO runtime_instance (id, "userId", "runtimeId", "versionId", "launchVersionId", handle,
      "startedBy", phase) VALUES
      ('inst-a', 'owner-a', 'rt-a', 'v-a1', 'v-a1', 'llama', 'USER', 'READY');
    -- a two-node startable instance: head on node-a2, worker on node-a3
    INSERT INTO runtime_instance (id, "userId", "runtimeId", "versionId", "launchVersionId", handle,
      "startedBy", "desiredState", phase, "runGeneration") VALUES
      ('inst-m', 'owner-a', 'rt-s', 'v-s2', 'v-s1', 'i-aaaaaaaaaaaa', 'USER', 'RUNNING', 'READY', 1),
      ('inst-w', 'owner-a', 'rt-s', 'v-s1', 'v-s1', 'i-bbbbbbbbbbbb', 'USER', 'RUNNING', 'READY', 1);
    INSERT INTO instance_rank (id, "instanceId", "nodeId", "unitName", rank, resources, port) VALUES
      ('rank-m0', 'inst-m', 'node-a2', 'wsmp-i-aaaaaaaaaaaa-r0', 0, '{}', 30001),
      ('rank-m1', 'inst-m', 'node-a3', 'wsmp-i-aaaaaaaaaaaa-r1', 1, '{}', 30001),
      ('rank-w0', 'inst-w', 'node-a3', 'wsmp-i-bbbbbbbbbbbb-r0', 0, '{}', 30002);
    INSERT INTO instance_step (id, "instanceId", "nodeId", rank, phase, sequence, generation, intent,
      "intentHash") VALUES
      ('step-m1', 'inst-m', 'node-a3', 1, 'HEALTH', 1000000, 1, '{}', ${HEX("d")});
    INSERT INTO execution_target (id, "userId", kind, "instanceId", "runtimeModelId") VALUES
      ('t-m', 'owner-a', 'INSTANCE_MODEL', 'inst-m', 'rm-s'),
      ('t-a', 'owner-a', 'INSTANCE_MODEL', 'inst-a', 'rm-a');
    -- pools
    INSERT INTO pool (id, "userId", slug, name, "modelType") VALUES
      ('pool-a', 'owner-a', 'chat', 'Chat', 'LLM'),
      ('pool-vision', 'owner-a', 'vision', 'Vision', 'LLM'),
      ('pool-stt', 'owner-a', 'stt', 'STT', 'TRANSCRIPTION');
    INSERT INTO pool_member (id, "poolId", kind, "runtimeModelId") VALUES
      ('member-a', 'pool-a', 'LOCAL', 'rm-s');
  `);

  // pool children exist
  await expectValue(
    "pool_create_children",
    'SELECT count(*) FROM pool_routing r JOIN pool_fallback f USING ("poolId") JOIN pool_advanced a USING ("poolId") WHERE "poolId" = \'pool-a\'',
    1,
  );

  // ── cross-owner isolation: nothing of one user runs on, or changes, another user's ──
  await expectFailure(
    "node_owner_immutable",
    `UPDATE node SET "userId" = 'owner-b' WHERE id = 'node-a1'`,
    "55000",
    /a node keeps its owner/,
  );
  await expectFailure(
    "instance_rank_node_owner insert",
    `INSERT INTO instance_rank (id, "instanceId", "nodeId", "unitName", rank, resources, port) VALUES
      ('rank-x', 'inst-m', 'node-b1', 'wsmp-i-aaaaaaaaaaaa-r2', 2, '{}', 30009)`,
    "23514",
    /an instance runs only on nodes of its owner/,
  );
  await expectFailure(
    "instance_rank_node_owner move",
    `UPDATE instance_rank SET "nodeId" = 'node-b1' WHERE id = 'rank-w0'`,
    "23514",
    /an instance runs only on nodes of its owner/,
  );
  await expectFailure(
    "instance_step_node_owner insert",
    `INSERT INTO instance_step (id, "instanceId", "nodeId", rank, phase, sequence, generation, intent,
      "intentHash") VALUES ('step-x', 'inst-m', 'node-b1', 0, 'START', 120, 2, '{}', ${HEX("d")})`,
    "23514",
    /an instance runs only on nodes of its owner/,
  );
  await expectFailure(
    "instance_step_node_owner move",
    `UPDATE instance_step SET "nodeId" = 'node-b1' WHERE id = 'step-m1'`,
    "23514",
    /an instance runs only on nodes of its owner/,
  );
  // Runs: a new step belongs to its instance's current run; a run never goes back; a step keeps
  // its generation.
  await expectFailure(
    "instance_step_run_order insert",
    `INSERT INTO instance_step (id, "instanceId", "nodeId", rank, phase, sequence, generation, intent,
      "intentHash") VALUES ('step-r', 'inst-m', 'node-a2', 0, 'START', 220, 2, '{}', ${HEX("d")})`,
    "23514",
    /a new step belongs to its instance's current run/,
  );
  await expectFailure(
    "instance_run_order decrease",
    `UPDATE runtime_instance SET "runGeneration" = 0 WHERE id = 'inst-m'`,
    "23514",
    /an instance run never goes back/,
  );
  await expectFailure(
    "instance_step_run_order generation",
    `UPDATE instance_step SET generation = 2 WHERE id = 'step-m1'`,
    "23514",
    /a step keeps its generation/,
  );
  await client.query(`
    INSERT INTO runtime_operation (id, "userId", kind, actor, "actorUserId", summary, fingerprint)
    VALUES ('op-b', 'owner-b', 'STOP', 'USER', 'owner-b', '{}', ${HEX("e")}),
           ('op-a', 'owner-a', 'STOP', 'USER', 'owner-a', '{}', ${HEX("f")})`);
  await expectFailure(
    "runtime_instance_operation_owner",
    `UPDATE runtime_instance SET "operationId" = 'op-b' WHERE id = 'inst-w'`,
    "23514",
    /an instance is changed only by an operation of its owner/,
  );
  await expectFailure(
    "runtime_operation_owner_immutable",
    `UPDATE runtime_operation SET "userId" = 'owner-a' WHERE id = 'op-b'`,
    "55000",
    /an operation keeps its owner/,
  );
  // The owner's own operation, and the rows above unchanged by the refusals.
  await client.query(`UPDATE runtime_instance SET "operationId" = 'op-a' WHERE id = 'inst-w'`);
  await client.query(`UPDATE runtime_instance SET "operationId" = NULL WHERE id = 'inst-w'`);
  // Ranks and steps counted apart: a join would miss a rank whose instance has no step.
  await expectValue(
    "cross-owner refusals wrote no rank",
    `SELECT count(*) FROM instance_rank WHERE "nodeId" = 'node-b1'`,
    0,
  );
  await expectValue(
    "cross-owner refusals wrote no step",
    `SELECT count(*) FROM instance_step WHERE "nodeId" = 'node-b1'`,
    0,
  );
  await expectValue(
    "cross-owner refusals left rank-w0 on its node",
    `SELECT "nodeId" FROM instance_rank WHERE id = 'rank-w0'`,
    "node-a3",
  );
  await expectValue(
    "cross-owner refusals left op-b with its owner",
    `SELECT "userId" FROM runtime_operation WHERE id = 'op-b'`,
    "owner-b",
  );
  await client.query(`DELETE FROM runtime_operation WHERE id IN ('op-a', 'op-b')`); // policy: bounded-delete

  // FOR KEY SHARE: a step insert racing its node's delete waits for the delete, then is refused
  // (a step has no node foreign key; without the lock it would land on the deleted node).
  await client.query(
    `INSERT INTO node (id, "userId", slug, trust) VALUES ('node-race', 'owner-a', 'nrace', 'FULL')`,
  );
  const racer = new pg.Client({ connectionString: schemaUrl.toString() });
  await racer.connect();
  let inTransaction = false;
  try {
    await racer.query("SET wsmp.fences = ',*,'");
    await client.query("BEGIN");
    inTransaction = true;
    await client.query(`DELETE FROM node WHERE id = 'node-race'`); // policy: bounded-delete
    let settled = false;
    const insert = racer
      .query(
        `INSERT INTO instance_step (id, "instanceId", "nodeId", rank, phase, sequence, generation,
          intent, "intentHash") VALUES ('step-race', 'inst-m', 'node-race', 0, 'START', 121, 2,
          '{}', ${HEX("d")})`,
      )
      .then(
        () => ({ error: null }),
        (error) => ({ error }),
      )
      .finally(() => {
        settled = true;
      });
    // The insert must be seen waiting on a lock (not merely late) before the delete commits.
    let waited = false;
    for (let poll = 0; poll < 400 && !settled && !waited; poll++) {
      const { rows } = await client.query(
        "SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1",
        [racer.processID],
      );
      waited = rows[0]?.wait_event_type === "Lock";
      if (!waited) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!waited) {
      failures += 1;
      process.stderr.write("✗ instance_step_node_owner race: the insert did not wait\n");
    }
    await client.query("COMMIT");
    inTransaction = false;
    const { error } = await insert;
    if (
      error?.code !== "23514" ||
      !/an instance runs only on nodes of its owner/.test(error?.message ?? "")
    ) {
      failures += 1;
      process.stderr.write(
        `✗ instance_step_node_owner race: expected 23514, got ${error?.code ?? "success"}\n`,
      );
    }
  } finally {
    if (inTransaction) await client.query("ROLLBACK").catch(() => undefined);
    await racer.end().catch(() => undefined);
  }
  await expectValue(
    "instance_step_node_owner race wrote no step",
    `SELECT count(*) FROM instance_step WHERE id = 'step-race'`,
    0,
  );

  // ── nodes ──
  await expectFailure(
    "node_port_range_check",
    `UPDATE node SET "portStart" = 80 WHERE id = 'node-a1'`,
    "23514",
  );
  await expectFailure(
    "node_frozen_fabrics_shape",
    `UPDATE node SET "frozenFabrics" = '[]' WHERE id = 'node-a1'`,
    "23514",
  );
  await expectFailure(
    "node_command_max_check",
    `UPDATE node SET "commandMaxMs" = 90000000 WHERE id = 'node-a1'`,
    "23514",
  );
  await client.query(`
    INSERT INTO node_command (id, "userId", "nodeId", actor, subject, "startedAt", "endsBy")
    VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 'owner-a', 'node-a1', 'USER', 'hmac-sha256:00 ls', now(), now() + interval '1 hour')`);
  await expectFailure(
    "node_command_shape exit code while running",
    `UPDATE node_command SET "exitCode" = 0 WHERE id = 'AAAAAAAAAAAAAAAAAAAAAA'`,
    "23514",
  );
  await client.query(`UPDATE node_command SET state = 'SUCCEEDED', "exitCode" = 0, "finishedAt" = now()
    WHERE id = 'AAAAAAAAAAAAAAAAAAAAAA'`);
  await expectFailure(
    "node_command_transition finished stays finished",
    `UPDATE node_command SET state = 'RUNNING', "exitCode" = NULL, "finishedAt" = NULL WHERE id = 'AAAAAAAAAAAAAAAAAAAAAA'`,
    "55000",
  );
  await client.query(`
    INSERT INTO node_command (id, "userId", "nodeId", actor, subject, "startedAt", "endsBy")
    VALUES ('EEEEEEEEEEEEEEEEEEEEEE', 'owner-a', 'node-a1', 'USER', 'hmac-sha256:00 ls', now(), now() + interval '1 hour')`);
  await expectFailure(
    "node_command_shape ran in a shell without naming it",
    `UPDATE node_command SET "ranMode" = 'shell' WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
    "23514",
  );
  await expectFailure(
    "node_command_shape unknown ran mode",
    `UPDATE node_command SET "ranMode" = 'interpreted', "ranShell" = 'sh' WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
    "23514",
  );
  await expectFailure(
    "node_command_shape ran shell without a mode",
    `UPDATE node_command SET "ranShell" = 'sh' WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
    "23514",
  );
  await expectFailure(
    "node_command_shape ran shell that is not an id",
    `UPDATE node_command SET "ranMode" = 'shell', "ranShell" = 'C:\\Windows\\cmd.exe' WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
    "23514",
  );
  await client.query(
    `UPDATE node_command SET "ranMode" = 'direct' WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
  );
  await expectFailure(
    "node_command_transition ran with is set once",
    `UPDATE node_command SET "ranMode" = 'shell', "ranShell" = 'sh' WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
    "55000",
  );
  await client.query(
    `UPDATE node_command SET "cancelRequestedAt" = now() WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
  );
  await expectFailure(
    "node_command_transition cancelRequestedAt cannot be cleared once set",
    `UPDATE node_command SET "cancelRequestedAt" = NULL WHERE id = 'EEEEEEEEEEEEEEEEEEEEEE'`,
    "55000",
  );
  await expectFailure(
    "node_command_transition finished command cannot set cancelRequestedAt",
    `UPDATE node_command SET "cancelRequestedAt" = now() WHERE id = 'AAAAAAAAAAAAAAAAAAAAAA'`,
    "55000",
  );
  await expectFailure(
    "node_command_shape agent without a credential",
    `INSERT INTO node_command (id, "userId", "nodeId", actor, subject, "startedAt", "endsBy")
     VALUES ('CCCCCCCCCCCCCCCCCCCCCC', 'owner-a', 'node-a1', 'AGENT', 'x', now(), now() + interval '1 hour')`,
    "23514",
  );
  await expectFailure(
    "node_command_shape agent with both credentials",
    `INSERT INTO node_command (id, "userId", "nodeId", actor, "agentTokenId", "mcpGrantId", subject, "startedAt", "endsBy")
     VALUES ('CCCCCCCCCCCCCCCCCCCCCC', 'owner-a', 'node-a1', 'AGENT', 'tok-1', 'grant-1', 'x', now(), now() + interval '1 hour')`,
    "23514",
  );
  await client.query(`
    INSERT INTO node_command (id, "userId", "nodeId", actor, "mcpGrantId", subject, "startedAt", "endsBy")
    VALUES ('DDDDDDDDDDDDDDDDDDDDDD', 'owner-a', 'node-a1', 'AGENT', 'grant-1', 'x', now(), now() + interval '1 hour')`);
  await expectFailure(
    "node_audit_event_shape agent with both credentials",
    `INSERT INTO node_audit_event (id, "userId", "nodeId", actor, "agentTokenId", "mcpGrantId", kind, subject, outcome, "startedAt")
     VALUES ('nae-both', 'owner-a', 'node-a1', 'AGENT', 'tok-1', 'grant-1', 'command', 'x', 'completed', now())`,
    "23514",
  );
  await expectFailure(
    "node_command_shape lifetime over 24 h",
    `INSERT INTO node_command (id, "userId", "nodeId", actor, subject, "startedAt", "endsBy")
     VALUES ('BBBBBBBBBBBBBBBBBBBBBB', 'owner-a', 'node-a1', 'USER', 'x', now(), now() + interval '25 hours')`,
    "23514",
  );
  await expectFailure(
    "node_hold_shape",
    `UPDATE node SET "holdNote" = 'switching to the sandbox agent' WHERE id = 'node-a1'`,
    "23514",
  );
  await client.query(
    `UPDATE node SET "holdAt" = now(), "holdNote" = 'sandbox agent' WHERE id = 'node-a3'`,
  );
  await client.query(`UPDATE node SET "holdAt" = NULL, "holdNote" = NULL WHERE id = 'node-a3'`);
  await expectFailure(
    "node_temporary_shape",
    `UPDATE node SET "removeAfterOfflineMs" = 1000 WHERE id = 'node-a1'`,
    "23514",
  );
  await client.query(`
    INSERT INTO fabric (id, "userId", name) VALUES ('fab-a', 'owner-a', 'qsfp-1');
    INSERT INTO fabric_member (id, "userId", "fabricId", "nodeId", ip) VALUES
      ('fm-1', 'owner-a', 'fab-a', 'node-a1', '10.0.0.1'),
      ('fm-2', 'owner-a', 'fab-a', 'node-a2', 'fd00::2')`);
  await expectFailure(
    "fabric_member_shape not an IP literal",
    `INSERT INTO fabric_member (id, "userId", "fabricId", "nodeId", ip) VALUES ('fm-x', 'owner-a', 'fab-a', 'node-a3', 'host.local')`,
    "23514",
  );
  await expectFailure(
    "fabric_member_shape unspecified",
    `INSERT INTO fabric_member (id, "userId", "fabricId", "nodeId", ip) VALUES ('fm-y', 'owner-a', 'fab-a', 'node-a3', '0.0.0.0')`,
    "23514",
  );
  await expectFailure(
    "fabric_member other owner's node",
    `INSERT INTO fabric_member (id, "userId", "fabricId", "nodeId", ip) VALUES ('fm-z', 'owner-a', 'fab-a', 'node-b1', '10.0.0.9')`,
    "23503",
  );
  await expectFailure(
    "fabric_shape",
    `INSERT INTO fabric (id, "userId", name) VALUES ('fab-bad', 'owner-a', 'Bad Name')`,
    "23514",
  );
  // The shared fabric-IP vectors (TS isFabricIp, Rust is_fabric_ip) agree with the database.
  const fabricVectors = JSON.parse(
    await readFile(
      new URL("../../../apps/cli/tests/fixtures/relay-4.0/rules/fabric-ip.json", import.meta.url),
      "utf8",
    ),
  );
  for (const [list, expected] of [
    [fabricVectors.valid, true],
    [fabricVectors.invalid, false],
  ])
    for (const value of list) {
      const { rows } = await client.query("SELECT wsmp_is_fabric_ip($1) AS ok", [value]);
      if (rows[0]?.ok !== expected) {
        failures += 1;
        process.stderr.write(`✗ wsmp_is_fabric_ip(${JSON.stringify(value)}) is not ${expected}\n`);
      }
    }
  // A running multi-node instance pins its fabric and its members' addresses.
  await client.query(`UPDATE runtime_instance SET "fabricId" = 'fab-a' WHERE id = 'inst-m'`);
  await expectFailure(
    "fabric_member_in_use address",
    `UPDATE fabric_member SET ip = '10.0.0.22' WHERE id = 'fm-2'`,
    "WMPP1",
  );
  await expectFailure(
    "fabric_member_in_use leave",
    `DELETE FROM fabric_member WHERE id = 'fm-2'`,
    "WMPP1",
  );
  await expectFailure(
    "runtime_instance fabric restrict",
    `DELETE FROM fabric WHERE id = 'fab-a'`,
    "WMPP1",
  );
  await expectFailure(
    "runtime_instance_shape fabric while stopped",
    `UPDATE runtime_instance SET phase = 'STOPPED' WHERE id = 'inst-m'`,
    "23514",
  );
  // A member the instance does not use (no rank of it on node-a1) may change.
  await client.query(`UPDATE fabric_member SET ip = '10.0.0.11' WHERE id = 'fm-1'`);
  await client.query(`UPDATE runtime_instance SET "fabricId" = NULL WHERE id = 'inst-m'`);
  await client.query(`UPDATE fabric_member SET ip = 'fd00::22' WHERE id = 'fm-2'`);
  // Temporary nodes up to 30 days (beyond int4 milliseconds).
  await client.query(`UPDATE node SET "removeAfterOfflineMs" = 2592000000 WHERE id = 'node-a3'`);
  await client.query(`UPDATE node SET "removeAfterOfflineMs" = NULL WHERE id = 'node-a3'`);
  await expectFailure(
    "node_hold_profile_owner unknown profile",
    `UPDATE node SET "holdAt" = now(), "holdProfileId" = 'no-such-profile' WHERE id = 'node-a3'`,
    "23514",
  );
  await expectFailure(
    "node_trust_lower_shape",
    `UPDATE node SET "trustLowerRequestedAt" = now() WHERE id = 'node-a1'`,
    "23514",
  );
  // A person's lowering, then the node's confirmation: the request time clears, who asked stays
  // (the shape every report and hello after a lowering writes).
  await client.query(
    `UPDATE node SET "trustLowerRequestedAt" = now(), "trustLowerRequestedBy" = 'owner-a' WHERE id = 'node-a1'`,
  );
  await client.query(
    `UPDATE node SET trust = 'RELAY', "trustLowerRequestedAt" = NULL WHERE id = 'node-a1'`,
  );
  await client.query(
    `UPDATE node SET trust = 'FULL', "trustLowerRequestedBy" = NULL WHERE id = 'node-a1'`,
  );
  await client.query(`
    INSERT INTO node_enrollment_code (id, "userId", "codePrefix", "codeDigest", "expiresAt") VALUES
      ('code-1', 'owner-a', 'ABCDEFGH', ${HEX("e")}, now() + interval '1 hour')`);
  await expectFailure(
    "node_enrollment_use_shape owner",
    `INSERT INTO node_enrollment_use (id, "userId", "codeId", "nodeId") VALUES ('use-x', 'owner-a', 'code-1', 'node-b1')`,
    "23514",
  );
  await client.query(`
    UPDATE node_enrollment_code SET "usedCount" = 1, "lastUsedAt" = now() WHERE id = 'code-1';
    INSERT INTO node_enrollment_use (id, "userId", "codeId", "nodeId") VALUES ('use-1', 'owner-a', 'code-1', 'node-a1')`);
  await expectFailure(
    "node_enrollment_code_shape max uses",
    `UPDATE node_enrollment_code SET "usedCount" = 2 WHERE id = 'code-1'`,
    "23514",
  );
  await client.query(`
    INSERT INTO node_enrollment_code (id, "userId", "codePrefix", "codeDigest", "expiresAt", "maxUses", labels) VALUES
      ('code-m', 'owner-a', 'ABCDEFGH', ${HEX("d")}, now() + interval '1 hour', 3, '{gpu}')`);
  await expectFailure(
    "node_enrollment_code_use one at a time",
    `UPDATE node_enrollment_code SET "usedCount" = 2, "lastUsedAt" = now() WHERE id = 'code-m'`,
    "55000",
  );
  await client.query(`UPDATE node_enrollment_code SET "revokedAt" = now() WHERE id = 'code-m'`);
  await expectFailure(
    "node_enrollment_code_use revoked",
    `UPDATE node_enrollment_code SET "usedCount" = 1, "lastUsedAt" = now() WHERE id = 'code-m'`,
    "55000",
  );
  await expectFailure(
    "node_enrollment_code_shape replace is single-use",
    `INSERT INTO node_enrollment_code (id, "userId", "codePrefix", "codeDigest", "expiresAt", "maxUses", "replaceNodeId") VALUES
      ('code-r', 'owner-a', 'ABCDEFGH', ${HEX("c")}, now() + interval '1 hour', 2, 'node-a1')`,
    "23514",
  );
  await expectFailure(
    "node_enrollment_code_shape max 50",
    `INSERT INTO node_enrollment_code (id, "userId", "codePrefix", "codeDigest", "expiresAt", "maxUses") VALUES
      ('code-51', 'owner-a', 'ABCDEFGH', ${HEX("b")}, now() + interval '1 hour', 51)`,
    "23514",
  );
  await expectFailure(
    "node_enrollment_code_shape ttl",
    `INSERT INTO node_enrollment_code (id, "userId", "codePrefix", "codeDigest", "expiresAt") VALUES
      ('code-2', 'owner-a', 'ABCDEFGH', ${HEX("f")}, now() + interval '8 days')`,
    "23514",
  );
  await client.query(`
    INSERT INTO node_credential (id, "userId", "nodeId", "lookupPrefix", "secretDigest", "identityPublicKey")
    VALUES ('cred-1', 'owner-a', 'node-a1', 'lp-1', 'sd-1', 'key')`);
  await expectFailure(
    "node_credential_one_active",
    `INSERT INTO node_credential (id, "userId", "nodeId", "lookupPrefix", "secretDigest", "identityPublicKey")
     VALUES ('cred-2', 'owner-a', 'node-a1', 'lp-2', 'sd-2', 'key')`,
    "23505",
  );
  await expectFailure(
    "queued_node_command_shape without the agent's credential",
    `INSERT INTO queued_node_command (id, "userId", "nodeId", command, "expiresAt")
     VALUES ('q-0', 'owner-a', 'node-a1', 'sudo apt install x', now() + interval '1 day')`,
    "23514",
  );
  await expectFailure(
    "queued_node_command_shape with both credentials",
    `INSERT INTO queued_node_command (id, "userId", "nodeId", "agentTokenId", "mcpGrantId", command, "expiresAt")
     VALUES ('q-0', 'owner-a', 'node-a1', 'tok-1', 'grant-1', 'sudo apt install x', now() + interval '1 day')`,
    "23514",
  );
  await client.query(`
    INSERT INTO queued_node_command (id, "userId", "nodeId", "mcpGrantId", command, "expiresAt")
    VALUES ('q-1', 'owner-a', 'node-a1', 'grant-1', 'sudo apt install x', now() + interval '1 day')`);
  await client.query(
    `UPDATE queued_node_command SET state = 'DISMISSED', "decidedAt" = now(), "decidedBy" = 'owner-a' WHERE id = 'q-1'`,
  );
  await expectFailure(
    "queued_node_command_transition",
    `UPDATE queued_node_command SET state = 'RUN' WHERE id = 'q-1'`,
    "55000",
  );
  // An agent withdraws its own QUEUED command, naming its credential; it is decided once too.
  await client.query(`
    INSERT INTO queued_node_command (id, "userId", "nodeId", "agentTokenId", command, "expiresAt")
    VALUES ('q-2', 'owner-a', 'node-a1', 'tok-1', 'sudo apt install x', now() + interval '1 day')`);
  await expectFailure(
    "queued_node_command_shape withdrawn without who decided",
    `UPDATE queued_node_command SET state = 'WITHDRAWN', "decidedAt" = now() WHERE id = 'q-2'`,
    "23514",
  );
  await client.query(
    `UPDATE queued_node_command SET state = 'WITHDRAWN', "decidedAt" = now(), "decidedBy" = 'tok-1' WHERE id = 'q-2'`,
  );
  await expectFailure(
    "queued_node_command_transition after a withdrawal",
    `UPDATE queued_node_command SET state = 'DISMISSED', "decidedBy" = 'owner-a' WHERE id = 'q-2'`,
    "55000",
  );

  // ── runtimes ──
  await expectFailure(
    "runtime_kind_shape_check",
    `INSERT INTO runtime (id, "userId", slug, name, kind, origin) VALUES ('rt-x', 'owner-a', 'x', 'X', 'ALWAYS_ON', 'SERVER')`,
    "23514",
  );
  await expectFailure(
    "runtime slug shaped like a handle",
    `INSERT INTO runtime (id, "userId", slug, name, kind, origin) VALUES ('rt-y', 'owner-a', 'i-abcdefabcdef', 'Y', 'STARTABLE', 'SERVER')`,
    "23514",
  );
  await expectFailure(
    "runtime_version_derived_columns",
    `INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType") VALUES
      ('v-bad', 'rt-s', 9, 'USER', 'owner-a', ${HEX("9")}, ${HEX("9")}, ${STARTABLE}, 'OPENAI', 'SGLANG', 'LLM')`,
    "23514",
  );
  // a service: startable, no api/engine/modelType/models
  await client.query(`
    INSERT INTO runtime (id, "userId", slug, name, kind, origin) VALUES
      ('rt-svc', 'owner-a', 'sandbox-agent', 'Sandbox agent', 'STARTABLE', 'SERVER');
    INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec) VALUES
      ('v-svc1', 'rt-svc', 1, 'USER', 'owner-a', ${HEX("5")}, ${HEX("5")}, '{"launch":{}}')`);
  await expectFailure(
    "runtime_version_derived_columns service with a model type",
    `INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, "modelType") VALUES
      ('v-svc2', 'rt-svc', 2, 'USER', 'owner-a', ${HEX("5")}, ${HEX("5")}, '{"launch":{}}', 'LLM')`,
    "23514",
  );
  await expectFailure(
    "runtime_version_immutable",
    `UPDATE runtime_version SET note = 'edited' WHERE id = 'v-s1'`,
    "55000",
  );
  await expectFailure(
    "version numbers increase",
    `INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType") VALUES
      ('v-old', 'rt-s', 2, 'USER', 'owner-a', ${HEX("8")}, ${HEX("8")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM')`,
    "23514",
  );
  await expectFailure(
    "runtime_version_advanced_check",
    `INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType", advanced) VALUES
      ('v-adv', 'rt-s', 10, 'USER', 'owner-a', ${HEX("7")}, ${HEX("7")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM',
       '{"restartBudget": 1000}')`,
    "23514",
  );
  await expectFailure(
    "runtime_version_limits_check",
    `INSERT INTO runtime_version (id, "runtimeId", version, editor, "editorUserId", "contentHash",
      "launchHash", spec, api, engine, "modelType", "kvFullThreshold") VALUES
      ('v-lim', 'rt-s', 11, 'USER', 'owner-a', ${HEX("6")}, ${HEX("6")}, ${STARTABLE}, 'OPENAI', 'VLLM', 'LLM', 1.5)`,
    "23514",
  );
  await expectFailure(
    "runtime_current_version_consistency",
    `UPDATE runtime SET "currentVersionId" = 'v-c1' WHERE id = 'rt-s'`,
    "23514",
  );
  await expectFailure(
    "runtime_one_always_on_instance",
    `INSERT INTO runtime_instance (id, "userId", "runtimeId", "versionId", "launchVersionId", handle,
      "startedBy", phase) VALUES ('inst-a2', 'owner-a', 'rt-a', 'v-a1', 'v-a1', 'llama-two', 'USER', 'READY')`,
    "23505",
  );
  await expectFailure(
    "runtime_instance_launch_version",
    `UPDATE runtime_instance SET "versionId" = 'v-s3' WHERE id = 'inst-m'`,
    "23514",
  );
  await expectFailure(
    "instance_rank_reserved_port",
    `INSERT INTO instance_rank (id, "instanceId", "nodeId", "unitName", rank, resources, port) VALUES
      ('rank-x', 'inst-w', 'node-a2', 'wsmp-i-bbbbbbbbbbbb-r1', 1, '{}', 30001)`,
    "23505",
  );
  await expectFailure(
    "instance_rank_claim_shape",
    `UPDATE instance_rank SET claim = 'HELD_UNKNOWN' WHERE id = 'rank-w0'`,
    "23514",
  );
  await expectFailure(
    "instance_rank_bounds a replaced run's claim without all of its parts",
    `UPDATE instance_rank SET "prevPort" = 30005 WHERE id = 'rank-w0'`,
    "23514",
  );
  await expectFailure(
    "instance_rank_bounds a replaced run's port out of range",
    `UPDATE instance_rank SET "prevResources" = '{}', "prevPort" = 80, "prevGeneration" = 0
      WHERE id = 'rank-w0'`,
    "23514",
  );
  await expectFailure(
    "instance_rank_bounds a negative stopped-through run",
    `UPDATE instance_rank SET "stoppedThroughRun" = -1 WHERE id = 'rank-w0'`,
    "23514",
  );
  await expectFailure(
    "instance_step_shape head address",
    `UPDATE instance_step SET "headAddr" = '' WHERE id = 'step-m1'`,
    "23514",
  );
  await expectFailure(
    "instance_step_shape may have run without an attempt",
    `UPDATE instance_step SET "mayHaveRun" = true WHERE id = 'step-m1'`,
    "23514",
  );
  // A counted dispatch may have run; then it stays so.
  await client.query(`
    INSERT INTO instance_step (id, "instanceId", "nodeId", rank, phase, sequence, generation, intent,
      "intentHash", state, attempts, "mayHaveRun", "errorCode") VALUES
      ('step-w0', 'inst-w', 'node-a3', 0, 'START', 120, 1, '{}', ${HEX("c")}, 'FAILED', 2, true,
       'bad_job')`);
  await expectFailure(
    "instance_step_may_have_run cleared",
    `UPDATE instance_step SET "mayHaveRun" = false WHERE id = 'step-w0'`,
    "55000",
    /a step that may have run stays so/,
  );
  await expectFailure(
    "instance_rank_claim_shape released without proof on a held claim",
    `UPDATE instance_rank SET "releasedUnprovenAt" = now(), "releasedUnprovenBy" = 'owner-a' WHERE id = 'rank-w0'`,
    "23514",
  );
  await expectFailure(
    "claim_release_request_shape without the agent's credential",
    `INSERT INTO claim_release_request (id, "userId", "rankId", "pendingRankId", findings, "expiresAt")
     VALUES ('crr-0', 'owner-a', 'rank-w0', 'rank-w0', 'checked', now() + interval '1 day')`,
    "23514",
  );
  await client.query(`
    INSERT INTO claim_release_request (id, "userId", "rankId", "pendingRankId", "agentTokenId", findings, "expiresAt")
    VALUES ('crr-1', 'owner-a', 'rank-w0', 'rank-w0', 'tok-1', 'checked', now() + interval '1 day')`);
  await expectFailure(
    "claim_release_request one pending per claim",
    `INSERT INTO claim_release_request (id, "userId", "rankId", "pendingRankId", "agentTokenId", findings, "expiresAt")
     VALUES ('crr-2', 'owner-a', 'rank-w0', 'rank-w0', 'tok-1', 'again', now() + interval '1 day')`,
    "23505",
  );
  await client.query(
    `UPDATE claim_release_request SET state = 'DECLINED', "pendingRankId" = NULL, "decidedAt" = now(), "decidedBy" = 'owner-a' WHERE id = 'crr-1'`,
  );
  await expectFailure(
    "claim_release_request_transition",
    `UPDATE claim_release_request SET state = 'APPROVED' WHERE id = 'crr-1'`,
    "55000",
  );
  await expectFailure(
    "instance_step_shape cancelled after dispatch",
    `UPDATE instance_step SET attempts = 1, state = 'CANCELLED' WHERE id = 'step-m1'`,
    "23514",
  );
  await expectFailure(
    "instance_step_operator_shape",
    `UPDATE instance_step SET "operatorTerminalId" = 'term' WHERE id = 'step-m1'`,
    "23514",
  );
  await expectFailure(
    "execution_target_kind_source_xor_check",
    `INSERT INTO execution_target (id, "userId", kind, "instanceId") VALUES ('t-bad', 'owner-a', 'INSTANCE_MODEL', 'inst-m')`,
    "23514",
  );
  await expectFailure(
    "execution_target_identity_immutable",
    `UPDATE execution_target SET "runtimeModelId" = 'rm-a' WHERE id = 't-m'`,
    "55000",
  );
  await expectFailure(
    "execution_target pairs a model of the instance's runtime",
    `INSERT INTO execution_target (id, "userId", kind, "instanceId", "runtimeModelId") VALUES
      ('t-cross', 'owner-a', 'INSTANCE_MODEL', 'inst-m', 'rm-a')`,
    "23514",
  );

  // ── profiles ──
  await client.query(`
    INSERT INTO profile (id, "userId", slug, name, editor, "editorUserId") VALUES
      ('prof-a', 'owner-a', 'day', 'Day', 'USER', 'owner-a');
    INSERT INTO profile_node ("profileId", "nodeId") VALUES ('prof-a', 'node-a2');`);
  await client.query(`
    INSERT INTO profile (id, "userId", slug, name, editor, "editorUserId") VALUES
      ('prof-b-hold', 'owner-b', 'night', 'Night', 'USER', 'owner-b')`);
  await expectFailure(
    "node_hold_profile_owner another owner's profile",
    `UPDATE node SET "holdAt" = now(), "holdProfileId" = 'prof-b-hold' WHERE id = 'node-a3'`,
    "23514",
  );
  await client.query(
    `UPDATE node SET "holdAt" = now(), "holdProfileId" = 'prof-a' WHERE id = 'node-a3'`,
  );
  await client.query(
    `UPDATE node SET "holdAt" = NULL, "holdProfileId" = NULL WHERE id = 'node-a3'`,
  );
  await expectFailure(
    "profile_owner_consistency node",
    `INSERT INTO profile_node ("profileId", "nodeId") VALUES ('prof-a', 'node-b1')`,
    "23514",
  );
  await expectFailure(
    "profile_owner_consistency item version",
    `INSERT INTO profile_item (id, "profileId", position, "runtimeId", "versionId") VALUES
      ('item-bad', 'prof-a', 0, 'rt-s', 'v-a1')`,
    "23514",
  );
  await client.query(`
    INSERT INTO profile_item (id, "profileId", position, "runtimeId", "versionId", "nodeIds") VALUES
      ('item-a', 'prof-a', 0, 'rt-a', 'v-a1', ARRAY['node-a2'])`);

  // ── pools ──
  await expectFailure(
    "pool_advanced_overrides_check key",
    `UPDATE pool_advanced SET overrides = '{"unknownKey": true}' WHERE "poolId" = 'pool-a'`,
    "23514",
  );
  await expectFailure(
    "pool_advanced_overrides_check bound",
    `UPDATE pool_advanced SET overrides = '{"affinity": {"ttlSeconds": 5}}' WHERE "poolId" = 'pool-a'`,
    "23514",
  );
  await client.query(
    `UPDATE pool_advanced SET overrides = '{"affinity": {"ttlSeconds": 600, "enabled": null}, "protocolAdaptation": true}', "maxWaitMs" = 5000 WHERE "poolId" = 'pool-a'`,
  );
  await expectFailure(
    "pool_routing_policy_check",
    `UPDATE pool_routing SET "keptSlots" = -1 WHERE "poolId" = 'pool-a'`,
    "23514",
  );
  await expectFailure(
    "pool_member_kind_shape_check",
    `INSERT INTO pool_member (id, "poolId", kind) VALUES ('m-bad', 'pool-a', 'LOCAL')`,
    "23514",
  );
  await expectFailure(
    "pool_owner_immutable",
    `UPDATE pool SET "userId" = 'owner-b' WHERE id = 'pool-a'`,
    "55000",
  );
  // contributed members: owner-b's served model needs a can-contribute share
  await client.query(`
    INSERT INTO runtime (id, "userId", slug, name, kind, origin) VALUES
      ('rt-b', 'owner-b', 'mistral', 'Mistral', 'STARTABLE', 'SERVER');
    INSERT INTO runtime_model (id, "userId", "runtimeId", "upstreamModelId", type) VALUES
      ('rm-b', 'owner-b', 'rt-b', 'mistral', 'LLM'),
      ('rm-b-stt', 'owner-b', 'rt-b', 'whisper', 'TRANSCRIPTION');`);
  await expectFailure(
    "pool_member_source without share",
    `INSERT INTO pool_member (id, "poolId", kind, "runtimeModelId") VALUES ('m-b', 'pool-a', 'LOCAL', 'rm-b')`,
    "23514",
  );
  await client.query(`
    INSERT INTO share (id, "poolId", "ownerUserId", "granteeUserId", "canUse", "canContribute")
    VALUES ('share-b', 'pool-a', 'owner-a', 'owner-b', true, true);
    INSERT INTO pool_member (id, "poolId", kind, "runtimeModelId", "shareId")
    VALUES ('m-b', 'pool-a', 'LOCAL', 'rm-b', 'share-b');`);
  await expectFailure(
    "pool_member_source type",
    `INSERT INTO pool_member (id, "poolId", kind, "runtimeModelId", "shareId") VALUES
      ('m-b-stt', 'pool-a', 'LOCAL', 'rm-b-stt', 'share-b')`,
    "23514",
  );
  await client.query(
    `UPDATE pool_routing SET "ownHardwareOnly" = true WHERE "poolId" = 'pool-vision'`,
  );
  await client.query(`
    INSERT INTO share (id, "poolId", "ownerUserId", "granteeUserId", "canContribute", "canUse")
    VALUES ('share-v', 'pool-vision', 'owner-a', 'owner-b', true, false)`);
  await expectFailure(
    "pool_member_source own hardware only",
    `INSERT INTO pool_member (id, "poolId", kind, "runtimeModelId", "shareId") VALUES
      ('m-v', 'pool-vision', 'LOCAL', 'rm-b', 'share-v')`,
    "23514",
  );
  await expectFailure(
    "share_permission_shape",
    `UPDATE share SET "canUse" = false, "canContribute" = false WHERE id = 'share-b'`,
    "23514",
  );
  await expectFailure(
    "share_shape",
    `INSERT INTO share (id, "poolId", "ownerUserId", "granteeUserId") VALUES ('share-self', 'pool-a', 'owner-a', 'owner-a')`,
    "23514",
  );
  // share invites
  await expectFailure(
    "share_invite_shape e-mail",
    `INSERT INTO share_invite (id, "poolId", "ownerUserId", email, "tokenDigest", "expiresAt")
     VALUES ('inv-bad', 'pool-a', 'owner-a', 'New@Example.test', ${HEX("a")}, now() + interval '7 days')`,
    "23514",
  );
  // A new invite starts pending: no forged acceptance (or revocation) on INSERT.
  for (const [label, columns, values] of [
    ["accepted", `"acceptedAt", "shareId"`, `now(), 'share-b'`],
    ["revoked", `"revokedAt"`, `now()`],
  ]) {
    await expectFailure(
      `share_invite_starts_pending ${label}`,
      `INSERT INTO share_invite (id, "poolId", "ownerUserId", email, "tokenDigest", "expiresAt", ${columns})
       VALUES ('inv-forged', 'pool-a', 'owner-a', 'f@example.test', ${HEX("9")}, now() + interval '7 days', ${values})`,
      "23514",
      /starts pending/,
    );
  }
  await client.query(`
    INSERT INTO share_invite (id, "poolId", "ownerUserId", email, "tokenDigest", "expiresAt")
    VALUES ('inv-1', 'pool-a', 'owner-a', 'b@example.test', ${HEX("a")}, now() + interval '7 days')`);
  await expectFailure(
    "share_invite_transition identity",
    `UPDATE share_invite SET email = 'c@example.test' WHERE id = 'inv-1'`,
    "55000",
  );
  await expectFailure(
    "share_invite_transition accepted share",
    `UPDATE share_invite SET "acceptedAt" = now(), "shareId" = 'share-v' WHERE id = 'inv-1'`,
    "23514",
  );
  await client.query(
    `UPDATE share_invite SET "acceptedAt" = now(), "shareId" = 'share-b' WHERE id = 'inv-1'`,
  );
  await expectFailure(
    "share_invite_transition final",
    `UPDATE share_invite SET "canContribute" = true WHERE id = 'inv-1'`,
    "55000",
  );
  await expectFailure(
    "share_invite_transition final token",
    `UPDATE share_invite SET "tokenDigest" = ${HEX("b")} WHERE id = 'inv-1'`,
    "55000",
  );
  await expectFailure(
    "share_invite_transition final sign-up claim",
    `UPDATE share_invite SET "signupClaimedAt" = now(), "signupClaimedEmail" = 'x@example.test' WHERE id = 'inv-1'`,
    "55000",
  );
  // The accepted invite is history: the same e-mail may be invited again, once while pending,
  // and resend rotates the token and expiry of the pending one.
  await client.query(`
    INSERT INTO share_invite (id, "poolId", "ownerUserId", email, "tokenDigest", "expiresAt")
    VALUES ('inv-2', 'pool-a', 'owner-a', 'b@example.test', ${HEX("c")}, now() + interval '7 days')`);
  await expectFailure(
    "share_invite_one_pending",
    `INSERT INTO share_invite (id, "poolId", "ownerUserId", email, "tokenDigest", "expiresAt")
     VALUES ('inv-3', 'pool-a', 'owner-a', 'b@example.test', ${HEX("d")}, now() + interval '7 days')`,
    "23505",
  );
  await expectFailure(
    "share_invite_transition expiry without a new link",
    `UPDATE share_invite SET "expiresAt" = now() + interval '14 days' WHERE id = 'inv-2'`,
    "55000",
  );
  await expectFailure(
    "share_invite_expiry beyond 30 days",
    `UPDATE share_invite SET "tokenDigest" = ${HEX("f")}, "expiresAt" = now() + interval '31 days' WHERE id = 'inv-2'`,
    "23514",
  );
  await client.query(
    `UPDATE share_invite SET "tokenDigest" = ${HEX("e")}, "expiresAt" = now() + interval '14 days' WHERE id = 'inv-2'`,
  );
  // An invite-link sign-up reserves the pending invite.
  await expectFailure(
    "share_invite_shape claim without its e-mail",
    `UPDATE share_invite SET "signupClaimedAt" = now() WHERE id = 'inv-2'`,
    "23514",
  );
  await expectFailure(
    "share_invite_shape claim e-mail not normalized",
    `UPDATE share_invite SET "signupClaimedAt" = now(), "signupClaimedEmail" = 'X@Example.test' WHERE id = 'inv-2'`,
    "23514",
  );
  await client.query(
    `UPDATE share_invite SET "signupClaimedAt" = now(), "signupClaimedEmail" = 'x@example.test' WHERE id = 'inv-2'`,
  );
  await client.query(`UPDATE share_invite SET "revokedAt" = now() WHERE id = 'inv-2'`);
  await expectFailure(
    "share_invite_transition final claim release",
    `UPDATE share_invite SET "signupClaimedAt" = NULL, "signupClaimedEmail" = NULL WHERE id = 'inv-2'`,
    "55000",
  );
  await client.query(`
    INSERT INTO share_invite (id, "poolId", "ownerUserId", email, "tokenDigest", "expiresAt")
    VALUES ('inv-3', 'pool-a', 'owner-a', 'b@example.test', ${HEX("d")}, now() + interval '7 days')`);
  // Runtime invites: exactly one target, no pool settings, accepted only into a share of the
  // invite's runtime, one pending per runtime and e-mail, the runtime's owner only.
  await expectFailure(
    "share_invite_target_shape no target",
    `INSERT INTO share_invite (id, "ownerUserId", email, "tokenDigest", "expiresAt")
     VALUES ('inv-none', 'owner-a', 'b@example.test', ${HEX("1")}, now() + interval '7 days')`,
    "23514",
    /share_invite_target_shape/,
  );
  await expectFailure(
    "share_invite_target_shape both targets",
    `INSERT INTO share_invite (id, "poolId", "runtimeId", "ownerUserId", email, "tokenDigest", "expiresAt")
     VALUES ('inv-both', 'pool-a', 'rt-s', 'owner-a', 'r@example.test', ${HEX("2")}, now() + interval '7 days')`,
    "23514",
    /share_invite_target_shape/,
  );
  await expectFailure(
    "share_invite_target_shape runtime settings",
    `INSERT INTO share_invite (id, "runtimeId", "ownerUserId", email, "tokenDigest", "expiresAt", "canContribute")
     VALUES ('inv-rset', 'rt-s', 'owner-a', 'r@example.test', ${HEX("3")}, now() + interval '7 days', true)`,
    "23514",
    /share_invite_target_shape/,
  );
  await expectFailure(
    "share_invite runtime of another owner",
    `INSERT INTO share_invite (id, "runtimeId", "ownerUserId", email, "tokenDigest", "expiresAt")
     VALUES ('inv-rown', 'rt-b', 'owner-a', 'r@example.test', ${HEX("4")}, now() + interval '7 days')`,
    "23503",
  );
  await client.query(`
    INSERT INTO share_invite (id, "runtimeId", "ownerUserId", email, "tokenDigest", "expiresAt")
    VALUES ('inv-r1', 'rt-s', 'owner-a', 'b@example.test', ${HEX("5")}, now() + interval '7 days')`);
  await expectFailure(
    "share_invite_one_pending_runtime",
    `INSERT INTO share_invite (id, "runtimeId", "ownerUserId", email, "tokenDigest", "expiresAt")
     VALUES ('inv-r2', 'rt-s', 'owner-a', 'b@example.test', ${HEX("6")}, now() + interval '7 days')`,
    "23505",
    /share_invite_one_pending_runtime/,
  );
  // The same e-mail may have a pending invite to the pool and to the runtime at once.
  await expectValue(
    "share_invite pending per target",
    `SELECT count(*) FROM share_invite WHERE email = 'b@example.test' AND "acceptedAt" IS NULL AND "revokedAt" IS NULL`,
    2,
  );
  await expectFailure(
    "share_invite_transition runtime identity",
    `UPDATE share_invite SET "runtimeId" = 'rt-c' WHERE id = 'inv-r1'`,
    "55000",
  );
  await client.query(`
    INSERT INTO runtime_share (id, "runtimeId", "ownerUserId", "granteeUserId") VALUES
      ('rsh-b', 'rt-s', 'owner-a', 'owner-b'), ('rsh-c', 'rt-c', 'owner-a', 'owner-b')`);
  await expectFailure(
    "share_invite_starts_pending accepted runtime invite",
    `INSERT INTO share_invite (id, "runtimeId", "ownerUserId", email, "tokenDigest", "expiresAt", "acceptedAt", "runtimeShareId")
     VALUES ('inv-rforged', 'rt-s', 'owner-a', 'f@example.test', ${HEX("8")}, now() + interval '7 days', now(), 'rsh-b')`,
    "23514",
    /starts pending/,
  );
  await expectFailure(
    "share_invite_target_shape runtime invite names a pool share",
    `UPDATE share_invite SET "acceptedAt" = now(), "shareId" = 'share-b', "runtimeShareId" = 'rsh-b' WHERE id = 'inv-r1'`,
    "23514",
    /share_invite_target_shape/,
  );
  await expectFailure(
    "share_invite_transition accepted runtime share without one",
    `UPDATE share_invite SET "acceptedAt" = now() WHERE id = 'inv-r1'`,
    "23514",
    /share of its runtime/,
  );
  await expectFailure(
    "share_invite_transition accepted runtime share of another runtime",
    `UPDATE share_invite SET "acceptedAt" = now(), "runtimeShareId" = 'rsh-c' WHERE id = 'inv-r1'`,
    "23514",
    /share of its runtime/,
  );
  await expectFailure(
    "share_invite_target_shape pool invite names a runtime share",
    `UPDATE share_invite SET "acceptedAt" = now(), "shareId" = 'share-b', "runtimeShareId" = 'rsh-b' WHERE id = 'inv-3'`,
    "23514",
    /share_invite_target_shape/,
  );
  await client.query(
    `UPDATE share_invite SET "acceptedAt" = now(), "runtimeShareId" = 'rsh-b' WHERE id = 'inv-r1'`,
  );
  await expectFailure(
    "share_invite_transition final runtime share",
    `UPDATE share_invite SET "runtimeShareId" = 'rsh-c' WHERE id = 'inv-r1'`,
    "55000",
  );
  // Deleting the runtime share keeps the accepted invite as history (the link is nulled).
  await client.query(`DELETE FROM runtime_share WHERE id = 'rsh-b'`); // policy: bounded-delete
  await expectValue(
    "share_invite runtime share deleted",
    `SELECT count(*) FROM share_invite WHERE id = 'inv-r1' AND "runtimeShareId" IS NULL AND "acceptedAt" IS NOT NULL`,
    1,
  );
  // Deleting the runtime removes its invites.
  await client.query(`
    INSERT INTO runtime (id, "userId", slug, name, kind, origin) VALUES
      ('rt-gone', 'owner-a', 'gone', 'Gone', 'STARTABLE', 'SERVER');
    INSERT INTO share_invite (id, "runtimeId", "ownerUserId", email, "tokenDigest", "expiresAt")
    VALUES ('inv-gone', 'rt-gone', 'owner-a', 'g@example.test', ${HEX("7")}, now() + interval '7 days')`);
  await client.query(`DELETE FROM runtime WHERE id = 'rt-gone'`); // policy: bounded-delete
  await expectValue(
    "share_invite runtime delete cascades",
    `SELECT count(*) FROM share_invite WHERE id = 'inv-gone'`,
    0,
  );
  // sidecars
  await expectFailure(
    "pool_sidecar_target_check self",
    `INSERT INTO pool_sidecar (id, "poolId", input, "targetPoolId") VALUES ('sc-self', 'pool-a', 'IMAGE', 'pool-a')`,
    "23514",
  );
  await expectFailure(
    "pool_sidecar_target_check type",
    `INSERT INTO pool_sidecar (id, "poolId", input, "targetPoolId") VALUES ('sc-type', 'pool-a', 'AUDIO', 'pool-vision')`,
    "23514",
  );
  await client.query(`
    INSERT INTO pool_sidecar (id, "poolId", input, "targetPoolId") VALUES
      ('sc-img', 'pool-a', 'IMAGE', 'pool-vision'),
      ('sc-stt', 'pool-a', 'AUDIO', 'pool-stt')`);
  await expectFailure(
    "pool_sidecar_target_check chain",
    `INSERT INTO pool_sidecar (id, "poolId", input, "targetPoolId") VALUES ('sc-chain', 'pool-stt', 'IMAGE', 'pool-a')`,
    "23514",
  );
  // routing rules
  await client.query(`
    INSERT INTO pool_routing_rule (id, "poolId", position, metric, op, threshold, effect, "memberId", exclude)
    VALUES ('rule-target', 'pool-a', 0, 'node.cpu', '>', 90, 'avoid', 'member-a', false),
           ('rule-exclude', 'pool-a', 1, 'node.cpu', '>', 95, 'full', 'member-a', true)`);
  // API keys
  await client.query(`
    INSERT INTO api_key (id, "userId", name, "lookupPrefix", "secretDigest") VALUES
      ('key-b', 'owner-b', 'B', 'wsmp_b_lookup', ${HEX("5")});
    INSERT INTO api_key_pool ("apiKeyId", "poolId") VALUES ('key-b', 'pool-a');`);
  await expectFailure(
    "api_key_pool_access",
    `INSERT INTO api_key_pool ("apiKeyId", "poolId") VALUES ('key-b', 'pool-stt')`,
    "23514",
  );

  await expectFailure(
    "api_key_kind_shape refuses SQL NULL scopes on a KEY",
    `UPDATE api_key SET "oauthScopes" = NULL WHERE id = 'key-b'`,
    "23514",
    /api_key_kind_shape/,
  );

  // ── fences (writer class M) ──
  await app.connect();
  await app.query("SET wsmp.fences = ''");
  try {
    await app.query(
      `INSERT INTO pool (id, "userId", slug, name, "modelType") VALUES ('pool-f', 'owner-a', 'f', 'F', 'LLM')`,
    );
    failures += 1;
    process.stderr.write("✗ graph write without the owner fence succeeded\n");
  } catch (error) {
    if (error?.code !== "WMPF4") {
      failures += 1;
      process.stderr.write(`✗ owner fence: expected WMPF4, got ${error?.code}\n`);
    }
  }
  await app.query("BEGIN");
  await app.query("SELECT wsmp_acquire_fences(ARRAY['00:owner:owner-a'], true)");
  await app.query(
    `INSERT INTO pool (id, "userId", slug, name, "modelType") VALUES ('pool-f', 'owner-a', 'f', 'F', 'LLM')`,
  );
  await app.query(`UPDATE pool_routing SET "keptSlots" = 2 WHERE "poolId" = 'pool-f'`);
  await app.query("COMMIT");
  await app.query("BEGIN");
  await app.query("SELECT wsmp_acquire_fences(ARRAY['00:owner:owner-a'], true)");
  try {
    await app.query(`UPDATE pool_routing SET "keptSlots" = 3 WHERE "poolId" = 'pool-a'`);
    failures += 1;
    process.stderr.write("✗ pool policy change without the capacity-policy fence succeeded\n");
  } catch (error) {
    if (error?.code !== "WMPF4") {
      failures += 1;
      process.stderr.write(`✗ policy fence: expected WMPF4, got ${error?.code}\n`);
    }
  }
  await app.query("ROLLBACK");
  await app.query("BEGIN");
  await app.query(
    "SELECT wsmp_acquire_fences(ARRAY['00:owner:owner-a', '06:capacity-policy:t-m'], true)",
  );
  await app.query(`UPDATE pool_routing SET "keptSlots" = 3 WHERE "poolId" = 'pool-a'`);
  await app.query("COMMIT");

  // ── hot path (admission, scheduler, affinity, stickiness, requests) ──
  const waiterColumns = `(id, "userId", "admissionRequestId", "requestId", "attemptId", "enqueueSequence",
      "capacityId", "executionTargetId", "poolId", "poolMemberId", "candidateOrder", "effectivePriority",
      "effectiveConcurrencyLimit", "effectiveConcurrencyScope", "effectiveConcurrencyScopeId",
      "effectiveReservedSlots", "effectiveBorrowReserved", "effectivePoolConcurrencyLimit")`;
  await client.query(`
    INSERT INTO admission_request (id, "userId", "requestId", "attemptId", "sourceKind", "poolId",
      "basePriority", "enqueueSequence", "connectionOwner", "heartbeatAt")
    VALUES ('adm-1', 'owner-a', 'req-1', 'att-1', 'POOL', 'pool-a', 1, 1, 'srv', now())`);
  await expectFailure(
    "admission_request_shape_check",
    `INSERT INTO admission_request (id, "userId", "requestId", "attemptId", "sourceKind", "poolId",
      "testTargetId", "basePriority", "enqueueSequence", "connectionOwner", "heartbeatAt")
     VALUES ('adm-bad', 'owner-a', 'req-2', 'att-2', 'TEST', 'pool-a', 't-m', 1, 2, 'srv', now())`,
    "23514",
  );
  await expectFailure(
    "capacity waiter snapshot must match the pool policy",
    `INSERT INTO capacity_waiter ${waiterColumns} VALUES ('w-bad', 'owner-a', 'adm-1', 'req-1', 'att-1', 1,
      'inst-m', 't-m', 'pool-a', 'member-a', 0, 2, NULL, 'POOL', 'pool-a', 3, true, NULL)`,
    "23514",
  );
  await expectFailure(
    "capacity waiter capacity is the target's instance",
    `INSERT INTO capacity_waiter ${waiterColumns} VALUES ('w-cap', 'owner-a', 'adm-1', 'req-1', 'att-1', 1,
      'inst-w', 't-m', 'pool-a', 'member-a', 0, 1, NULL, 'POOL', 'pool-a', 3, true, NULL)`,
    "23514",
  );
  await client.query(`
    INSERT INTO capacity_waiter ${waiterColumns} VALUES ('w-1', 'owner-a', 'adm-1', 'req-1', 'att-1', 1,
      'inst-m', 't-m', 'pool-a', 'member-a', 0, 1, NULL, 'POOL', 'pool-a', 3, true, NULL)`);
  await expectFailure(
    "capacity waiter snapshot is immutable",
    `UPDATE capacity_waiter SET "effectiveReservedSlots" = 0 WHERE id = 'w-1'`,
    "23514",
  );
  await expectFailure(
    "capacity_scheduler_check",
    `INSERT INTO capacity_scheduler ("capacityId", "userId", "schedulerDeficits") VALUES ('inst-m', 'owner-a', '[0,0]')`,
    "23514",
  );
  await expectFailure(
    "admission_history_identity",
    `UPDATE admission_request SET "poolId" = 'pool-stt' WHERE id = 'adm-1'`,
    "23514",
  );
  // affinity rows: the pool principal owns them, and the generation must be current
  await client.query(`INSERT INTO cache_affinity_scope ("poolId", "userId", generation)
    VALUES ('pool-a', 'owner-a', '00000000-0000-0000-0000-000000000000')`);
  const affinityColumns = `(id, "expiresAt", "userId", "tenantUserId", "poolId", "executionTargetId",
      "cacheGeneration", "targetIdentity", "bindingDigest", "conversationDigest", "sessionId", "prefixDepth")`;
  await expectFailure(
    "cache_affinity_owner",
    `INSERT INTO cache_affinity_record ${affinityColumns} VALUES ('ca-bad', now() + interval '1 hour',
      'owner-b', 'owner-b', 'pool-a', 't-m', '', 'target', repeat('b', 43), repeat('c', 43), 's-1', 0)`,
    "23514",
  );
  await expectFailure(
    "cache affinity generation has reset",
    `INSERT INTO cache_affinity_record ${affinityColumns} VALUES ('ca-old', now() + interval '1 hour',
      'owner-a', 'owner-a', 'pool-a', 't-m', 'stale', 'target', repeat('b', 43), repeat('c', 43), 's-1', 0)`,
    "23514",
  );
  await client.query(`
    INSERT INTO cache_affinity_record ${affinityColumns} VALUES ('ca-1', now() + interval '1 hour',
      'owner-a', 'owner-a', 'pool-a', 't-m', wsmp_affinity_scope_generation('t-m', 'pool-a'),
      'target', repeat('b', 43), repeat('c', 43), 's-1', 0)`);
  await expectValue(
    "residency published",
    `SELECT jsonb_array_length(entries) FROM cache_affinity_residency WHERE "executionTargetId" = 't-m'`,
    1,
  );
  // wsmp_affinity_generation_ready must require a non-retired, non-pending, unexpired observer on t-m's head node (node-a2)
  await client.query(`UPDATE node SET "connectionGeneration" = 1 WHERE id = 'node-a2'`);
  await expectValue(
    "wsmp_affinity_generation_ready is false with no observer",
    `SELECT wsmp_affinity_generation_ready('t-m')`,
    false,
  );
  await client.query(`
    INSERT INTO cache_affinity_observer
      ("capacityId", "nodeId", "instanceHandle", "userId", "managerId", "connectionGeneration", version, "validUntil", pending, retired)
    VALUES
      ('inst-m', 'node-a2', 'i-aaaaaaaaaaaa', 'owner-a', '00000000-0000-0000-0000-000000000001', 1, '00000000-0000-0000-0000-000000000002', now() + interval '1 hour', false, true)`);
  await expectValue(
    "wsmp_affinity_generation_ready ignores retired observer",
    `SELECT wsmp_affinity_generation_ready('t-m')`,
    false,
  );
  await client.query(`
    UPDATE cache_affinity_observer SET retired = false, pending = true
    WHERE "capacityId" = 'inst-m' AND "nodeId" = 'node-a2' AND "instanceHandle" = 'i-aaaaaaaaaaaa'`);
  await expectValue(
    "wsmp_affinity_generation_ready ignores pending observer",
    `SELECT wsmp_affinity_generation_ready('t-m')`,
    false,
  );
  await client.query(`
    UPDATE cache_affinity_observer SET pending = false, "validUntil" = now() - interval '1 minute'
    WHERE "capacityId" = 'inst-m' AND "nodeId" = 'node-a2' AND "instanceHandle" = 'i-aaaaaaaaaaaa'`);
  await expectValue(
    "wsmp_affinity_generation_ready ignores expired observer",
    `SELECT wsmp_affinity_generation_ready('t-m')`,
    false,
  );
  await client.query(`
    UPDATE cache_affinity_observer SET "validUntil" = now() + interval '1 hour'
    WHERE "capacityId" = 'inst-m' AND "nodeId" = 'node-a2' AND "instanceHandle" = 'i-aaaaaaaaaaaa'`);
  await expectValue(
    "wsmp_affinity_generation_ready accepts active unexpired observer",
    `SELECT wsmp_affinity_generation_ready('t-m')`,
    true,
  );
  await client.query(`DELETE FROM cache_affinity_observer WHERE "capacityId" = 'inst-m'`); // policy: bounded-delete
  await client.query(`UPDATE node SET "connectionGeneration" = 0 WHERE id = 'node-a2'`);
  // media_asset_shape enforces explicit lifecycle states
  await expectFailure(
    "media_asset_shape rejects invalid state",
    `INSERT INTO media_asset (id, "userId", mime, "sizeBytes", sha256, "expiresAt", state)
     VALUES ('ma-bad', 'owner-a', 'image/png', 10, repeat('a', 64), now() + interval '1 hour', 'BOGUS')`,
    "23514",
    /media_asset_shape/,
  );
  await client.query(`
    INSERT INTO media_asset (id, "userId", mime, "sizeBytes", sha256, "expiresAt", state)
    VALUES ('ma-ok', 'owner-a', 'image/png', 10, repeat('a', 64), now() + interval '1 hour', 'PUBLISHING')`);
  await client.query(`DELETE FROM media_asset WHERE id = 'ma-ok'`); // policy: bounded-delete
  // provider_model_shape_check requires contextWindow and maxOutputTokens on enabled LLMs
  await client.query(`
    INSERT INTO provider_account (id, "userId", "providerType", label, "baseUrl", "endpointIdentity", "authType")
    VALUES ('pa-a', 'owner-a', 'generic', 'A', 'https://provider-a.example.test', 'https://provider-a.example.test', 'API_KEY')`);
  await expectFailure(
    "provider_model_shape_check refuses enabled LLM without contextWindow/maxOutputTokens",
    `INSERT INTO provider_model (id, "userId", "providerAccountId", "upstreamModelId", type, enabled, "contextWindow", "maxOutputTokens")
     VALUES ('pm-llm-null', 'owner-a', 'pa-a', 'm-null', 'LLM', true, NULL, NULL)`,
    "23514",
    /provider_model_shape_check/,
  );
  await client.query(`
    INSERT INTO provider_model (id, "userId", "providerAccountId", "upstreamModelId", type, enabled, "contextWindow", "maxOutputTokens")
    VALUES ('pm-llm-disabled', 'owner-a', 'pa-a', 'm-disabled', 'LLM', false, NULL, NULL)`);
  await client.query(`DELETE FROM provider_model WHERE id = 'pm-llm-disabled'`); // policy: bounded-delete
  await client.query(`DELETE FROM provider_account WHERE id = 'pa-a'`); // policy: bounded-delete
  // stickiness and request telemetry
  await expectFailure(
    "response_stickiness_provider_binding_check",
    `INSERT INTO response_stickiness_record (id, "userId", "routingKeyDigest", route)
     VALUES ('st-bad', 'owner-a', repeat('d', 43), 'cloud')`,
    "23514",
  );
  await expectFailure(
    "relay_request sidecar needs a parent",
    `INSERT INTO relay_request (id, "userId", source, "poolId") VALUES ('rr-bad', 'owner-a', 'SIDECAR', 'pool-a')`,
    "23514",
  );
  await client.query(
    `INSERT INTO relay_request (id, "userId", source, "poolId") VALUES ('rr-1', 'owner-b', 'API_KEY', 'pool-a')`,
  );
  await expectValue(
    "relay request resource owner is the pool owner",
    `SELECT "resourceOwnerUserId" FROM relay_request WHERE id = 'rr-1'`,
    "owner-a",
  );

  await expectValue(
    "existing relay requests have no adapter rejection detail",
    `SELECT ("adapterError" IS NULL)::text FROM relay_request WHERE id = 'rr-1'`,
    "true",
  );
  await client.query(
    `UPDATE relay_request SET "adapterError" = repeat('a', 64) || ':' || repeat('x', 127)
      WHERE id = 'rr-1'`,
  );
  await expectFailure(
    "relay request adapter detail must be bounded and printable",
    `UPDATE relay_request SET "adapterError" = 'unsupported_feature:' || chr(10) WHERE id = 'rr-1'`,
    "23514",
    /relay_request_adapter_error_check/,
  );
  await expectFailure(
    "relay request adapter detail rejects oversized parameters",
    `UPDATE relay_request SET "adapterError" = 'unsupported_feature:' || repeat('x', 128)
      WHERE id = 'rr-1'`,
    "23514",
    /relay_request_adapter_error_check/,
  );

  // ── auth ──
  await client.query(`INSERT INTO mcp_grant (id, "userId", "clientId", "referenceId", "allNodes") VALUES
    ('grant-a', 'owner-a', 'client-a', 'r', false), ('grant-b', 'owner-b', 'client-b', 'r', false)`);
  await expectFailure(
    "every grant requires READ",
    `UPDATE mcp_grant SET scopes = ARRAY['FILES']::"AgentScope"[] WHERE id = 'grant-a'`,
    "23514",
    /mcp_grant_scopes_read/,
  );
  await client.query(
    `INSERT INTO mcp_grant_node ("grantId", "nodeId", "userId") VALUES ('grant-a', 'node-a1', 'owner-a')`,
  );
  await expectFailure(
    "grant nodes must share the grant owner",
    `INSERT INTO mcp_grant_node ("grantId", "nodeId", "userId") VALUES ('grant-b', 'node-a2', 'owner-a')`,
    "23503",
  );
  await expectFailure(
    "grant nodes must share the node owner",
    `INSERT INTO mcp_grant_node ("grantId", "nodeId", "userId") VALUES ('grant-a', 'node-b1', 'owner-a')`,
    "23503",
  );
  await client.query(`INSERT INTO "user" (id, name, email, slug, "deletionRequestedAt") VALUES
    ('deleting', 'D', 'd@example.test', 'deleting', now())`);
  await expectFailure(
    "session_refuse_deleting_user",
    `INSERT INTO session (id, "expiresAt", token, "userId") VALUES ('s-1', now() + interval '1 hour', 't-1', 'deleting')`,
    "WMPD1",
  );
  await client.query(`INSERT INTO "user" (id, name, email, slug, banned, "banExpires") VALUES
    ('banned-now', 'B', 'banned-now@example.test', 'banned-now', true, NULL),
    ('banned-past', 'P', 'banned-past@example.test', 'banned-past', true, now() - interval '1 hour')`);
  await expectFailure(
    "session_refuse_deleting_user refuses an actively banned user",
    `INSERT INTO session (id, "expiresAt", token, "userId") VALUES ('s-2', now() + interval '1 hour', 't-2', 'banned-now')`,
    "WMPD1",
  );
  await expectFailure(
    "session_refuse_deleting_user also refuses impersonation of an actively banned user",
    `INSERT INTO session (id, "expiresAt", token, "userId", "impersonatedBy") VALUES ('s-2-imp', now() + interval '1 hour', 't-2-imp', 'banned-now', 'owner-a')`,
    "WMPD1",
  );
  // An expired ban does not block (Better Auth lifts it on sign-in).
  await client.query(
    `INSERT INTO session (id, "expiresAt", token, "userId") VALUES ('s-3', now() + interval '1 hour', 't-3', 'banned-past')`,
  );
  await expectFailure(
    "user_deletion_marker_guard",
    `UPDATE "user" SET "deletionRequestedAt" = NULL WHERE id = 'deleting'`,
    "WMPD2",
  );

  // ── delete rules (plan cases 1-6) ──
  // 4. a pinned runtime cannot be deleted; a node holding one gives a clean reason.
  await expectFailure("pinned runtime delete", `DELETE FROM runtime WHERE id = 'rt-a'`, "23503"); // policy: bounded-delete
  await expectFailure(
    "node delete with a pinned always-on runtime",
    `DELETE FROM node WHERE id = 'node-a1'`,
    "WMPP1",
  );
  await client.query(`DELETE FROM profile_item WHERE id = 'item-a'`); // policy: bounded-delete
  // 2. the node holding the head of a multi-node instance (and a worker of nothing else)
  await client.query(`DELETE FROM node WHERE id = 'node-a2'`); // policy: bounded-delete
  await expectValue(
    "head node delete releases its part",
    `SELECT claim FROM instance_rank WHERE id = 'rank-m0'`,
    "RELEASED",
  );
  await expectValue(
    "head node delete keeps the rank row",
    `SELECT count(*) FROM instance_rank WHERE id = 'rank-m0' AND "nodeId" IS NULL`,
    1,
  );
  await expectValue(
    "head node delete stops the instance",
    `SELECT phase FROM runtime_instance WHERE id = 'inst-m'`,
    "STOPPING",
  );
  await expectValue(
    "surviving worker stays held",
    `SELECT claim FROM instance_rank WHERE id = 'rank-m1'`,
    "HELD",
  );
  // 3. the node holding only workers: its open step ends, its parts are released
  await client.query(`DELETE FROM node WHERE id = 'node-a3'`); // policy: bounded-delete
  await expectValue(
    "worker node delete releases",
    `SELECT count(*) FROM instance_rank WHERE claim <> 'RELEASED'`,
    0,
  );
  await expectValue(
    "worker node delete ends open steps",
    `SELECT state FROM instance_step WHERE id = 'step-m1'`,
    "CANCELLED",
  );
  // always-on runtimes leave with their node (instance first)
  await client.query(`DELETE FROM node WHERE id = 'node-a1'`); // policy: bounded-delete
  await expectValue(
    "always-on runtime removed with its node",
    `SELECT count(*) FROM runtime WHERE id = 'rt-a'`,
    0,
  );
  // a running runtime cannot be deleted before its instances
  await expectFailure(
    "runtime delete with instances",
    `DELETE FROM runtime WHERE id = 'rt-s'`,
    "23503",
  );
  // 5. a pool used as another pool's sidecar
  await client.query(`DELETE FROM pool WHERE id = 'pool-vision'`); // policy: bounded-delete
  await expectValue(
    "sidecar link removed with its target",
    `SELECT count(*) FROM pool_sidecar WHERE id = 'sc-img'`,
    0,
  );
  // routing rules follow their member
  await client.query(`DELETE FROM pool_member WHERE id = 'member-a'`); // policy: bounded-delete
  await expectValue(
    "targeted rule removed with its member",
    `SELECT count(*) FROM pool_routing_rule WHERE id = 'rule-target'`,
    0,
  );
  await expectValue(
    "exclude rule becomes pool-wide",
    `SELECT count(*) FROM pool_routing_rule WHERE id = 'rule-exclude' AND "memberId" IS NULL AND NOT exclude`,
    1,
  );
  // 6. clearing can-use, clearing can-contribute, then deleting a share. A sidecar of the
  //    grantee's pool that targets the shared pool goes with the use it was allowed by.
  await client.query(`
    INSERT INTO pool (id, "userId", slug, name, "modelType") VALUES
      ('pool-b-own', 'owner-b', 'b-chat', 'B chat', 'LLM');
    INSERT INTO pool_sidecar (id, "poolId", input, "targetPoolId") VALUES
      ('sc-b-use', 'pool-b-own', 'VIDEO', 'pool-a')`);
  await client.query(`UPDATE share SET "canUse" = false WHERE id = 'share-b'`);
  await expectValue(
    "clearing canUse removes the grantee's sidecars targeting the pool",
    `SELECT count(*) FROM pool_sidecar WHERE "poolId" = 'pool-b-own'`,
    0,
  );
  await expectValue(
    "clearing canUse removes the grantee's API-key entries",
    `SELECT count(*) FROM api_key_pool WHERE "apiKeyId" = 'key-b'`,
    0,
  );
  await client.query(`
    UPDATE share SET "canUse" = true WHERE id = 'share-b';
    INSERT INTO api_key_pool ("apiKeyId", "poolId") VALUES ('key-b', 'pool-a');
    INSERT INTO pool_sidecar (id, "poolId", input, "targetPoolId") VALUES
      ('sc-b-use-2', 'pool-b-own', 'VIDEO', 'pool-a')`);
  // A sidecar orphaned before the cleanup triggers existed (use cleared with the trigger off)
  // goes when the hardening applies again (forced: an unchanged SQL is skipped; a deploy that
  // brings this SQL applies it once).
  await client.query(`
    ALTER TABLE share DISABLE TRIGGER share_consistency;
    UPDATE share SET "canUse" = false WHERE id = 'share-b';
    ALTER TABLE share ENABLE TRIGGER share_consistency`);
  await expectValue(
    "the orphaned sidecar is there before the hardening applies again",
    `SELECT count(*) FROM pool_sidecar WHERE id = 'sc-b-use-2'`,
    1,
  );
  const keptBefore = (
    await client.query(`SELECT count(*) FROM pool_sidecar WHERE "poolId" <> 'pool-b-own'`)
  ).rows[0].count;
  await reapplyHardening();
  await expectValue(
    "applying the hardening removes a sidecar its owner may no longer use",
    `SELECT count(*) FROM pool_sidecar WHERE id = 'sc-b-use-2'`,
    0,
  );
  await expectValue(
    "applying the hardening keeps a sidecar targeting the owner's own pool",
    `SELECT count(*) FROM pool_sidecar WHERE "poolId" <> 'pool-b-own'`,
    keptBefore,
  );
  await client.query(`
    UPDATE share SET "canUse" = true WHERE id = 'share-b';
    INSERT INTO pool_sidecar (id, "poolId", input, "targetPoolId") VALUES
      ('sc-b-use-3', 'pool-b-own', 'VIDEO', 'pool-a')`);
  await client.query(`UPDATE share SET "canContribute" = false WHERE id = 'share-b'`);
  await expectValue(
    "clearing canContribute removes contributed members",
    `SELECT count(*) FROM pool_member WHERE "shareId" = 'share-b'`,
    0,
  );
  await client.query(`DELETE FROM share WHERE id = 'share-b'`); // policy: bounded-delete
  await expectValue(
    "share delete removes the grantee's API-key entries",
    `SELECT count(*) FROM api_key_pool WHERE "apiKeyId" = 'key-b'`,
    0,
  );
  await expectValue(
    "share delete removes the grantee's sidecars targeting the pool",
    `SELECT count(*) FROM pool_sidecar WHERE "poolId" = 'pool-b-own'`,
    0,
  );
  // 1. a user with running instances: the sweeper's order (instances, profiles, runtimes,
  //    nodes, pools, providers, user) succeeds.
  await client.query(`
    DELETE FROM runtime_instance WHERE "userId" = 'owner-a'; -- policy: bounded-delete
    DELETE FROM profile WHERE "userId" = 'owner-a'; -- policy: bounded-delete
    UPDATE runtime SET "currentVersionId" = NULL WHERE "userId" = 'owner-a';
    DELETE FROM runtime WHERE "userId" = 'owner-a'; -- policy: bounded-delete
    DELETE FROM node WHERE "userId" = 'owner-a'; -- policy: bounded-delete
    DELETE FROM pool WHERE "userId" = 'owner-a'; -- policy: bounded-delete
    DELETE FROM "user" WHERE id = 'owner-a'; -- policy: bounded-delete`);
  await expectValue("ordered user deletion", `SELECT count(*) FROM "user" WHERE id = 'owner-a'`, 0);

  if (failures > 0) throw new Error(`${failures} schema-hardening case(s) failed`);
  process.stdout.write("Schema-hardening PostgreSQL integration validation complete.\n");
} finally {
  await app.end().catch(() => undefined);
  await client.end().catch(() => undefined);
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
  await admin.end().catch(() => undefined);
}
