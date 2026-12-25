/**
 * IdleSuspendScheduler — idle auto-suspend timer (issue #388 PR2).
 *
 * 只负责时间与扫描：内存维护每个专用项目房的最近活动时间，按固定节拍扫描，
 * 到期后调用 ProjectManager.autoSuspendIfIdle()，并在挂起前经注入的
 * notifyRoom 向房间发一条 best-effort 通知。不碰 PiRpc/ProjectManager 内部
 * 字段、不持久化任何状态、从不 spawn 进程。
 *
 * 生命周期与代次(issue #388 PR2):
 *  - start()/stop()/clearAll() 递增 generation；每次在途尝试登记一个
 *    `{ roomId, generation, cancelled }` token；
 *  - stop()/clearAll()/forget(roomId) 取消对应 token，autoSuspendIfIdle 的
 *    shouldContinue 立即变 false：旧 tick 不再通知/停止/写回 retryAfter 或
 *    lastActivity；
 *  - stop() 后 noteActivity() no-op，迟到钩子不会重新填充已清理的 map；
 *  - 单房尝试总超时 60s 取消 token，单房卡死不会拖住整轮扫描/单飞锁；
 *  - 通知后 stop 失败进入 60s 冷却，notified 记录保证本空闲周期不重发；
 *  - 定时器只有一个 setInterval 且 unref()，不阻碍进程退出。
 */
import type { IdleSuspendConfig } from "../config.js";
import { errorMessage } from "../errors.js";
import { t } from "../i18n/index.js";
import { logger } from "../logger.js";
import { type AutoSuspendOutcome, IDLE_SUSPEND_RETRY_MS, type ProjectManager } from "./project-manager.js";

/** 扫描节拍(毫秒):到期后最多延迟一个节拍。 */
export const IDLE_SUSPEND_SWEEP_MS = 30_000;
/** 单房一次自动挂起尝试的总上限(毫秒):防 tick 被卡死。 */
export const IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS = 60_000;
/** 统一日志前缀(真机验收 grep 用)。 */
export const IDLE_SUSPEND_LOG_PREFIX = "[idle-suspend]";

export interface IdleSuspendSchedulerDeps {
  /** ProjectManager(只用公开方法)。 */
  projectManager: ProjectManager;
  /** 启动时配置快照(restart-to-apply)。 */
  config: IdleSuspendConfig;
  /** best-effort 房间通知出口(异常/超时由 ProjectManager 门内兜底)。 */
  notifyRoom: (roomId: string, text: string) => Promise<void> | void;
  /** 时钟(默认 Date.now;测试注入/fake timers)。 */
  now?: () => number;
  /** 扫描间隔(默认 IDLE_SUSPEND_SWEEP_MS;测试可调小)。 */
  intervalMs?: number;
  /** 告警输出(默认 logger.warn;消息自带 [idle-suspend] 前缀)。 */
  warn?: (message: string) => void;
  /** 普通日志输出(默认 logger.info;消息自带 [idle-suspend] 前缀)。 */
  log?: (message: string) => void;
}

interface AttemptToken {
  roomId: string;
  generation: number;
  cancelled: boolean;
}

export class IdleSuspendScheduler {
  private readonly deps: IdleSuspendSchedulerDeps;
  private readonly now: () => number;
  private lastActivity = new Map<string, number>();
  /** 上次自动挂起返回 "failed" 的房间冷却截止时刻(ms)。 */
  private retryAfter = new Map<string, number>();
  /** 本空闲周期已发过自动挂起通知的房间(stop 失败重试不再重复通知)。 */
  private notified = new Set<string>();
  private generation = 0;
  private attempts = new Set<AttemptToken>();
  private timer: NodeJS.Timeout | undefined;
  private started = false;
  private ticking = false;
  private tickingGeneration = 0;

  constructor(deps: IdleSuspendSchedulerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  /** 告警日志:统一带固定前缀。 */
  private warnLog(message: string): void {
    const line = `${IDLE_SUSPEND_LOG_PREFIX} ${message}`;
    (this.deps.warn ?? logger.warn)(line);
  }

  /** 普通日志:统一带固定前缀。 */
  private infoLog(message: string): void {
    const line = `${IDLE_SUSPEND_LOG_PREFIX} ${message}`;
    (this.deps.log ?? logger.info)(line);
  }

  /** 该房生效分钟数:只读启动快照(项目级覆盖全局)。 */
  private minutesFor(roomId: string): number {
    return this.deps.config.perRoom.has(roomId)
      ? this.deps.config.perRoom.get(roomId)!
      : this.deps.config.globalMinutes;
  }

  isStarted(): boolean {
    return this.started;
  }

  /** 启动调度器:幂等。对已在运行的专用进程初始化时间戳(不让已有进程被
   *  旧/空时间戳误杀)，清除已通知记录，建唯一 interval 并 unref。 */
  start(): void {
    if (this.started) return;
    this.generation++;
    this.notified.clear();
    try {
      for (const [roomId] of this.deps.projectManager.listProjects()) {
        if (
          this.deps.projectManager.usesDedicatedProcess(roomId) &&
          this.deps.projectManager.isRunning(roomId)
        ) {
          this.lastActivity.set(roomId, this.now());
        }
      }
    } catch (err) {
      this.warnLog(`start initialization failed: ${errorMessage(err)}`);
    }
    this.started = true;
    const intervalMs = this.deps.intervalMs ?? IDLE_SUSPEND_SWEEP_MS;
    this.timer = setInterval(() => {
      void this.tick().catch((err: unknown) => {
        this.warnLog(`sweep failed: ${errorMessage(err)}`);
      });
    }, intervalMs);
    // unref:不拖住进程退出(单测以 setInterval spy/注入缝断言 unref 被调)。
    this.timer?.unref?.();
  }

  /** 停止调度器:幂等。递增 generation、取消全部在途 token、清 interval 与
   *  全部内存状态；旧 tick 的 shouldContinue 恒 false，不再通知/停止/写回。 */
  stop(): void {
    this.generation++;
    for (const token of this.attempts) token.cancelled = true;
    this.attempts.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.started = false;
    this.ticking = false;
    this.clearState();
  }

  /** 清空全部房间内存状态但不改 started/timer(供 stopAll 与组合根重启清理):
   *  递增 generation、取消在途 token、清空 lastActivity/retryAfter/notified。 */
  clearAll(): void {
    this.generation++;
    for (const token of this.attempts) token.cancelled = true;
    this.attempts.clear();
    this.clearState();
  }

  /** 取消某房在途 attempt token(活动重置/forget 共用):让 shouldContinue
   *  立即返回 false,旧尝试在下一个检查点退出且结果不再写回。 */
  private cancelAttemptsForRoom(roomId: string): void {
    for (const token of [...this.attempts]) {
      if (token.roomId !== roomId) continue;
      token.cancelled = true;
      this.attempts.delete(token);
    }
  }

  /** 单房清理(rm/unbind、自动挂起成功后):取消该房在途 token 并删掉计时、
   *  重试与已通知状态。 */
  forget(roomId: string): void {
    this.lastActivity.delete(roomId);
    this.retryAfter.delete(roomId);
    this.notified.delete(roomId);
    this.cancelAttemptsForRoom(roomId);
  }

  private clearState(): void {
    this.lastActivity.clear();
    this.retryAfter.clear();
    this.notified.clear();
  }

  /** 记录房间活动(被接受的入站消息、run settled、进程启动/重启):重新计
   *  完整空闲窗口并清除通知/冷却记录。未 start / 已 stop 后 no-op；关闭或
   *  非专用房的房忽略，不制造非项目 map 条目。方法自保绝不抛错。 */
  noteActivity(roomId: string): void {
    if (!this.started) return;
    try {
      if (this.minutesFor(roomId) <= 0) return;
      if (!this.deps.projectManager.usesDedicatedProcess(roomId)) return;
      this.retryAfter.delete(roomId);
      this.notified.delete(roomId);
      this.lastActivity.set(roomId, this.now());
      // 评审 F3:在途自动挂起尝试(可能停在通知/探测窗口)遇到新活动必须
      // 立即失效 —— 通知前/后 PM 的 shouldContinue 复核会看到 false 并
      // 按 skipped 退出,不再停止刚刚结束回合的进程。
      this.cancelAttemptsForRoom(roomId);
    } catch {
      // 活动钩子永远不能影响消息/进程链路。
    }
  }

  /** 一次到期扫描:单飞(同代次重入直接跳过)、清理失效条目、筛选专用运行房、
   *  到期者各自隔离执行一次有界尝试(总超时 60s 取消 token)。 */
  async tick(): Promise<void> {
    if (!this.started) return;
    if (this.ticking && this.tickingGeneration === this.generation) return;
    const myGeneration = this.generation;
    this.ticking = true;
    this.tickingGeneration = myGeneration;
    try {
      let projects: Array<[string, unknown]>;
      try {
        projects = this.deps.projectManager.listProjects();
      } catch (err) {
        // Transient failure reading the binding map: warn and skip this pass
        // rather than wiping every room's activity/retry state.
        this.warnLog(`listProjects failed: ${errorMessage(err)}`);
        return;
      }
      const projectIds = new Set(projects.map(([roomId]) => roomId));
      // Clean stale bookkeeping: rooms no longer bound or no longer dedicated.
      const tracked = new Set<string>([
        ...this.lastActivity.keys(),
        ...this.retryAfter.keys(),
        ...this.notified,
      ]);
      for (const roomId of tracked) {
        let dedicated = false;
        try {
          dedicated = projectIds.has(roomId) && this.deps.projectManager.usesDedicatedProcess(roomId);
        } catch {
          dedicated = false;
        }
        if (!dedicated) {
          this.lastActivity.delete(roomId);
          this.retryAfter.delete(roomId);
          this.notified.delete(roomId);
        }
      }
      const candidates: Array<{ roomId: string; minutes: number }> = [];
      for (const [roomId] of projects) {
        if (this.generation !== myGeneration) return;
        try {
          const pm = this.deps.projectManager;
          if (!pm.usesDedicatedProcess(roomId)) continue;
          if (!pm.isRunning(roomId)) continue;
          if (pm.isSuspended(roomId)) continue;
          if (pm.isSuspending(roomId)) continue;
          const minutes = this.minutesFor(roomId);
          if (minutes <= 0) continue;
          const nowMs = this.now();
          const retryAt = this.retryAfter.get(roomId);
          if (retryAt !== undefined) {
            if (retryAt > nowMs) continue;
            this.retryAfter.delete(roomId);
          }
          if (!this.lastActivity.has(roomId)) {
            // Defensive initialization: a running room without a timestamp
            // starts its window now and is never suspended in this pass.
            this.lastActivity.set(roomId, nowMs);
            continue;
          }
          if (nowMs - this.lastActivity.get(roomId)! < minutes * 60_000) continue;
          candidates.push({ roomId, minutes });
        } catch (err) {
          this.warnLog(`room ${roomId} scan failed: ${errorMessage(err)}`);
        }
      }
      // Each room attempt is isolated (allSettled) and internally bounded.
      await Promise.allSettled(
        candidates.map(({ roomId, minutes }) => this.attemptRoom(roomId, minutes))
      );
    } finally {
      if (this.generation === myGeneration) this.ticking = false;
    }
  }

  private async announce(roomId: string, minutes: number): Promise<void> {
    const name = this.deps.projectManager.labelForRoom(roomId) ?? roomId;
    const text = t("idleSuspend.announce", { name, minutes });
    await this.deps.notifyRoom(roomId, text);
  }

  /** 单房尝试:创建 token、传给 PM、单房总超时 60s 取消 token、结果先验
   *  token 再写状态。任何异常只 warn 并继续其它房间。 */
  private async attemptRoom(roomId: string, minutes: number): Promise<void> {
    const token: AttemptToken = { roomId, generation: this.generation, cancelled: false };
    this.attempts.add(token);
    const shouldContinue = (): boolean =>
      this.started && this.generation === token.generation && !token.cancelled;
    const alreadyNotified = this.notified.has(roomId);
    const beforeStop = alreadyNotified
      ? undefined
      : () => {
          if (!shouldContinue()) return;
          // Record before announcing: a failed/rejected announce still counts
          // as "this idle cycle already notified" (no duplicate on retry).
          this.notified.add(roomId);
          return this.announce(roomId, minutes);
        };
    let result: AutoSuspendOutcome = "failed";
    try {
      const autoOpts = beforeStop ? { beforeStop, shouldContinue } : { shouldContinue };
      const autoPromise: Promise<AutoSuspendOutcome> = Promise.resolve()
        .then(() => this.deps.projectManager.autoSuspendIfIdle(roomId, autoOpts))
        .catch((err: unknown) => {
          this.warnLog(`room ${roomId} auto-suspend threw: ${errorMessage(err)}`);
          return "failed" as const;
        });
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS);
        timer.unref?.();
      });
      const raced = await Promise.race([autoPromise, timeout]);
      if (timer) clearTimeout(timer);
      if (raced === "timeout") {
        token.cancelled = true;
        this.warnLog(
          `room ${roomId} auto-suspend attempt timed out after ${IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS}ms; cancelled`
        );
        return;
      }
      result = raced;
    } catch (err) {
      this.warnLog(`room ${roomId} auto-suspend failed: ${errorMessage(err)}`);
      result = "failed";
    } finally {
      this.attempts.delete(token);
    }
    // Validate the token BEFORE writing any state: stop()/clearAll()/forget()
    // or a generation change discards this result entirely.
    if (!this.started || this.generation !== token.generation || token.cancelled) return;
    if (result === "suspended") {
      this.forget(roomId);
      this.infoLog(`room ${roomId} suspended after ${minutes} min`);
    } else if (result === "busy") {
      // Keep timestamps; the next sweep retries (a finished turn resets the
      // full window via run settled → noteActivity).
    } else if (result === "skipped") {
      if (!this.deps.projectManager.isRunning(roomId)) this.forget(roomId);
    } else if (result === "failed") {
      this.retryAfter.set(roomId, this.now() + IDLE_SUSPEND_RETRY_MS);
      this.warnLog(`room ${roomId} stop failed; retry after ${IDLE_SUSPEND_RETRY_MS}ms`);
    }
  }
}
