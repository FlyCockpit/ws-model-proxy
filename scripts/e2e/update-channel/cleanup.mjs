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
  for (const id of users)
    await pool.query('DELETE FROM "user" WHERE id = $1', [id]).catch(() => undefined); // policy: bounded-delete -- generated test user only
}
