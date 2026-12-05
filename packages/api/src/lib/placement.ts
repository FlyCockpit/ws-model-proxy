/**
 * The placement planner (lane F). Pure: callers load nodes, claims, instances and fabrics and
 * this decides where each instance of a start goes, what it must stop to make room, or why it
 * cannot run. Runtime start (`runtimes.start`) and profile apply (`profiles.apply`) both place
 * through it, so a preview, its fingerprint and the applied write agree.
 *
 * Accounting (contract round 3, item 7): a node's budget is its effective hardware (declared >
 * node config > detected, `nodes/hardware.ts`) minus every claim that is not RELEASED
 * (HELD and HELD_UNKNOWN; a stopping instance keeps its claim until the node proves the stop).
 * - Memory: `unified.memoryGb`, `cpu.ramGb` and `discrete.ramGb` count against the node's
 *   usable memory. A service runtime (no served models) claims its declared resources too.
 * - GPUs: a `discrete` rank takes `gpuCount` GPUs of one vendor (`vendor`, when set) that each
 *   have `vramGb` free. A unified GPU (GB10, an APU) has no VRAM of its own: what a rank takes on it
 *   comes out of the node's usable memory AND its shared accelerator budget, when known.
 *   The latter is effective accelerator memory minus unified GPUs' reserved VRAM, with no
 *   OS headroom deduction (the 2 GiB OS reserve is on system memory only). RAM-only claims
 *   do not consume it. Unified-kind entries also charge their memory to this shared pool.
 *   Host RAM (cpu.ramGb and discrete.ramGb) additionally fits the detected RAM-only budget,
 *   which excludes an AMD APU BIOS carve-out: R <= P - C - H, while R + G <= P - H and G <= A.
 *   Reservations reduce the corresponding pools. All unified GPUs share the accelerator budget.
 *   Claims are replayed in a fixed order with the same best-fit rule, so which
 *   GPU a claim holds is deterministic and freeing it gives back exactly what it took.
 * - Ports: every claim's `port` and `distPort` stay taken until the claim is released, also
 *   for an instance this plan stops (its start queues behind the stop, `blockedBy`).
 * - A restart's old and new claims overlap (`claim-overlap.ts`): a replaced run's claim that
 *   still holds (`PlacementRank.previous`: a rank's `prev*`, a superseded reservation) and the
 *   instance's current claims on the same node take max(Σcurrent, Σprevious) memory, the union
 *   of their GPUs (each the larger VRAM) and the union of their ports. A restart frees none of
 *   its own claims: they stay held until its leading STOP proves the old run stopped. Its new
 *   claims take only their growth over the old ones on each node (memory beyond them, VRAM
 *   beyond them on the GPUs they held, which it prefers; it may reuse its own ports), so
 *   restarting one of two models side by side costs that model's delta, never old + new. A
 *   restart that only fits once the old run's claims are gone is refused
 *   `restart_overlap_no_room`.
 * - Stopping: an instance already stopping (desired STOPPED) is planned like one this plan
 *   stops: its HELD claims' memory and GPUs are free, its ports stay taken, and a start on its
 *   nodes waits for it (`blockedBy`, warning `waits_for_stop`). A HELD_UNKNOWN claim is never
 *   freed by a stop, so no plan queues behind one; a start already queued behind a claim that
 *   is marked stopped meanwhile keeps waiting until it is RELEASED (the engine's blocker gate
 *   counts every claim not RELEASED, like this planner). Nodes free now are preferred.
 *
 * Choice (deterministic): one rank per node within an instance. Without preemption the planner
 * packs best-fit (least memory left over, then least GPU memory, then slug), which keeps whole
 * nodes free for multi-node instances. A multi-node instance stays inside ONE fabric (by name
 * when `launch.fabric` pins one): the smallest fabric that fits wins, then the name
 * (`no_shared_fabric` when no fabric has enough members). The head (rank 0) address and every
 * rank's `fabric_ip` come from that fabric's member IPs. A node set is usable only when every
 * Relay-only rank holds the head address in its frozen copy of that fabric (§4.4, else the node
 * refuses with `definition_frozen`) and one dist port, inside the intersection of the ranks'
 * port ranges, is free on every rank (a rank moves off the common port its own port took);
 * otherwise other sets are tried (`head_not_in_frozen_fabric` / `no_free_ports`, or
 * `fabric_port_ranges_disjoint` when the ranges share no port, when none works).
 *
 * Reservations (`launch.reservations`, single-node only): memory the instance holds on other
 * nodes without running anything there. Each is placed in the same plan as the rank, by its
 * labels (never by `nodeIds`: those pin the rank), on its own node other than the rank's, and
 * takes memory and GPUs exactly like a rank (no port). A loaded reservation claim
 * (`PlacementRank.reservation`) counts like any claim. When the best node for the rank leaves a
 * reservation no room, the next node for the rank is tried; a refusal names the reservation's
 * labels and why. Which nodes a reservation may use at all (scope, labels, trust, holds, online)
 * does not depend on the rank's node, so it is decided once per `place()`: a reservation no
 * node can take is refused before any node is tried for the rank, and each rank node tried
 * reuses the reservations' fits on every node that rank node's plan left unchanged.
 *
 * Definitions: a node holds at most `RUNTIME_DEFINITIONS_MAX` server-origin runtime versions it
 * requires, at any trust (a Relay-only node raised to Full is sent them all) (`PlacementNode.requiredVersionIds`: what runs or is stopping there,
 * `node-definitions.ts`), which the definition sync always sends. A rank of a version the node
 * does not require yet takes one more; when none is left the node refuses
 * `definition_slots_full`. A stop frees no slot until it is proven, so preemption cannot help,
 * and a restart counts its old and new versions. Reservations take none (nothing is dispatched
 * to their nodes), and a Relay-only node only starts versions it holds (`definition_frozen`).
 *
 * Work budget: a planner (one start preview, one profile plan, one automatic restart) does at
 * most `PLACEMENT_WORK_BUDGET` units of work (a fit, a stop set tried, a node checked), counted
 * across every `place()` it makes. Past it, the plan is refused `placement_too_complex` (pin the
 * nodes, or start fewer at once) instead of keeping the server busy.
 *
 * Preemption (only when nothing fits without it, only when the request allows it): the stop
 * set with the least disruption, compared as (contributed instances, instances, ranks, GiB
 * freed, ids). Only the caller's own running STARTABLE instances of another runtime are ever
 * stopped. Agents never stop an instance on a node that is not Full control, one whose served
 * models another user's pool runs (contributed), or one whose stop waits for a person.
 */
import type { RefusalReason } from "../contracts/refusals";
import { claimVramHolds } from "../nodes/hardware";
import { compareCodePoints } from "./canonical-json";
import {
  type ClaimUsage,
  NO_USAGE,
  overlapGrowth,
  overlapUsage,
  subtractUsage,
  sumUsage,
} from "./claim-overlap";
import { type LaunchCapabilities, type LaunchNeeds, launchRunsOn } from "./launch-capabilities";
import { NODE_NEEDS_UPDATE_MESSAGE } from "./node-update-messages";
import {
  type GpuVendor,
  launchReservations,
  RUNTIME_DEFINITIONS_MAX,
  type RuntimeLaunch,
  type RuntimeResource,
  runtimeResourceSchema,
} from "./runtime-spec";

// ── Inputs ──

export type PlacementGpu = {
  /** `vendor:index`, as `effectiveHardware` names it. */
  key: string;
  vendor: GpuVendor;
  /** Usable VRAM (GiB): the GPU's VRAM minus its reserved VRAM (0 when `unified`). */
  vramGb: number;
  /** Shares system memory: VRAM taken on it comes out of the node's `memoryGb`. */
  unified?: boolean;
};

/** A fabric as a Relay-only node froze it (`Node.frozenFabrics`, `nodeFabricSetsSchema`). */
export type PlacementFrozenFabric = {
  fabricId: string;
  /** The fabric's name when frozen: a launch that pins a fabric must match it (render.rs). */
  name: string;
  memberIps: readonly string[];
};

export type PlacementNode = {
  id: string;
  slug: string;
  online: boolean;
  needsUpdate?: boolean;
  /** Effective trust (a pending lower counts as Relay only). */
  trust: "RELAY" | "FULL";
  /** A person's or a profile's hold: nothing is placed here (`node_held`). */
  held: boolean;
  labels: readonly string[];
  portRange: readonly [number, number];
  /** Version ids the node holds (frozen at Relay only). */
  heldVersionIds: ReadonlySet<string>;
  /**
   * Server-origin version ids the node requires now (`requiredDefinitionsByNode`): what runs or
   * is stopping there. A rank of another version needs a free definition slot
   * (`RUNTIME_DEFINITIONS_MAX`), whatever the node's trust.
   */
  requiredVersionIds: ReadonlySet<string>;
  /**
   * The fabrics a Relay-only node checks a multi-node head against: what it froze; `"current"`
   * for a pending lower whose fabric definition is in sync (it will freeze its current
   * memberships, taken from the context's fabrics); null when not checked (Full control, or a
   * pending lower whose fabrics are not in sync).
   */
  frozenFabrics: readonly PlacementFrozenFabric[] | "current" | null;
  /** Usable node memory (GiB) before any claim (`effectiveHardware().usableMemoryGb`). */
  memoryGb: number;
  /** Unified node's GPU-addressable memory minus unified GPU reservations; unknown: no cap. */
  unifiedAcceleratorGb: number | null;
  /** Host RAM budget excluding a detected AMD APU carve-out; null: no extra cap. */
  ramOnlyGb: number | null;
  gpus: readonly PlacementGpu[];
  /** Free memory from a live `node.metrics` sample, or null. Warnings only. */
  liveFreeMemoryGb: number | null;
  /**
   * What runtime launches the node can run (`launchCapabilities`); null means no launch
   * mechanism is available, so placement refuses it.
   */
  launch: LaunchCapabilities | null;
};

export type PlacementRank = {
  /** Null once the node was deleted (its claim is released then). */
  nodeId: string | null;
  port: number;
  distPort: number | null;
  /** The rank's `resources` JSON (`runtimeResourceSchema`); anything else claims nothing. */
  resources: unknown;
  /** HELD_UNKNOWN (marked stopped) claims stay counted: no stop releases them. */
  claim: "HELD" | "HELD_UNKNOWN";
  /**
   * A reservation (`InstanceReservation`): memory and GPUs only, no port (`port` and `distPort`
   * are ignored). Its claim is its instance's rank claim.
   */
  reservation?: boolean;
  /**
   * A replaced run's claim that still holds (a rank's `prev*`, a superseded reservation): it
   * overlaps the instance's current claims on the same node instead of adding to them.
   */
  previous?: boolean;
};

export type PlacementInstance = {
  id: string;
  runtimeId: string;
  /** The instance owner (`RuntimeInstance.userId`). */
  ownerId: string;
  /** STARTABLE (an always-on runtime is never stopped by placement). */
  startable: boolean;
  /**
   * `desiredState` RUNNING. One that is not is already stopping: never a preemption candidate,
   * and its HELD claims are planned free (new ranks on its nodes wait for it).
   */
  running: boolean;
  /** Ranks whose claim is not RELEASED. */
  ranks: readonly PlacementRank[];
  /** One of its served models is a member of another user's pool. */
  contributed: boolean;
  /**
   * A stop step of a held rank runs in an operator terminal and waits for a person: the stop of
   * the launch that may still run there, else the current version's (`loadPlacementInstances`).
   */
  interactiveStop: boolean;
  /**
   * Reservation nodes its launches that may still run name (`launchCleanupNodes`): its stop
   * reaches them too (`loadPlacementContext`); absent: none.
   */
  cleanupNodeIds?: readonly string[];
};

export type PlacementFabric = {
  id: string;
  name: string;
  members: ReadonlyArray<{ nodeId: string; ip: string }>;
};

export type PlacementContext = {
  /** The caller's user id: only their own instances may be preempted. */
  callerId: string;
  /** `agentRulesApply(auth)`: Full-control nodes only, stricter preemption. */
  agent: boolean;
  nodes: readonly PlacementNode[];
  instances: readonly PlacementInstance[];
  fabrics: readonly PlacementFabric[];
  /**
   * Instances this operation stops anyway (a profile apply's stops): their resources are
   * planned free, their ports stay taken, and new ranks on their nodes wait for them.
   */
  stopping?: ReadonlySet<string>;
  /** Units of work this planner may do (`PLACEMENT_WORK_BUDGET`); tests lower it. */
  workBudget?: number;
};

type LaunchShape = Pick<
  RuntimeLaunch,
  "groupSize" | "resources" | "labels" | "port" | "fabric" | "reservations"
> &
  LaunchNeeds;

export type PlacementRequest = {
  runtimeId: string;
  versionId: string;
  launch: LaunchShape;
  /** Exactly these nodes, in rank order (explicit node ids or a restart). */
  nodeIds?: readonly string[];
  /**
   * A restart: the instance's own claims stay held (they overlap its new ones, which take only
   * their growth over them on each node), and it may reuse its own ports. Its reservations'
   * nodes (by index) are preferred when they still fit.
   */
  restart?: {
    instanceId: string;
    ports: readonly number[];
    distPort: number | null;
    reservationNodeIds?: ReadonlyArray<string | null>;
  };
  /** Nodes this request may use (a profile's placeable nodes). Absent: every node. */
  allowedNodeIds?: ReadonlySet<string>;
  /**
   * Nodes reservations may use (a profile's placeable nodes, whatever its item pins). Absent:
   * every node. `nodeIds` and `allowedNodeIds` never limit reservations.
   */
  reservationNodeIds?: ReadonlySet<string>;
  /**
   * The engine's automatic restart of `restart.instanceId` on its own nodes (`nodeIds`): those
   * nodes are checked for room (memory, GPUs, ports) only. Labels, trust, holds and frozen
   * definitions were checked when the instance was placed, and an offline node is the
   * lifecycle's unavailability rule. A multi-node instance takes a fabric again, as a start
   * does (its stop cleared the old one): none shared by its nodes refuses, and the restart
   * waits. Its reservations are placed again by their labels (their previous nodes first) with
   * every check.
   */
  retake?: boolean;
  /** Refuse a Relay-only node that does not hold this version (`definition_frozen`). */
  checkFrozen: boolean;
  /**
   * The version is a node-origin runtime's: its definition lives in the node's runtimes.json and
   * takes no definition slot. Absent: a server-origin version (it takes one).
   */
  nodeOrigin?: boolean;
  /** May stop instances to make room. */
  preempt: boolean;
};

// ── Outputs ──

export type PlannedPlacement = {
  nodeId: string;
  nodeSlug: string;
  nodeNumber: number;
  port: number;
  /** This node's IP on the instance's fabric (multi-node), else null. */
  fabricIp: string | null;
  resources: Record<string, unknown>;
};

export type PlannedReservation = {
  /** Position in `launch.reservations`. */
  index: number;
  nodeId: string;
  nodeSlug: string;
  labels: string[];
  /** The reservation's resources, with the GPUs the planner picked (`gpus`). */
  resources: Record<string, unknown>;
  /** GiB of node memory it holds (GPU memory included). */
  memoryGb: number;
};

export type PlannedStart = {
  placements: PlannedPlacement[];
  /** One per `launch.reservations` entry, in order (empty without reservations). */
  reservations: PlannedReservation[];
  fabric: { fabricId: string; name: string; headAddr: string } | null;
  distPort: number | null;
  /** Instances this plan stops that hold a claim on one of these nodes (start waits). */
  blockedBy: string[];
};

export type PlannedStop = { instanceId: string; runtimeId: string; reason: "preempted" };

export type PlacementRefusal = {
  reason: RefusalReason;
  subjectId: string | null;
  message: string;
  /** A `launch.reservations` entry that cannot be placed (the subject node's slug, if any). */
  reservation?: { index: number; labels: string[]; nodeSlug: string | null };
};

export type PlacementWarning = {
  code: "low_free_memory" | "interactive_needs_person" | "waits_for_stop";
  nodeId: string | null;
  detail: string;
};

export type PlacementResult =
  | { ok: true; start: PlannedStart; stops: PlannedStop[]; warnings: PlacementWarning[] }
  | { ok: false; refusal: PlacementRefusal };

// ── Resources ──

type Needs = {
  memoryGb: number;
  unifiedMemoryGb: number;
  gpuCount: number;
  vramGb: number;
  vendor: GpuVendor | null;
};

const NO_NEEDS: Needs = { memoryGb: 0, unifiedMemoryGb: 0, gpuCount: 0, vramGb: 0, vendor: null };

/**
 * The GPUs a discrete claim holds, as the planner recorded them in the rank's `resources`
 * (`gpus`: GPU keys). Absent on claims written before lane F.
 */
export function recordedGpuKeys(resources: unknown): string[] | null {
  if (!resources || typeof resources !== "object") return null;
  const gpus = Reflect.get(resources, "gpus");
  if (!Array.isArray(gpus) || !gpus.every((key) => typeof key === "string")) return null;
  return gpus;
}

/** What a rank's resources take from a node. Unparseable JSON takes nothing. */
export function resourceNeeds(resources: unknown): Needs {
  let spec = resources;
  if (
    resources &&
    typeof resources === "object" &&
    ("gpus" in resources || "unifiedGpus" in resources)
  ) {
    const {
      gpus: _recorded,
      unifiedGpus: _unified,
      ...rest
    } = resources as Record<string, unknown>;
    spec = rest;
  }
  const parsed = runtimeResourceSchema.safeParse(spec);
  if (!parsed.success) return NO_NEEDS;
  const resource = parsed.data;
  switch (resource.kind) {
    case "none":
      return NO_NEEDS;
    case "unified":
      return { ...NO_NEEDS, memoryGb: resource.memoryGb, unifiedMemoryGb: resource.memoryGb };
    case "cpu":
      return { ...NO_NEEDS, memoryGb: resource.ramGb };
    case "discrete":
      return {
        memoryGb: resource.ramGb ?? 0,
        unifiedMemoryGb: 0,
        gpuCount: resource.gpuCount,
        vramGb: resource.vramGb,
        vendor: resource.vendor ?? null,
      };
  }
}

/** Why a rank (or a reservation) does not fit on a node it may use. */
type FitReason = "not_enough_memory" | "definition_slots_full" | "port_in_use" | "no_free_ports";

/** Floating-point slack for GiB comparisons (values carry two decimals). */
const EPSILON = 1e-9;

/** `freeGb` is unused on a unified GPU: it shares the node's `memoryGb`. */
type GpuBudget = { key: string; vendor: GpuVendor; freeGb: number; unified: boolean };

/** Claimed ports, counted: two claims of one port (a restart and a thief) release separately. */
class PortClaims {
  readonly #counts: Map<number, number>;
  constructor(from?: PortClaims) {
    this.#counts = new Map(from ? from.#counts : []);
  }
  has(port: number): boolean {
    return (this.#counts.get(port) ?? 0) > 0;
  }
  add(port: number): void {
    this.#counts.set(port, (this.#counts.get(port) ?? 0) + 1);
  }
  delete(port: number): void {
    const count = (this.#counts.get(port) ?? 0) - 1;
    if (count > 0) this.#counts.set(port, count);
    else this.#counts.delete(port);
  }
}

type Budget = {
  memoryGb: number;
  unifiedAcceleratorGb: number | null;
  ramOnlyGb: number | null;
  gpus: GpuBudget[];
  ports: PortClaims;
  /**
   * Server-origin versions the node requires (its own, then this plan's ranks). Only added to:
   * a stop or a restart frees no slot until its stop is proven.
   */
  definitions: Set<string>;
};

function cloneBudget(budget: Budget): Budget {
  return {
    memoryGb: budget.memoryGb,
    unifiedAcceleratorGb: budget.unifiedAcceleratorGb,
    ramOnlyGb: budget.ramOnlyGb,
    gpus: budget.gpus.map((gpu) => ({ ...gpu })),
    ports: new PortClaims(budget.ports),
    definitions: new Set(budget.definitions),
  };
}

/**
 * Whether a rank of this request on a node needs a definition slot the node does not have. Every
 * node counts, whatever its trust: a Relay-only node raised to Full is sent everything it
 * requires, so what it requires never exceeds the cap at any trust (and a trust change, which
 * admission does not serialize with, never changes the count).
 */
function definitionSlotsFull(budget: Budget, request: PlacementRequest) {
  return (
    !request.nodeOrigin &&
    !budget.definitions.has(request.versionId) &&
    budget.definitions.size >= RUNTIME_DEFINITIONS_MAX
  );
}

/**
 * What a GPU has free: dedicated VRAM, or the smaller of remaining shared accelerator room
 * and node RAM after the rank's own memory (`reserveGb`).
 */
function gpuFreeGb(budget: Budget, gpu: GpuBudget, reserveGb: number): number {
  return gpu.unified
    ? Math.min(budget.memoryGb - reserveGb, budget.unifiedAcceleratorGb ?? Infinity)
    : gpu.freeGb;
}

/** How many of these GPU keys are unified (their VRAM comes out of node memory). */
function unifiedCount(budget: Budget, gpuKeys: readonly string[]): number {
  return budget.gpus.filter((gpu) => gpu.unified && gpuKeys.includes(gpu.key)).length;
}

/** The most GPU sets one search tries per vendor (bounded work on a node with many GPUs). */
const GPU_SETS_MAX = 4_096;

/**
 * `count` of `sorted` of one vendor that `feasible` accepts (the whole fit rule, `freshFits` or
 * `overFits`), per vendor in turn (the vendor of the best-fitting GPU first): every set of the vendor's GPUs in
 * best-fit order (the best-fit `count` first, then sets that swap later GPUs first), at most
 * {@link GPU_SETS_MAX} of them.
 */
function oneVendorFeasible<T extends { vendor: string }>(
  sorted: readonly T[],
  count: number,
  feasible: (picked: readonly T[]) => boolean,
): T[] | null {
  for (const vendor of new Set(sorted.map((gpu) => gpu.vendor))) {
    const same = sorted.filter((gpu) => gpu.vendor === vendor);
    if (same.length < count) continue;
    const indices = Array.from({ length: count }, (_, index) => index);
    for (let tried = 0; tried < GPU_SETS_MAX; tried++) {
      const picked = indices.map((index) => same[index] as T);
      if (feasible(picked)) return picked;
      // The next set in lexicographic order of positions, or none left.
      let at = count - 1;
      while (at >= 0 && indices[at] === same.length - count + at) at--;
      if (at < 0) break;
      indices[at] = (indices[at] ?? 0) + 1;
      for (let next = at + 1; next < count; next++) indices[next] = (indices[next - 1] ?? 0) + 1;
    }
  }
  return null;
}

/**
 * The GPUs a rank takes: `gpuCount` GPUs of one vendor (the named one, else the first vendor with a fitting set) with
 * `vramGb` free each, best fit (least free first, then key). Unified GPUs share the node memory
 * left after the rank's own memory. Null when they do not exist.
 */
function pickGpus(budget: Budget, needs: Needs): string[] | null {
  if (needs.gpuCount === 0) return [];
  const free = (gpu: GpuBudget) => gpuFreeGb(budget, gpu, needs.memoryGb);
  const fitting = budget.gpus
    .filter(
      (gpu) =>
        (needs.vendor === null || gpu.vendor === needs.vendor) &&
        free(gpu) + EPSILON >= needs.vramGb,
    )
    .sort((a, b) => free(a) - free(b) || compareCodePoints(a.key, b.key));
  const chosen = oneVendorFeasible(fitting, needs.gpuCount, (picked) =>
    freshFits(
      budget,
      needs,
      picked.map((gpu) => gpu.key),
    ),
  );
  return chosen ? chosen.map((gpu) => gpu.key) : null;
}

/**
 * Whether a new claim with these needs fits on these GPUs: its memory and the VRAM of the
 * unified ones in node memory, and each dedicated one's VRAM on that GPU (every claim is charged
 * on every GPU it may be on, `claimUsage`, so over-commit shows as negative free VRAM there and
 * nothing is placed on top). The one rule the GPU search and `fit` apply.
 */
function freshFits(budget: Budget, needs: Needs, gpuKeys: readonly string[]): boolean {
  const shared = unifiedCount(budget, gpuKeys);
  if (needs.memoryGb + shared * needs.vramGb > budget.memoryGb + EPSILON) return false;
  const sharedGb = needs.unifiedMemoryGb + shared * needs.vramGb;
  if (sharedGb > 0 && sharedGb > (budget.unifiedAcceleratorGb ?? Infinity) + EPSILON) return false;
  // Each sub-pool is checked only for a claim that uses it, like the accelerator pool above.
  const hostGb = needs.memoryGb - needs.unifiedMemoryGb;
  if (hostGb > 0 && hostGb > (budget.ramOnlyGb ?? Infinity) + EPSILON) return false;
  for (const key of gpuKeys) {
    const gpu = budget.gpus.find((candidate) => candidate.key === key);
    if (gpu && !gpu.unified && gpu.freeGb + EPSILON < needs.vramGb) return false;
  }
  return true;
}

/**
 * `freshFits` for a restart's claim over its old claims on the node: only its growth must fit,
 * in node memory and on each GPU it uses.
 */
function overFits(budget: Budget, needs: Needs, gpuKeys: readonly string[], floor: Floor): boolean {
  const take = overlapGrowth(floor.floor, floor.placed, usageOf(budget, needs, gpuKeys));
  if (!grows(take.memoryGb, budget.memoryGb)) return false;
  if (
    needs.memoryGb - needs.unifiedMemoryGb > 0 &&
    !grows(take.ramOnlyGb, budget.ramOnlyGb ?? Infinity)
  )
    return false;
  if (
    (needs.unifiedMemoryGb > 0 || unifiedCount(budget, gpuKeys) > 0) &&
    !grows(take.sharedVramGb, budget.unifiedAcceleratorGb ?? Infinity)
  )
    return false;
  // On each GPU the new claim uses (one only its old run holds is freed once that run stops:
  // its over-commit there is not the new claim's to cover).
  for (const [key, gb] of take.gpus) {
    if (!gpuKeys.includes(key)) continue;
    const gpu = budget.gpus.find((candidate) => candidate.key === key);
    if (gpu && !grows(gb, gpu.freeGb)) return false;
  }
  return true;
}

/**
 * What a claim with these needs takes on these GPUs: its memory plus the VRAM of the unified
 * ones (node memory), and the VRAM of each dedicated one. Keys the node lacks take nothing.
 */
function usageOf(budget: Budget, needs: Needs, gpuKeys: readonly string[]): ClaimUsage {
  let memoryGb = needs.memoryGb;
  let sharedVramGb = needs.unifiedMemoryGb;
  const ramOnlyGb = needs.memoryGb - needs.unifiedMemoryGb;
  const gpus = new Map<string, number>();
  for (const key of gpuKeys) {
    const gpu = budget.gpus.find((candidate) => candidate.key === key);
    if (!gpu) continue;
    if (gpu.unified) {
      memoryGb += needs.vramGb;
      sharedVramGb += needs.vramGb;
    } else gpus.set(key, (gpus.get(key) ?? 0) + needs.vramGb);
  }
  return { memoryGb, sharedVramGb, ramOnlyGb, gpus };
}

/** Takes (sign 1) or gives back (sign -1) a usage. */
function applyUsage(budget: Budget, usage: ClaimUsage, sign: 1 | -1): void {
  budget.memoryGb -= sign * usage.memoryGb;
  if (budget.ramOnlyGb !== null) budget.ramOnlyGb -= sign * usage.ramOnlyGb;
  if (budget.unifiedAcceleratorGb !== null)
    budget.unifiedAcceleratorGb -= sign * usage.sharedVramGb;
  for (const [key, gb] of usage.gpus) {
    const gpu = budget.gpus.find((candidate) => candidate.key === key);
    if (gpu) gpu.freeGb -= sign * gb;
  }
}

/**
 * A restarting instance's old claims on one node (`floor`: their overlapped usage, still held
 * in the budget, and the GPU keys they hold) and its new claims placed there so far (`placed`).
 * A new claim there takes only `overlapGrowth(floor, placed, claim)`.
 */
type Floor = { floor: ClaimUsage; keys: ReadonlySet<string>; placed: ClaimUsage };

/**
 * Whether `growth` (GiB) fits in `freeGb`. No growth fits only where the old claims fit too: on a
 * node already over-committed (its hardware shrank, or a start queued behind this instance's
 * stop counted on its room) even an unchanged restart is refused, as a start would be.
 */
function grows(growth: number, freeGb: number): boolean {
  return growth <= freeGb + EPSILON;
}

/**
 * `pickGpus` for a restart's claim over its old claims on the node (`floor`): a GPU fits when
 * the VRAM it adds beyond what the old claims hold there fits; the GPUs the old claims hold come
 * first (so an unchanged restart keeps its GPUs and adds nothing), then best fit by what is left.
 */
function pickGpusOver(budget: Budget, needs: Needs, floor: Floor): string[] | null {
  if (needs.gpuCount === 0) return [];
  const growth = (gpu: GpuBudget) =>
    gpu.unified
      ? overlapGrowth(floor.floor, floor.placed, {
          memoryGb: needs.memoryGb + needs.vramGb,
          sharedVramGb: needs.vramGb,
          ramOnlyGb: needs.memoryGb,
          gpus: new Map(),
        }).memoryGb
      : (overlapGrowth(floor.floor, floor.placed, {
          memoryGb: 0,
          sharedVramGb: 0,
          ramOnlyGb: 0,
          gpus: new Map([[gpu.key, needs.vramGb]]),
        }).gpus.get(gpu.key) ?? 0);
  const acceleratorGrowth = overlapGrowth(floor.floor, floor.placed, {
    memoryGb: 0,
    sharedVramGb: needs.vramGb,
    ramOnlyGb: 0,
    gpus: new Map(),
  }).sharedVramGb;
  const left = (gpu: GpuBudget) =>
    gpu.unified
      ? Math.min(
          budget.memoryGb - growth(gpu),
          (budget.unifiedAcceleratorGb ?? Infinity) - acceleratorGrowth,
        )
      : gpu.freeGb - growth(gpu);
  const fitting = budget.gpus
    .filter(
      (gpu) =>
        (needs.vendor === null || gpu.vendor === needs.vendor) &&
        grows(growth(gpu), gpu.unified ? budget.memoryGb : gpu.freeGb) &&
        (!gpu.unified || grows(acceleratorGrowth, budget.unifiedAcceleratorGb ?? Infinity)),
    )
    .sort(
      (a, b) =>
        Number(floor.keys.has(b.key)) - Number(floor.keys.has(a.key)) ||
        left(a) - left(b) ||
        compareCodePoints(a.key, b.key),
    );
  const chosen = oneVendorFeasible(fitting, needs.gpuCount, (picked) =>
    overFits(
      budget,
      needs,
      picked.map((gpu) => gpu.key),
      floor,
    ),
  );
  return chosen ? chosen.map((gpu) => gpu.key) : null;
}

/**
 * What an existing claim takes: its memory, and its VRAM on every GPU it may be on
 * (`claimVramHolds`, shared with the node views): where it is when it recorded its GPUs and the
 * node reports them, on every candidate GPU (and node memory for unified ones) where it does
 * not. Never a guess, so each GPU's own room decides a new claim.
 */
function claimUsage(budget: Budget, needs: Needs, resources: unknown): ClaimUsage {
  if (needs.gpuCount === 0) return usageOf(budget, needs, []);
  const holds = claimVramHolds(resources, budget.gpus);
  return {
    memoryGb: needs.memoryGb + holds.sharedGb,
    sharedVramGb: holds.sharedGb,
    ramOnlyGb: needs.memoryGb,
    gpus: holds.dedicated,
  };
}

/**
 * The recorded GPUs of a claim that are unified (`unifiedGpus`, written with `gpus`, empty when
 * none is: its absence marks a claim recorded before it, `sharedVramGpuKeys`).
 */
function unifiedOf(node: PlacementNode, gpuKeys: readonly string[]): { unifiedGpus: string[] } {
  return {
    unifiedGpus: gpuKeys.filter((key) => node.gpus.some((gpu) => gpu.key === key && gpu.unified)),
  };
}

/**
 * A rank's port: the version's fixed port (that one or none), or a restart's own port, kept only
 * while it is inside the node's current range and free (else another port of the range, like a
 * new start: the node refuses a dynamic port outside its range).
 */
type RankPort = { fixed?: number; kept?: number };

/** What port rank `index` of the request wants (`RankPort`). */
function wantedPort(request: PlacementRequest, index: number): RankPort {
  const fixed = request.launch.port?.fixed;
  if (fixed !== undefined) return { fixed };
  const kept = request.restart?.ports[index];
  return kept === undefined ? {} : { kept };
}

function inRange(port: number, [start, end]: readonly [number, number]): boolean {
  return port >= start && port <= end;
}

/** The fixed port if free; else the kept port if usable; else the range's lowest free port. */
function freePort(budget: Budget, node: PlacementNode, wanted: RankPort): number | null {
  if (wanted.fixed !== undefined) return budget.ports.has(wanted.fixed) ? null : wanted.fixed;
  const kept = wanted.kept;
  if (kept !== undefined && inRange(kept, node.portRange) && !budget.ports.has(kept)) return kept;
  for (let port = node.portRange[0]; port <= node.portRange[1]; port++)
    if (!budget.ports.has(port)) return port;
  return null;
}

type Fit =
  | {
      ok: true;
      port: number;
      gpuKeys: string[];
      needs: Needs;
      /** What it takes from the budget (a restart's claim: its growth over the old claims). */
      take: ClaimUsage;
    }
  | { ok: false; reason: "not_enough_memory" | "port_in_use" | "no_free_ports" };

/**
 * The needs a claim is fitted with, in order: its own; then, when it wants GPUs and names no
 * vendor, pinned to each vendor the node has. The unpinned pick takes the best-fitting GPUs'
 * vendor, whose GPUs together may lack the room another vendor's have.
 */
function vendorTrials(budget: Budget, needs: Needs): Needs[] {
  if (needs.vendor !== null || needs.gpuCount === 0) return [needs];
  const vendors = [...new Set(budget.gpus.map((gpu) => gpu.vendor))].sort(compareCodePoints);
  return [needs, ...vendors.map((vendor) => ({ ...needs, vendor }))];
}

function fit(
  node: PlacementNode,
  budget: Budget,
  resources: unknown,
  wanted: RankPort,
  /** False for a reservation: it takes no port (`port` is 0). */
  needsPort = true,
  /** A restart's old claims on this node (`Floor`): the claim takes its growth over them. */
  floor?: Floor,
): Fit {
  let refused: Fit = { ok: false, reason: "not_enough_memory" };
  for (const needs of vendorTrials(budget, resourceNeeds(resources))) {
    const fitted = floor
      ? fitOver(node, budget, needs, wanted, needsPort, floor)
      : fitFresh(node, budget, needs, wanted, needsPort);
    // Ports do not depend on the vendor.
    if (fitted.ok || fitted.reason !== "not_enough_memory") return fitted;
    refused = fitted;
  }
  return refused;
}

/** `fit` of a claim with these needs on a node it holds nothing on yet. */
function fitFresh(
  node: PlacementNode,
  budget: Budget,
  needs: Needs,
  wanted: RankPort,
  needsPort: boolean,
): Fit {
  if (needs.memoryGb > budget.memoryGb + EPSILON) return { ok: false, reason: "not_enough_memory" };
  // GPUs the whole fit rule accepts (`freshFits`), or none.
  const gpuKeys = needs.gpuCount === 0 ? [] : pickGpus(budget, needs);
  if (!gpuKeys || !freshFits(budget, needs, gpuKeys))
    return { ok: false, reason: "not_enough_memory" };
  const take = usageOf(budget, needs, gpuKeys);
  if (!needsPort) return { ok: true, port: 0, gpuKeys, needs, take };
  const port = freePort(budget, node, wanted);
  if (port === null)
    return { ok: false, reason: wanted.fixed === undefined ? "no_free_ports" : "port_in_use" };
  return { ok: true, port, gpuKeys, needs, take };
}

/** `fit` of a restart's claim over its old claims on the node: only its growth must fit. */
function fitOver(
  node: PlacementNode,
  budget: Budget,
  needs: Needs,
  wanted: RankPort,
  needsPort: boolean,
  floor: Floor,
): Fit {
  // GPUs the whole fit rule accepts (`overFits`), or none.
  const gpuKeys = needs.gpuCount === 0 ? [] : pickGpusOver(budget, needs, floor);
  if (!gpuKeys || !overFits(budget, needs, gpuKeys, floor))
    return { ok: false, reason: "not_enough_memory" };
  const take = overlapGrowth(floor.floor, floor.placed, usageOf(budget, needs, gpuKeys));
  if (!needsPort) return { ok: true, port: 0, gpuKeys, needs, take };
  const port = freePort(budget, node, wanted);
  if (port === null)
    return { ok: false, reason: wanted.fixed === undefined ? "no_free_ports" : "port_in_use" };
  return { ok: true, port, gpuKeys, needs, take };
}

// ── Disruption cost ──

/** Contributed instances, instances, ranks, GiB freed, then the ids (lexicographic). */
type Cost = { numbers: [number, number, number, number]; ids: string };

const ZERO_COST: Cost = { numbers: [0, 0, 0, 0], ids: "" };

function compareCost(a: Cost, b: Cost): number {
  for (let index = 0; index < a.numbers.length; index++) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (Math.abs(difference) > EPSILON) return difference;
  }
  return compareCodePoints(a.ids, b.ids);
}

/** GiB an instance holds (GPU memory included), its old and new claims on a node overlapping. */
function instanceMemoryGb(instance: PlacementInstance): number {
  const byNode = new Map<string | null, { current: ClaimUsage[]; previous: ClaimUsage[] }>();
  for (const rank of instance.ranks) {
    const group = byNode.get(rank.nodeId) ?? { current: [], previous: [] };
    byNode.set(rank.nodeId, group);
    const memoryGb = resourceNeeds(rank.resources).memoryGb + gpuGb(rank.resources);
    (rank.previous ? group.previous : group.current).push({
      memoryGb,
      sharedVramGb: 0,
      ramOnlyGb: 0,
      gpus: new Map(),
    });
  }
  return [...byNode.values()].reduce(
    (sum, group) => sum + overlapUsage(group.current, group.previous).memoryGb,
    0,
  );
}

/** The claims of an instance's current run (a replaced run's that still hold left out). */
function currentClaims(instance: PlacementInstance): PlacementRank[] {
  return instance.ranks.filter((rank) => !rank.previous);
}

function gpuGb(resources: unknown): number {
  const needs = resourceNeeds(resources);
  return needs.gpuCount * needs.vramGb;
}

function costOf(victims: readonly PlacementInstance[]): Cost {
  if (victims.length === 0) return ZERO_COST;
  return {
    numbers: [
      victims.filter((victim) => victim.contributed).length,
      victims.length,
      victims.reduce((sum, victim) => sum + currentClaims(victim).length, 0),
      victims.reduce((sum, victim) => sum + instanceMemoryGb(victim), 0),
    ],
    ids: victims
      .map((victim) => victim.id)
      .sort(compareCodePoints)
      .join(","),
  };
}

/** At most this many preemption candidates per node are considered (2^n subsets). */
const MAX_VICTIMS_PER_NODE = 10;

// ── Refusals ──

/** Which reason a refusal names when nodes failed for several: the closest miss first. */
const REASON_ORDER: readonly RefusalReason[] = [
  "not_enough_memory",
  "definition_slots_full",
  "port_in_use",
  "no_free_ports",
  "upgrade_wsmp",
  "node_offline",
  "node_held",
  "definition_frozen",
  "trust_relay",
  "unsupported_platform",
  "label_mismatch",
  "not_enough_nodes",
];

const MESSAGES: Partial<Record<RefusalReason, string>> = {
  trust_relay:
    "This node is Relay only: agents cannot start or stop runtimes there. A person can do it in the browser.",
  node_offline: "This node is offline.",
  upgrade_wsmp: NODE_NEEDS_UPDATE_MESSAGE,
  node_held:
    "A person or a profile put this node on hold; nothing is placed there until it is released.",
  label_mismatch: "This node lacks a label the runtime requires.",
  unsupported_platform:
    "This node cannot run the runtime's launch: its platform lacks the management mode or the shell the commands need.",
  definition_frozen:
    "This node is Relay only and does not hold this version; a person can start only what it holds.",
  no_free_ports: "This node has no free port in its range.",
  port_in_use: "The runtime's port is already claimed on this node.",
  unknown_node: "That node does not exist.",
  invalid_node_count: "Give exactly one node per rank (groupSize).",
  not_enough_nodes: "Not enough eligible nodes are online for this runtime.",
  placement_too_complex:
    "Placing this start took too much work (many nodes, reservations or stops to try). Pin the nodes (nodeIds or a profile), or start fewer at once.",
  head_not_in_frozen_fabric:
    "A Relay-only node does not hold the head's address in its frozen copy of this fabric, so it would refuse the start. Raise its trust to Full, or start on nodes whose frozen fabric includes the head.",
  definition_slots_full: `This node already needs ${RUNTIME_DEFINITIONS_MAX} runtime definitions for what runs or is stopping on it; stop an instance there (or wait for a restart to finish) first.`,
  restart_overlap_no_room:
    "The running instance keeps its memory, GPUs and ports until its stop is confirmed, and the restart needs more room beside them than the node has. Stop the instance first and start it once the stop is confirmed, free room on the node, or restart with resources that fit.",
};

/** Set-level reasons (a whole node set was found but cannot run), the closest miss first. */
const GROUP_REASONS = [
  "no_free_ports",
  "head_not_in_frozen_fabric",
  "fabric_port_ranges_disjoint",
] as const;
type GroupReason = (typeof GROUP_REASONS)[number];

const GROUP_MESSAGES: Record<GroupReason, string> = {
  no_free_ports:
    "No set of nodes that fits has one dist port free on every node; free a port or widen the nodes' port ranges.",
  head_not_in_frozen_fabric:
    "In every set of nodes that fits, a Relay-only node does not hold the head's address in its frozen copy of the fabric, so it would refuse the start. Raise its trust to Full, or start on nodes whose frozen fabric includes the head.",
  fabric_port_ranges_disjoint:
    "The nodes of every set that fits have port ranges with no port in common, and a multi-node instance needs one dist port on every node. Make the ranges overlap.",
};

/**
 * At most this many other node sets are tried per pass of one `place()` (across every fabric and
 * preemption seed) when the best set cannot run. Each try is one greedy run: groupSize ×
 * candidates fits, each trying up to 2^MAX_VICTIMS_PER_NODE stop sets with preemption.
 */
const MAX_SET_TRIES = 32;

/**
 * Units of work one planner may do across all its `place()` calls (see the module comment):
 * one per fit tried (each stop set tried with preemption is one), one per node checked for a
 * rank or a reservation. Enough for 64 starts on 2,000 nodes without reservations; a few
 * hundred milliseconds of planning at most (about 0.6 s measured for the costliest kind of unit).
 */
export const PLACEMENT_WORK_BUDGET = 600_000;

/** Thrown inside one `place()` when the planner's work budget is spent (caught there). */
class WorkBudgetSpent extends Error {}

/** Why a whole node set cannot run, and the node it is about (the first refusing node). */
type GroupProblem = { reason: GroupReason; subjectId: string | null; message?: string };

function refusal(reason: RefusalReason, subjectId: string | null, message?: string) {
  return { reason, subjectId, message: message ?? MESSAGES[reason] ?? reason };
}

/** Name only the additional pools that fail, independently of the total RAM constraint. */
function memoryLimits(
  node: PlacementNode,
  budget: Budget | undefined,
  needs: Needs,
  floor?: Floor,
): string {
  if (!budget) return "";
  const limits: string[] = [];
  const ramTake = floor
    ? overlapGrowth(floor.floor, floor.placed, usageOf(budget, needs, [])).ramOnlyGb
    : needs.memoryGb - needs.unifiedMemoryGb;
  if (
    node.ramOnlyGb !== null &&
    needs.memoryGb - needs.unifiedMemoryGb > 0 &&
    ramTake > (budget.ramOnlyGb ?? Infinity) + EPSILON
  )
    limits.push(
      ` RAM-only limit on ${node.slug}: ${gib(node.ramOnlyGb)} usable, ${gib(Math.max(0, budget.ramOnlyGb ?? 0))} free; host RAM cannot use the APU BIOS VRAM carve-out.`,
    );
  if (node.unifiedAcceleratorGb !== null) {
    // Ignore RAM here so a RAM-only failure never blames an accelerator pool with enough room.
    // Keep dedicated GPU limits: a fitting dedicated alternative means the shared cap did not fail.
    const trial = { ...budget, memoryGb: Infinity, ramOnlyGb: null };
    const fitsPool = (b: Budget) => {
      const keys = floor ? pickGpusOver(b, needs, floor) : pickGpus(b, needs);
      return keys !== null && (floor ? overFits(b, needs, keys, floor) : freshFits(b, needs, keys));
    };
    if (!fitsPool(trial) && fitsPool({ ...trial, unifiedAcceleratorGb: null }))
      limits.push(
        ` Unified accelerator limit on ${node.slug}: ${gib(node.unifiedAcceleratorGb)} usable, ${gib(Math.max(0, budget.unifiedAcceleratorGb ?? 0))} free for GPU-side memory (unified entries and VRAM across all unified GPUs).`,
      );
  }
  return limits.join("");
}

function gib(value: number): string {
  return `${Math.round(value * 100) / 100} GiB`;
}

// ── The planner ──

type Working = {
  budgets: Map<string, Budget>;
  /** Instances stopped by this request so far (beyond the planner's committed stops). */
  victims: Set<string>;
  /** A restart's old claims per node (`Floor`), its new claims there take their growth. */
  floors: Map<string, Floor>;
};

/** One instance's claims on one node in one claim state (`PlacementPlanner.#groups`). */
type ClaimGroup = {
  nodeId: string;
  /** HELD (a stop frees it); else HELD_UNKNOWN (only a proof or a person does). */
  held: boolean;
  /** What the budget counts for them: old and new claims overlapping. */
  usage: ClaimUsage;
  /** Every GPU key they hold (a restart prefers these). */
  keys: Set<string>;
};

type RankChoice = {
  node: PlacementNode;
  victims: PlacementInstance[];
  port: number;
  gpuKeys: string[];
  needs: Needs;
  /** What it takes from the node's budget (`Fit.take`). */
  take: ClaimUsage;
  /** Memory, then GPU memory left on the node after this rank (best fit). */
  leftover: [number, number];
  /** An instance already stopping holds a claim here: the rank waits for its release. */
  waits: boolean;
  /** The version a rank makes the node require (null: a reservation, or node-origin). */
  definition: string | null;
};

type InstanceChoice = {
  working: Working;
  ranks: RankChoice[];
  /** One per `launch.reservations` entry, in order (no port). */
  reservations: RankChoice[];
  fabric: PlacementFabric | null;
  cost: Cost;
  leftover: number;
};

export class PlacementPlanner {
  readonly #context: PlacementContext;
  readonly #nodes: Map<string, PlacementNode>;
  readonly #instances: Map<string, PlacementInstance>;
  #budgets: Map<string, Budget>;
  /**
   * Each instance's claims per node and claim state, as the budgets count them: their usage
   * with the replaced run's claims overlapping the current ones (`claim-overlap.ts`), and the
   * GPU keys they hold. Freed and taken as a whole (a stop, a restart's floor).
   */
  readonly #groups = new Map<string, ClaimGroup[]>();
  /**
   * Every instance planned to stop: the context's, those already stopping (`#draining`) and this
   * planner's preemptions. Their HELD claims are free in the budgets; their ports stay taken.
   */
  readonly #stopping: Set<string>;
  /** Instances already stopping before this plan (desired STOPPED, a claim still HELD). */
  readonly #draining: Set<string>;
  /** Each node's frozen fabrics as checked (`"current"` resolved), or null: not checked. */
  readonly #frozen: Map<string, readonly PlacementFrozenFabric[] | null>;
  /** Alternative node sets still allowed in this pass (`MAX_SET_TRIES`). */
  #setTries = MAX_SET_TRIES;
  /** Why the last rank choice left a reservation no room (this `place()` call), or null. */
  #reservationRefusal: PlacementRefusal | null = null;
  readonly #stops: PlannedStop[] = [];
  /** Work left (`PLACEMENT_WORK_BUDGET`), across every `place()` of this planner. */
  #workLeft: number;
  /** Work done so far (`work`). */
  #workDone = 0;
  /**
   * This `place()`'s reservations: the nodes each may use whatever node the rank takes (scope,
   * labels, eligibility), and why the others with its labels cannot. Null: no reservations.
   */
  #reservationScan: ReservationScan | null = null;

  constructor(context: PlacementContext) {
    this.#context = context;
    this.#workLeft = context.workBudget ?? PLACEMENT_WORK_BUDGET;
    this.#nodes = new Map(context.nodes.map((node) => [node.id, node]));
    this.#instances = new Map(context.instances.map((instance) => [instance.id, instance]));
    this.#draining = new Set(
      context.instances
        .filter((instance) => !instance.running && instance.ranks.some(isHeld))
        .map((instance) => instance.id),
    );
    this.#stopping = new Set([...(context.stopping ?? []), ...this.#draining]);
    this.#frozen = new Map(
      context.nodes.map((node) => [
        node.id,
        node.frozenFabrics === "current"
          ? context.fabrics
              .filter((fabric) => fabric.members.some((member) => member.nodeId === node.id))
              .map((fabric) => ({
                fabricId: fabric.id,
                name: fabric.name,
                memberIps: fabric.members.map((member) => member.ip),
              }))
          : node.frozenFabrics,
      ]),
    );
    this.#budgets = new Map(
      context.nodes.map((node) => [
        node.id,
        {
          memoryGb: node.memoryGb,
          unifiedAcceleratorGb: node.unifiedAcceleratorGb,
          ramOnlyGb: node.ramOnlyGb,
          gpus: [...node.gpus]
            .sort((a, b) => compareCodePoints(a.key, b.key))
            .map((gpu) => ({
              key: gpu.key,
              vendor: gpu.vendor,
              freeGb: gpu.unified ? 0 : gpu.vramGb,
              unified: gpu.unified === true,
            })),
          ports: new PortClaims(),
          definitions: new Set(node.requiredVersionIds),
        },
      ]),
    );
    // Replay every claim (instance id, rank order): each is charged where it may be
    // (`claimUsage`), whatever was replayed before it.
    const ordered = [...context.instances].sort((a, b) => compareCodePoints(a.id, b.id));
    const usages = new Map<string, ClaimUsage>();
    for (const instance of ordered)
      instance.ranks.forEach((rank, index) => {
        if (!rank.nodeId) return;
        const budget = this.#budgets.get(rank.nodeId);
        if (!budget) return;
        if (!rank.reservation) {
          budget.ports.add(rank.port);
          if (rank.distPort !== null) budget.ports.add(rank.distPort);
        }
        const usage = claimUsage(budget, resourceNeeds(rank.resources), rank.resources);
        usages.set(`${instance.id}|${index}`, usage);
        if (!this.#freedByStop(instance.id, rank)) applyUsage(budget, usage, 1);
      });
    // One instance's old and new claims on a node overlap: what the replay counted twice of
    // them is given back (Σall − overlap), so the budget counts max(Σcurrent, Σprevious).
    for (const instance of ordered) {
      const groups = new Map<string, ClaimGroup & { current: ClaimUsage[]; old: ClaimUsage[] }>();
      instance.ranks.forEach((rank, index) => {
        const usage = usages.get(`${instance.id}|${index}`);
        if (!rank.nodeId || !usage) return;
        const key = `${rank.nodeId}|${rank.claim}`;
        const group = groups.get(key) ?? {
          nodeId: rank.nodeId,
          held: isHeld(rank),
          usage: NO_USAGE,
          keys: new Set<string>(),
          current: [],
          old: [],
        };
        groups.set(key, group);
        (rank.previous ? group.old : group.current).push(usage);
        for (const gpu of usage.gpus.keys()) group.keys.add(gpu);
        for (const gpu of recordedGpuKeys(rank.resources) ?? []) group.keys.add(gpu);
      });
      const kept: ClaimGroup[] = [];
      for (const group of groups.values()) {
        const usage = overlapUsage(group.current, group.old);
        const budget = this.#budgets.get(group.nodeId);
        const freed = this.#stopping.has(instance.id) && group.held;
        if (budget && !freed)
          applyUsage(budget, subtractUsage(sumUsage([...group.current, ...group.old]), usage), -1);
        kept.push({ nodeId: group.nodeId, held: group.held, usage, keys: group.keys });
      }
      this.#groups.set(instance.id, kept);
    }
  }

  /** Units of work this planner has done (`PLACEMENT_WORK_BUDGET`). */
  get work(): number {
    return this.#workDone;
  }

  /** Charges `units` of work; past the budget the current `place()` is refused. */
  #charge(units = 1): void {
    this.#workDone += units;
    this.#workLeft -= units;
    if (this.#workLeft < 0) throw new WorkBudgetSpent();
  }

  /** Every instance this planner decided to stop so far (sorted by id). */
  get stops(): PlannedStop[] {
    return [...this.#stops].sort((a, b) => compareCodePoints(a.instanceId, b.instanceId));
  }

  /** Places one instance; on success its claims (and any preemption) are committed. */
  place(request: PlacementRequest): PlacementResult {
    let chosen: InstanceChoice | { refusal: PlacementRefusal };
    try {
      chosen = this.#chooseOnce(request, false);
      // A restart that does not fit beside its own old claims: refused for that reason when it
      // would fit once they are gone (the old run's stop proven), so the person knows to stop
      // it first instead of looking for room that is not missing.
      if (
        "refusal" in chosen &&
        request.restart &&
        chosen.refusal.reason === "not_enough_memory" &&
        (this.#groups.get(request.restart.instanceId)?.length ?? 0) > 0 &&
        !("refusal" in this.#chooseOnce(request, true))
      )
        chosen = {
          refusal: refusal(
            "restart_overlap_no_room",
            chosen.refusal.subjectId,
            `${chosen.refusal.message} ${MESSAGES.restart_overlap_no_room}`,
          ),
        };
    } catch (error) {
      if (!(error instanceof WorkBudgetSpent)) throw error;
      // Nothing of this plan was committed (commits happen below, after the choice).
      this.#workLeft = -1;
      return { ok: false, refusal: refusal("placement_too_complex", null) };
    }
    if ("refusal" in chosen) return { ok: false, refusal: chosen.refusal };
    return this.#commitChoice(request, chosen);
  }

  /**
   * One `#choose` with this `place()`'s per-call state reset. `ownClaimsFree`: as if the
   * restarting instance's old claims were gone (only to tell `restart_overlap_no_room`).
   */
  #chooseOnce(
    request: PlacementRequest,
    ownClaimsFree: boolean,
  ): InstanceChoice | { refusal: PlacementRefusal } {
    this.#reservationRefusal = null;
    this.#reservationScan = null;
    try {
      return this.#choose(request, ownClaimsFree);
    } finally {
      this.#reservationScan = null;
    }
  }

  /** The placement of one request (charged to the work budget), not yet committed. */
  #choose(
    request: PlacementRequest,
    ownClaimsFree = false,
  ): InstanceChoice | { refusal: PlacementRefusal } {
    // A spent budget refuses at once (also every later place() of this planner).
    this.#charge(1 + this.#budgets.size);
    const working: Working = {
      budgets: this.#cloneBudgets(),
      victims: new Set(),
      floors: new Map(),
    };
    if (request.restart)
      this.#freeInstance(
        working,
        request.restart.instanceId,
        ownClaimsFree ? "release" : "restart",
      );
    // Reservations no rank node can help (no node may take one, or too few for all of them):
    // refused once, before any node is tried for the rank.
    const scan = this.#scanReservations(request);
    if (scan && "failed" in scan) return { refusal: this.#unassignable(working, request, scan) };
    this.#reservationScan = scan;

    const chosen = request.nodeIds
      ? this.#placeOnNodes(working, request, request.nodeIds)
      : this.#placeAuto(working, request);
    if ("refusal" in chosen) return chosen;
    if (chosen.working.victims.size > 0) this.#pruneVictims(working, request, chosen);
    return chosen;
  }

  /** Commits a chosen placement (budgets, stops) and describes it. */
  #commitChoice(request: PlacementRequest, chosen: InstanceChoice): PlacementResult {
    const { ranks, fabric } = chosen;
    // dist_port: one port free on every rank's node (multi-node only).
    let distPort: number | null = null;
    if (request.launch.groupSize > 1) {
      const plan = this.#distPlan(
        chosen.working,
        ranks,
        request.restart,
        request.launch.port?.fixed === undefined,
      );
      if ("reason" in plan)
        return {
          ok: false,
          refusal: refusal(plan.reason, ranks[0]?.node.id ?? null, plan.message),
        };
      // A rank whose own port is the only common one moves to another of its ports.
      for (const [rank, port] of plan.moves) {
        const budget = chosen.working.budgets.get(rank.node.id);
        budget?.ports.delete(rank.port);
        rank.port = port;
        budget?.ports.add(port);
      }
      distPort = plan.port;
      for (const rank of ranks) chosen.working.budgets.get(rank.node.id)?.ports.add(distPort);
    }

    // Commit.
    this.#budgets = chosen.working.budgets;
    // A restart may reuse its own ports, but the old run's stay taken until its stop is proven
    // (they were freed in the working budgets only so the plan could pick them).
    if (request.restart) {
      const instance = this.#instances.get(request.restart.instanceId);
      for (const rank of instance?.ranks ?? []) {
        if (!rank.nodeId || rank.reservation) continue;
        const budget = this.#budgets.get(rank.nodeId);
        budget?.ports.add(rank.port);
        if (rank.distPort !== null) budget?.ports.add(rank.distPort);
      }
    }
    const victimIds = [...chosen.working.victims].sort(compareCodePoints);
    const warnings: PlacementWarning[] = [];
    const stops: PlannedStop[] = [];
    for (const id of victimIds) {
      const victim = this.#instances.get(id);
      if (!victim) continue;
      this.#stopping.add(id);
      const stop = { instanceId: id, runtimeId: victim.runtimeId, reason: "preempted" as const };
      this.#stops.push(stop);
      stops.push(stop);
      if (victim.interactiveStop)
        warnings.push({
          code: "interactive_needs_person",
          nodeId: null,
          detail: "A stopped instance has a stop step a person runs in a terminal.",
        });
    }
    const reserved = chosen.reservations;
    // A reservation's node counts too: its memory is used once the rank runs.
    const nodeIds = new Set([...ranks, ...reserved].map((rank) => rank.node.id));
    // Never its own id: a restart waiting for itself would never start.
    const blockedBy = [...this.#stopping]
      .filter(
        (id) =>
          id !== request.restart?.instanceId && this.#heldOn(id, (nodeId) => nodeIds.has(nodeId)),
      )
      .sort(compareCodePoints);
    // A restarted instance runs again: later plans no longer wait for it.
    if (request.restart) {
      this.#stopping.delete(request.restart.instanceId);
      this.#draining.delete(request.restart.instanceId);
    }
    for (const rank of [...ranks, ...reserved]) {
      const live = rank.node.liveFreeMemoryGb;
      const on = (nodeId: string) => nodeId === rank.node.id;
      // A node a stop frees reports its memory only after the stop.
      const freed = blockedBy.some((id) => this.#heldOn(id, on));
      // Not this plan's stop, so the preview's stops do not show it: say the start waits.
      if (blockedBy.some((id) => this.#draining.has(id) && this.#heldOn(id, on)))
        warnings.push({
          code: "waits_for_stop",
          nodeId: rank.node.id,
          detail:
            "An instance that is already stopping holds room on this node; this start waits until the node releases it.",
        });
      // VRAM on a unified GPU is system memory too.
      const sharedGb =
        rank.node.gpus.filter((gpu) => gpu.unified && rank.gpuKeys.includes(gpu.key)).length *
        rank.needs.vramGb;
      if (!freed && live !== null && rank.needs.memoryGb + sharedGb > live + EPSILON)
        warnings.push({
          code: "low_free_memory",
          nodeId: rank.node.id,
          // Fixed text: a live number would change the fingerprint with every sample.
          detail: "The node reports less free memory than this rank declares.",
        });
    }
    const memberIp = (nodeId: string) =>
      fabric?.members.find((member) => member.nodeId === nodeId)?.ip ?? null;
    const head = ranks[0];
    return {
      ok: true,
      start: {
        placements: ranks.map((rank, index) => ({
          nodeId: rank.node.id,
          nodeSlug: rank.node.slug,
          nodeNumber: index + 1,
          port: rank.port,
          fabricIp: memberIp(rank.node.id),
          // The GPUs this rank takes are recorded with its claim (`gpus`), and which of them
          // share node memory (`unifiedGpus`), so later plans account the same GPUs and memory
          // whatever the node reports then.
          resources: {
            ...(rankResources(request.launch, index) as Record<string, unknown>),
            ...(rank.gpuKeys.length > 0
              ? { gpus: [...rank.gpuKeys], ...unifiedOf(rank.node, rank.gpuKeys) }
              : {}),
          },
        })),
        reservations: reserved.map((choice, index) => {
          const reservation = launchReservations(request.launch)[index];
          return {
            index,
            nodeId: choice.node.id,
            nodeSlug: choice.node.slug,
            labels: [...(reservation?.labels ?? [])],
            resources: {
              ...((reservation?.resources ?? { kind: "none" }) as Record<string, unknown>),
              ...(choice.gpuKeys.length > 0
                ? { gpus: [...choice.gpuKeys], ...unifiedOf(choice.node, choice.gpuKeys) }
                : {}),
            },
            memoryGb:
              Math.round(
                (choice.needs.memoryGb + choice.needs.gpuCount * choice.needs.vramGb) * 100,
              ) / 100,
          };
        }),
        fabric:
          fabric && head
            ? { fabricId: fabric.id, name: fabric.name, headAddr: memberIp(head.node.id) ?? "" }
            : null,
        distPort,
        blockedBy,
      },
      stops,
      warnings,
    };
  }

  /**
   * Drops stops the chosen placement does not need: the search may stop an instance whose
   * freed resources end up unused (a seed that only moved the best fit elsewhere). Each victim,
   * most disruptive first, is kept running when the same ranks (nodes, ports) still fit
   * without it. `chosen` is updated in place.
   */
  #pruneVictims(base: Working, request: PlacementRequest, chosen: InstanceChoice): void {
    const victims = [...chosen.working.victims]
      .flatMap((id) => {
        const instance = this.#instances.get(id);
        return instance ? [instance] : [];
      })
      .sort((a, b) => compareCost(costOf([b]), costOf([a])));
    let kept = new Set(chosen.working.victims);
    for (const victim of victims) {
      const without = new Set([...kept].filter((id) => id !== victim.id));
      const replay = this.#replayRanks(base, request, chosen.ranks, without, chosen.reservations);
      if (!replay) continue;
      kept = without;
      chosen.working = replay.working;
      chosen.ranks = replay.ranks;
      chosen.reservations = replay.reservations;
    }
    chosen.cost = this.#costOfWorking(chosen.working);
  }

  /** The same ranks (nodes, ports) on `base` with exactly `victims` stopped, or null. */
  #replayRanks(
    base: Working,
    request: PlacementRequest,
    ranks: readonly RankChoice[],
    victims: ReadonlySet<string>,
    reservations: readonly RankChoice[],
  ): { working: Working; ranks: RankChoice[]; reservations: RankChoice[] } | null {
    const working = this.#cloneWorkingCharged(base);
    for (const id of [...victims].sort(compareCodePoints)) {
      working.victims.add(id);
      this.#freeInstance(working, id, "stop");
    }
    const replayed: RankChoice[] = [];
    for (const [index, rank] of ranks.entries()) {
      const budget = working.budgets.get(rank.node.id);
      if (!budget) return null;
      const fitted = fit(
        rank.node,
        budget,
        rankResources(request.launch, index),
        { fixed: rank.port },
        true,
        working.floors.get(rank.node.id),
      );
      if (!fitted.ok) return null;
      const choice = rankChoice(rank.node, budget, fitted, [], rank.waits, rank.definition);
      takeClaim(working, budget, choice);
      budget.ports.add(choice.port);
      replayed.push(choice);
    }
    // The reservations on the same nodes (no port), so the committed budgets keep them.
    const replayedReservations: RankChoice[] = [];
    for (const [index, reservation] of reservations.entries()) {
      const budget = working.budgets.get(reservation.node.id);
      const resources = launchReservations(request.launch)[index]?.resources;
      if (!budget || !resources) return null;
      const fitted = fit(
        reservation.node,
        budget,
        resources,
        {},
        false,
        working.floors.get(reservation.node.id),
      );
      if (!fitted.ok) return null;
      const choice = rankChoice(reservation.node, budget, fitted, [], reservation.waits, null);
      takeClaim(working, budget, choice);
      replayedReservations.push(choice);
    }
    return { working, ranks: replayed, reservations: replayedReservations };
  }

  // ── Explicit nodes (nodeIds or a restart) ──

  #placeOnNodes(
    working: Working,
    request: PlacementRequest,
    nodeIds: readonly string[],
  ): InstanceChoice | { refusal: PlacementRefusal } {
    const { launch } = request;
    if (nodeIds.length !== launch.groupSize || new Set(nodeIds).size !== nodeIds.length)
      return { refusal: refusal("invalid_node_count", request.restart?.instanceId ?? null) };
    const nodes: PlacementNode[] = [];
    for (const nodeId of nodeIds) {
      const node = this.#nodes.get(nodeId);
      if (!node) return { refusal: refusal("unknown_node", nodeId) };
      const reason = request.retake ? null : this.#ineligible(node, request);
      if (reason) return { refusal: refusal(reason, node.id) };
      nodes.push(node);
    }
    let fabric: PlacementFabric | null = null;
    // A retake too: a stopped instance holds no fabric any more (`retake`).
    if (launch.groupSize > 1) {
      const sharing = this.#fabricsFor(launch).filter((candidate) =>
        nodes.every((node) => candidate.members.some((member) => member.nodeId === node.id)),
      );
      // The first shared fabric on which every Relay-only rank accepts the head (§4.4).
      fabric = sharing.find((candidate) => !this.#frozenRefuser(nodes, candidate, launch)) ?? null;
      const first = sharing[0];
      if (!fabric && first)
        return {
          refusal: refusal(
            "head_not_in_frozen_fabric",
            this.#frozenRefuser(nodes, first, launch)?.id ?? null,
          ),
        };
      if (!fabric)
        return {
          refusal: refusal(
            "no_shared_fabric",
            nodes[0]?.id ?? null,
            launch.fabric
              ? "These nodes are not all members of the fabric the runtime names."
              : "These nodes share no fabric; a multi-node instance stays inside one.",
          ),
        };
    }
    const ranks: RankChoice[] = [];
    for (const [index, node] of nodes.entries()) {
      const choice = this.#rankOn(
        working,
        request,
        node,
        rankResources(launch, index),
        wantedPort(request, index),
        request.preempt,
      );
      if ("reason" in choice)
        return { refusal: this.#fitRefusal(choice.reason, node, request, index, working) };
      this.#commitRank(working, choice);
      ranks.push(choice);
    }
    const reserved = this.#placeReservations(working, request, ranks, request.preempt);
    if ("refusal" in reserved) return reserved;
    return {
      working,
      ranks,
      reservations: reserved.reservations,
      fabric,
      cost: this.#costOfWorking(working),
      leftover: 0,
    };
  }

  // ── Automatic placement ──

  #placeAuto(
    working: Working,
    request: PlacementRequest,
  ): InstanceChoice | { refusal: PlacementRefusal } {
    const { launch } = request;
    const reasons = new Set<RefusalReason>();
    const nodeReasons = new Map<string, RefusalReason>();
    const eligible: PlacementNode[] = [];
    for (const node of [...this.#nodes.values()].sort((a, b) =>
      compareCodePoints(a.slug, b.slug),
    )) {
      this.#charge();
      if (request.allowedNodeIds && !request.allowedNodeIds.has(node.id)) continue;
      const reason = this.#ineligible(node, request);
      if (reason) nodeReasons.set(node.id, reason);
      else eligible.push(node);
    }

    // Fit reasons of the last pass explain the refusal (with preemption, what is left after
    // every allowed stop).
    const fitReasons = new Set<RefusalReason>();
    // Whole node sets that fit but cannot run (last pass), which explain a refusal first.
    const groupReasons: GroupReasons = new Map();
    const pass = (
      run: (
        preempt: boolean,
        into: Set<RefusalReason>,
        groups: GroupReasons,
      ) => InstanceChoice | null,
    ) => {
      this.#setTries = MAX_SET_TRIES;
      const plain = run(false, fitReasons, groupReasons);
      if (plain || !request.preempt) return plain;
      fitReasons.clear();
      groupReasons.clear();
      this.#setTries = MAX_SET_TRIES;
      return run(true, fitReasons, groupReasons);
    };

    if (launch.groupSize === 1) {
      for (const reason of nodeReasons.values()) reasons.add(reason);
      const choice = pass((preempt, into, groups) =>
        this.#bestGroup(working, request, eligible, null, preempt, into, groups),
      );
      for (const reason of fitReasons) reasons.add(reason);
      if (choice) return choice;
      // The rank fits somewhere, but no node for it leaves its reservations room.
      if (this.#reservationRefusal) return { refusal: this.#reservationRefusal };
      return { refusal: this.#autoRefusal(reasons, request, eligible, working) };
    }

    // Multi-node: one fabric. No fabric with enough members at all → no_shared_fabric.
    const fabrics = this.#fabricsFor(launch).filter((fabric) => this.#withinScope(fabric, request));
    if (!fabrics.some((fabric) => this.#scopedMembers(fabric, request).length >= launch.groupSize))
      return {
        refusal: refusal(
          "no_shared_fabric",
          null,
          launch.fabric
            ? `The fabric this runtime names has fewer than ${launch.groupSize} usable nodes.`
            : `No fabric has ${launch.groupSize} nodes; a multi-node instance stays inside one fabric.`,
        ),
      };
    // Only nodes of these fabrics explain a multi-node refusal.
    for (const [nodeId, reason] of nodeReasons)
      if (fabrics.some((fabric) => fabric.members.some((member) => member.nodeId === nodeId)))
        reasons.add(reason);
    const membersOf = (fabric: PlacementFabric) =>
      eligible.filter((node) => fabric.members.some((member) => member.nodeId === node.id));
    const choice = pass((preempt, into, groups) => {
      let best: InstanceChoice | null = null;
      for (const fabric of fabrics) {
        const members = membersOf(fabric);
        if (members.length < launch.groupSize) continue;
        const candidate = this.#bestGroup(working, request, members, fabric, preempt, into, groups);
        if (candidate && (!best || compareInstanceChoice(candidate, best) < 0)) best = candidate;
      }
      return best;
    });
    if (choice) return choice;
    // Whole node sets fit but none can run: say why (the closest miss first).
    const groupReason = GROUP_REASONS.find((reason) => groupReasons.has(reason));
    if (groupReason)
      return {
        refusal: refusal(
          groupReason,
          groupReasons.get(groupReason)?.subjectId ?? null,
          groupReasons.get(groupReason)?.message ?? GROUP_MESSAGES[groupReason],
        ),
      };
    for (const reason of fitReasons) reasons.add(reason);
    if (!fabrics.some((fabric) => membersOf(fabric).length >= launch.groupSize)) {
      // Fabrics with enough members exist, but too few of them may take a rank.
      const reason = REASON_ORDER.find(
        (candidate) => !FIT_REASONS.has(candidate) && reasons.has(candidate),
      );
      return { refusal: refusal(reason ?? "not_enough_nodes", null) };
    }
    return { refusal: this.#autoRefusal(reasons, request, eligible, working) };
  }

  /**
   * Chooses one node per rank among `candidates` (greedy by rank, deterministic). With
   * `preempt`, a rank may stop instances; victims already chosen for an earlier rank are free.
   */
  #bestGroup(
    base: Working,
    request: PlacementRequest,
    candidates: readonly PlacementNode[],
    fabric: PlacementFabric | null,
    preempt: boolean,
    reasons: Set<RefusalReason>,
    groupReasons: GroupReasons,
  ): InstanceChoice | null {
    const group = (seed: PlacementInstance | null) =>
      this.#usableGroup(base, request, candidates, fabric, preempt, reasons, groupReasons, seed);
    let best = group(null);
    if (!preempt || request.launch.groupSize === 1) return best;
    // Rank by rank, one single-node victim always looks cheaper than a multi-node one, though
    // stopping that one instance may free several ranks at once. Try each multi-node victim
    // among the candidates as a seed and keep the least disruptive whole plan.
    const candidateIds = new Set(candidates.map((node) => node.id));
    const seeds = [...this.#instances.values()]
      .filter(
        (instance) =>
          !base.victims.has(instance.id) &&
          new Set(
            instance.ranks.flatMap((rank) =>
              rank.nodeId !== null && candidateIds.has(rank.nodeId) ? [rank.nodeId] : [],
            ),
          ).size > 1 &&
          this.#preemptible(instance, request),
      )
      .sort((a, b) => compareCodePoints(a.id, b.id));
    for (const seed of seeds) {
      const choice = group(seed);
      if (choice && (!best || compareInstanceChoice(choice, best) < 0)) best = choice;
    }
    return best;
  }

  /**
   * The greedy node set, or, when that set cannot run (a Relay-only rank would refuse the head,
   * or no dist port is free on every rank), the best usable set found from failed sets by making
   * another member the head or leaving a member out, breadth first (fewest changes), within
   * the pass's `MAX_SET_TRIES` budget.
   */
  #usableGroup(
    base: Working,
    request: PlacementRequest,
    candidates: readonly PlacementNode[],
    fabric: PlacementFabric | null,
    preempt: boolean,
    reasons: Set<RefusalReason>,
    groupReasons: GroupReasons,
    seed: PlacementInstance | null,
  ): InstanceChoice | null {
    const greedy = (
      pool: readonly PlacementNode[],
      head: string | null,
      into: Set<RefusalReason>,
    ) => this.#greedyGroup(base, request, pool, fabric, preempt, into, seed, head);
    const first = greedy(candidates, null, reasons);
    if (!first) return null;
    const problem = this.#groupProblem(first, request);
    if (!problem) return first;
    noteProblem(groupReasons, problem);

    // Fit reasons of the narrower pools would only repeat the first run's.
    const scratch = new Set<RefusalReason>();
    const seen = new Set<string>();
    type Trial = { left: readonly string[]; head: string | null };
    let frontier: Array<Trial & { failed: InstanceChoice }> = [
      { left: [], head: null, failed: first },
    ];
    while (frontier.length > 0 && this.#setTries > 0) {
      const next: typeof frontier = [];
      let best: InstanceChoice | null = null;
      for (const { left, head, failed } of frontier) {
        const trials: Trial[] = [
          // Another member as the head (the frozen rule depends on the head's address).
          ...failed.ranks.slice(1).map((rank) => ({ left, head: rank.node.id })),
          // A member left out (keeping a pinned head unless it is the one left out).
          ...failed.ranks.map((rank) => ({
            left: [...left, rank.node.id].sort(compareCodePoints),
            head: head === rank.node.id ? null : head,
          })),
        ];
        for (const trial of trials) {
          const key = `${trial.left.join(",")}|${trial.head ?? ""}`;
          if (seen.has(key) || this.#setTries <= 0) continue;
          seen.add(key);
          this.#setTries--;
          const pool = candidates.filter((node) => !trial.left.includes(node.id));
          if (pool.length < request.launch.groupSize) continue;
          const choice = greedy(pool, trial.head, scratch);
          if (!choice) continue;
          const reason = this.#groupProblem(choice, request);
          if (reason) {
            noteProblem(groupReasons, reason);
            next.push({ ...trial, failed: choice });
          } else if (!best || compareInstanceChoice(choice, best) < 0) best = choice;
        }
      }
      if (best) return best;
      frontier = next;
    }
    return null;
  }

  /** Why this node set cannot run a multi-node instance, or null. */
  #groupProblem(choice: InstanceChoice, request: PlacementRequest): GroupProblem | null {
    if (request.launch.groupSize <= 1) return null;
    const nodes = choice.ranks.map((rank) => rank.node);
    const refuser = this.#frozenRefuser(nodes, choice.fabric, request.launch);
    if (refuser) return { reason: "head_not_in_frozen_fabric", subjectId: refuser.id };
    const plan = this.#distPlan(
      choice.working,
      choice.ranks,
      request.restart,
      request.launch.port?.fixed === undefined,
    );
    if ("reason" in plan)
      return {
        reason: plan.reason,
        subjectId: choice.ranks[0]?.node.id ?? null,
        ...(plan.message ? { message: plan.message } : {}),
      };
    return null;
  }

  /**
   * The first Relay-only node (in rank order) that would refuse this set's head on `fabric`: its
   * frozen copy of the fabric (same id, and the pinned name when the launch pins one) does not
   * list the head's address (§4.4). Null when every node accepts, or without a fabric.
   */
  #frozenRefuser(
    nodes: readonly PlacementNode[],
    fabric: PlacementFabric | null,
    launch: LaunchShape,
  ): PlacementNode | null {
    const head = nodes[0];
    if (!fabric || !head) return null;
    const headAddr = fabric.members.find((member) => member.nodeId === head.id)?.ip;
    return (
      nodes.find((node) => {
        const frozen = this.#frozen.get(node.id) ?? null;
        return (
          node.trust === "RELAY" &&
          frozen !== null &&
          !frozen.some(
            (set) =>
              set.fabricId === fabric.id &&
              (!launch.fabric || set.name === launch.fabric) &&
              headAddr !== undefined &&
              set.memberIps.includes(headAddr),
          )
        );
      }) ?? null
    );
  }

  #greedyGroup(
    base: Working,
    request: PlacementRequest,
    candidates: readonly PlacementNode[],
    fabric: PlacementFabric | null,
    preempt: boolean,
    reasons: Set<RefusalReason>,
    seed: PlacementInstance | null,
    /** Only this node may take rank 0 (the head), when set. */
    head: string | null = null,
  ): InstanceChoice | null {
    const working = this.#cloneWorkingCharged(base);
    if (seed) {
      working.victims.add(seed.id);
      this.#freeInstance(working, seed.id, "stop");
    }
    if (launchReservations(request.launch).length > 0 && request.launch.groupSize === 1)
      return this.#greedyWithReservations(
        working,
        request,
        candidates,
        fabric,
        preempt,
        reasons,
        head,
      );
    const used = new Set<string>();
    const ranks: RankChoice[] = [];
    for (let index = 0; index < request.launch.groupSize; index++) {
      let best: RankChoice | null = null;
      for (const node of candidates) {
        if (used.has(node.id) || (index === 0 && head !== null && node.id !== head)) continue;
        const choice = this.#rankOn(
          working,
          request,
          node,
          rankResources(request.launch, index),
          wantedPort(request, index),
          preempt,
        );
        if ("reason" in choice) {
          reasons.add(choice.reason);
          continue;
        }
        if (!best || compareRank(choice, best) < 0) best = choice;
      }
      if (!best) return null;
      this.#commitRank(working, best);
      used.add(best.node.id);
      ranks.push(best);
    }
    // Reservations need groupSize 1 (the spec refuses others); placed here only defensively.
    const reserved = this.#placeReservations(working, request, ranks, preempt);
    if ("refusal" in reserved) {
      this.#reservationRefusal = reserved.refusal;
      return null;
    }
    return {
      working,
      ranks,
      reservations: reserved.reservations,
      fabric,
      cost: this.#costOfWorking(working),
      leftover: ranks.reduce((sum, rank) => sum + rank.leftover[0], 0),
    };
  }

  /**
   * A single-node instance with reservations: the rank's nodes in best-fit order, the first
   * whose reservations all fit too (so a rank never takes the only node a reservation could
   * use while another node would do). Records the last reservation refusal.
   */
  #greedyWithReservations(
    working: Working,
    request: PlacementRequest,
    candidates: readonly PlacementNode[],
    fabric: PlacementFabric | null,
    preempt: boolean,
    reasons: Set<RefusalReason>,
    head: string | null,
  ): InstanceChoice | null {
    const options: RankChoice[] = [];
    for (const node of candidates) {
      if (head !== null && node.id !== head) continue;
      const choice = this.#rankOn(
        working,
        request,
        node,
        rankResources(request.launch, 0),
        wantedPort(request, 0),
        preempt,
      );
      if ("reason" in choice) reasons.add(choice.reason);
      else options.push(choice);
    }
    options.sort(compareRank);
    if (options.length === 0) return null;
    // The reservations' fits before the rank takes a node, reused for every rank node whose
    // plan leaves a node unchanged (only the rank's node and its stops' nodes change).
    const fits = this.#reservationFits(working, request, preempt);
    const assignment = assignReservations(
      fits.map((entry) => entry.choices.map((choice) => choice.node.id)),
    );
    const assigned = "failed" in assignment ? null : new Set(assignment.nodeIds);
    // The last rank node passed over without trying it: its refusal is worked out only when it
    // is the last one (the refusal reported is the last rank node's, as when each was tried).
    let skipped: RankChoice | null = null;
    for (const option of options) {
      // Without stops, a rank node changes only its own node, which reservations cannot use:
      // when they do not fit together on every node, they do not fit on fewer either.
      if (option.victims.length === 0 && assigned === null) {
        skipped = option;
        continue;
      }
      skipped = null;
      const trial = this.#cloneWorkingCharged(working);
      this.#commitRank(trial, option);
      const reserved = this.#placeReservations(trial, request, [option], preempt, {
        fits,
        changed: this.#changedBy(option),
      });
      if ("refusal" in reserved) {
        this.#reservationRefusal = reserved.refusal;
        continue;
      }
      return {
        working: trial,
        ranks: [option],
        reservations: reserved.reservations,
        fabric,
        cost: this.#costOfWorking(trial),
        leftover: option.leftover[0],
      };
    }
    if (skipped) {
      const trial = this.#cloneWorkingCharged(working);
      this.#commitRank(trial, skipped);
      const reserved = this.#placeReservations(trial, request, [skipped], preempt, {
        fits,
        changed: this.#changedBy(skipped),
      });
      if ("refusal" in reserved) this.#reservationRefusal = reserved.refusal;
    }
    return null;
  }

  /** The nodes whose budgets a rank choice changes: its own and every node its stops free. */
  #changedBy(choice: RankChoice): Set<string> {
    const changed = new Set([choice.node.id]);
    for (const victim of choice.victims)
      for (const rank of this.#instances.get(victim.id)?.ranks ?? [])
        if (rank.nodeId) changed.add(rank.nodeId);
    return changed;
  }

  /** `cloneWorking`, charged one unit per node. */
  #cloneWorkingCharged(working: Working): Working {
    this.#charge(working.budgets.size);
    return cloneWorking(working);
  }

  /**
   * Which nodes each reservation may use whatever node the rank takes (`reservationNodeIds`,
   * labels, eligibility), or a refusal when they cannot all have one even ignoring room (no
   * rank node can change that). Null without reservations.
   */
  #scanReservations(
    request: PlacementRequest,
  ): ReservationScan | (ReservationScan & { failed: number }) | null {
    const reservations = launchReservations(request.launch);
    if (reservations.length === 0) return null;
    const nodes = [...this.#nodes.values()].sort((a, b) => compareCodePoints(a.slug, b.slug));
    const entries = reservations.map((reservation) => {
      const candidates: PlacementNode[] = [];
      const misses: ReservationMiss[] = [];
      for (const node of nodes) {
        this.#charge();
        if (request.reservationNodeIds && !request.reservationNodeIds.has(node.id)) continue;
        const ineligible = this.#reservationIneligible(node, reservation.labels);
        if (ineligible === "label_mismatch") continue;
        if (ineligible) misses.push({ node, reason: ineligible, freeGb: 0 });
        else candidates.push(node);
      }
      return { reservation, candidates, misses };
    });
    const assignment = assignReservations(
      entries.map((entry) => entry.candidates.map((node) => node.id)),
    );
    return "failed" in assignment ? { entries, failed: assignment.failed } : { entries };
  }

  /**
   * The refusal of a reservation that cannot have a node of its own even ignoring room: its
   * nodes checked for room once (as `#placeReservations` would name them).
   */
  #unassignable(
    working: Working,
    request: PlacementRequest,
    scan: ReservationScan & { failed: number },
  ): PlacementRefusal {
    const entry = scan.entries[scan.failed];
    if (!entry) return refusal("not_enough_nodes", null);
    const misses = [...entry.misses];
    const fitting: RankChoice[] = [];
    for (const node of entry.candidates) {
      const choice = this.#rankOn(
        working,
        request,
        node,
        entry.reservation.resources,
        {},
        request.preempt,
        false,
      );
      if ("reason" in choice)
        misses.push({
          node,
          reason: "not_enough_memory",
          freeGb: working.budgets.get(node.id)?.memoryGb ?? 0,
          memoryLimits: memoryLimits(
            node,
            working.budgets.get(node.id),
            resourceNeeds(entry.reservation.resources),
            working.floors.get(node.id),
          ),
        });
      else fitting.push(choice);
    }
    misses.sort((a, b) => compareCodePoints(a.node.slug, b.node.slug));
    return reservationRefusal(scan.failed, entry.reservation, misses, fitting, {
      preempt: request.preempt,
    });
  }

  /**
   * Each reservation's fit on each node it may use, in `working` (before the rank takes a node):
   * the choices in preference order and the misses (room), for `#placeReservations` to reuse.
   */
  #reservationFits(working: Working, request: PlacementRequest, preempt: boolean): ReservationFits {
    const scan = this.#reservationScan;
    if (!scan) return [];
    return scan.entries.map((entry, index) => {
      const choices: RankChoice[] = [];
      const room = new Map<string, ReservationMiss>();
      for (const node of entry.candidates) {
        const choice = this.#rankOn(
          working,
          request,
          node,
          entry.reservation.resources,
          {},
          preempt,
          false,
        );
        if ("reason" in choice)
          room.set(node.id, {
            node,
            reason: "not_enough_memory",
            freeGb: working.budgets.get(node.id)?.memoryGb ?? 0,
            memoryLimits: memoryLimits(
              node,
              working.budgets.get(node.id),
              resourceNeeds(entry.reservation.resources),
              working.floors.get(node.id),
            ),
          });
        else choices.push(choice);
      }
      sortReservationChoices(choices, request.restart?.reservationNodeIds?.[index] ?? null);
      return { choices, room };
    });
  }

  /**
   * Places every reservation of the request in `working` (committed there), each on its own
   * node by its labels: not a node of `ranks`, not another reservation's, within
   * `reservationNodeIds`, eligible like a rank's node (labels, agents' trust, holds, online;
   * nothing is dispatched there, so frozen definitions do not matter), with room (after stops
   * when `preempt`). Each reservation prefers a restart's previous node, then best fit; when
   * two want the same node, an earlier one moves to another of its nodes if that lets every
   * reservation have one (an assignment, not first come first served: the order of the entries
   * never decides whether they fit). A refusal names the labels.
   */
  #placeReservations(
    working: Working,
    request: PlacementRequest,
    ranks: readonly RankChoice[],
    preempt: boolean,
    /** Fits worked out before the rank took its node, valid on every node not `changed`. */
    reuse?: { fits: ReservationFits; changed: ReadonlySet<string> },
  ): { reservations: RankChoice[] } | { refusal: PlacementRefusal } {
    const reservations = launchReservations(request.launch);
    if (reservations.length === 0) return { reservations: [] };
    let scan = this.#reservationScan;
    if (!scan) {
      const scanned = this.#scanReservations(request);
      if (!scanned) return { reservations: [] };
      if ("failed" in scanned) return { refusal: this.#unassignable(working, request, scanned) };
      scan = scanned;
    }
    const rankNodes = new Set(ranks.map((rank) => rank.node.id));
    // Each reservation on its own: the nodes it fits on (in preference order) and why not the
    // others. A node's room does not depend on the other reservations (each takes its own node;
    // stops only free memory), so these choices stay valid together.
    const options = scan.entries.map((entry, index) => {
      const { reservation } = entry;
      const misses: ReservationMiss[] = [...entry.misses];
      const choices: RankChoice[] = [];
      const fits = reuse?.fits[index];
      const reused = new Set<string>();
      if (fits && reuse) {
        // The fits of unchanged nodes, as they were (in preference order already).
        for (const choice of fits.choices) {
          this.#charge();
          if (rankNodes.has(choice.node.id) || reuse.changed.has(choice.node.id)) continue;
          choices.push(choice);
          reused.add(choice.node.id);
        }
        for (const miss of fits.room.values()) {
          this.#charge();
          if (rankNodes.has(miss.node.id) || reuse.changed.has(miss.node.id)) continue;
          misses.push(miss);
          reused.add(miss.node.id);
        }
      }
      for (const node of entry.candidates) {
        if (reused.has(node.id)) continue;
        this.#charge();
        if (rankNodes.has(node.id)) {
          misses.push({ node, reason: "runtime_node", freeGb: 0 });
          continue;
        }
        const choice = this.#rankOn(
          working,
          request,
          node,
          reservation.resources,
          {},
          preempt,
          false,
        );
        if ("reason" in choice)
          misses.push({
            node,
            reason: "not_enough_memory",
            freeGb: working.budgets.get(node.id)?.memoryGb ?? 0,
            memoryLimits: memoryLimits(
              node,
              working.budgets.get(node.id),
              resourceNeeds(reservation.resources),
              working.floors.get(node.id),
            ),
          });
        else choices.push(choice);
      }
      sortReservationChoices(choices, request.restart?.reservationNodeIds?.[index] ?? null);
      // Misses in node order (as the nodes were checked), so a refusal reads the same.
      misses.sort((a, b) => compareCodePoints(a.node.slug, b.node.slug));
      return { reservation, choices, misses };
    });
    // The assignment (augmenting paths over ≤ 8 reservations, `assignReservations`).
    const assignment = assignReservations(
      options.map((option) => option.choices.map((choice) => choice.node.id)),
    );
    if ("failed" in assignment) {
      const option = options[assignment.failed];
      if (option)
        return {
          refusal: reservationRefusal(
            assignment.failed,
            option.reservation,
            option.misses,
            option.choices,
            { preempt },
          ),
        };
      return { refusal: refusal("not_enough_nodes", null) };
    }
    const assigned = options.map(
      (option, index) =>
        option.choices.find((choice) => choice.node.id === assignment.nodeIds[index]) ?? null,
    );
    // Committed in entry order on the working budgets: earlier stops only freed memory, and
    // no other reservation took this node, so each still fits (checked again all the same).
    const placed: RankChoice[] = [];
    for (const [index, option] of options.entries()) {
      const node = assigned[index]?.node;
      const choice = node
        ? this.#rankOn(working, request, node, option.reservation.resources, {}, preempt, false)
        : null;
      if (!choice || !node || "reason" in choice)
        return {
          refusal: reservationRefusal(
            index,
            option.reservation,
            node
              ? [
                  {
                    node,
                    reason: "not_enough_memory",
                    freeGb: working.budgets.get(node.id)?.memoryGb ?? 0,
                    memoryLimits: memoryLimits(
                      node,
                      working.budgets.get(node.id),
                      resourceNeeds(option.reservation.resources),
                      working.floors.get(node.id),
                    ),
                  },
                ]
              : option.misses,
            [],
            { preempt },
          ),
        };
      this.#commitRank(working, choice, false);
      placed.push(choice);
    }
    return { reservations: placed };
  }

  /** Why a reservation with these labels cannot use `node` (see `#placeReservations`). */
  #reservationIneligible(
    node: PlacementNode,
    labels: readonly string[],
  ): "label_mismatch" | "trust_relay" | "node_held" | "node_offline" | "upgrade_wsmp" | null {
    if (node.needsUpdate) return "upgrade_wsmp";
    if (!labels.every((label) => node.labels.includes(label))) return "label_mismatch";
    if (this.#context.agent && node.trust !== "FULL") return "trust_relay";
    if (node.held) return "node_held";
    if (!node.online) return "node_offline";
    return null;
  }

  /** How this rank fits on `node`: as is, or (with `preempt`) after the cheapest stops. */
  #rankOn(
    working: Working,
    request: PlacementRequest,
    node: PlacementNode,
    resources: RuntimeResource,
    wanted: RankPort,
    preempt: boolean,
    /** False for a reservation (no port). */
    needsPort = true,
  ): RankChoice | { reason: FitReason } {
    this.#charge();
    const budget = working.budgets.get(node.id);
    if (!budget) return { reason: "not_enough_memory" };
    // A rank's version must fit among the node's definitions; no stop frees one before it is
    // proven, so preemption cannot help (reservations take none).
    if (needsPort && definitionSlotsFull(budget, request))
      return { reason: "definition_slots_full" };
    const definition = needsPort && !request.nodeOrigin ? request.versionId : null;
    const waits = [...this.#draining].some(
      (id) =>
        id !== request.restart?.instanceId && this.#heldOn(id, (nodeId) => nodeId === node.id),
    );
    const floor = working.floors.get(node.id);
    const plain = fit(node, budget, resources, wanted, needsPort, floor);
    if (plain.ok) return rankChoice(node, budget, plain, [], waits, definition);
    // Ports are not freed by a stop (the claim keeps them until released): no preemption helps.
    if (!preempt || plain.reason !== "not_enough_memory") return { reason: plain.reason };

    const candidates = [...this.#instances.values()]
      .filter(
        (instance) =>
          !working.victims.has(instance.id) &&
          // Every claim that holds here (a replaced run's too: a superseded reservation or a
          // rank's previous claim), as the budgets count them: stopping the instance frees it.
          instance.ranks.some((claim) => claim.nodeId === node.id) &&
          this.#preemptible(instance, request),
      )
      .sort((a, b) => compareCost(costOf([a]), costOf([b])))
      .slice(0, MAX_VICTIMS_PER_NODE);
    let best: RankChoice | null = null;
    let bestCost: Cost | null = null;
    // Stops free memory, never ports: a trial that fits memory but not a port says so.
    let reason: "not_enough_memory" | "port_in_use" | "no_free_ports" = "not_enough_memory";
    const total = 1 << candidates.length;
    for (let mask = 1; mask < total; mask++) {
      const victims = candidates.filter((_, index) => (mask & (1 << index)) !== 0);
      const cost = costOf(victims);
      if (bestCost && compareCost(cost, bestCost) >= 0) continue;
      this.#charge();
      const trial = cloneBudget(budget);
      for (const victim of victims) this.#freeOnNode(trial, victim, node.id);
      const fitted = fit(node, trial, resources, wanted, needsPort, floor);
      if (!fitted.ok) {
        if (fitted.reason !== "not_enough_memory") reason = fitted.reason;
        continue;
      }
      best = rankChoice(node, trial, fitted, victims, waits, definition);
      bestCost = cost;
    }
    return best ?? { reason };
  }

  /** Frees the chosen victims everywhere, then takes the rank's (or a reservation's) claim. */
  #commitRank(working: Working, choice: RankChoice, withPort = true): void {
    for (const victim of choice.victims) {
      if (working.victims.has(victim.id)) continue;
      working.victims.add(victim.id);
      this.#freeInstance(working, victim.id, "stop");
    }
    const budget = working.budgets.get(choice.node.id);
    if (!budget) return;
    // GPUs again on the freed budget (identical to the trial's pick: same state, same rule).
    const floor = working.floors.get(choice.node.id);
    const gpuKeys =
      (floor ? pickGpusOver(budget, choice.needs, floor) : pickGpus(budget, choice.needs)) ??
      choice.gpuKeys;
    const usage = usageOf(budget, choice.needs, gpuKeys);
    choice.gpuKeys = gpuKeys;
    choice.take = floor ? overlapGrowth(floor.floor, floor.placed, usage) : usage;
    takeClaim(working, budget, choice);
    if (withPort) budget.ports.add(choice.port);
  }

  /**
   * An instance's claims in `working`:
   * - `stop` gives back its HELD claims' memory and GPUs (its ports stay taken);
   * - `restart` frees only its ports (the restart may reuse them) and keeps its claims held as
   *   floors (`Floor`): the old run's claims stay held until its stop is proven, and each new
   *   claim takes its growth over them. Claims a stop already freed (an instance stopping
   *   before this plan) are taken again: once restarted it runs again;
   * - `release` gives back every claim (HELD_UNKNOWN too) and its ports: as if the old run were
   *   proven stopped (only to tell `restart_overlap_no_room`).
   */
  #freeInstance(working: Working, instanceId: string, mode: "stop" | "restart" | "release"): void {
    const instance = this.#instances.get(instanceId);
    if (!instance) return;
    const stopped = this.#stopping.has(instanceId);
    const floors = new Map<string, { usage: ClaimUsage[]; keys: Set<string> }>();
    for (const group of this.#groups.get(instanceId) ?? []) {
      const budget = working.budgets.get(group.nodeId);
      if (!budget) continue;
      const freed = stopped && group.held;
      if (mode === "restart") {
        if (freed) applyUsage(budget, group.usage, 1);
        const floor = floors.get(group.nodeId) ?? { usage: [], keys: new Set<string>() };
        floors.set(group.nodeId, floor);
        floor.usage.push(group.usage);
        for (const key of group.keys) floor.keys.add(key);
        continue;
      }
      if (freed || (mode === "stop" && !group.held)) continue;
      applyUsage(budget, group.usage, -1);
    }
    for (const [nodeId, floor] of floors)
      working.floors.set(nodeId, {
        floor: sumUsage(floor.usage),
        keys: floor.keys,
        placed: NO_USAGE,
      });
    if (mode !== "stop") this.#freePorts(working, instance);
  }

  /** Whether this claim is free in the budgets already (a HELD claim of a stopping instance). */
  #freedByStop(instanceId: string, rank: PlacementRank): boolean {
    return this.#stopping.has(instanceId) && isHeld(rank);
  }

  /** Whether the instance has a HELD claim on a node matching `on`. */
  #heldOn(instanceId: string, on: (nodeId: string) => boolean): boolean {
    return !!this.#instances
      .get(instanceId)
      ?.ranks.some((rank) => rank.nodeId !== null && isHeld(rank) && on(rank.nodeId));
  }

  #freePorts(working: Working, instance: PlacementInstance): void {
    for (const rank of instance.ranks) {
      if (!rank.nodeId || rank.reservation) continue;
      const budget = working.budgets.get(rank.nodeId);
      if (!budget) continue;
      budget.ports.delete(rank.port);
      if (rank.distPort !== null) budget.ports.delete(rank.distPort);
    }
  }

  #freeOnNode(budget: Budget, instance: PlacementInstance, nodeId: string): void {
    for (const group of this.#groups.get(instance.id) ?? [])
      if (group.nodeId === nodeId && group.held) applyUsage(budget, group.usage, -1);
  }

  #costOfWorking(working: Working): Cost {
    return costOf(
      [...working.victims].flatMap((id) => {
        const instance = this.#instances.get(id);
        return instance ? [instance] : [];
      }),
    );
  }

  /** Whether this request may stop `instance` to make room (the authorization rule). */
  #preemptible(instance: PlacementInstance, request: PlacementRequest): boolean {
    if (this.#stopping.has(instance.id)) return false;
    if (!instance.startable || !instance.running) return false;
    // Owner-only: never another user's instance.
    if (instance.ownerId !== this.#context.callerId) return false;
    if (instance.id === request.restart?.instanceId) return false;
    // Stopping another instance of the same runtime to start this one gains nothing.
    if (instance.runtimeId === request.runtimeId) return false;
    if (currentClaims(instance).length === 0) return false;
    if (this.#context.agent) {
      // Agents: a stop on a Relay-only node is refused (trust_relay); another user's pool runs
      // on a contributed instance; an interactive stop waits for a person.
      if (instance.contributed || instance.interactiveStop) return false;
      for (const rank of instance.ranks) {
        const node = rank.nodeId ? this.#nodes.get(rank.nodeId) : undefined;
        if (node?.trust !== "FULL") return false;
      }
      // And every node a launch of it that may still run names (a node not the caller's, or
      // gone, counts as not Full).
      for (const nodeId of instance.cleanupNodeIds ?? [])
        if (this.#nodes.get(nodeId)?.trust !== "FULL") return false;
    }
    return true;
  }

  /**
   * Why this node cannot take a rank of this request, or null. Checked from the most static
   * (labels) to the most transient (online), so across nodes the latest check that failed
   * names the node that came closest (`REASON_ORDER`).
   */
  #ineligible(node: PlacementNode, request: PlacementRequest): RefusalReason | null {
    if (node.needsUpdate) return "upgrade_wsmp";
    if (!request.launch.labels.every((label) => node.labels.includes(label)))
      return "label_mismatch";
    if (!node.launch || !launchRunsOn(request.launch, node.launch)) return "unsupported_platform";
    if (this.#context.agent && node.trust !== "FULL") return "trust_relay";
    if (
      request.checkFrozen &&
      node.trust === "RELAY" &&
      !node.heldVersionIds.has(request.versionId)
    )
      return "definition_frozen";
    if (node.held) return "node_held";
    if (!node.online) return "node_offline";
    return null;
  }

  #fabricsFor(launch: LaunchShape): PlacementFabric[] {
    return this.#context.fabrics
      .filter((fabric) => !launch.fabric || fabric.name === launch.fabric)
      .sort((a, b) => compareCodePoints(a.name, b.name) || compareCodePoints(a.id, b.id));
  }

  #scopedMembers(fabric: PlacementFabric, request: PlacementRequest): string[] {
    return fabric.members
      .map((member) => member.nodeId)
      .filter(
        (nodeId) =>
          this.#nodes.has(nodeId) &&
          (!request.allowedNodeIds || request.allowedNodeIds.has(nodeId)),
      );
  }

  #withinScope(fabric: PlacementFabric, request: PlacementRequest): boolean {
    return this.#scopedMembers(fabric, request).length > 0;
  }

  /**
   * The dist port: one port inside every rank's range (their intersection) free on every
   * rank's node. A port a rank of this instance took for itself may still be used when that
   * rank can move to another free port of its own (ports needing no move first): otherwise a
   * one-port overlap is always lost to the rank's own port. A restart keeps its own ports
   * (none moves) and its own dist port.
   */
  #distPlan(
    working: Working,
    ranks: readonly RankChoice[],
    restart: PlacementRequest["restart"],
    /** The serving ports are not fixed by the launch: one may move off the only common port. */
    movable: boolean,
  ):
    | { port: number; moves: Array<[RankChoice, number]> }
    | { reason: "no_free_ports" | "fabric_port_ranges_disjoint"; message?: string } {
    const inRange = (rank: RankChoice, port: number) =>
      port >= rank.node.portRange[0] && port <= rank.node.portRange[1];
    const plan = (port: number, allowMoves: boolean) => {
      const moves: Array<[RankChoice, number]> = [];
      for (const rank of ranks) {
        const budget = working.budgets.get(rank.node.id);
        if (!budget || !inRange(rank, port)) return null;
        if (!budget.ports.has(port)) continue;
        if (!allowMoves || rank.port !== port) return null;
        const [start, end] = rank.node.portRange;
        let moved: number | null = null;
        for (let candidate = start; candidate <= end && moved === null; candidate++)
          if (candidate !== port && !budget.ports.has(candidate)) moved = candidate;
        if (moved === null) return null;
        moves.push([rank, moved]);
      }
      return { port, moves };
    };
    const start = Math.max(...ranks.map((rank) => rank.node.portRange[0]));
    const end = Math.min(...ranks.map((rank) => rank.node.portRange[1]));
    if (start > end)
      return {
        reason: "fabric_port_ranges_disjoint",
        message: `The port ranges of ${ranks
          .map((rank) => `${rank.node.slug} (${rank.node.portRange[0]}-${rank.node.portRange[1]})`)
          .join(
            ", ",
          )} have no port in common, and a multi-node instance needs one dist port on every node. Make the ranges overlap.`,
      };
    // A restart keeps its own dist port while every range still has it and it is free there.
    const own = restart?.distPort ?? null;
    const kept = own !== null && own >= start && own <= end ? plan(own, false) : null;
    if (kept) return kept;
    // Otherwise a port free everywhere; failing that, one a rank's serving port takes, moving
    // that serving port to another of its node's ports (a restart's kept serving ports are a
    // preference, as a start's are none; a fixed port never moves).
    for (const allowMoves of movable ? [false, true] : [false])
      for (let port = start; port <= end; port++) {
        const found = plan(port, allowMoves);
        if (found) return found;
      }
    return { reason: "no_free_ports" };
  }

  #fitRefusal(
    reason: FitReason,
    node: PlacementNode,
    request: PlacementRequest,
    rank: number,
    working: Working,
  ): PlacementRefusal {
    if (reason !== "not_enough_memory") return refusal(reason, node.id);
    const needs = resourceNeeds(rankResources(request.launch, rank));
    const budget = working.budgets.get(node.id);
    return refusal(
      "not_enough_memory",
      node.id,
      `This node has ${gib(Math.max(0, budget?.memoryGb ?? 0))} free for a rank that needs ${gib(needs.memoryGb)}${needs.gpuCount ? ` and ${needs.gpuCount} GPU(s) with ${gib(needs.vramGb)} each` : ""}${request.preempt ? ", even after stopping what may be stopped" : ""}.${memoryLimits(node, budget, needs, working.floors.get(node.id))}`,
    );
  }

  #autoRefusal(
    reasons: ReadonlySet<RefusalReason>,
    request: PlacementRequest,
    eligible: readonly PlacementNode[],
    working: Working,
  ): PlacementRefusal {
    const { launch } = request;
    if (eligible.length < launch.groupSize) {
      const reason = REASON_ORDER.find((candidate) => reasons.has(candidate));
      return refusal(reason ?? "not_enough_nodes", null);
    }
    const reason = REASON_ORDER.find((candidate) => reasons.has(candidate)) ?? "not_enough_nodes";
    if (reason !== "not_enough_memory") return refusal(reason, null);
    const needs = resourceNeeds(rankResources(launch, 0));
    const most = Math.max(
      0,
      ...eligible.map((node) => working.budgets.get(node.id)?.memoryGb ?? 0),
    );
    const limitedNode = eligible
      .filter((node) =>
        memoryLimits(node, working.budgets.get(node.id), needs, working.floors.get(node.id)),
      )
      .sort(
        (a, b) =>
          (working.budgets.get(b.id)?.unifiedAcceleratorGb ?? 0) -
            (working.budgets.get(a.id)?.unifiedAcceleratorGb ?? 0) ||
          compareCodePoints(a.slug, b.slug),
      )[0];
    return refusal(
      "not_enough_memory",
      null,
      `No ${launch.groupSize > 1 ? "set of eligible nodes in one fabric" : "eligible node"} has room: a rank needs ${gib(needs.memoryGb)}${needs.gpuCount ? ` and ${needs.gpuCount} GPU(s) with ${gib(needs.vramGb)} each` : ""}; the most memory free on one node is ${gib(most)}${request.preempt ? ", even after stopping what may be stopped" : ""}.${limitedNode ? memoryLimits(limitedNode, working.budgets.get(limitedNode.id), needs, working.floors.get(limitedNode.id)) : ""}`,
    );
  }

  #cloneBudgets(): Map<string, Budget> {
    return new Map([...this.#budgets].map(([id, budget]) => [id, cloneBudget(budget)]));
  }
}

function cloneWorking(working: Working): Working {
  return {
    budgets: new Map([...working.budgets].map(([id, budget]) => [id, cloneBudget(budget)])),
    victims: new Set(working.victims),
    // Floors are replaced, never changed in place.
    floors: new Map(working.floors),
  };
}

/** One `place()`'s reservations: per entry, the nodes it may use and why the others cannot. */
type ReservationScan = {
  entries: Array<{
    reservation: { labels: string[]; resources: RuntimeResource };
    /** In scope, with every label, eligible (whatever node the rank takes), by slug. */
    candidates: PlacementNode[];
    /** With every label but not eligible (offline, held, Relay only for an agent). */
    misses: ReservationMiss[];
  }>;
};

/** Per reservation: its fits before the rank took a node (preference order) and room misses. */
type ReservationFits = Array<{ choices: RankChoice[]; room: Map<string, ReservationMiss> }>;

/** A restart's previous node first, then best fit (`compareRank`). */
function sortReservationChoices(choices: RankChoice[], previous: string | null): void {
  choices.sort(
    (a, b) => Number(b.node.id === previous) - Number(a.node.id === previous) || compareRank(a, b),
  );
}

/**
 * Gives each reservation its own node from its list (in preference order): an entry takes its
 * first free node; when none is free, one taken by another entry is freed by moving that one
 * to another of its nodes, recursively (augmenting paths: an assignment exists whenever one
 * does, whatever the entries' order). The node of each entry, or the first entry left without.
 */
export function assignReservations(
  lists: ReadonlyArray<readonly string[]>,
): { nodeIds: string[] } | { failed: number } {
  const holderOf = new Map<string, number>();
  const assigned: string[] = lists.map(() => "");
  const assign = (index: number, seen: Set<string>): boolean => {
    for (const nodeId of lists[index] ?? []) {
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      const holder = holderOf.get(nodeId);
      if (holder === undefined || assign(holder, seen)) {
        holderOf.set(nodeId, index);
        assigned[index] = nodeId;
        return true;
      }
    }
    return false;
  };
  for (const [index, list] of lists.entries()) {
    const free = list.find((nodeId) => !holderOf.has(nodeId));
    if (free !== undefined) {
      holderOf.set(free, index);
      assigned[index] = free;
      continue;
    }
    if (!assign(index, new Set())) return { failed: index };
  }
  return { nodeIds: assigned };
}

/** Why one node cannot take a reservation (`#placeReservations`). */
type ReservationMiss = {
  node: PlacementNode;
  reason:
    | "not_enough_memory"
    | "node_offline"
    | "node_held"
    | "trust_relay"
    | "runtime_node"
    | "upgrade_wsmp";
  /** Memory free on the node (for `not_enough_memory`). */
  freeGb: number;
  memoryLimits?: string;
};

/** Up to three node slugs, then how many more. */
function slugList(nodes: readonly PlacementNode[]): string {
  const slugs = nodes.map((node) => node.slug);
  return slugs.length <= 3
    ? slugs.join(", ")
    : `${slugs.slice(0, 3).join(", ")} and ${slugs.length - 3} more`;
}

/**
 * Why reservation `index` cannot be placed, naming its labels and, for each reason, the nodes
 * with these labels it applies to (so a reason is never stated for nodes it does not apply
 * to). `fitting`: nodes it would fit on that other reservations need. The reason code is the
 * closest miss: room, then offline, held, Relay only, then not enough nodes.
 */
function reservationRefusal(
  index: number,
  reservation: { labels: readonly string[]; resources: RuntimeResource },
  misses: readonly ReservationMiss[],
  fitting: ReadonlyArray<{ node: PlacementNode }>,
  options: { preempt: boolean },
): PlacementRefusal {
  const { labels } = reservation;
  // The reason and its nodes come first, the labels (up to 8 × 63 characters) last: a client
  // that bounds the text (MCP keeps 500 characters) still has why and where.
  const which = `Reservation ${index + 1}`;
  const withLabels = `(labels ${labels.join(", ")})`;
  const by = (reason: ReservationMiss["reason"]) => misses.filter((miss) => miss.reason === reason);
  const verb = (count: number) => (count === 1 ? "is" : "are");
  const parts: Array<{ reason: RefusalReason; node: PlacementNode | null; text: string }> = [];
  const memory = by("not_enough_memory");
  if (memory.length > 0) {
    const closest = memory.reduce((best, miss) => (miss.freeGb > best.freeGb ? miss : best));
    const needs = resourceNeeds(reservation.resources);
    const free = `${gib(Math.max(0, closest.freeGb))} free`;
    parts.push({
      reason: "not_enough_memory",
      node: closest.node,
      text: `${
        memory.length === 1
          ? `${closest.node.slug} has ${free}`
          : `not enough room on ${slugList(memory.map((miss) => miss.node))} (the most is ${free} on ${closest.node.slug})`
      }, and it needs ${gib(needs.memoryGb)}${needs.gpuCount ? ` and ${needs.gpuCount} GPU(s) with ${gib(needs.vramGb)} each` : ""}${options.preempt ? ", even after stopping what may be stopped" : ""}${closest.memoryLimits ?? ""}`,
    });
  }
  for (const [reason, text] of [
    ["upgrade_wsmp", `waiting for an update. ${NODE_NEEDS_UPDATE_MESSAGE}`],
    ["node_offline", "offline"],
    ["node_held", "on hold"],
    ["trust_relay", "Relay only, and agents act only at Full control"],
  ] as const) {
    const nodes = by(reason).map((miss) => miss.node);
    if (nodes.length > 0)
      parts.push({
        reason,
        node: nodes[0] ?? null,
        text: `${slugList(nodes)} ${verb(nodes.length)} ${text}`,
      });
  }
  if (fitting.length > 0)
    parts.push({
      reason: "not_enough_nodes",
      node: null,
      text: `${slugList(fitting.map((choice) => choice.node))} ${fitting.length === 1 ? "has" : "have"} room but ${verb(fitting.length)} needed by other reservations`,
    });
  const runtimeNodes = by("runtime_node").map((miss) => miss.node);
  if (runtimeNodes.length > 0)
    parts.push({
      reason: "not_enough_nodes",
      node: null,
      text: `${slugList(runtimeNodes)} ${verb(runtimeNodes.length)} the runtime's own node`,
    });
  const first = parts[0];
  const context = { index, labels: [...labels], nodeSlug: first?.node?.slug ?? null };
  if (!first)
    return {
      ...refusal(
        "not_enough_nodes",
        null,
        `${which} cannot be placed: no other node has all of its labels. Each reservation needs its own node with all of its labels, other than the runtime's node and other reservations' nodes ${withLabels}.`,
      ),
      reservation: context,
    };
  return {
    ...refusal(
      first.reason,
      first.node?.id ?? null,
      `${which} cannot be placed on any node with its labels: ${parts.map((part) => part.text).join("; ")}. Each reservation needs its own node, other than the runtime's node and other reservations' nodes ${withLabels}.`,
    ),
    reservation: context,
  };
}

function rankResources(launch: LaunchShape, rank: number): RuntimeResource {
  return launch.resources[launch.resources.length === 1 ? 0 : rank] ?? { kind: "none" };
}

function rankChoice(
  node: PlacementNode,
  budget: Budget,
  fitted: Extract<Fit, { ok: true }>,
  victims: PlacementInstance[],
  waits: boolean,
  definition: string | null,
): RankChoice {
  // Unified VRAM counts in RAM left over and the shared accelerator room (once per pool).
  const gpuLeft =
    ((fitted.needs.unifiedMemoryGb > 0 || unifiedCount(budget, fitted.gpuKeys) > 0) &&
    budget.unifiedAcceleratorGb !== null
      ? budget.unifiedAcceleratorGb - fitted.take.sharedVramGb
      : 0) +
    budget.gpus
      .filter((gpu) => !gpu.unified && fitted.gpuKeys.includes(gpu.key))
      .reduce((sum, gpu) => sum + gpu.freeGb - (fitted.take.gpus.get(gpu.key) ?? 0), 0);
  return {
    node,
    victims,
    port: fitted.port,
    gpuKeys: fitted.gpuKeys,
    needs: fitted.needs,
    take: fitted.take,
    leftover: [budget.memoryGb - fitted.take.memoryGb, gpuLeft],
    waits,
    definition,
  };
}

/**
 * Takes a chosen claim in `working`: its `take` from the node's budget (and a rank's version
 * among the node's definitions), and, on a restart's node, the claim joins what the floor
 * counts as placed there.
 */
function takeClaim(working: Working, budget: Budget, choice: RankChoice): void {
  applyUsage(budget, choice.take, 1);
  if (choice.definition !== null) budget.definitions.add(choice.definition);
  const floor = working.floors.get(choice.node.id);
  if (floor)
    working.floors.set(choice.node.id, {
      ...floor,
      placed: sumUsage([floor.placed, usageOf(budget, choice.needs, choice.gpuKeys)]),
    });
}

function isHeld(rank: PlacementRank): boolean {
  return rank.claim === "HELD";
}

/** Set-level reasons seen in a pass, each with the subject of the first set that failed so. */
type GroupReasons = Map<GroupReason, { subjectId: string | null; message?: string }>;

function noteProblem(reasons: GroupReasons, problem: GroupProblem): void {
  if (!reasons.has(problem.reason))
    reasons.set(problem.reason, {
      subjectId: problem.subjectId,
      ...(problem.message ? { message: problem.message } : {}),
    });
}

function waitingRanks(choice: InstanceChoice): number {
  return choice.ranks.filter((rank) => rank.waits).length;
}

const FIT_REASONS: ReadonlySet<RefusalReason> = new Set([
  "not_enough_memory",
  "definition_slots_full",
  "port_in_use",
  "no_free_ports",
]);

/**
 * Fewest stops, then fewest ranks waiting for an instance already stopping, then the smallest
 * fabric, then best fit, then the fabric name.
 */
function compareInstanceChoice(a: InstanceChoice, b: InstanceChoice): number {
  return (
    compareCost(a.cost, b.cost) ||
    waitingRanks(a) - waitingRanks(b) ||
    (a.fabric?.members.length ?? 0) - (b.fabric?.members.length ?? 0) ||
    a.leftover - b.leftover ||
    compareCodePoints(a.fabric?.name ?? "", b.fabric?.name ?? "")
  );
}

/**
 * Fewest stops first, then a node free now over one an instance already stopping frees, then
 * best fit (least memory, then GPU memory left), then slug.
 */
function compareRank(a: RankChoice, b: RankChoice): number {
  return (
    compareCost(costOf(a.victims), costOf(b.victims)) ||
    Number(a.waits) - Number(b.waits) ||
    a.leftover[0] - b.leftover[0] ||
    a.leftover[1] - b.leftover[1] ||
    compareCodePoints(a.node.slug, b.node.slug)
  );
}
