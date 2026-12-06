/** Try every cleanup step, including after a synchronous throw. Cleanup must
 * never replace the run's original error or turn a failure into a success.
 */
export async function cleanupSteps(steps) {
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      console.error("Cleanup failed:", error);
      process.exitCode ||= 1;
    }
  }
}

export async function runWithCleanup(run, cleanup) {
  try {
    await run();
  } catch (error) {
    // Print before cleanup, so the cause is first even if cleanup also fails.
    console.error(error);
    process.exitCode ||= 1;
  } finally {
    await cleanupSteps([cleanup]);
  }
}

export async function deleteTestUsers(pool, users) {
  for (const id of users) {
    const client = await pool.connect().catch(() => null);
    if (!client) continue;
    try {
      await client.query("BEGIN");
      await client.query("SELECT wsmp_acquire_fences($1::text[], true)", [[`00:owner:${id}`]]);
      await client.query('DELETE FROM "user" WHERE id = $1', [id]); // policy: bounded-delete -- generated test user only
      await client.query("COMMIT");
    } catch {
      await client.query("ROLLBACK").catch(() => undefined);
    } finally {
      client.release();
    }
  }
}
