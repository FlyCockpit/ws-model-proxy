import { seedModelClient } from "@ws-model-proxy/auth/model-client";
// Boot module. The process entry is start.ts: it loads the root `.env` first, then imports this
// module, so every import below sees the final process.env.

import { serve } from "@hono/node-server";
import { auth, passwordPepper } from "@ws-model-proxy/auth";
import { syncPasswordPepper } from "@ws-model-proxy/auth/password-pepper-store";
import prisma from "@ws-model-proxy/db";
import { env } from "@ws-model-proxy/env/server";
import { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { installBetterCallErrorLogShim } from "./better-call-error-log-shim.js";
import { assertDatabaseBackfilled } from "./database-backfill-startup.js";
import { startOauthCleanup } from "./mcp/oauth-cleanup.js";
import { startMediaCleanup } from "./media/cleanup.js";
import { startAffinityAuthorityMaintenance } from "./model-api/cache-affinity-maintenance.js";
import { startAffinityResidencyRepair } from "./model-api/cache-affinity-residency.js";
import { startCacheAffinityCleanup } from "./model-api/cache-affinity-runtime.js";
import { startRequestProfileProbes } from "./model-api/compat/probe.js";
import { closeDiagnosticsCapacityRuntime } from "./model-api/diagnostics.js";
import { stopKvEvictionFeedback } from "./model-api/kv-eviction-feedback.js";
import {
  providerAttemptExpiryEnabled,
  startProviderAttemptExpiry,
} from "./model-api/provider-attempt-lifecycle.js";
import { startProviderBudgetRepair } from "./model-api/provider-budget-runtime.js";
import { checkDashboardSession } from "./model-api/realtime/dashboard-session.js";
import { flushRealtimeMetering } from "./model-api/realtime/metering.js";
import { realtimeSessionRegistry } from "./model-api/realtime/registry.js";
import { startRelayAttempt } from "./model-api/relay-executor.js";
import { startRelayTelemetryRecovery } from "./model-api/relay-telemetry-recovery.js";
import { startUsageRetention } from "./model-api/usage-retention.js";
import { startNeedsYouMail } from "./needs-you-mail.js";
import { nodeEventHub } from "./node-events/hub.js";
import { warnMissingProviderCredentialKeyring } from "./provider-keyring-startup.js";
import { flushNodeAudit, stopNodeAuditWriter } from "./relay/node-audit.js";
import { sweepExpiredNodeCommands } from "./relay/node-commands.js";
import { sweepExpiredFileOps } from "./relay/node-file-ops.js";
import { flushNodeMetricsRollup, stopNodeMetricsRollup } from "./relay/node-metrics-rollup.js";
import { startNodeRevocationListener } from "./relay/node-revocation-listener.js";
import {
  installNodeFrameHandlers,
  startAgentUpdates,
  startRuntimeLifecycle,
  sweepTemporaryNodes,
} from "./relay/node-wiring.js";
import { RELAY_WS_MAX_PAYLOAD_BYTES } from "./relay/protocol.js";
import { flushRuntimeLoadRollup, stopRuntimeLoadRollup } from "./relay/runtime-load-rollup.js";
import { relaySessionManager } from "./relay/session-manager.js";
import { terminalBrowserHub } from "./relay/terminal-websocket.js";
import { installUpgradeRefusalBodies } from "./relay/upgrade-refusal-body.js";
import { startRelayMaintenance } from "./relay-maintenance.js";
import { installServerShutdown } from "./server-shutdown.js";
import { configureHttpServerTimeouts } from "./server-timeouts.js";
import { startSessionCleanup } from "./session-cleanup.js";
import { createUserDeletionSweepClient, startUserDeletionSweep } from "./user-deletion-sweep.js";
import { selectWebSocketSubprotocol } from "./websocket-subprotocols.js";

// ---------------------------------------------------------------------------
// Startup guards
// ---------------------------------------------------------------------------

// Sanitize better-call's unconditional `console.error('# SERVER_ERROR: ',
// error)` fallback (raw error objects would hit the logs verbatim). Must run
// before ANY request handling; see better-call-error-log-shim.ts for the
// removal condition (TEMPORARY shim).
installBetterCallErrorLogShim();

if (!env.BACKUP_ENABLED) {
  console.log(
    "[backup] Automatic database backups are OFF. Migrations proceed without backups. " +
      "Enable pre-migration backups with BACKUP_ENABLED=true and a writable /backups mount or BACKUP_S3_*; " +
      "for daily backups also run the optional backup-schedule service with BACKUP_SCHEDULE=daily.",
  );
}

// Reject wildcard CORS origin — it disables credential support and effectively
// opens the API to any website. Fail hard at startup so the misconfiguration
// is caught immediately in staging/CI, not silently in production.
if (env.CORS_ORIGIN === "*") {
  console.error(
    "[server] FATAL: CORS_ORIGIN must not be '*'. Set it to the exact origin of your frontend (e.g. https://app.example.com).",
  );
  process.exit(1);
}

warnMissingProviderCredentialKeyring({
  egressEnabled: env.WMP_PUBLIC_PROVIDER_EGRESS_ENABLED,
  keyring: env.WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS,
});

// ---------------------------------------------------------------------------
// App construction (middleware + routes live in ./app.ts — createApp)
// ---------------------------------------------------------------------------

if (env.WMP_MCP_ENABLED) {
  await auth.$context;
  await seedModelClient(env.BETTER_AUTH_URL);
}
const { app, capacityLifecycle, mcpHandler, mcpAdmissionGate } = await createApp({
  prisma,
  auth,
});

// ---------------------------------------------------------------------------
// Startup retry — wait for Postgres before accepting traffic
// ---------------------------------------------------------------------------

const MAX_RETRIES = 10;
const BASE_DELAY_MS = 500;

async function waitForDependencies() {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await prisma.$queryRaw`SELECT 1`;
      console.log("[server] Postgres is reachable.");
      break;
    } catch (err) {
      if (attempt === MAX_RETRIES) {
        console.error("[server] FATAL: Postgres not reachable after max retries. Exiting.");
        process.exit(1);
      }
      const delay = BASE_DELAY_MS * 2 ** (attempt - 1);
      // Sanitized (L19): constructor name / typeof only — connection errors
      // can carry host strings and driver internals in their messages.
      console.warn(
        `[server] Postgres not ready (attempt ${attempt}/${MAX_RETRIES}), retrying in ${delay}ms… (${
          err instanceof Error ? (err.constructor?.name ?? "Error") : typeof err
        })`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

await waitForDependencies();
await assertDatabaseBackfilled();
await syncPasswordPepper(prisma, passwordPepper);

// ---------------------------------------------------------------------------
// Start listening
// ---------------------------------------------------------------------------

const serverPort = env.SERVER_PORT ?? env.PORT ?? 3000;

const server = serve(
  {
    fetch: app.fetch,
    port: serverPort,
    websocket: {
      server: new WebSocketServer({
        noServer: true,
        maxPayload: RELAY_WS_MAX_PAYLOAD_BYTES,
        handleProtocols(protocols, request) {
          return selectWebSocketSubprotocol(protocols, request.url);
        },
      }),
    },
  },
  (info) => {
    console.log(`Server is running on http://localhost:${info.port}`);
  },
);
installUpgradeRefusalBodies(server);

// Keep the application-side idle timeout slightly longer than the common
// reverse-proxy idle window. This prevents a proxy from selecting a socket
// Node has already closed, which otherwise surfaces as an avoidable reset.
// headersTimeout must remain greater than keepAliveTimeout (Node invariant).
configureHttpServerTimeouts(server as { keepAliveTimeout: number; headersTimeout: number });

// Ephemeral media cleanup — hourly in-process sweep of expired assets (rows +
// bytes). No-op when media storage is not configured. Complements the lazy
// delete-on-GET in media/routes.ts.
const stopMediaCleanup = startMediaCleanup();
// Unhealthy-target recovery probes send through the same executor as model requests.
relaySessionManager.setRelayAttemptStarter((input) => startRelayAttempt(input));
// Node frame handlers: secret results, detected servers, runtime-definition sync
// (relay/node-wiring.ts).
installNodeFrameHandlers();
// Runtime instances: steps, dispatch, results, restarts, health (runtimes/lifecycle.ts).
const stopRuntimeLifecycle = startRuntimeLifecycle();
// wsmp self-update: the server deadline and Update all runs (relay/agent-updates.ts).
const stopAgentUpdates = startAgentUpdates();
const stopCacheAffinityCleanup = startCacheAffinityCleanup();
const stopAffinityResidencyRepair = startAffinityResidencyRepair();
const stopAffinityAuthorityMaintenance = startAffinityAuthorityMaintenance();
const stopRelayTelemetryRecovery = startRelayTelemetryRecovery();
// What each READY engine accepts in a request, from its own OpenAPI description (through the
// head node, loopback only); see model-api/compat/probe.ts.
const stopRequestProfileProbes = startRequestProfileProbes(relaySessionManager);
const stopProviderBudgetRepair = startProviderBudgetRepair();
const stopProviderAttemptExpiry = providerAttemptExpiryEnabled(
  env.WMP_PUBLIC_PROVIDER_EGRESS_ENABLED,
)
  ? startProviderAttemptExpiry()
  : undefined;
// OAuth/MCP retention cleanup (Phase 8) — same periodic lifecycle as the
// jobs above; null when WMP_MCP_ENABLED is off (rollback stops token-data
// deletion). In-flight runs abort cleanly between batches via the shared DB
// shutdown fence (see mcp/oauth-cleanup.ts).
const stopOauthCleanup = startOauthCleanup();
// Better Auth does not remove expired browser sessions eagerly. This bounded,
// idempotent sweep uses the same shutdown-fenced lifecycle as OAuth cleanup.
const stopSessionCleanup = startSessionCleanup();
// Needs-you e-mail (spec §7.4): one e-mail per new interactive step, restart or Mark as stopped,
// when SMTP is configured and the owner's operational alerts are on; see needs-you-mail.ts.
const stopNeedsYouMail = startNeedsYouMail();
// Accepted user deletions whose completion failed transiently or was cut
// short by a restart: the durable marker (User.deletionRequestedAt) is
// resumed here until the user is gone (see user-deletion-sweep.ts). The sweep
// runs on its own fenced client whose connections carry a server-side
// statement_timeout; shutdown waits on it for a bounded time and quarantines
// it past that (shutDownUserDeletionSweep, via server-shutdown.ts). Request paths keep the
// shared client.
const userDeletionSweepClient = createUserDeletionSweepClient(env.DATABASE_URL);
const stopUserDeletionSweep = startUserDeletionSweep({ prisma: userDeletionSweepClient.prisma });
// Metrics retention: reaps abandoned PENDING relay requests, deletes raw
// RelayRequest rows past RELAY_REQUEST_RETENTION_DAYS, compacts minute usage
// rollups to hourly after 30 days and drops hourly rollups after 13 months.
const stopUsageRetention = startUsageRetention({
  retentionDays: env.RELAY_REQUEST_RETENTION_DAYS,
});

// Relay maintenance: stale relay sessions and expired pending terminals
// (15 s), expired agent node commands and file ops (60 s), and browser terminal
// session rechecks (60 s); see relay-maintenance.ts.
const stopRelayMaintenance = startRelayMaintenance({
  relaySessions: relaySessionManager,
  sweepExpiredNodeCommands,
  sweepExpiredFileOps,
  sweepExpiredTemporaryNodes: sweepTemporaryNodes,
  terminalHub: terminalBrowserHub,
  realtimeSessions: realtimeSessionRegistry,
  nodeEvents: { recheckSessions: () => nodeEventHub.recheckSessions(checkDashboardSession) },
  stopNodeAudit: stopNodeAuditWriter,
  flushRollups: [flushRuntimeLoadRollup, flushNodeMetricsRollup],
});
const stopNodeRevocationListener = startNodeRevocationListener({
  connectionString: env.DATABASE_URL,
  onRevokedCredential: (credentialId) =>
    relaySessionManager.closeSessionsForRevokedCredentials({ ids: [credentialId] }),
});

// ---------------------------------------------------------------------------
// Graceful shutdown — drain in-flight requests, then close dependencies
// ---------------------------------------------------------------------------

// SIGTERM / SIGINT arm the process watchdog and run the graceful sequence
// (server-shutdown.ts; its wiring is unit-tested in server-shutdown.test.ts,
// the step order in graceful-shutdown.test.ts). Every shutdown bound and the
// process deadline that sums them live in ./shutdown-timeouts.ts.
installServerShutdown({
  periodicJobStops: [
    stopMediaCleanup,
    stopCacheAffinityCleanup,
    stopAffinityResidencyRepair,
    stopAffinityAuthorityMaintenance,
    stopRelayTelemetryRecovery,
    stopRequestProfileProbes,
    stopProviderBudgetRepair,
    stopProviderAttemptExpiry,
    stopOauthCleanup,
    stopSessionCleanup,
    stopNeedsYouMail,
    stopUsageRetention,
    stopKvEvictionFeedback,
    stopRuntimeLoadRollup,
    stopNodeMetricsRollup,
    stopRelayMaintenance,
    stopNodeRevocationListener,
    stopRuntimeLifecycle,
    stopAgentUpdates,
  ],
  stopUserDeletionSweep,
  userDeletionSweepClient,
  relaySessions: relaySessionManager,
  flushAgentAudit: flushNodeAudit,
  terminalHub: terminalBrowserHub,
  realtimeSessions: realtimeSessionRegistry,
  nodeEvents: nodeEventHub,
  flushRealtimeMetering,
  server,
  capacityLifecycle,
  closeDiagnosticsCapacityRuntime,
  mcpAdmissionGate,
  mcpHandler,
  shared: prisma,
});
