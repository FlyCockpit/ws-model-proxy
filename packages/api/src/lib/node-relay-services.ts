/**
 * Relay hooks the node and profile procedures call after they commit. Injected through
 * `Context.services.nodes` so the API package never imports the server; `apps/server` wires them
 * in `relay/node-wiring.ts`. Every hook is optional so tests can leave it out; the procedures
 * degrade as each one documents.
 */
/** PostgreSQL NOTIFY channel carrying revoked node credential IDs across replicas. */
import { NODE_REVOCATION_NOTIFY_CHANNEL } from "@ws-model-proxy/db/postgres-notifications";

export { NODE_REVOCATION_NOTIFY_CHANNEL };

export type NodeSecretWriteResult = {
  name: string;
  status: "set" | "deleted" | "not_found" | "refused";
  reason?: "trust_relay" | "invalid" | "store_failed" | "limit";
  /** ISO time the node stored it (`secret.result.updatedAt`). */
  updatedAt?: string;
};

export type NodeRelayServices = {
  /** Installed authenticated access, including before hello.ok; null means no session here. */
  relayAccess?: (nodeId: string) => "full" | "update_only" | null;
  /**
   * The node part of a definition changed (labels, port range, metric commands, fabrics,
   * command lifetime): push `runtime.define` (node part) to each node that is online. Nodes that
   * are offline get it at their next hello (`definitionSync`).
   */
  definitionChanged?: (nodeIds: readonly string[]) => Promise<void>;
  /**
   * Send `secret.set` / delete frames and wait for `secret.result`. The values exist only in
   * this call and the frame: never logged, stored or audited. Absent: secrets cannot be written
   * yet and `nodes.update` refuses the secrets part.
   */
  writeSecrets?: (input: {
    nodeId: string;
    /** The caller (the node's owner): the relay refuses a node of anyone else. */
    userId: string;
    set: ReadonlyArray<{ name: string; value: string }>;
    delete: readonly string[];
  }) => Promise<NodeSecretWriteResult[]>;
  /** Ask the node to scan for local servers now (`runtime.detect`). */
  rescan?: (nodeId: string) => Promise<void>;
  /** A person lowered trust: send `trust.lower` now if the node is online. */
  lowerTrust?: (nodeId: string) => Promise<void>;
  /** Live interactive browser terminals currently open on `nodeId` (excluding operator step terminals). */
  openBrowserTerminalCount?: (nodeId: string) => number;
  /** Close the node's relay session (deleted node). */
  disconnect?: (nodeId: string, reason: "node_deleted" | "credential_revoked") => Promise<void>;
  /** Close only relay sessions authenticated with the given revoked credential id(s). */
  disconnectCredentials?: (
    credentialIds: readonly string[],
    reason: "credential_revoked",
  ) => Promise<void>;
  /**
   * A profile apply committed its operation (holds already written): stop the listed instances
   * and start the planned ones through the runtime lifecycle.
   */
  profileApplied?: (operationId: string) => Promise<void>;
};
