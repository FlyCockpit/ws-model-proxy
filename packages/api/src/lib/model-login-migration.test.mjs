import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { analyzeMigration, checkWrapper } from "../../../../scripts/db/lib/sql.mjs";

const migrations = new URL("../../../db/prisma/migrations/", import.meta.url);
const standaloneModelOauthFolders = readdirSync(migrations).filter((folder) =>
  /_model_oauth_(login|scopes)$/.test(folder),
);
const release110Folders = readdirSync(migrations).filter((folder) =>
  /_release_1_1_0$/.test(folder),
);

describe("model login migration upgrade regressions", () => {
  it("ships model_oauth_login inside the squashed 1.1.0 release migration that both CI and the released-database runner can analyze", () => {
    expect(standaloneModelOauthFolders).toEqual([]);
    expect(release110Folders).toHaveLength(1);
    const releaseFolder = release110Folders[0];
    const releaseSql = readFileSync(new URL(`${releaseFolder}/migration.sql`, migrations), "utf8");
    expect(releaseSql).toContain("-- wmp:from 20261204221927_model_oauth_login");
    expect(checkWrapper(releaseSql)).toMatchObject({ ok: true });
    const releaseAnalysis = analyzeMigration(releaseSql, { folder: releaseFolder });
    expect(releaseAnalysis.incompatible).toEqual([]);
    expect(releaseAnalysis.notAnalyzed.filter((entry) => !entry.reviewed)).toEqual([]);

    const replacedFolder = `${releaseFolder}/replaced/20261204221927_model_oauth_login`;
    const replacedSql = readFileSync(
      new URL(`${replacedFolder}/migration.sql`, migrations),
      "utf8",
    );
    expect(checkWrapper(replacedSql)).toMatchObject({ ok: true });
    const replacedAnalysis = analyzeMigration(replacedSql, {
      folder: "20261204221927_model_oauth_login",
    });
    expect(replacedAnalysis.incompatible).toEqual([]);
    expect(replacedAnalysis.notAnalyzed).toEqual([]);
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
