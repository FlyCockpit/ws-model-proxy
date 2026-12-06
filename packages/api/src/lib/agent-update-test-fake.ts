/**
 * Test-only: an in-memory stand-in for the Prisma delegates the self-update code uses (node,
 * nodeAgentUpdate, nodeAgentUpdateBatch, instanceRank, $transaction, and $queryRaw for the
 * node's update-authority lock), with the two partial unique indexes of the hardening (one update in
 * flight per node, one running batch per owner).
 * Tests install it with `vi.mock("@ws-model-proxy/db", ...)`; nothing reaches a database.
 */
type Row = Record<string, unknown>;

function matches(row: Row, where: unknown): boolean {
  if (!where || typeof where !== "object") return true;
  for (const [key, condition] of Object.entries(where as Row)) {
    if (key === "OR") {
      if (!(condition as unknown[]).some((branch) => matches(row, branch))) return false;
      continue;
    }
    const value = row[key];
    if (condition === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (condition instanceof Date) {
      if (!(value instanceof Date) || value.getTime() !== condition.getTime()) return false;
      continue;
    }
    if (typeof condition === "object") {
      const ops = condition as Row;
      if ("in" in ops && !(ops.in as unknown[]).includes(value)) return false;
      if ("notIn" in ops && (ops.notIn as unknown[]).includes(value)) return false;
      const time = value instanceof Date ? value.getTime() : null;
      if ("lte" in ops && (time === null || time > (ops.lte as Date).getTime())) return false;
      if ("lt" in ops && (time === null || time >= (ops.lt as Date).getTime())) return false;
      if ("gte" in ops && (time === null || time < (ops.gte as Date).getTime())) return false;
      // A relation filter (`Node: { userId }`) on a row that carries the field itself.
      if (!["in", "notIn", "lte", "lt", "gte"].some((op) => op in ops) && !matches(row, ops))
        return false;
      continue;
    }
    if (value !== condition) return false;
  }
  return true;
}

function project(row: Row): Row {
  return { ...row };
}

class UniqueViolation extends Error {
  code = "P2002";
}

export function createAgentUpdateDb() {
  const tables = {
    node: [] as Row[],
    nodeAgentUpdate: [] as Row[],
    nodeAgentUpdateBatch: [] as Row[],
    instanceRank: [] as Row[],
  };
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 9, 28, 12, 0, 0) + clock++);

  /**
   * Every write and raw query, in order, with the transaction it ran in (`null`: outside any
   * `$transaction`), so a test can check that a lock and a claim share one transaction.
   */
  const operations: Array<{ tx: number | null; op: string }> = [];
  let transactions = 0;
  /** The transactions open now, innermost last. */
  const open: number[] = [];
  /** Records `op` (a port call: `send`) under the transaction open now, if any. */
  const note = (op: string) => operations.push({ tx: open.at(-1) ?? null, op });

  function delegate(name: keyof typeof tables, tx: number | null = null) {
    const list = () => {
      if (name === "nodeAgentUpdateBatch") {
        for (const row of tables[name]) {
          if (row.revision === undefined) row.revision = 0;
        }
      }
      return tables[name];
    };
    const log = (method: string) => operations.push({ tx, op: `${name}.${method}` });
    return {
      findFirst: async (args: { where?: unknown; orderBy?: unknown } = {}) => {
        const found = sorted(
          list().filter((row) => matches(row, args.where)),
          args.orderBy,
        );
        return found[0] ? project(found[0]) : null;
      },
      findMany: async (
        args: { where?: unknown; orderBy?: unknown; distinct?: string[]; take?: number } = {},
      ) => {
        let found = sorted(
          list().filter((row) => matches(row, args.where)),
          args.orderBy,
        );
        if (args.distinct) {
          const seen = new Set<string>();
          found = found.filter((row) => {
            const key = args.distinct?.map((field) => String(row[field])).join("|") ?? "";
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        }
        return found.slice(0, args.take ?? found.length).map(project);
      },
      create: async (args: { data: Row }) => {
        log("create");
        const now = stamp();
        const row: Row = {
          createdAt: now,
          updatedAt: now,
          ...defaults(name),
          ...args.data,
        };
        if (row.id === undefined) row.id = `${name}-${list().length + 1}`;
        if (
          name === "nodeAgentUpdate" &&
          list().some((other) => other.nodeId === row.nodeId && other.endedAt === null)
        )
          throw new UniqueViolation("node_agent_update_one_active");
        if (
          name === "nodeAgentUpdateBatch" &&
          list().some((other) => other.userId === row.userId && other.state === "RUNNING")
        )
          throw new UniqueViolation("node_agent_update_batch_one_running");
        list().push(row);
        return project(row);
      },
      updateMany: async (args: { where?: unknown; data: Row }) => {
        log("updateMany");
        let count = 0;
        for (const row of list()) {
          if (name === "nodeAgentUpdateBatch" && row.revision === undefined) row.revision = 0;
          if (matches(row, args.where)) {
            for (const [key, value] of Object.entries(args.data)) {
              if (
                value &&
                typeof value === "object" &&
                "increment" in value &&
                typeof (value as { increment?: unknown }).increment === "number"
              ) {
                row[key] =
                  (typeof row[key] === "number" ? row[key] : 0) +
                  (value as { increment: number }).increment;
              } else {
                row[key] = value;
              }
            }
            row.updatedAt = stamp();
            count += 1;
          }
        }
        return { count };
      },
      deleteMany: async (args: { where?: unknown } = {}) => {
        log("deleteMany");
        const before = list().length;
        tables[name] = list().filter((row) => !matches(row, args.where));
        return { count: before - tables[name].length };
      },
    };
  }

  function sorted(rows: Row[], orderBy: unknown): Row[] {
    if (!orderBy || typeof orderBy !== "object") return rows;
    const [[field, direction] = []] = Object.entries(orderBy as Record<string, string>);
    if (!field) return rows;
    const sign = direction === "desc" ? -1 : 1;
    return [...rows].sort((a, b) => {
      const x = a[field] instanceof Date ? (a[field] as Date).getTime() : String(a[field]);
      const y = b[field] instanceof Date ? (b[field] as Date).getTime() : String(b[field]);
      return x < y ? -sign : x > y ? sign : 0;
    });
  }

  function defaults(name: keyof typeof tables): Row {
    if (name === "nodeAgentUpdate")
      return { batchId: null, reason: null, detail: null, endedAt: null, deadlineAt: null };
    if (name === "nodeAgentUpdateBatch")
      return {
        state: "RUNNING",
        position: 0,
        revision: 0,
        currentNodeId: null,
        currentUpdateId: null,
        skippedNodeIds: [],
        stoppedNodeId: null,
        stoppedReason: null,
        endedAt: null,
      };
    return {};
  }

  /** Every raw query, in order, as its SQL text (`?` for each value) and values. */
  const rawQueries: Array<{ sql: string; values: unknown[] }> = [];

  // The two raw queries the self-update code runs: the node's update-authority lock
  // (`SELECT "agentUpdatePolicy", … FROM node … FOR UPDATE`, op `lockNode`) and the claimed
  // update's row lock (`SELECT phase, "endedAt", force FROM node_agent_update … FOR UPDATE`, op
  // `lockUpdate`). In-memory tests run one turn at a time, so a lock is a read here; what a test
  // commits between transactions is what the next lock sees.
  const queryRaw =
    (tx: number | null) =>
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      rawQueries.push({ sql, values });
      if (
        /FROM node_agent_update WHERE id = \? AND "userId" = \? AND "nodeId" = \? FOR UPDATE$/.test(
          sql,
        )
      ) {
        operations.push({ tx, op: "lockUpdate" });
        const [id, userId, nodeId] = values;
        return tables.nodeAgentUpdate
          .filter((row) => row.id === id && row.userId === userId && row.nodeId === nodeId)
          .map((row) => ({
            phase: row.phase,
            endedAt: row.endedAt ?? null,
            force: row.force ?? false,
          }));
      }
      operations.push({ tx, op: "lockNode" });
      if (!/FROM node WHERE id = \? AND "userId" = \? FOR UPDATE$/.test(sql))
        throw new Error(`unexpected raw query: ${sql}`);
      const [id, userId] = values;
      return tables.node
        .filter((row) => row.id === id && row.userId === userId)
        .map((row) => ({
          agentUpdatePolicy: row.agentUpdatePolicy,
          trust: row.trust,
          trustLowerRequestedAt: row.trustLowerRequestedAt ?? null,
          features: row.features ?? null,
          connection: row.connection ?? "OFFLINE",
          lastHeartbeatAt: row.lastHeartbeatAt ?? null,
          connectionGeneration: row.connectionGeneration ?? 0,
          cliVersion: row.cliVersion ?? null,
          cliBuild: row.cliBuild ?? null,
        }));
    };
  const delegates = (tx: number | null) => ({
    $queryRaw: queryRaw(tx),
    node: delegate("node", tx),
    nodeAgentUpdate: delegate("nodeAgentUpdate", tx),
    nodeAgentUpdateBatch: delegate("nodeAgentUpdateBatch", tx),
    instanceRank: delegate("instanceRank", tx),
  });
  const client = {
    ...delegates(null),
    // Atomic enough for tests: a failing callback rolls the tables back. The callback gets its
    // own client, so what it runs is recorded under this transaction's number.
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const snapshot = Object.fromEntries(
        Object.entries(tables).map(([key, rows]) => [key, rows.map((row) => ({ ...row }))]),
      ) as typeof tables;
      transactions += 1;
      const id = transactions;
      open.push(id);
      try {
        return await work(delegates(id));
      } catch (error) {
        Object.assign(tables, snapshot);
        throw error;
      } finally {
        open.splice(open.lastIndexOf(id), 1);
      }
    },
  };
  return { client, tables, rawQueries, operations, note };
}

/**
 * A node row as `AGENT_UPDATE_NODE_SELECT` reads it: online (connection generation 1), Full,
 * outdated, self-update able.
 */
export function nodeRow(overrides: Row = {}): Row {
  return {
    id: "node-1",
    userId: "owner-1",
    slug: "box-1",
    connection: "ONLINE",
    lastHeartbeatAt: null,
    connectionGeneration: 1,
    trust: "FULL",
    trustLowerRequestedAt: null,
    trustChangedAt: null,
    cliVersion: "0.4.2",
    cliBuild: { commit: null, installMethod: "script", target: "x86_64-unknown-linux-gnu" },
    environment: null,
    features: {
      terminals: { supported: true, max: 4, approvalRequired: false },
      operatorTerminals: false,
      files: { roots: null, asRoot: false, source: "default" },
      runtimeHosts: [],
      mediaExpand: false,
      liveStt: false,
      jobReservations: true,
      rankIdle: true,
      secrets: [],
      selfUpdate: { strategies: ["self-replace"], instancesSurvive: true, remote: "allowed" },
    },
    agentUpdatePolicy: "ALLOWED",
    ...overrides,
  };
}
