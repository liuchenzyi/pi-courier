/**
 * ProjectManager — multi-project isolation.
 *
 * Each mapped Matrix room gets its own pi child process (own cwd, own
 * session, own bash environment). Rooms are lazily started on first
 * message; the default PiRpc (management room / default workdir) is shared.
 *
 * Agent events are bound to the room that owns the process, so replies
 * always go back to the right chat even with concurrent turns.
 */

import * as crypto from "node:crypto";
import * as path from "node:path";
import type { RpcClient, RpcEventListener } from "@earendil-works/pi-coding-agent";
import { attachmentsDirectory, type ConfigStore, effectiveWorkdir, projectFallbackChain } from "../config.js";
import { errorMessage } from "../errors.js";
import { guardExtensionPath, guardRootProblem, guardSpawnOptions } from "../guard/spawn.js";
import { t } from "../i18n/index.js";
import { logger } from "../logger.js";
import { projectLabelOf } from "../project-labels.js";
import { schedulerSkillsDir } from "../schedule/schedule-paths.js";
import { sanitizeRoomKey } from "../transports/attachments.js";
import type { ProjectConfig } from "../types.js";
import { setModelByRef } from "./model-switch.js";
import { PiRpc, type PiRpcOptions } from "./pi-rpc.js";

/** 项目条目(issue #119):形状与校验单一来源于 types.ProjectConfig ——
 *  配置层与本模块永不漂移。 */
export type ProjectEntry = ProjectConfig;

export interface ProjectManagerOptions {
  /** Shared default PiRpc (management room / default workdir). */
  defaultRpc: PiRpc;
  /** Base options for project processes (cliPath, common args, ...). */
  baseOptions: PiRpcOptions;
  /** Subscribe a per-room agent event listener: (roomId, event, rpc). */
  onRoomEvent: (roomId: string, event: unknown, rpc: PiRpc) => void;
  /** Multi-project mode. false = single-project: every room uses defaultRpc. */
  multiProject?: boolean;
  /** Injected config store (single read/write path for the projects map). */
  store: ConfigStore;
  /** PiRpc constructor seam (tests inject fakes; production uses `new PiRpc`). */
  rpcFactory?: (options: PiRpcOptions) => PiRpc;
  /** 项目房单行提示(issue #119:预设应用/失败回执)。组合根接线到
   *  sendReply;缺省 = 静默(测试与无传输部署)。 */
  notifyRoom?: (roomId: string, text: string) => void;
  /** Platform seam for the guard's POSIX-only rule (tests pin it; production
   *  leaves it undefined and gets `process.platform`). Without it the rule that
   *  exists for Windows could only ever be executed on Windows. */
  platform?: NodeJS.Platform;
  /** spec #401: the scheduler's per-instance environment for a project room (the
   *  bridge computes it; the child never chooses it). Absent = the scheduler
   *  extension loads and finds no inbox, which it reports instead of guessing. */
  scheduleEnvFor?: (roomId: string) => Record<string, string>;
  /** spec #393: the control-channel environment for a project room. The bridge
   *  mints/owns the token; a project process gets exactly one session identity
   *  (`roomId` + `workdir`), so the outbound file policy can pin the root. */
  controlEnvForRoom?: (roomId: string, workdir: string) => Record<string, string>;
  /** A binding is gone (`/pmctl rm` or `/pmctl unbind`): narrow cleanup that
   *  must not purge room-level state (the room may still exist). */
  onProjectRemoved?: (roomId: string) => void;
  /** 自动挂起门内的桥侧忙碌查询(issue #388 PR2):`!`/`/bash`、`/recap`、
   *  `/compact`、待回答的 extension_ui 提问。返回 true 或抛错一律按忙处理。 */
  extraBusy?: (roomId: string) => boolean;
  /** 进程生命周期回调(issue #388 PR2):started/restarting/restarted 都用于
   *  重置空闲计时。回调抛错只 warn,不得破坏进程启动/重启。 */
  onProcessLifecycle?: (roomId: string, event: "started" | "restarting" | "restarted") => void;
  /** stopAll 收尾回调(在清空与最后一次代次递增之后同步调用):组合根清空
   *  调度器内存状态。抛错只 warn,不得破坏 stopAll。 */
  onStopAll?: () => void;
}

/** 项目会话目录的固定缺省名(单一持有:派生名与回退路径都从它拼 —— 审计工程批 票19)。 */
export const PROJECT_SESSION_DIR = ".pi-session";

/** Upper bound on the busy-state probe used by /pmctl suspend and /pmctl rm
 *  (review follow-up, PR #392): a wedged child must not hold the per-room
 *  suspension gate — and a waiting rm — open forever. A timeout counts as
 *  busy (the safe side: refuse to kill a turn we could not inspect). */
const BUSY_STATE_TIMEOUT_MS = 5_000;

/** 自动挂起结果(issue #388 PR2):成功/忙/跳过/失败。 */
export type AutoSuspendOutcome = "suspended" | "busy" | "skipped" | "failed";
/** 手动挂起结果:成功/忙/失败(PR1 两种 + PR2 停止失败)。 */
export type ManualSuspendOutcome = "suspended" | "busy" | "failed";

/** 挂起前房间通知的 best-effort 上限(毫秒,导出可测)。 */
export const IDLE_SUSPEND_NOTICE_TIMEOUT_MS = 10_000;
/** 停止项目进程的确认上限(毫秒):超时按失败隔离旧实例。 */
export const IDLE_SUSPEND_STOP_TIMEOUT_MS = 30_000;
/** 自动挂起停止失败后的重试冷却(毫秒)。 */
export const IDLE_SUSPEND_RETRY_MS = 60_000;
/** prompt 已发出、尚未收到 agent_start 时的桥侧忙租约上限(毫秒)。 */
export const TURN_START_LEASE_MS = 30_000;
/** 等待在途门/pending 的有界上限:auto 的两次忙探测(各 5s)+ 通知 10s +
 *  有界 stop 30s = 50s(评审 F3:旧 45s 未覆盖两次忙探测的最坏路径)。 */
export const LIFECYCLE_WAIT_TIMEOUT_MS =
  BUSY_STATE_TIMEOUT_MS * 2 + IDLE_SUSPEND_NOTICE_TIMEOUT_MS + IDLE_SUSPEND_STOP_TIMEOUT_MS;

/** 按 roomId 稳定派生的会话目录名(sha1 前 8 位,重启/重排后不变)。 */
function deriveSessionDirName(roomId: string): string {
  const hash = crypto.createHash("sha1").update(roomId).digest("hex").slice(0, 8);
  return `${PROJECT_SESSION_DIR}-room-${hash}`;
}

/**
 * 绑定事件时的会话目录解析(spec #299 票01):目标 workdir 已被其他房间
 * 占用时,本房(新搬入者)用按 roomId 派生的兄弟目录,在住者不受干扰;
 * 独占则用固定路径。由 registerProject / updateProjectWorkdir 在事件当下
 * 调用并把结果持久化进条目 —— 判定看"绑入事件",不看配置键序。
 */
export function resolveProjectSessionDir(
  roomId: string,
  workdir: string,
  projects: Record<string, ProjectEntry>
): string {
  const occupied = Object.entries(projects).some(([room, e]) => room !== roomId && e.workdir === workdir);
  return path.join(workdir, occupied ? deriveSessionDirName(roomId) : PROJECT_SESSION_DIR);
}

/**
 * 键序启发式回退(spec #299 票01):仅用于没有持久化 sessionDir 的旧条目
 * 与手工配置 —— 同 workdir 存在更早登记的兄弟房间时按 roomId 派生,否则
 * 固定路径。绑定事件路径请用 resolveProjectSessionDir。
 */
export function projectSessionDirFor(
  roomId: string,
  entry: ProjectEntry,
  projects: Record<string, ProjectEntry>
): string {
  const keys = Object.keys(projects);
  const myIndex = keys.indexOf(roomId);
  const hasEarlierSibling =
    myIndex > 0 && keys.slice(0, myIndex).some((k) => projects[k]?.workdir === entry.workdir);
  if (!hasEarlierSibling) {
    return path.join(entry.workdir, PROJECT_SESSION_DIR);
  }
  return path.join(entry.workdir, deriveSessionDirName(roomId));
}

/** Why a saved guard root stopped being usable, in the operator's words. */
const SPAWN_GUARD_PROBLEMS: Record<string, string> = {
  missing: "it does not exist",
  notDirectory: "it is not a directory",
  symlink: "it is a symlink, so the guard cannot say which directory it owns",
  tooBroad: "it is too broad to confine anything",
  credentials: "it covers a credential directory",
  bridge: "it contains the bridge itself",
  state: "it covers the bridge's own config, state or credentials"
};

export class ProjectManager {
  private defaultRpc: PiRpc;
  private baseOptions: PiRpcOptions;
  private onRoomEvent: (roomId: string, event: unknown, rpc: PiRpc) => void;
  private multiProject: boolean;
  private store: ConfigStore;
  private newRpc: (options: PiRpcOptions) => PiRpc;
  private notifyRoom: (roomId: string, text: string) => void;
  private platform: NodeJS.Platform;
  private scheduleEnvFor: ((roomId: string) => Record<string, string>) | undefined;
  private controlEnvForRoom: ((roomId: string, workdir: string) => Record<string, string>) | undefined;
  private onProjectRemoved: ((roomId: string) => void) | undefined;
  private extraBusy: ((roomId: string) => boolean) | undefined;
  private onProcessLifecycle: ((roomId: string, event: "started" | "restarting" | "restarted") => void) | undefined;
  private onStopAll: (() => void) | undefined;
  /** roomId -> PiRpc for project rooms (lazily started). */
  private projectRpcs = new Map<string, PiRpc>();
  /** Per-room in-flight suspension (issue #388): a message arriving while a
   *  room's process is being suspended must not spawn a second process on the
   *  same session dir. `getRpcForRoom` awaits this before creating a new
   *  instance, so suspend and spawn are strictly serialized per room.
   *  The promise resolves to the OWNER's outcome (review blocking item 1,
   *  PR #392): overlapping callers ride the in-flight decision instead of
   *  inventing their own — a waiter that returns "suspended" while the owner
   *  decided "busy" would tell the operator a running process was stopped
   *  when it never was. */
  private suspending = new Map<string, Promise<AutoSuspendOutcome>>();
  /** Rooms currently suspended via /pmctl suspend or idle auto-suspend (issue
   *  #388): binding and bot stay; the process is dropped and only restarted by
   *  the next message. In-memory only — after a bridge restart no project
   *  process exists anyway, so the state naturally collapses to "not started". */
  private suspended = new Set<string>();
  /** Monotonic generation of stopAll() invocations (review blocking item 2,
   *  PR #392; reused by PR2): a suspension that started before a stopAll must
   *  not re-add its marker after the wipe. */
  private suspendGeneration = 0;
  /** True from stopAll() entry until its wipe completes: auto-suspend entry
   *  returns "skipped" while the bridge is being wiped. */
  private wiping = false;
  /** Room lifecycle epoch (issue #388 PR2): bumped synchronously by every
   *  operation that changes what a running instance means (guard/mv/rm/restart/
   *  spawn/stopAll). An in-flight auto-suspend rechecks it at each checkpoint
   *  and exits "skipped" without writing a marker when it changed. */
  private lifecycleEpoch = new Map<string, number>();
  /** Pending lifecycle tickets (issue #388 PR2): guard/mv/restart acquire one
   *  synchronously at entry; getRpcForRoom/rm/resume (and auto entry via the
   *  count check) wait for the tail so a spawn never interleaves a stop/restart.
   *  Chained promises keep each ticket's completion (first finisher never
   *  clears a later ticket's wait). */
  private lifecyclePending = new Map<string, { count: number; tail: Promise<void> }>();
  /** In-flight inbound message pipelines per room (issue #388 PR2): set in the
   *  router's roomBinding stage BEFORE resolving the rpc, released when
   *  handleIncoming finishes; holds off auto-suspend for the whole pipeline. */
  private inboundRooms = new Map<string, number>();
  /** Room -> timestamp of a prompt handed to pi whose agent_start/agent_settled
   *  has not arrived yet (issue #388 PR2; TURN_START_LEASE_MS expiry fallback). */
  private turnStarting = new Map<string, number>();
  /** Instances whose stop failed/timed out (issue #388 PR2): kept out of
   *  projectRpcs so a listener-cleared instance is never reused; new spawns
   *  wait for (or are refused by) the quarantine. Survives stopAll; cleared by
   *  a late confirmed stop or a real process restart. */
  private stopFailed = new Map<string, { rpc: PiRpc; state: "pending" | "failed"; settled: Promise<"stopped" | "failed"> }>();
  /** Instances whose `start()` handshake already succeeded (issue #388 PR2
   *  review F6): a retry through the existing-instance branch emits "started"
   *  / clears the suspended marker / replays presets exactly once when it
   *  transitions from not-yet-started to started. */
  private startedRpcs = new WeakSet<PiRpc>();
  /** In-flight `rpc.stop()` per instance (review F3/F4): concurrent callers
   *  share one stop instead of double-calling rpc.stop(); the entry is
   *  removed once the real stop settles so a later stop still runs. */
  private stopsInFlight = new WeakMap<PiRpc, Promise<"stopped" | "failed">>();
  /** getRpcForRoom waiters parked while stopAll wipes (review F2/F4): no new
   *  instance may be spawned inside a wipe; they resume after the wipe ends. */
  private wipeWaiters: Array<() => void> = [];

  constructor(opts: ProjectManagerOptions) {
    this.defaultRpc = opts.defaultRpc;
    this.baseOptions = opts.baseOptions;
    this.onRoomEvent = opts.onRoomEvent;
    this.multiProject = opts.multiProject === true;
    this.store = opts.store;
    this.newRpc = opts.rpcFactory ?? ((options) => new PiRpc(options));
    this.notifyRoom = opts.notifyRoom ?? (() => {});
    this.platform = opts.platform ?? process.platform;
    this.scheduleEnvFor = opts.scheduleEnvFor;
    this.controlEnvForRoom = opts.controlEnvForRoom;
    this.onProjectRemoved = opts.onProjectRemoved;
    this.extraBusy = opts.extraBusy;
    this.onProcessLifecycle = opts.onProcessLifecycle;
    this.onStopAll = opts.onStopAll;
  }

  /** Current projects mapping (roomId -> entry) — in-memory, no disk read. */
  projectMap(): Record<string, ProjectEntry> {
    return this.store.get().projects ?? {};
  }

  /** All configured projects as [roomId, entry] pairs. */
  listProjects(): Array<[string, ProjectEntry]> {
    return Object.entries(this.projectMap());
  }

  /**
   * Resolve the PiRpc for a room (starting it on first use).
   * - Single-project mode: every room uses the shared default Rpc.
   * - Multi-project: mapped project room -> project process; else default.
   */
  async getRpcForRoom(roomId: string): Promise<PiRpc> {
    // Gate + pending + fresh re-read happen for EVERY caller (review blocking
    // item 2, PR #392; issue #388 PR2): the routing decision must be made on
    // the CURRENT binding after every in-flight suspend/guard/mv/restart/rm
    // has settled, never on the entry captured before the wait. The wait is
    // bounded (two busy probes 5s + 5s + notice 10s + stop 30s = 50s); a
    // wedged lifecycle op makes the safe side refuse a second spawn on the
    // same session dir.
    const entryGeneration = this.suspendGeneration;
    for (;;) {
      // Non-dedicated rooms (DM/management/unmapped, or an unguarded binding
      // in single-project mode) always use the shared default process. Review
      // F4: they must not be blocked or refused by a project stopAll wipe.
      const initial = this.projectMap()[roomId];
      if (!initial || !(this.multiProject || initial.guard)) return this.defaultRpc;
      // No spawn inside a stopAll wipe: wait until the wipe completes, then
      // re-evaluate the binding.
      if (this.wiping) await this.waitForWipe();
      const quiescent = await this.waitRoomQuiescent(roomId);
      if (!quiescent) {
        throw new Error(t("idleSuspend.stopPending"));
      }
      const entry = this.projectMap()[roomId];
      // A guarded binding is authoritative in every mode. The path guard lives in
      // the child process, so a guarded room sharing an instance with anybody else
      // would run that room's tools under the wrong root — the one combination
      // that looks configured and is not confined (docs/specs/path-guard.md).
      if (!entry || !(this.multiProject || entry.guard)) return this.defaultRpc;
      // Review F2/F4: only a dedicated-room spawn is refused when a stopAll
      // wipe bumped the generation while this resolution was in flight (or
      // raced the synchronous wipe).
      if (this.wiping || this.suspendGeneration !== entryGeneration) {
        throw new Error(t("idleSuspend.stopPending"));
      }
      const rpc = await this.spawnProjectRpc(roomId);
      // Spawn was invalidated by a concurrent lifecycle change (rm/guard/mv/
      // stopAll): re-read the binding and resolve against the new truth.
      if (rpc) return rpc;
    }
  }

  private waitForWipe(): Promise<void> {
    if (!this.wiping) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.wipeWaiters.push(resolve);
    });
  }

  private finishWipe(): void {
    this.wiping = false;
    const waiters = this.wipeWaiters;
    this.wipeWaiters = [];
    for (const resolve of waiters) resolve();
  }

  // ── lifecycle serialization helpers (issue #388 PR2) ────────────────────────

  private bumpEpoch(roomId: string): void {
    this.lifecycleEpoch.set(roomId, (this.lifecycleEpoch.get(roomId) ?? 0) + 1);
  }

  private epochOf(roomId: string): number {
    return this.lifecycleEpoch.get(roomId) ?? 0;
  }

  private lifecyclePendingCount(roomId: string): number {
    return this.lifecyclePending.get(roomId)?.count ?? 0;
  }

  /** Acquire a pending ticket synchronously; `prior` is the tail of tickets
   *  that entered before this one (await it to honor entry order without
   *  deadlocking on our own ticket). */
  private acquirePendingTicket(roomId: string): { prior: Promise<void>; release: () => void } {
    let state = this.lifecyclePending.get(roomId);
    const prior = state ? state.tail : Promise.resolve();
    if (!state) {
      state = { count: 0, tail: Promise.resolve() };
      this.lifecyclePending.set(roomId, state);
    }
    state.count++;
    const owned = state;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    owned.tail = prior.then(() => done);
    let released = false;
    return {
      prior,
      release: () => {
        if (released) return;
        released = true;
        owned.count--;
        if (owned.count <= 0 && this.lifecyclePending.get(roomId) === owned) {
          this.lifecyclePending.delete(roomId);
        }
        resolveDone();
      },
    };
  }

  /** Wait for the current gate/pending tail, then atomically install our own
   *  gate (no await between check and set). Non-suspend lifecycle ops resolve
   *  their gate to "skipped" so a riding auto-suspend backs off without
   *  notifying or stopping. Unbounded form for ticketed lifecycle ops
   *  (guard/mv/restart), whose own work is serialized; bounded callers
   *  (rm/resume/stopAll) use acquireLifecycleGateBounded with a deadline. */
  private async acquireLifecycleGate(
    roomId: string,
    riderOutcome: AutoSuspendOutcome,
    prior: Promise<void> = Promise.resolve(),
  ): Promise<{ release: () => void }> {
    return (await this.acquireLifecycleGateUntil(roomId, riderOutcome, prior, undefined))!;
  }

  /** Bounded gate acquisition (review F3): never waits past `deadline`; returns
   *  undefined when a wedged lifecycle op still holds the gate. */
  private async acquireLifecycleGateBounded(
    roomId: string,
    riderOutcome: AutoSuspendOutcome,
    deadline: number,
    prior: Promise<void> = Promise.resolve(),
  ): Promise<{ release: () => void } | undefined> {
    return await this.acquireLifecycleGateUntil(roomId, riderOutcome, prior, deadline);
  }

  /** Await a promise until an optional wall-clock deadline; false = timed out. */
  private async waitForUntil(promise: Promise<unknown>, deadline: number | undefined): Promise<boolean> {
    if (deadline === undefined) {
      try {
        await promise;
      } catch {
        // A failed owner must not wedge the next lifecycle op.
      }
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remaining);
      timer.unref?.();
    });
    const raced = await Promise.race([
      promise.then(
        () => "done" as const,
        () => "done" as const
      ),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
    return raced !== "timeout";
  }

  private async acquireLifecycleGateUntil(
    roomId: string,
    riderOutcome: AutoSuspendOutcome,
    prior: Promise<void>,
    deadline: number | undefined,
  ): Promise<{ release: () => void } | undefined> {
    if (!(await this.waitForUntil(prior, deadline))) return undefined;
    while (true) {
      const current = this.suspending.get(roomId);
      if (current) {
        if (!(await this.waitForUntil(current, deadline))) return undefined;
        continue;
      }
      if (this.suspending.has(roomId)) continue;
      if (deadline !== undefined && Date.now() > deadline) return undefined;
      let resolveGate!: (value: AutoSuspendOutcome) => void;
      const own = new Promise<AutoSuspendOutcome>((resolve) => {
        resolveGate = resolve;
      });
      this.suspending.set(roomId, own);
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          if (this.suspending.get(roomId) === own) this.suspending.delete(roomId);
          resolveGate(riderOutcome);
        },
      };
    }
  }

  /** Bounded wait for quiescence + atomic gate acquisition with one shared
   *  deadline (review F3: callers must never fall back to an unbounded wait). */
  private async waitAndAcquireGateBounded(
    roomId: string,
    timeoutMs = LIFECYCLE_WAIT_TIMEOUT_MS,
  ): Promise<{ release: () => void } | undefined> {
    const deadline = Date.now() + timeoutMs;
    const quiescent = await this.waitRoomQuiescent(roomId, timeoutMs);
    if (!quiescent) return undefined;
    return await this.acquireLifecycleGateBounded(roomId, "skipped", deadline);
  }

  /** Wait until no gate and no pending ticket remain for the room (bounded).
   *  Returns false on timeout so callers can take the safe side. */
  private async waitRoomQuiescent(roomId: string, timeoutMs = LIFECYCLE_WAIT_TIMEOUT_MS): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.suspending.has(roomId) || this.lifecyclePending.has(roomId)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const gate = this.suspending.get(roomId);
      const pending = this.lifecyclePending.get(roomId);
      const waits: Array<Promise<unknown>> = [];
      if (gate) waits.push(gate.catch(() => undefined));
      if (pending) waits.push(pending.tail.catch(() => undefined));
      if (waits.length === 0) break;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining);
        timer.unref?.();
      });
      const result = await Promise.race([Promise.all(waits), timeout]);
      if (timer) clearTimeout(timer);
      if (result === "timeout") return false;
    }
    return true;
  }

  /** Start (or join) one `rpc.stop()` and track its real outcome. Concurrent
   *  callers share one in-flight stop (review F3/F4: no double-stop); the map
   *  entry is removed when the stop settles so a later stop runs normally. */
  private trackedStop(rpc: PiRpc): Promise<"stopped" | "failed"> {
    const inFlight = this.stopsInFlight.get(rpc);
    if (inFlight) return inFlight;
    let resolveSettled!: (status: "stopped" | "failed") => void;
    const settled = new Promise<"stopped" | "failed">((resolve) => {
      resolveSettled = resolve;
    });
    this.stopsInFlight.set(rpc, settled);
    void Promise.resolve()
      .then(() => rpc.stop())
      .then(
        () => {
          if (this.stopsInFlight.get(rpc) === settled) this.stopsInFlight.delete(rpc);
          resolveSettled("stopped");
        },
        (err: unknown) => {
          if (this.stopsInFlight.get(rpc) === settled) this.stopsInFlight.delete(rpc);
          logger.withLabel(rpc.label).warn(
            `⚠️ project pi process stop failed (child processes may linger): ${errorMessage(err)}`
          );
          resolveSettled("failed");
        }
      );
    return settled;
  }

  /** Bounded stop shared by auto/manual suspend, guard/mv, rm and stopAll
   *  (issue #388 PR2). `settled` tracks the real rpc.stop() outcome even after
   *  the 30s deadline so a late confirmation can clear the quarantine. */
  private async stopRpcChecked(
    rpc: PiRpc,
  ): Promise<{ status: "stopped" | "failed"; settled: Promise<"stopped" | "failed"> }> {
    const settled = this.trackedStop(rpc);
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve("timeout");
      }, IDLE_SUSPEND_STOP_TIMEOUT_MS);
      timer.unref?.();
    });
    const raced = await Promise.race([settled, timeout]);
    if (timer) clearTimeout(timer);
    if (timedOut || raced === "timeout") {
      logger.withLabel(rpc.label).warn(
        `⚠️ project pi process stop did not confirm within ${IDLE_SUSPEND_STOP_TIMEOUT_MS}ms; quarantining the old instance`
      );
      return { status: "failed", settled };
    }
    return { status: raced === "stopped" ? "stopped" : "failed", settled };
  }

  /** Timeout fallback (review F3): the lifecycle gate stayed wedged past the
   *  wait budget, so do not wait any longer — detach + quarantine the instance
   *  immediately and let its bounded stop finish in the background. */
  private detachAndStopInBackground(roomId: string, rpc: PiRpc): void {
    const settled = this.trackedStop(rpc);
    this.quarantineStoppedInstance(roomId, rpc, settled);
  }

  /** Move an instance whose stop failed/timed out out of projectRpcs into the
   *  stopFailed quarantine: a stopped PiRpc has cleared listeners and must
   *  never be reused, and a new spawn must wait until the old process is
   *  confirmed gone (issue #388 PR2). Never sets the suspended marker. */
  private quarantineStoppedInstance(roomId: string, rpc: PiRpc, settled: Promise<"stopped" | "failed">): void {
    if (this.projectRpcs.get(roomId) === rpc) this.projectRpcs.delete(roomId);
    const entry: { rpc: PiRpc; state: "pending" | "failed"; settled: Promise<"stopped" | "failed"> } = {
      rpc,
      state: "pending",
      settled,
    };
    this.stopFailed.set(roomId, entry);
    void settled.then((status) => {
      if (this.stopFailed.get(roomId) !== entry) return;
      if (status === "stopped") {
        this.stopFailed.delete(roomId);
        logger.withLabel(rpc.label).info("✅ quarantined project pi process confirmed stopped; quarantine cleared");
      } else {
        entry.state = "failed";
        logger.withLabel(rpc.label).warn(
          "⚠️ project pi process failed to stop; old instance quarantined (new starts refused until bridge restart)"
        );
      }
    });
  }

  /** Refuse a new spawn while a previous instance's stop is pending/failed. */
  private async assertNoStopPending(roomId: string): Promise<void> {
    const entry = this.stopFailed.get(roomId);
    if (!entry) return;
    if (entry.state === "failed") throw new Error(t("idleSuspend.stopPending"));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), IDLE_SUSPEND_STOP_TIMEOUT_MS);
      timer.unref?.();
    });
    const status = await Promise.race([entry.settled, timeout]);
    if (timer) clearTimeout(timer);
    if (status === "stopped") {
      if (this.stopFailed.get(roomId) === entry) this.stopFailed.delete(roomId);
      return;
    }
    throw new Error(t("idleSuspend.stopPending"));
  }

  private emitProcessLifecycle(roomId: string, event: "started" | "restarting" | "restarted"): void {
    try {
      this.onProcessLifecycle?.(roomId, event);
    } catch (err) {
      logger.withLabel(this.labelForRoom(roomId)).warn(`⚠️ onProcessLifecycle(${event}) failed: ${errorMessage(err)}`);
    }
  }

  /** 入站 pipeline 租约(router roomBinding 在解析 rpc 前登记,handleIncoming
   *  结束时释放;issue #388 PR2):覆盖 roomBinding→prompt→agent_start 的窗口。 */
  enterRoomInbound(roomId: string): void {
    this.inboundRooms.set(roomId, (this.inboundRooms.get(roomId) ?? 0) + 1);
  }

  leaveRoomInbound(roomId: string): void {
    const next = (this.inboundRooms.get(roomId) ?? 0) - 1;
    if (next > 0) this.inboundRooms.set(roomId, next);
    else this.inboundRooms.delete(roomId);
  }

  /** prompt 已发出、等待 agent_start 的桥侧租约(30s 过期兜底)。 */
  noteTurnStarting(roomId: string): void {
    this.turnStarting.set(roomId, Date.now());
  }

  clearTurnStarting(roomId: string): void {
    this.turnStarting.delete(roomId);
  }

  /** Whether a room is busy for the auto-suspend decision (issue #388 PR2):
   *  Pi state (5s probe / unreadable = busy), bridge-side work (extraBusy),
   *  in-flight inbound pipeline, or a fresh turn-start lease. Returns
   *  undefined when the process disappeared mid-probe (caller skips). */
  private async isRoomAutoBusy(roomId: string): Promise<boolean | undefined> {
    // Bridge-side leases are synchronous and prove work is in flight right
    // now — check them before the (up to 5s) Pi state probe so a message
    // pipeline awaiting ensureFreshContext/switchSession returns "busy"
    // immediately instead of waiting out the probe.
    if ((this.inboundRooms.get(roomId) ?? 0) > 0) return true;
    const startingAt = this.turnStarting.get(roomId);
    if (startingAt !== undefined) {
      if (Date.now() - startingAt < TURN_START_LEASE_MS) return true;
      this.turnStarting.delete(roomId);
    }
    if (this.extraBusy) {
      try {
        if (this.extraBusy(roomId)) return true;
      } catch (err) {
        logger.withLabel(this.labelForRoom(roomId)).warn(
          `[idle-suspend] extraBusy probe failed (treating as busy): ${errorMessage(err)}`
        );
        return true;
      }
    }
    const busy = await this.isRoomBusy(roomId);
    if (busy === undefined) return undefined;
    return busy;
  }

  /** Whether a room is busy for the auto-suspend decision at a checkpoint. */
  private lifecycleValidForAuto(
    roomId: string,
    epoch: number,
    generation: number,
    rpc: PiRpc,
    requireOwned: boolean
  ): boolean {
    if (this.wiping) return false;
    if (generation !== this.suspendGeneration) return false;
    if (epoch !== this.epochOf(roomId)) return false;
    if (this.lifecyclePendingCount(roomId) > 0) return false;
    if (!this.projectMap()[roomId]) return false;
    if (!this.usesDedicatedProcess(roomId)) return false;
    if (requireOwned) {
      if (this.projectRpcs.get(roomId) !== rpc) return false;
    } else {
      const current = this.projectRpcs.get(roomId);
      if (current !== undefined && current !== rpc) return false;
    }
    return true;
  }

  /** Best-effort room notification before auto-suspend: sync throw, rejection
   *  or the 10s timeout only warn and never block the stop. */
  private async runNoticeBestEffort(roomId: string, beforeStop: () => Promise<void> | void): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      const attempted = Promise.resolve()
        .then(() => beforeStop())
        .then(
          () => "done" as const,
          (err: unknown) => {
            logger.withLabel(this.labelForRoom(roomId)).warn(
              `[idle-suspend] room notice failed (continuing with suspend): ${errorMessage(err)}`
            );
            return "done" as const;
          }
        );
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve("timeout");
        }, IDLE_SUSPEND_NOTICE_TIMEOUT_MS);
        timer.unref?.();
      });
      const raced = await Promise.race([attempted, timeout]);
      if (raced === "timeout" || timedOut) {
        logger.withLabel(this.labelForRoom(roomId)).warn(
          `[idle-suspend] room notice timed out after ${IDLE_SUSPEND_NOTICE_TIMEOUT_MS}ms (continuing with suspend)`
        );
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** The log label for a room's project (name ?? workdir basename), or
   *  undefined when the room is not a mapped project / single-project mode.
   *  The same projectLabelOf rule the CLI filter matches against (spec #34). */
  labelForRoom(roomId: string): string | undefined {
    const entry = this.projectMap()[roomId];
    if (!entry) return undefined;
    return this.multiProject || entry.guard ? projectLabelOf(entry) : undefined;
  }

  /** Whether this room is a mapped project room (only meaningful in multi-project). */
  isProjectRoom(roomId: string): boolean {
    if (!this.multiProject) return false;
    return Boolean(this.projectMap()[roomId]);
  }

  /** Whether multi-project mode is enabled. */
  get isMultiProject(): boolean {
    return this.multiProject;
  }

  /** Whether a project process is currently running for this room. */
  isRunning(roomId: string): boolean {
    return this.projectRpcs.has(roomId);
  }

  /** The rpc already serving this room, or undefined when it is not running.
   *  Unlike getRpcForRoom, this NEVER spawns: reactions must not start a
   *  suspended/unstarted project just to find no pending question. */
  runningRpcForRoom(roomId: string): PiRpc | undefined {
    const entry = this.projectMap()[roomId];
    if (entry && (this.multiProject || entry.guard)) return this.projectRpcs.get(roomId);
    return this.defaultRpc;
  }

  /** Whether this room's process is suspended via /pmctl suspend (issue #388).   *  In-memory only — never persisted, and a bridge restart clears it (after a
   *  restart no project process exists, so the state collapses to "not
   *  started" everywhere the operator can see it). */
  isSuspended(roomId: string): boolean {
    return this.suspended.has(roomId);
  }

  /** Every rpc of this instance: the shared default first, then all started
   *  project rpcs (issue #55: login success + /reload all restart the idle
   *  ones so pi subprocesses re-read the credential file). Not-yet-started
   *  projects are absent by design — their first start reads the fresh file. */
  allRpcs(): PiRpc[] {
    return [this.defaultRpc, ...this.projectRpcs.values()];
  }

  /** Reverse lookup: the project room that owns this rpc (undefined = shared
   *  default process or not started here). Drives the queue-snapshot sink
   *  (issue #115 stage 2): persistence follows the stable room↔process map,
   *  which single-project mode never populates — the conservative route
   *  falls out of this lookup instead of a separate flag check. */
  roomForRpc(rpc: PiRpc): string | undefined {
    for (const [roomId, projectRpc] of this.projectRpcs) {
      if (projectRpc === rpc) return roomId;
    }
    return undefined;
  }

  /** Whether a spawn attempt is still valid after an await (review F2): the
   *  binding must still exist and be dedicated, no stopAll wipe may be running,
   *  no guard/mv/rm/restart may have bumped the room epoch since capture, and
   *  the map must still own this exact instance. */
  private spawnStillValid(roomId: string, epoch: number, rpc: PiRpc): boolean {
    if (this.wiping) return false;
    if (epoch !== this.epochOf(roomId)) return false;
    if (!this.projectMap()[roomId]) return false;
    if (!this.usesDedicatedProcess(roomId)) return false;
    return this.projectRpcs.get(roomId) === rpc;
  }

  /** A spawn whose handshake finished after a concurrent lifecycle change must
   *  never be returned to the pipeline (review F2): stop it through the same
   *  bounded/quarantine path and tell getRpcForRoom to re-evaluate. */
  private async cleanupInvalidSpawn(roomId: string, rpc: PiRpc): Promise<undefined> {
    logger
      .withLabel(rpc.label)
      .info("⏹️ project pi process start invalidated by a concurrent lifecycle change; stopping the new instance");
    this.startedRpcs.delete(rpc);
    const stop = await this.stopRpcChecked(rpc);
    if (stop.status === "failed") {
      this.quarantineStoppedInstance(roomId, rpc, stop.settled);
    } else if (this.projectRpcs.get(roomId) === rpc) {
      this.projectRpcs.delete(roomId);
    }
    return undefined;
  }

  /** Spawn or reuse the room's project instance (review F2/F6): the whole
   *  handshake runs inside the room lifecycle gate with a pending ticket, the
   *  binding is re-read inside the gate, and binding/epoch/ownership/wiping
   *  are re-validated after `start()` so rm/guard/mv/stopAll landing during
   *  handshake can never produce an orphan process (the invalidated instance
   *  is stopped/quarantined and getRpcForRoom re-resolves). Returns undefined
   *  when the room no longer qualifies (caller loop re-evaluates). */
  private async spawnProjectRpc(roomId: string): Promise<PiRpc | undefined> {
    const ticket = this.acquirePendingTicket(roomId);
    let gate: { release: () => void } | undefined;
    try {
      gate = await this.acquireLifecycleGate(roomId, "skipped", ticket.prior);
      if (this.wiping) return undefined;
      if (!this.projectMap()[roomId] || !this.usesDedicatedProcess(roomId)) return undefined;
      // A previous instance whose stop never confirmed must settle before a
      // new spawn (issue #388 PR2): wait bounded or refuse — never two
      // processes on the same session dir.
      await this.assertNoStopPending(roomId);
      if (this.wiping) return undefined;
      const entry = this.projectMap()[roomId];
      if (!entry || !(this.multiProject || entry.guard)) return undefined;

      const existing = this.projectRpcs.get(roomId);
      if (existing) {
        const wasStarted = this.startedRpcs.has(existing);
        // A retry handshake counts as a start attempt (epoch bump); an
        // already-started instance stays on its existing epoch.
        if (!wasStarted) this.bumpEpoch(roomId);
        const epoch = this.epochOf(roomId);
        try {
          await existing.start();
        } catch (err: unknown) {
          logger
            .withLabel(existing.label)
            .warn(`⚠️ project pi process connect failed (continuing with the existing instance): ${errorMessage(err)}`);
          if (!this.spawnStillValid(roomId, epoch, existing)) {
            return await this.cleanupInvalidSpawn(roomId, existing);
          }
          return existing;
        }
        if (!this.spawnStillValid(roomId, epoch, existing)) {
          return await this.cleanupInvalidSpawn(roomId, existing);
        }
        if (!wasStarted) {
          this.startedRpcs.add(existing);
          this.suspended.delete(roomId);
          logger.withLabel(existing.label ?? projectLabelOf(entry)).info(`🚀 project pi process started: ${entry.workdir}`);
          this.emitProcessLifecycle(roomId, "started");
          await this.applyPresets(roomId, existing);
        }
        return existing;
      }

      // Per-project session dir: each project's conversation state lives in
      // its own workdir/.pi-session — isolated and resumable (--continue).
      // 票01(spec #299):持久化的绑定事件决策优先;旧条目回退键序启发式。
      const args = [...(this.baseOptions.args ?? [])];
      const projectSessionDir = entry.sessionDir ?? projectSessionDirFor(roomId, entry, this.projectMap());
      args.push("--session-dir", projectSessionDir);

      const label = projectLabelOf(entry);

      // A guarded binding gets the path guard and a guard of its own
      // (docs/specs/path-guard.md). Three parts, all of them load-bearing:
      //   -e <guard>      the extension that refuses tool calls reaching outside
      //   --no-approve    never load project resources from inside the guard: a
      //                   session that can author `.pi/extensions/evil.ts` in the
      //                   directory it controls gets it executed at the next spawn
      //   guard env        $HOME, the agent-directory exception, and the roots
      // Re-validate the guard here, not only when it was configured. A binding can
      // rot — config edited by hand, directory moved, workdir symlinked elsewhere —
      // and a room whose entry still says `guard: true` must fail loudly rather
      // than run with the fence silently gone. The router already turns a throw
      // from here into a reply in that room.
      if (entry.guard) {
        if (this.platform === "win32") {
          // Declared POSIX-only, so a guarded binding that arrives here (armed on
          // Linux, config copied over) must not start unconstrained on a platform
          // where none of the rules describe the filesystem.
          logger.withLabel(label).error("⛔ the path guard is POSIX-only; refusing to start a guarded room on win32");
          throw new Error(t("pmctl.guard.win32"));
        }
        const problem = guardRootProblem(entry.workdir);
        if (problem) {
          const why = SPAWN_GUARD_PROBLEMS[problem];
          logger.withLabel(label).error(`⛔ guard root unusable (${problem}): ${entry.workdir} — refusing to start unguarded`);
          throw new Error(t("pmctl.guard.rootGone", { path: entry.workdir, why }));
        }
      }
      const guardOptions = entry.guard
        ? guardSpawnOptions(
            entry.workdir,
            roomId,
            // The bundled scheduler skill has to stay readable inside a guarded
            // room: the tool is announced to the model, and an instruction file it
            // cannot open is a tool nobody can use correctly.
            // Only this room's attachment subdirectory: the whole attachments
            // root would hand a guarded session every other room's files
            // (including DMs). The path may not exist yet; the guard's allow list
            // is a path, and it starts matching when the first file lands.
            [this.attachmentReadRoot(roomId), schedulerSkillsDir()].filter((x): x is string => x !== undefined)
          )
        : undefined;
      const rpc = this.newRpc({
        ...this.baseOptions,
        cwd: entry.workdir,
        // Per-room scheduler identity: the inbox file name is what tells the bridge
        // which room a request came from, so it is set here and nowhere else.
        // The control-channel env rides beside it (spec #393): the project process
        // gets a token pinned to this room and workdir, never a choice of either.
        env: {
          ...(this.baseOptions.env ?? {}),
          ...(this.scheduleEnvFor?.(roomId) ?? {}),
          ...(this.controlEnvForRoom?.(roomId, entry.workdir) ?? {}),
        },
        args: entry.guard ? [...args, "-e", guardExtensionPath(), "--no-approve"] : args,
        label,
        // issue #388 PR2: the whole stop/start segment of manual + L4 restart
        // (and manual /reload) runs inside the room lifecycle gate; skipped when
        // the instance was already suspended/removed.
        restartHook: (target, run) => this.runProjectRestart(roomId, target, run),
        // Review F1: abort the restart before start() if rm/stopAll already
        // removed the binding, detached the instance, or began a wipe.
        restartGuard: (target) =>
          !this.wiping &&
          this.projectMap()[roomId] !== undefined &&
          this.projectRpcs.get(roomId) === target,
        ...(guardOptions ? { guard: guardOptions } : {})
      });

      const listener: RpcEventListener = (event) => {
        this.onRoomEvent(roomId, event, rpc);
      };
      rpc.onEvent(listener);

      // 项目预设(issue #119):/reload、登录重启等 restart() 路径握手完成后
      // 重新应用 —— 预设是"开机默认",重启即回到预设(手动切换只活到重启)。
      // issue #388 PR2: the callback entry is also the "restarted" lifecycle
      // reset point (covers /reload, /reload all, login, L4 auto-respawn).
      rpc.onRestarted?.((restarted) => {
        this.emitProcessLifecycle(roomId, "restarted");
        void this.applyPresets(roomId, restarted).catch((err: unknown) => {
          logger.withLabel(label).warn(`⚠️ project preset replay failed: ${errorMessage(err)}`);
        });
      });

      this.bumpEpoch(roomId);
      const spawnEpoch = this.epochOf(roomId);
      this.projectRpcs.set(roomId, rpc);
      // A running process is the end of any suspension (issue #388): the next
      // message after /pmctl suspend spawns here, and /pmctl list must show the
      // room as running again, not stuck on ⏸️ suspended.
      this.suspended.delete(roomId);
      // Lazy start: spawn the pi process and wait for the handshake. PiRpc.start
      // is idempotent, so subsequent calls reuse the running process.
      logger.withLabel(label).info(`🚀 project pi process started: ${entry.workdir}`);
      try {
        await rpc.start();
      } catch (err: unknown) {
        // A failed start normally stays in the map so the next message can
        // retry it (existing branch above); if a concurrent lifecycle op
        // already invalidated this binding, clean up instead of leaking it.
        if (!this.spawnStillValid(roomId, spawnEpoch, rpc)) {
          await this.cleanupInvalidSpawn(roomId, rpc).catch(() => {});
        }
        throw err;
      }
      if (!this.spawnStillValid(roomId, spawnEpoch, rpc)) {
        return await this.cleanupInvalidSpawn(roomId, rpc);
      }
      // "started" only after the handshake succeeded (before presets): a failed
      // start must not reset the idle clock as if a process were running.
      this.startedRpcs.add(rpc);
      this.emitProcessLifecycle(roomId, "started");
      await this.applyPresets(roomId, rpc);
      return rpc;
    } finally {
      gate?.release();
      ticket.release();
    }
  }

  /** Restart gate for project rpcs (issue #388 PR2): runs the whole
   *  drainInFlight+stop+start+restartListeners segment inside the room's
   *  lifecycle gate; skips when the instance is no longer owned (suspended or
   *  removed by an op that won the gate) so a suspended process is never
   *  resurrected and no second process appears. */
  private async runProjectRestart(
    roomId: string,
    rpc: PiRpc,
    run: () => Promise<"restarted">,
  ): Promise<"restarted" | "skipped"> {
    // Review F8: verify ownership before bumping the epoch — a late restart
    // for an already removed/suspended room must not create a lingering
    // lifecycleEpoch entry (map accumulation). Still synchronous, so a valid
    // restart invalidates an in-flight auto-suspend before any await.
    if (!this.projectMap()[roomId] || this.projectRpcs.get(roomId) !== rpc) {
      logger
        .withLabel(rpc.label)
        .info("⏭️ project pi process restart skipped (instance no longer owned by this room)");
      return "skipped";
    }
    this.bumpEpoch(roomId);
    const ticket = this.acquirePendingTicket(roomId);
    let gate: { release: () => void } | undefined;
    try {
      gate = await this.acquireLifecycleGate(roomId, "skipped", ticket.prior);
      const binding = this.projectMap()[roomId];
      if (!binding || this.projectRpcs.get(roomId) !== rpc) {
        logger
          .withLabel(rpc.label)
          .info("⏭️ project pi process restart skipped (instance no longer owned by this room)");
        return "skipped";
      }
      const generation = this.suspendGeneration;
      this.emitProcessLifecycle(roomId, "restarting");
      const outcome = await run();
      // Review F1: rm/stopAll may have removed/detached the binding or begun
      // a wipe while run() was in flight. Its guard makes PiRpc abort before
      // start(); if a run still reports restarted after invalidation,
      // stop/quarantine the restarted instance and report skipped — never
      // resurrect an orphan. (guard/mv keep binding+ownership: they wait for
      // this gate and stop the instance themselves afterwards.)
      if ((outcome as string) === "skipped") return "skipped";
      if (!this.restartStillValid(roomId, rpc, generation)) {
        await this.cleanupInvalidRestart(roomId, rpc);
        return "skipped";
      }
      return "restarted";
    } finally {
      gate?.release();
      ticket.release();
    }
  }

  /** Whether a completed restart still owns a live, dedicated binding and no
   *  wipe/epoch/generation change happened since it began (review F1). */
  private restartStillValid(roomId: string, rpc: PiRpc, generation: number): boolean {
    if (this.wiping) return false;
    if (generation !== this.suspendGeneration) return false;
    if (!this.projectMap()[roomId]) return false;
    if (!this.usesDedicatedProcess(roomId)) return false;
    if (this.projectRpcs.get(roomId) !== rpc) return false;
    if (this.stopFailed.has(roomId)) return false;
    return true;
  }

  /** Stop/quarantine an instance whose finished restart was invalidated while
   *  in flight (review F1) — same bounded stop + quarantine rules as spawn. */
  private async cleanupInvalidRestart(roomId: string, rpc: PiRpc): Promise<void> {
    logger
      .withLabel(rpc.label)
      .warn("⚠️ project pi process restart invalidated by a concurrent lifecycle change; stopping the restarted instance");
    const stop = await this.stopRpcChecked(rpc);
    if (stop.status === "failed") {
      this.quarantineStoppedInstance(roomId, rpc, stop.settled);
    } else if (this.projectRpcs.get(roomId) === rpc) {
      this.projectRpcs.delete(roomId);
    }
  }

  /** This room's attachment subdirectory, which a guarded session must still
   *  be able to read: an image sent to the room is the thing the session is
   *  being asked about, and refusing it would make attachments silently
   *  unusable in guarded rooms. Read-only, added through the guard's allow
   *  list. Scoped per room on purpose — the whole root would expose every
   *  other room's (and DM's) attachments to the confined session. */
  private attachmentReadRoot(roomId: string): string | undefined {
    try {
      return path.join(attachmentsDirectory(this.store.get()), sanitizeRoomKey(roomId));
    } catch {
      return undefined;
    }
  }

  /** Whether this room is served by its own pi process: a multi-project
   *  project room, or a guarded binding in any mode. The shared default process
   *  must not treat these rooms as "the room I am serving" — its serving marker
   *  and turn-scoped `current` belong to the rooms it actually answers. */
  usesDedicatedProcess(roomId: string): boolean {
    const entry = this.projectMap()[roomId];
    return Boolean(entry) && (this.multiProject || entry!.guard === true);
  }

  /** 项目房覆盖的降级链(issue #121,已归一):undefined = 未配置,用全局链。 */
  projectFallbacks(roomId: string): string[] | undefined {
    return projectFallbackChain(this.projectMap()[roomId]);
  }

  /** 预设回执通知(best-effort):notifyRoom 抛错只 warn,不得破坏启动/重启。 */
  private notifyPresetResult(roomId: string, text: string): void {
    try {
      this.notifyRoom(roomId, text);
    } catch (err) {
      logger.withLabel(this.labelForRoom(roomId)).warn(`⚠️ notifyRoom failed: ${errorMessage(err)}`);
    }
  }

  /** 应用项目预设(issue #119):进程(懒)启动/重启握手完成后各一次。
   *  失败绝不阻塞进程就绪 —— warn 加房间一行提示,用户 /model 手动兜底;
   *  成功也回执一行,让"重启后预设还在"看得见。条目在应用时现读现用:
   *  重启回调里的 entry 引用可能是旧的,配置以 store 当前值为准。 */
  private async applyPresets(roomId: string, rpc: PiRpc): Promise<void> {
    const entry = this.projectMap()[roomId];
    if (!entry) return;
    const label = projectLabelOf(entry);
    const model = entry.model?.trim();
    const level = entry.thinkingLevel?.trim();
    if (!model && !level) return;
    const applied: string[] = [];
    try {
      if (model) {
        const resolved = await setModelByRef(rpc, model);
        applied.push(`model ${resolved.provider}/${resolved.id}`);
      }
      if (level) {
        await rpc.requireClient().setThinkingLevel(level as Parameters<RpcClient["setThinkingLevel"]>[0]);
        applied.push(`thinking ${level}`);
      }
    } catch (err) {
      logger.withLabel(label).warn(`⚠️ project preset apply failed: ${errorMessage(err)}`);
      this.notifyPresetResult(roomId, t("router.preset.failed", { message: errorMessage(err) }));
      return;
    }
    logger.withLabel(label).info(`📋 project preset applied: ${applied.join(", ")}`);
    this.notifyPresetResult(roomId, t("router.preset.applied", { items: applied.join(", ") }));
  }

  /** Single write path for the projects map: copy, mutate, persist. */
  private updateProjects(mutate: (projects: Record<string, ProjectEntry>) => void): void {
    const projects = { ...(this.store.get().projects ?? {}) };
    mutate(projects);
    this.store.update({ projects });
  }

  /** Register a new project room at runtime (used by /pmctl new and the
   *  ticket-04 claim flow; mode="guest" marks a claimed collaboration room). */
  registerProject(roomId: string, workdir: string, name?: string, mode?: "owner" | "guest"): void {
    this.updateProjects((projects) => {
      // 绑定事件当下解析会话目录并持久化(spec #299 票01):此时映射尚无
      // 本房,"已被占用"即指其他在住房间 —— 新搬入者派生,在住者不动。
      projects[roomId] = {
        name: name ?? roomId,
        workdir,
        sessionDir: resolveProjectSessionDir(roomId, workdir, projects),
        ...(mode ? { mode } : {}),
      };
    });
  }

  /** 本房间的会话目录:持久化决策优先,缺省(旧/手工条目)回退键序启发式。
   *  spawn 与 /pmctl show、mv 共用此单点(spec #299 票01)。未知房间回落
   *  项目根(任务2 审计整改:不再返回随进程 cwd 漂移的相对路径)。 */
  sessionDirFor(roomId: string): string {
    const entry = this.projectMap()[roomId];
    if (!entry) return path.join(effectiveWorkdir(this.store.get()), PROJECT_SESSION_DIR);
    return entry.sessionDir ?? projectSessionDirFor(roomId, entry, this.projectMap());
  }

  /** 房间级工具流设置的读侧意图方法(#356):router 停止 projectMap() 直读
   *  —— 消费面收窄到意图方法,返回形状不再外泄。 */
  showToolCallsForRoom(roomId: string): "auto" | "on" | "off" {
    return this.projectMap()[roomId]?.showToolCalls ?? "auto";
  }

  /** 房间是否为 guest 绑定(直读条目,**不带 multiProject 门**):协作房
   *  工具流判定用 —— 与原 roomToolCallsMode 的 projectMap 直读逐字节同
   *  语义(#356 评审:modeForRoom 的单项目门会让「单项目 + 残留 guest 条目」
   *  的工具流判定漂移,不可用)。 */
  isGuestRoom(roomId: string): boolean {
    return this.projectMap()[roomId]?.mode === "guest";
  }

  /** 房间绑定模式(spec #299 票05):guest = 认领绑定的协作房(仅 @触发);
   *  undefined/owner = 自建房,行为与 1.6.x 一致。单项目模式恒 undefined。 */
  modeForRoom(roomId: string): "owner" | "guest" | undefined {
    if (!this.multiProject) return undefined;
    return this.projectMap()[roomId]?.mode;
  }

  /** 房间级工具流三态(spec #299 票06):auto 落盘为删键(回落缺省语义)。 */
  setRoomShowToolCalls(roomId: string, value: "auto" | "on" | "off"): void {
    const entry = this.projectMap()[roomId];
    if (!entry) return;
    this.updateProjects((projects) => {
      const next = { ...projects[roomId]! };
      if (value === "auto") {
        delete next.showToolCalls;
      } else {
        next.showToolCalls = value;
      }
      projects[roomId] = next;
    });
  }

  /** Suspend a project room's process (issue #388, `/pmctl suspend`): stop it
   *  if it is idle and drop it from projectRpcs — the binding and the bot in
   *  the room stay. The next message spawns a fresh PiRpc that re-binds
   *  listeners and presets; a stopped PiRpc must never be reused in the map
   *  (its listeners are already cleared, so the room's event binding would be
   *  silently lost).
   *
   *  THE single stop path (review, PR #392; issue #388 PR2): busy check and
   *  stop share the per-room lifecycle gate, stored in `suspending` BEFORE the
   *  first await, so a message arriving during the check→stop window waits on
   *  the gate in getRpcForRoom and no turn can start inside it. Busy → the gate
   *  is released WITHOUT stopping and the room stays exactly as it was; an
   *  unreadable state counts as busy (the safe refusal).
   *
   *  The gate promise RESOLVES TO the owner's outcome (blocking item 1):
   *  overlapping callers ride the in-flight decision. PR2 adds a "failed"
   *  outcome (stop not confirmed: the old instance is quarantined in
   *  stopFailed, never reused, no suspended marker) and makes a manual rider
   *  re-decide when the owner was a non-suspend lifecycle op ("skipped") or
   *  failed. Every cleanup deletes only the entry it owns.
   *
   *  Idempotent on unstarted rooms: no process → "suspended" without
   *  spawning anything (the operator asked; /pmctl list should say so).
   *
   *  rm/stopAll win over an in-flight suspension (blocking item 2): the
   *  marker is only set while the binding still exists, the generation and
   *  epoch are unchanged, and the bridge is not wiping. */
  async suspendProjectIfIdle(roomId: string): Promise<ManualSuspendOutcome> {
    // Generation captured at ENTRY (PR1 blocking item 2): a stopAll() that
    // lands while this call unwinds bumps the generation synchronously, so
    // the late marker-add is voided even if this call waited behind a gate.
    const entryGeneration = this.suspendGeneration;
    while (true) {
      const inFlight = this.suspending.get(roomId);
      if (inFlight) {
        let outcome: AutoSuspendOutcome;
        try {
          outcome = await inFlight;
        } catch {
          outcome = "failed";
        }
        if (outcome === "suspended" || outcome === "busy") return outcome;
        // Owner was a lifecycle op ("skipped": guard/mv/restart/rm) or failed:
        // wait for it to finish, then decide with manual semantics.
        await this.waitRoomQuiescent(roomId);
        continue;
      }
      if (this.lifecyclePendingCount(roomId) > 0) {
        await this.waitRoomQuiescent(roomId);
        continue;
      }
      let resolveGate!: (value: AutoSuspendOutcome) => void;
      const gate = new Promise<AutoSuspendOutcome>((resolve) => {
        resolveGate = resolve;
      });
      this.suspending.set(roomId, gate);
      let outcome: ManualSuspendOutcome = "failed";
      try {
        outcome = await this.decideAndSuspendManual(roomId, entryGeneration);
      } catch (err) {
        logger.withLabel(this.labelForRoom(roomId)).warn(`⚠️ manual suspend failed: ${errorMessage(err)}`);
        outcome = "failed";
      } finally {
        if (this.suspending.get(roomId) === gate) this.suspending.delete(roomId);
        resolveGate(outcome);
      }
      return outcome;
    }
  }

  /** The gated manual decision itself — only ever called through the gate. */
  private async decideAndSuspendManual(roomId: string, entryGeneration: number): Promise<ManualSuspendOutcome> {
    // A quarantined instance from a failed stop is never stopped again and
    // never marked suspended — report the failure honestly (issue #388 PR2).
    if (this.stopFailed.has(roomId)) return "failed";
    const epoch = this.epochOf(roomId);
    const busy = await this.isRoomBusy(roomId);
    if (busy) return "busy";
    const rpc = this.projectRpcs.get(roomId);
    if (rpc) {
      logger
        .withLabel(rpc.label)
        .info(`🛑 project pi process suspended (/pmctl suspend; next message starts a fresh instance)`);
      const stop = await this.stopRpcChecked(rpc);
      if (stop.status === "failed") {
        this.quarantineStoppedInstance(roomId, rpc, stop.settled);
        return "failed";
      }
      // Ownership guard (blocking item 1): delete only the instance this stop
      // captured — never a respawn a lost race let slip in.
      if (this.projectRpcs.get(roomId) === rpc) this.projectRpcs.delete(roomId);
    }
    // Only mark while the binding still exists, no stopAll wiped the state
    // since entry, and no guard/mv/restart/rm changed the lifecycle epoch.
    if (
      this.projectMap()[roomId] &&
      entryGeneration === this.suspendGeneration &&
      !this.wiping &&
      epoch === this.epochOf(roomId)
    ) {
      this.suspended.add(roomId);
    }
    return "suspended";
  }

  /** Automatic idle suspend (issue #388 PR2): the scheduler's only entry.
   *  Same gate/stop path as the manual one, with token checks, a double busy
   *  probe around the notification, and a "skipped" outcome for every
   *  overlapping lifecycle change (guard/mv/restart/rm/stopAll) or missing
   *  instance. Never spawns, never marks a room that was not running. */
  async autoSuspendIfIdle(
    roomId: string,
    opts?: { beforeStop?: () => Promise<void> | void; shouldContinue?: () => boolean }
  ): Promise<AutoSuspendOutcome> {
    if (opts?.shouldContinue && !opts.shouldContinue()) return "skipped";
    if (this.wiping) return "skipped";
    if (this.lifecyclePendingCount(roomId) > 0) return "skipped";
    const inFlight = this.suspending.get(roomId);
    if (inFlight) {
      // Ride the owner's decision; never notify a second time.
      try {
        return await inFlight;
      } catch {
        return "failed";
      }
    }
    let resolveGate!: (value: AutoSuspendOutcome) => void;
    const gate = new Promise<AutoSuspendOutcome>((resolve) => {
      resolveGate = resolve;
    });
    this.suspending.set(roomId, gate);
    let outcome: AutoSuspendOutcome = "failed";
    try {
      outcome = await this.runAutoSuspendOwner(roomId, opts);
    } catch (err) {
      logger.withLabel(this.labelForRoom(roomId)).warn(`[idle-suspend] auto suspend failed: ${errorMessage(err)}`);
      outcome = "failed";
    } finally {
      if (this.suspending.get(roomId) === gate) this.suspending.delete(roomId);
      resolveGate(outcome);
    }
    return outcome;
  }

  private async runAutoSuspendOwner(
    roomId: string,
    opts?: { beforeStop?: () => Promise<void> | void; shouldContinue?: () => boolean }
  ): Promise<AutoSuspendOutcome> {
    const shouldContinue = (): boolean => opts?.shouldContinue?.() !== false;
    const generation = this.suspendGeneration;
    const epoch = this.epochOf(roomId);
    const rpc = this.projectRpcs.get(roomId);
    if (!this.projectMap()[roomId] || !this.usesDedicatedProcess(roomId) || !rpc) return "skipped";
    // Busy check inside the gate: Pi state (unreadable/5s timeout = busy),
    // bridge-side work, inbound pipeline lease, fresh turn-start lease.
    const busy = await this.isRoomAutoBusy(roomId);
    if (busy === undefined) return "skipped";
    if (busy) return "busy";
    if (!shouldContinue()) return "skipped";
    if (!this.lifecycleValidForAuto(roomId, epoch, generation, rpc, true)) return "skipped";
    if (opts?.beforeStop) {
      if (!shouldContinue()) return "skipped";
      await this.runNoticeBestEffort(roomId, opts.beforeStop);
      if (!shouldContinue()) return "skipped";
    }
    // The notice window may have let a prompt / long command in: re-run the
    // FULL lifecycle check and busy probe before stopping.
    if (!shouldContinue()) return "skipped";
    if (!this.lifecycleValidForAuto(roomId, epoch, generation, rpc, true)) return "skipped";
    const busyAfter = await this.isRoomAutoBusy(roomId);
    if (busyAfter === undefined) return "skipped";
    if (busyAfter) return "busy";
    if (!shouldContinue()) return "skipped";
    if (!this.lifecycleValidForAuto(roomId, epoch, generation, rpc, true)) return "skipped";
    logger
      .withLabel(rpc.label)
      .info(`🛑 project pi process suspended (idle timeout; next message starts a fresh instance)`);
    const stop = await this.stopRpcChecked(rpc);
    if (stop.status === "failed") {
      this.quarantineStoppedInstance(roomId, rpc, stop.settled);
      return "failed";
    }
    // Ownership guard: drop only our own stopped instance (safe even if the
    // epoch changed meanwhile — overlapping ops recheck inside the gate).
    if (this.projectRpcs.get(roomId) === rpc) this.projectRpcs.delete(roomId);
    if (!shouldContinue()) return "skipped";
    if (!this.lifecycleValidForAuto(roomId, epoch, generation, rpc, false)) return "skipped";
    this.suspended.add(roomId);
    return "suspended";
  }

  /** Clear a room's suspension marker (issue #388, `/pmctl resume`). Does
   *  not spawn anything: a resumed room without a process is simply back on
   *  the lazy "next message starts it" path, exactly like a project that was
   *  never suspended.
   *
   *  Async (review round 3, blocking item 1): resume JOINS the gate (and waits
   *  pending ops, bounded) before deleting the marker — a synchronous delete
   *  could land before an in-flight suspension has decided, and the late
   *  decision would then re-add it. */
  async resumeProject(roomId: string): Promise<void> {
    // Fast path stays synchronous (PR1 callers rely on resume taking effect
    // immediately when nothing is in flight); only join a gate when one is
    // actually pending.
    if (!this.suspending.has(roomId) && !this.lifecyclePending.has(roomId)) {
      this.suspended.delete(roomId);
      return;
    }
    // Bounded (review F3): never wait past the lifecycle budget; deleting the
    // marker itself is safe even if a wedged op still holds the gate.
    const gate = await this.waitAndAcquireGateBounded(roomId);
    try {
      this.suspended.delete(roomId);
    } finally {
      gate?.release();
    }
  }

  /** Whether the room's pi process currently has a turn in flight or queued
   *  messages (issue #388 detail 2): manual suspend refuses with a clear reply
   *  instead of killing a running answer and its queued messages. Returns
   *  undefined when the state cannot be read (process not running) — the
   *  caller decides what that means for its gate. */
  async isRoomBusy(roomId: string): Promise<boolean | undefined> {
    const rpc = this.projectRpcs.get(roomId);
    if (!rpc) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Bounded probe (review follow-up, PR #392): a wedged child must not
      // hold the suspension gate (and a waiting /pmctl rm) open forever.
      const state = await Promise.race([
        rpc.requireClient().getState(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("getState timed out")), BUSY_STATE_TIMEOUT_MS);
        }),
      ]);
      if (state.isStreaming) return true;
      if (typeof state.pendingMessageCount === "number" && state.pendingMessageCount > 0) return true;
      return false;
    } catch {
      // State unreadable or the probe timed out — treat as busy so the
      // refusal path is the safe one.
      return true;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /** Whether this room is mid-suspension right now (issue #388): the queue
   *  snapshot sink and tests can observe the race window. */
  isSuspending(roomId: string): boolean {
    return this.suspending.has(roomId);
  }
  /** Update a project's workdir (used by /pmctl mv). */
  /** Turn the path guard on or off for a bound room (docs/specs/path-guard.md).
   *
   *  The guard is decided at spawn — an extension plus an environment variable on
   *  the child process — so switching it always costs the running instance: it is
   *  stopped here and takes the new shape on the next message, exactly like
   *  /pmctl mv changing the workdir. */
  async setProjectGuard(roomId: string, guard: boolean): Promise<void> {
    const entry = this.projectMap()[roomId];
    if (!entry) return;
    // issue #388 PR2: epoch + pending ticket synchronously at entry, binding
    // updated synchronously (PR1 order), then the stop runs inside the gate.
    this.bumpEpoch(roomId);
    const ticket = this.acquirePendingTicket(roomId);
    const old = this.projectRpcs.get(roomId);
    this.updateProjects((projects) => {
      const next = { ...projects[roomId] };
      if (guard) next.guard = true;
      else delete next.guard;
      projects[roomId] = next;
    });
    let gate: { release: () => void } | undefined;
    try {
      gate = await this.acquireLifecycleGate(roomId, "skipped", ticket.prior);
      // Only stop the instance captured at entry and still owned by the map:
      // an auto/manual suspend that held the gate may have already stopped and
      // removed it (never call stop twice).
      if (old && this.projectRpcs.get(roomId) === old) {
        logger
          .withLabel(old.label)
          .info(
            `🛑 project pi process stopped (/pmctl guard ${guard ? "on" : "off"}; next message starts ${
              guard ? "guarded in" : "unguarded in"
            } ${entry.workdir})`
          );
        const stop = await this.stopRpcChecked(old);
        if (stop.status === "failed") {
          this.quarantineStoppedInstance(roomId, old, stop.settled);
        } else if (this.projectRpcs.get(roomId) === old) {
          this.projectRpcs.delete(roomId);
        }
      }
    } finally {
      gate?.release();
      ticket.release();
    }
  }

  async updateProjectWorkdir(roomId: string, workdir: string): Promise<void> {
    const entry = this.projectMap()[roomId];
    if (!entry) return;
    this.bumpEpoch(roomId);
    const ticket = this.acquirePendingTicket(roomId);
    const old = this.projectRpcs.get(roomId);
    this.updateProjects((projects) => {
      // 换目录 = 重新绑定(spec #299 票01):搬入已被占用的 workdir 时,
      // 搬入者(本房)派生,在住者保持原路径、历史不受扰。
      projects[roomId] = {
        ...entry,
        workdir,
        sessionDir: resolveProjectSessionDir(roomId, workdir, projects),
      };
    });
    let gate: { release: () => void } | undefined;
    try {
      gate = await this.acquireLifecycleGate(roomId, "skipped", ticket.prior);
      // Stop and drop the running process so the next message starts fresh in
      // the new dir (prevents an orphaned pi process from a stale cwd). The
      // stop is logged under the project's CURRENT label (the new one is only
      // taken up by the next spawn).
      if (old && this.projectRpcs.get(roomId) === old) {
        logger
          .withLabel(old.label)
          .info(`🛑 project pi process stopped (/pmctl mv changed workdir; next message starts in the new directory)`);
        const stop = await this.stopRpcChecked(old);
        if (stop.status === "failed") {
          this.quarantineStoppedInstance(roomId, old, stop.settled);
        } else if (this.projectRpcs.get(roomId) === old) {
          this.projectRpcs.delete(roomId);
        }
      }
    } finally {
      gate?.release();
      ticket.release();
    }
  }

  /** Rename a project (used by /pmctl rename). */
  renameProject(roomId: string, name: string): void {
    const entry = this.projectMap()[roomId];
    if (!entry) return;
    this.updateProjects((projects) => {
      projects[roomId] = { ...entry, name };
    });
    // Re-label the running process so its log lines carry the new name from
    // here on (spec #34: 改名只影响之后的新日志) — via the SAME resolution
    // rule every other consumer uses, never the raw string.
    const rpc = this.projectRpcs.get(roomId);
    if (rpc) rpc.label = projectLabelOf({ name, workdir: entry.workdir });
  }

  /** Remove a project (used by /pmctl rm): stop its process, drop the mapping.
   *  rm wins over an in-flight suspension (review blocking item 2, PR #392):
   *  the binding and marker deletes happen SYNCHRONOUSLY at entry — before
   *  awaiting the gate — so they are visible to every message whose post-gate
   *  continuation re-reads the binding, no matter which waiter resumes first.
   *  The suspension finishing later then finds no binding to mark (its
   *  marker-add is a no-op) and an entry it no longer owns (ownership guard).
   *  issue #388 PR2: the wait for an in-flight auto notice/stop is bounded
   *  (busy 5s + notice 10s + stop 30s) and the stop segment runs inside the
   *  lifecycle gate; stop failures are quarantined. */
  async removeProject(roomId: string): Promise<void> {
    this.bumpEpoch(roomId);
    this.updateProjects((projects) => {
      delete projects[roomId];
    });
    this.suspended.delete(roomId);
    this.clearTurnStarting(roomId);
    this.onProjectRemoved?.(roomId);
    // Bounded wait for in-flight notice/stop/pending (review F3: no unbounded
    // fallback gate wait afterwards — a wedged lifecycle op falls back to a
    // detached background stop instead of hanging /pmctl rm forever).
    let gate: { release: () => void } | undefined;
    try {
      gate = await this.waitAndAcquireGateBounded(roomId);
      const rpc = this.projectRpcs.get(roomId);
      if (rpc) {
        if (gate) {
          logger.withLabel(rpc.label).info(`🛑 project pi process stopped (/pmctl rm)`);
          const stop = await this.stopRpcChecked(rpc);
          if (stop.status === "failed") {
            this.quarantineStoppedInstance(roomId, rpc, stop.settled);
          } else if (this.projectRpcs.get(roomId) === rpc) {
            // Ownership guard (review, #388): an overlapping suspension may have
            // already deleted this entry (or let a respawn replace it) — deleting
            // unconditionally could drop an instance this stop does not own.
            this.projectRpcs.delete(roomId);
          }
        } else {
          logger
            .withLabel(rpc.label)
            .warn(`⚠️ /pmctl rm timed out waiting for an in-flight lifecycle op; detaching and stopping the instance`);
          this.detachAndStopInBackground(roomId, rpc);
        }
      }
    } finally {
      gate?.release();
      // Keep the room's epoch map bounded (issue #388 PR2).
      this.lifecycleEpoch.delete(roomId);
    }
  }

  async stopAll(): Promise<void> {
    // stopAll wins over in-flight suspensions and auto-suspend: bump the
    // generation and set wiping synchronously before any await; auto entry
    // returns "skipped" while wiping, and in-flight decisions fail their
    // generation/epoch rechecks and never write markers.
    this.suspendGeneration++;
    this.wiping = true;
    try {
      const rooms = new Set<string>([
        ...this.projectRpcs.keys(),
        ...this.suspending.keys(),
        ...this.lifecyclePending.keys(),
        ...this.lifecycleEpoch.keys(),
      ]);
      for (const roomId of rooms) this.bumpEpoch(roomId);
      for (const roomId of rooms) {
        // Wait out an in-flight gate/pending first (bounded); its epoch/
        // generation recheck already failed, so it exits without a marker.
        const gate = await this.waitAndAcquireGateBounded(roomId);
        try {
          const rpc = this.projectRpcs.get(roomId);
          if (rpc) {
            if (gate) {
              logger.withLabel(rpc.label).info(`🛑 project pi process stopped (stopAll)`);
              const stop = await this.stopRpcChecked(rpc);
              if (stop.status === "failed") {
                // Quarantined: stopAll failures are NOT part of the
                // never-double-spawn guarantee (documented by tests).
                this.quarantineStoppedInstance(roomId, rpc, stop.settled);
              } else if (this.projectRpcs.get(roomId) === rpc) {
                this.projectRpcs.delete(roomId);
              }
            } else {
              logger
                .withLabel(rpc.label)
                .warn(`⚠️ stopAll timed out waiting for an in-flight lifecycle op; detaching and stopping the instance`);
              this.detachAndStopInBackground(roomId, rpc);
            }
          }
        } finally {
          gate?.release();
        }
      }
      // Any instance that appeared while we were awaiting earlier rooms is
      // stopped under its own lifecycle gate too (review F4: never race a
      // restart/manual suspend on a free gate and never leave an untracked
      // process after the final clear).
      while (true) {
        const next = [...this.projectRpcs.entries()][0];
        if (!next) break;
        const [roomId, rpc] = next;
        this.bumpEpoch(roomId);
        const gate = await this.waitAndAcquireGateBounded(roomId);
        try {
          if (this.projectRpcs.get(roomId) !== rpc) continue; // changed — re-examine
          if (gate) {
            logger.withLabel(rpc.label).info(`🛑 project pi process stopped (stopAll)`);
            const stop = await this.stopRpcChecked(rpc);
            if (stop.status === "failed") {
              this.quarantineStoppedInstance(roomId, rpc, stop.settled);
            } else if (this.projectRpcs.get(roomId) === rpc) {
              this.projectRpcs.delete(roomId);
            }
          } else {
            logger
              .withLabel(rpc.label)
              .warn(`⚠️ stopAll timed out waiting for an in-flight lifecycle op; detaching and stopping the instance`);
            this.detachAndStopInBackground(roomId, rpc);
          }
        } finally {
          gate?.release();
        }
      }
      this.projectRpcs.clear();
      // In-flight suspensions (if any survive) must not re-add their markers
      // after the restart wiped the state.
      this.suspended.clear();
      // Close the symmetric window (review follow-up, PR #392): the first bump
      // only voids suspensions that started BEFORE stopAll. One that starts
      // DURING the stop loop above captures the already-bumped generation, so
      // its late marker-add would pass the check and survive this wipe. Bump
      // again after the clear — there is no await between the clear and this
      // line, so every continuation that checks afterwards sees the new value.
      this.suspendGeneration++;
      this.lifecycleEpoch.clear();
      this.wiping = false;
      try {
        this.onStopAll?.();
      } catch (err) {
        logger.warn(`⚠️ onStopAll hook failed: ${errorMessage(err)}`);
      }
    } finally {
      this.finishWipe();
    }
  }
}
