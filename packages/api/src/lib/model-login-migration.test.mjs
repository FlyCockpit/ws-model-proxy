import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { analyzeMigration, checkWrapper } from "../../../../scripts/db/lib/sql.mjs";

const migrations = new URL("../../../db/prisma/migrations/", import.meta.url);
const folders = readdirSync(migrations).filter((folder) =>
  /_model_oauth_(login|scopes)$/.test(folder),
);

describe("model login migration upgrade regressions", () => {
  it("ships one model_oauth_login migration that both CI and the released-database runner can analyze", () => {
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatch(/_model_oauth_login$/);
    const sql = readFileSync(new URL(`${folders[0]}/migration.sql`, migrations), "utf8");
    expect(checkWrapper(sql)).toMatchObject({ ok: true });
    const analysis = analyzeMigration(sql, { folder: folders[0] });
    expect(analysis.incompatible).toEqual([]);
    expect(analysis.notAnalyzed).toEqual([]);
  });
  it("seeds a digest accepted by the already-released secretDigest CHECK and checks its preservation", () => {
    const fixtures = new URL("../../../db/prisma/fixtures/", import.meta.url);
    const sql = readFileSync(new URL("20261112000000_upgrade_to_1_0_0.sql", fixtures), "utf8");
    const check = readFileSync(
      new URL("20261112000000_upgrade_to_1_0_0.check.sql", fixtures),
      "utf8",
    );
    const digest = /'fixture-login-prefix',\s*'([^']+)'/.exec(sql)?.[1];
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(check).toContain(`"secretDigest" IS DISTINCT FROM '${digest}'`);
    expect(check).toContain('"oauthScopes" IS NULL');
  });
});
