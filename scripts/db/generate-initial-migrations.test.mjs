// Pure parts of generate-initial-migrations.mjs (no git, no Prisma).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  hardeningBody,
  initSql,
  readLastSection,
  readSection,
  replaceSection,
  section,
  upgradeHardening,
} from "./generate-initial-migrations.mjs";
import { checkWrapper, unwrapBody } from "./lib/sql.mjs";

describe("generate-initial-migrations", () => {
  test("hardeningBody strips the outer transaction and refuses nested ones", () => {
    assert.equal(hardeningBody("-- c\nBEGIN;\nSELECT 1;\nCOMMIT;\n"), "SELECT 1;");
    assert.throws(() => hardeningBody("SELECT 1;"), /wrapped in BEGIN/);
    assert.throws(() => hardeningBody("SELECT 0;\nBEGIN;\nSELECT 1;\nCOMMIT;"), /outside/);
    assert.throws(
      () => hardeningBody("BEGIN;\nSELECT 1;\nCOMMIT;\nSELECT 2;\nCOMMIT;"),
      /transaction statement: COMMIT;/,
    );
    // PL/pgSQL BEGIN has no semicolon and stays.
    assert.match(hardeningBody("BEGIN;\nDO $x$ BEGIN\nNULL;\nEND $x$;\nCOMMIT;"), /DO \$x\$ BEGIN/);
  });

  test("replaceSection swaps one section's body and keeps everything around it", () => {
    const text = `head\n${section("prisma", "A;")}\n${section("hardening", "OLD;")}\ntail;\n`;
    assert.equal(
      replaceSection(text, "hardening", "  NEW;\n"),
      `head\n${section("prisma", "A;")}\n${section("hardening", "NEW;")}\ntail;\n`,
    );
    assert.throws(() => replaceSection(text, "data", "X;"), /missing or ambiguous/);
  });

  test("sections round-trip", () => {
    const text = `x\n${section("hardening", "  SELECT 1;\n")}\ny`;
    assert.equal(readSection(text, "hardening"), "SELECT 1;");
    assert.equal(readLastSection(text, "hardening"), "SELECT 1;");
    assert.throws(() => readSection(text, "other"), /missing or ambiguous/);
    assert.throws(() => readLastSection(text, "other"), /missing or malformed/);
  });

  test("readLastSection returns the newest block in a squashed release migration and rejects unbalanced markers", () => {
    const squashed = `head\n${section("hardening", "SELECT 1;")}\nmid\n${section("hardening", "SELECT 2;")}\ntail`;
    assert.equal(readLastSection(squashed, "hardening"), "SELECT 2;");
    assert.throws(() => readSection(squashed, "hardening"), /missing or ambiguous/);
    assert.throws(
      () =>
        readLastSection(
          "-- section end hardening\n-- section hardening\nSELECT 1;\n-- section end hardening",
          "hardening",
        ),
      /missing or malformed/,
    );
    assert.throws(
      () =>
        readLastSection(
          `a\n-- section hardening\nSELECT 1;\n${section("hardening", "SELECT 2;")}`,
          "hardening",
        ),
      /malformed/,
    );
    assert.throws(
      () =>
        readLastSection(
          `${section("hardening", "SELECT 1;")}\n-- section end hardening`,
          "hardening",
        ),
      /malformed/,
    );
    const unclosedAtEof = `${section("hardening", "SELECT 1;")}\n-- section hardening`;
    assert.throws(() => readSection(unclosedAtEof, "hardening"), /missing or ambiguous/);
    assert.throws(() => readLastSection(unclosedAtEof, "hardening"), /missing or malformed/);
    assert.throws(() => readSection("-- section hardening", "hardening"), /missing or ambiguous/);
    assert.throws(
      () => readLastSection("-- section hardening", "hardening"),
      /missing or malformed/,
    );
    const withPrefixNamedSection = `${section("hardening v0.4.3", "SELECT 0;")}\n${section("hardening", "SELECT 1;")}`;
    assert.equal(readSection(withPrefixNamedSection, "hardening"), "SELECT 1;");
    assert.equal(readLastSection(withPrefixNamedSection, "hardening"), "SELECT 1;");
  });

  test("the upgrade retries its NOWAIT lock in subtransactions", () => {
    const out = upgradeHardening(
      'SELECT 1;\nLOCK TABLE "user",\n  node IN ACCESS EXCLUSIVE MODE NOWAIT;\nSELECT 2;',
    );
    assert.match(out, /^SELECT 1;\nDO \$wmp_lock\$/);
    assert.match(
      out,
      /BEGIN\n {6}LOCK TABLE "user",\n {8}node IN ACCESS EXCLUSIVE MODE NOWAIT;\n {6}EXIT;/,
    );
    assert.match(out, /EXCEPTION WHEN lock_not_available THEN/);
    assert.match(out, /\$wmp_lock\$;\nSELECT 2;$/);
    assert.throws(() => upgradeHardening("SELECT 1;"), /exactly one/);
    assert.throws(
      () =>
        upgradeHardening(
          "LOCK TABLE a IN ACCESS EXCLUSIVE MODE NOWAIT;\nLOCK TABLE b IN ACCESS EXCLUSIVE MODE NOWAIT;",
        ),
      /exactly one/,
    );
  });

  test("0_init carries an intact transactional wrapper", () => {
    const sql = initSql("CREATE TABLE a (id int);", "SELECT 1;");
    assert.equal(checkWrapper(sql).ok, true, checkWrapper(sql).reason);
    assert.ok(unwrapBody(sql).includes("-- section"));
  });
});
