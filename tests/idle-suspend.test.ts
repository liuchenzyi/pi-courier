import { afterEach, describe, expect, it, vi } from "bun:test";
import { ConfigStore, idleSuspendConfig } from "../src/config";
import { setLocale, t } from "../src/i18n/index";
import {
  IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS,
  IDLE_SUSPEND_LOG_PREFIX,
  IDLE_SUSPEND_SWEEP_MS,
  IdleSuspendScheduler,
} from "../src/rpc/idle-suspend";
import { IDLE_SUSPEND_RETRY_MS } from "../src/rpc/project-manager";
import type { AutoSuspendOutcome, ProjectManager } from "../src/rpc/project-manager";
import type { MsgBridgeConfig } from "../src/types";

interface FakeRoomState {
  dedicated: boolean;
  running: boolean;
  suspended: boolean;
  suspending: boolean;
  label: string;
}

interface AutoOpts {
  beforeStop?: () => Promise<void> | void;
  shouldContinue?: () => boolean;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(times = 8): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

class FakePM {
  rooms = new Map<string, FakeRoomState>();
  stopCalls = 0;
  impl: (roomId: string, opts?: AutoOpts) => Promise<AutoSuspendOutcome>;
  autoSuspendIfIdle = vi.fn((roomId: string, opts?: AutoOpts) => this.impl(roomId, opts));
  getRpcForRoom = vi.fn();
  constructor(rooms: Record<string, Partial<FakeRoomState>> = {}) {
    for (const [roomId, partial] of Object.entries(rooms)) {
      this.rooms.set(roomId, {
        dedicated: partial.dedicated ?? true,
        running: partial.running ?? true,
        suspended: partial.suspended ?? false,
        suspending: partial.suspending ?? false,
        label: partial.label ?? roomId,
      });
    }
    this.impl = async (roomId, opts) => {
      if (opts?.beforeStop) await opts.beforeStop();
      if (opts?.shouldContinue && !opts.shouldContinue()) return "skipped";
      this.stopCalls++;
      if (opts?.shouldContinue && !opts.shouldContinue()) return "skipped";
      const room = this.rooms.get(roomId);
      if (room) room.running = false;
      return "suspended";
    };
  }
  listProjects(): Array<[string, { name: string; workdir: string }]> {
    return [...this.rooms.keys()].map((roomId) => [roomId, { name: this.rooms.get(roomId)!.label, workdir: `/w/${roomId}` }]);
  }
  usesDedicatedProcess(roomId: string): boolean {
    return this.rooms.get(roomId)?.dedicated ?? false;
  }
  isRunning(roomId: string): boolean {
    return this.rooms.get(roomId)?.running ?? false;
  }
  isSuspended(roomId: string): boolean {
    return this.rooms.get(roomId)?.suspended ?? false;
  }
  isSuspending(roomId: string): boolean {
    return this.rooms.get(roomId)?.suspending ?? false;
  }
  labelForRoom(roomId: string): string | undefined {
    return this.rooms.get(roomId)?.label;
  }
}

function snapshot(cfg: MsgBridgeConfig) {
  return idleSuspendConfig(cfg);
}

function makeScheduler(
  pm: FakePM,
  config: ReturnType<typeof idleSuspendConfig>,
  opts: {
    now?: number;
    intervalMs?: number;
    notifyRoom?: (roomId: string, text: string) => Promise<void> | void;
  } = {}
) {
  let now = opts.now ?? 0;
  const notices: Array<{ roomId: string; text: string }> = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const scheduler = new IdleSuspendScheduler({
    projectManager: pm as unknown as ProjectManager,
    config,
    notifyRoom:
      opts.notifyRoom ??
      ((roomId, text) => {
        notices.push({ roomId, text });
      }),
    now: () => now,
    intervalMs: opts.intervalMs,
    warn: (message) => warns.push(message),
    log: (message) => logs.push(message),
  });
  return {
    scheduler,
    notices,
    logs,
    warns,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (value: number) => {
      now = value;
    },
    now: () => now,
  };
}

function internals(scheduler: IdleSuspendScheduler) {
  const box = scheduler as unknown as {
    lastActivity: Map<string, number>;
    retryAfter: Map<string, number>;
    notified: Set<string>;
    generation: number;
    attempts: Set<unknown>;
    ticking: boolean;
  };
  return box;
}

const MIN = 60_000;
const ROOM = "!a:s";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocale("zh");
});

describe("IdleSuspendScheduler 生命周期 (issue #388 PR2)", () => {
  it("D1: start/isStarted/幂等/单定时器/interval 触发/stop 后 timer 清零; 启动初始化为运行专用房写时间戳", async () => {
    const pm = new FakePM({ [ROOM]: { running: true } });
    const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), {
      now: 1_000,
      intervalMs: 1_000,
    });
    vi.useFakeTimers();
    try {
      expect(scheduler.isStarted()).toBe(false);
      scheduler.start();
      expect(scheduler.isStarted()).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      scheduler.start(); // idempotent
      expect(vi.getTimerCount()).toBe(1);
      // Initialized at start: not expired until full window.
      advance(60_000 - 1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();
      advance(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      scheduler.stop();
      expect(scheduler.isStarted()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("D1b: setInterval 返回的 timer 调用了 unref(不依赖 SIGTERM 证据)", () => {
    const pm = new FakePM({ [ROOM]: { running: true } });
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, "setInterval").mockReturnValue({ unref } as unknown as NodeJS.Timeout);
    try {
      const { scheduler } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }));
      scheduler.start();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);
      scheduler.stop();
    } finally {
      spy.mockRestore();
    }
  });

  it("D2: stop 幂等、清空状态、取消在途 token; 停止后 tick/noteActivity no-op", async () => {
    const pm = new FakePM({ [ROOM]: { running: true } });
    const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    scheduler.noteActivity(ROOM); // not started: no-op
    expect(internals(scheduler).lastActivity.size).toBe(0);

    scheduler.start();
    advance(MIN);
    await scheduler.tick();
    expect(internals(scheduler).lastActivity.size).toBe(0); // suspended → forgot
    scheduler.stop();
    scheduler.stop(); // idempotent
    expect(scheduler.isStarted()).toBe(false);
    expect(internals(scheduler).lastActivity.size).toBe(0);
    expect(internals(scheduler).retryAfter.size).toBe(0);
    expect(internals(scheduler).notified.size).toBe(0);

    // tick after stop is a no-op (never calls PM)
    pm.autoSuspendIfIdle.mockClear();
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();

    // noteActivity after stop does not repopulate state
    scheduler.noteActivity(ROOM);
    expect(internals(scheduler).lastActivity.size).toBe(0);

    // after stop, starting a new generation does not reuse stale state
    pm.rooms.get(ROOM)!.running = false;
    scheduler.start();
    pm.rooms.get(ROOM)!.running = true;
    advance(10 * MIN);
    await scheduler.tick(); // no timestamp → initialize and skip this pass
    expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();
    expect(internals(scheduler).lastActivity.get(ROOM)).toBe(11 * MIN);
    scheduler.stop();
  });

  it("D3: stop 使在途尝试失效(deferred beforeStop) — 不通知/不停止/不写状态/迟到结果忽略", async () => {
    const pm = new FakePM({ [ROOM]: { running: true } });
    const notifyGate = deferred<void>();
    const notifyStarted = deferred<void>();
    const notifyCalls: string[] = [];
    let capturedOpts: AutoOpts | undefined;
    pm.impl = async (_roomId, opts) => {
      capturedOpts = opts;
      if (opts?.beforeStop) await opts.beforeStop();
      if (opts?.shouldContinue && !opts.shouldContinue()) return "skipped";
      pm.stopCalls++;
      // simulate a late "failed" result even after stop (must be ignored)
      return "failed";
    };
    const { scheduler, advance, warns } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), {
      now: 0,
      notifyRoom: async (_roomId, text) => {
        notifyCalls.push(text);
        notifyStarted.resolve();
        await notifyGate.promise;
        throw new Error("late notify failure");
      },
    });
    scheduler.start();
    advance(MIN);
    const ticking = scheduler.tick();
    await notifyStarted.promise;
    expect(notifyCalls).toHaveLength(1);
    expect(capturedOpts?.shouldContinue?.()).toBe(true);
    scheduler.stop();
    expect(capturedOpts?.shouldContinue?.()).toBe(false);
    // release notification; PM honors shouldContinue → skipped; scheduler ignores
    notifyGate.resolve();
    await ticking;
    expect(pm.stopCalls).toBe(0);
    expect(internals(scheduler).retryAfter.size).toBe(0);
    expect(internals(scheduler).lastActivity.size).toBe(0);
    expect(internals(scheduler).notified.size).toBe(0);

    // Even if the PM returns a late outcome regardless of shouldContinue, the
    // token is invalid and no state is written.
    const pm2 = new FakePM({ [ROOM]: { running: true } });
    let opts2: AutoOpts | undefined;
    const gate2 = deferred<void>();
    pm2.impl = async (_r, opts) => {
      opts2 = opts;
      await gate2.promise;
      return "failed";
    };
    const h = makeScheduler(pm2, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    h.scheduler.start();
    h.advance(MIN);
    const tick2 = h.scheduler.tick();
    await flushMicrotasks();
    h.scheduler.stop();
    gate2.resolve();
    await tick2;
    expect(opts2?.shouldContinue?.()).toBe(false);
    expect(internals(h.scheduler).retryAfter.size).toBe(0);
  });

  it("D3b: stop 在通知已发出、进入 stop await 时调用 — 旧结果不回写", async () => {
    const pm = new FakePM({ [ROOM]: { running: true } });
    const stopGate = deferred<void>();
    const stopStarted = deferred<void>();
    pm.impl = async () => {
      stopStarted.resolve();
      await stopGate.promise;
      return "suspended"; // late outcome must be ignored
    };
    const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    scheduler.start();
    advance(MIN);
    const tick = scheduler.tick();
    await stopStarted.promise;
    scheduler.stop();
    stopGate.resolve();
    await tick;
    expect(internals(scheduler).lastActivity.size).toBe(0);
    expect(internals(scheduler).notified.size).toBe(0);
  });

  it("D4: clearAll 清空并取消在途 token; forget 仅清单房并取消该房 token", async () => {
    const pm = new FakePM({
      [ROOM]: { running: true },
      "!b:s": { running: true },
    });
    const gA = deferred<void>();
    const gB = deferred<void>();
    const startedA = deferred<void>();
    const startedB = deferred<void>();
    let optsB: AutoOpts | undefined;
    pm.impl = async (roomId, opts) => {
      if (roomId === ROOM) {
        startedA.resolve();
        await gA.promise;
        return "suspended";
      }
      optsB = opts;
      startedB.resolve();
      await gB.promise;
      return "failed";
    };
    const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    scheduler.start();
    internals(scheduler).notified.add("!b:s");
    advance(MIN);
    const tick = scheduler.tick();
    await Promise.all([startedA.promise, startedB.promise]);
    // forget only room A: its token is cancelled, room B's is not.
    scheduler.forget(ROOM);
    expect(internals(scheduler).lastActivity.has(ROOM)).toBe(false);
    expect(internals(scheduler).lastActivity.has("!b:s")).toBe(true);
    // clearAll cancels everything, clears all maps, bumps generation.
    const genBefore = internals(scheduler).generation;
    scheduler.clearAll();
    expect(internals(scheduler).generation).toBe(genBefore + 1);
    expect(optsB?.shouldContinue?.()).toBe(false);
    expect(internals(scheduler).lastActivity.size).toBe(0);
    expect(internals(scheduler).notified.size).toBe(0);
    expect(internals(scheduler).retryAfter.size).toBe(0);
    // in-flight results ignored (no retryAfter from room B's late failed)
    gA.resolve();
    gB.resolve();
    await tick;
    expect(internals(scheduler).retryAfter.size).toBe(0);
    expect(scheduler.isStarted()).toBe(true); // clearAll keeps started/timer
    scheduler.stop();
  });

  it("D5: 到期精确边界(elapsed === window 触发, 提前 1ms 不触发), 一次扫描只挂起一次", async () => {
    const pm = new FakePM({ [ROOM]: { running: true } });
    const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    scheduler.start();
    advance(MIN - 1);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();
    advance(1);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
    // suspended → running false → next tick no action
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("D6: 配置 0/关闭/项目覆盖/快照后改配置不生效(restart-to-apply)", async () => {
    // global 0 = off
    {
      const pm = new FakePM({ [ROOM]: { running: true } });
      const { scheduler, advance } = makeScheduler(pm, snapshot({}), { now: 0 });
      scheduler.start();
      advance(10 * MIN);
      await scheduler.tick();
      expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();
      scheduler.stop();
    }
    // project 0 overrides global 1
    {
      const cfg: MsgBridgeConfig = {
        idleSuspendMinutes: 1,
        projects: {
          "!off:s": { name: "off", workdir: "/w/off", idleSuspendMinutes: 0 },
          "!on:s": { name: "on", workdir: "/w/on" },
        },
      };
      const pm = new FakePM({ "!off:s": { running: true }, "!on:s": { running: true } });
      const { scheduler, advance } = makeScheduler(pm, snapshot(cfg), { now: 0 });
      scheduler.start();
      advance(MIN);
      await scheduler.tick();
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      expect(pm.autoSuspendIfIdle.mock.calls[0]![0]).toBe("!on:s");
      scheduler.stop();
    }
    // global 0 + project 1
    {
      const cfg: MsgBridgeConfig = {
        idleSuspendMinutes: 0,
        projects: {
          "!on:s": { name: "on", workdir: "/w/on", idleSuspendMinutes: 1 },
          "!inherit:s": { name: "inh", workdir: "/w/inh" },
        },
      };
      const pm = new FakePM({ "!on:s": { running: true }, "!inherit:s": { running: true } });
      const { scheduler, advance } = makeScheduler(pm, snapshot(cfg), { now: 0 });
      scheduler.start();
      advance(MIN);
      await scheduler.tick();
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      expect(pm.autoSuspendIfIdle.mock.calls[0]![0]).toBe("!on:s");
      scheduler.stop();
    }
    // snapshot independence from ConfigStore updates
    {
      const store = new ConfigStore({ idleSuspendMinutes: 1, projects: {} }, () => {});
      const snap = idleSuspendConfig(store.get());
      store.update({ idleSuspendMinutes: 0 });
      const pm = new FakePM({ [ROOM]: { running: true } });
      const { scheduler, advance } = makeScheduler(pm, snap, { now: 0 });
      scheduler.start();
      advance(MIN);
      await scheduler.tick();
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      scheduler.stop();
    }
  });

  it("D7: 活动重置完整窗口并清 notified/retryAfter; 关闭/非专用房忽略; 无时间戳运行房初始化并跳过本轮", async () => {
    const pm = new FakePM({ [ROOM]: { running: true }, "!shared:s": { dedicated: false, running: true } });
    const { scheduler, advance, notices } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    scheduler.start();
    // non-dedicated ignored
    scheduler.noteActivity("!shared:s");
    expect(internals(scheduler).lastActivity.has("!shared:s")).toBe(false);
    // closed project ignored
    const closedPm = new FakePM({ [ROOM]: { running: false } });
    const closed = makeScheduler(closedPm, snapshot({ idleSuspendMinutes: 0 }), { now: 0 });
    closed.scheduler.start();
    closedPm.rooms.get(ROOM)!.running = true;
    closed.scheduler.noteActivity(ROOM);
    expect(internals(closed.scheduler).lastActivity.has(ROOM)).toBe(false);
    closed.scheduler.stop();

    // reset full window
    advance(MIN - 10);
    scheduler.noteActivity(ROOM);
    advance(MIN - 1);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();
    advance(1);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(1);
    scheduler.stop();

    // running room without timestamp: tick initializes and skips this pass
    const pm2 = new FakePM({ [ROOM]: { running: true } });
    const h2 = makeScheduler(pm2, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    h2.scheduler.start();
    h2.advance(MIN * 3);
    // remove timestamp to simulate a missed hook
    internals(h2.scheduler).lastActivity.delete(ROOM);
    await h2.scheduler.tick();
    expect(pm2.autoSuspendIfIdle).not.toHaveBeenCalled();
    expect(internals(h2.scheduler).lastActivity.get(ROOM)).toBe(MIN * 3);
    h2.advance(MIN);
    await h2.scheduler.tick();
    expect(pm2.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
    h2.scheduler.stop();
  });

  it("D8: 只挑专用运行房 — 共享默认/未启动/已挂起/挂起中/未映射都跳过, 不调用 getRpcForRoom", async () => {
    const pm = new FakePM({
      "!shared:s": { dedicated: false, running: true },
      "!lazy:s": { running: false },
      "!susp:s": { running: true, suspended: true },
      "!busy-gate:s": { running: true, suspending: true },
      "!target:s": { running: true },
    });
    const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    scheduler.start();
    advance(MIN);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
    expect(pm.autoSuspendIfIdle.mock.calls[0]![0]).toBe("!target:s");
    expect(pm.getRpcForRoom).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("D9: 忙跳过保留时间戳、无冷却, 下一轮可再试; 活动重置后不立即挂起", async () => {
    const pm = new FakePM({ [ROOM]: { running: true } });
    let busy = true;
    pm.impl = async () => (busy ? "busy" : "suspended");
    const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
    scheduler.start();
    advance(MIN);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
    expect(internals(scheduler).retryAfter.size).toBe(0);
    expect(internals(scheduler).lastActivity.get(ROOM)).toBe(0);
    // next tick retries immediately (still expired)
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(2);
    // activity reset → full window again
    busy = false;
    scheduler.noteActivity(ROOM);
    advance(MIN - 1);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(2);
    advance(1);
    await scheduler.tick();
    expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });

  it("D10: 通知文本(zh/en, label+分钟)、reject 仍停止、同次到期只通知一次、失败重试不重发", async () => {
    // zh + en text
    for (const locale of ["zh", "en"] as const) {
      setLocale(locale);
      const pm = new FakePM({ [ROOM]: { running: true, label: "alpha" } });
      const { scheduler, advance, notices } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 2 }), { now: 0 });
      scheduler.start();
      advance(2 * MIN);
      await scheduler.tick();
      expect(notices).toHaveLength(1);
      expect(notices[0]!.roomId).toBe(ROOM);
      expect(notices[0]!.text).toBe(t("idleSuspend.announce", { name: "alpha", minutes: 2 }));
      expect(notices[0]!.text).toContain("alpha");
      expect(notices[0]!.text).toContain("2");
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      scheduler.stop();
    }
    setLocale("zh");

    // notify rejects: PM still stops (best-effort emulation), one notification
    {
      const pm = new FakePM({ [ROOM]: { running: true, label: "alpha" } });
      pm.impl = async (_roomId, opts) => {
        if (opts?.beforeStop) {
          try {
            await opts.beforeStop();
          } catch {
            // best-effort
          }
        }
        pm.stopCalls++;
        pm.rooms.get(ROOM)!.running = false;
        return "suspended";
      };
      let notifyCalls = 0;
      const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), {
        now: 0,
        notifyRoom: async () => {
          notifyCalls++;
          throw new Error("send failed");
        },
      });
      scheduler.start();
      advance(MIN);
      await scheduler.tick();
      expect(notifyCalls).toBe(1);
      expect(pm.stopCalls).toBe(1);
      expect(pm.rooms.get(ROOM)!.running).toBe(false);
      scheduler.stop();
    }

    // failed retry does not re-notify; noteActivity clears notified and re-enables
    {
      const pm = new FakePM({ [ROOM]: { running: true, label: "alpha" } });
      let attempts = 0;
      const seenOpts: Array<AutoOpts | undefined> = [];
      pm.impl = async (roomId, opts) => {
        attempts++;
        seenOpts.push(opts);
        if (opts?.beforeStop) await opts.beforeStop();
        if (attempts === 1) return "failed";
        pm.rooms.get(roomId)!.running = false;
        return "suspended";
      };
      const { scheduler, advance, notices, warns } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
      scheduler.start();
      advance(MIN);
      await scheduler.tick();
      expect(attempts).toBe(1);
      expect(seenOpts[0]?.beforeStop).toBeTypeOf("function");
      expect(notices).toHaveLength(1);
      expect(internals(scheduler).retryAfter.get(ROOM)).toBe(MIN + IDLE_SUSPEND_RETRY_MS);
      expect(warns.some((w) => w.startsWith(IDLE_SUSPEND_LOG_PREFIX) && w.includes("stop failed"))).toBe(true);

      // inside cooldown → skipped
      advance(IDLE_SUSPEND_RETRY_MS - 1);
      await scheduler.tick();
      expect(attempts).toBe(1);
      // cooldown elapsed → retry without beforeStop (no duplicate notice)
      advance(1);
      await scheduler.tick();
      expect(attempts).toBe(2);
      expect(seenOpts[1]?.beforeStop).toBeUndefined();
      expect(notices).toHaveLength(1);
      // second call succeeded (suspended) → forgotten
      expect(internals(scheduler).lastActivity.has(ROOM)).toBe(false);
      scheduler.stop();
    }

    // noteActivity clears notified so the next idle cycle notifies again
    {
      const pm = new FakePM({ [ROOM]: { running: true, label: "alpha" } });
      let attempts = 0;
      pm.impl = async (roomId, opts) => {
        attempts++;
        if (attempts !== 2 && opts?.beforeStop) await opts.beforeStop();
        if (attempts === 1) return "failed";
        if (attempts === 2) return "busy";
        pm.rooms.get(roomId)!.running = false;
        return "suspended";
      };
      const h = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
      const scheduler = h.scheduler;
      scheduler.start();
      h.advance(MIN);
      await scheduler.tick(); // attempt 1 failed (notified)
      expect(h.notices).toHaveLength(1);
      h.advance(IDLE_SUSPEND_RETRY_MS);
      await scheduler.tick(); // attempt 2: beforeStop undefined → notified still set; busy
      expect(attempts).toBe(2);
      expect(h.notices).toHaveLength(1);
      scheduler.noteActivity(ROOM); // clears notified + resets window
      h.advance(MIN);
      await scheduler.tick(); // attempt 3: beforeStop passed again → notify
      expect(attempts).toBe(3);
      expect(h.notices).toHaveLength(2);
      scheduler.stop();
    }
  });

  it("D11: 单房抛错不中断其他房; 单房永不 resolve 60s 超时取消 token 且 ticking 复位; 单飞; clearAll 后新代次可运行", async () => {
    // single room throws; other room still processed
    {
      const pm = new FakePM({ "!bad:s": { running: true }, "!good:s": { running: true } });
      pm.impl = async (roomId) => {
        if (roomId === "!bad:s") throw new Error("boom");
        pm.rooms.get(roomId)!.running = false;
        return "suspended";
      };
      const { scheduler, advance, warns } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
      scheduler.start();
      advance(MIN);
      await scheduler.tick();
      expect(pm.rooms.get("!good:s")!.running).toBe(false);
      expect(pm.rooms.get("!bad:s")!.running).toBe(true);
      expect(warns.some((w) => w.startsWith(IDLE_SUSPEND_LOG_PREFIX))).toBe(true);
      scheduler.stop();
    }

    // timeout cancels token, other room still handled, ticking resets
    {
      const pm = new FakePM({ "!hang:s": { running: true }, "!ok:s": { running: true } });
      let hangOpts: AutoOpts | undefined;
      pm.impl = async (roomId, opts) => {
        if (roomId === "!hang:s") {
          hangOpts = opts;
          await new Promise<void>(() => {});
          return "suspended";
        }
        pm.rooms.get(roomId)!.running = false;
        return "suspended";
      };
      const { scheduler, advance, warns } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
      scheduler.start();
      advance(MIN);
      vi.useFakeTimers();
      try {
        const tick = scheduler.tick();
        const ticks = deferred<void>();
        setTimeout(() => ticks.resolve(), 0);
        await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS);
        await tick;
        expect(hangOpts?.shouldContinue?.()).toBe(false);
        expect(pm.rooms.get("!ok:s")!.running).toBe(false);
        expect(warns.some((w) => w.includes("timed out"))).toBe(true);
        expect(internals(scheduler).ticking).toBe(false);
        // next tick can attempt again
        await vi.advanceTimersByTimeAsync(0);
        const next = scheduler.tick();
        await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS);
        await next;
        expect(pm.autoSuspendIfIdle.mock.calls.filter((c) => c[0] === "!hang:s").length).toBeGreaterThanOrEqual(2);
      } finally {
        vi.useRealTimers();
      }
      scheduler.stop();
    }

    // single-flight: re-entrant tick in the same generation returns immediately
    {
      const pm = new FakePM({ [ROOM]: { running: true } });
      const gate = deferred<void>();
      const started = deferred<void>();
      pm.impl = async () => {
        started.resolve();
        await gate.promise;
        return "suspended";
      };
      const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
      scheduler.start();
      advance(MIN);
      const first = scheduler.tick();
      await started.promise;
      const second = scheduler.tick();
      await second; // immediate
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      gate.resolve();
      await first;
      scheduler.stop();
    }

    // clearAll during a hanging tick: old finally must not clear new generation's ticking
    {
      const pm = new FakePM({ [ROOM]: { running: true } });
      const gates: Array<ReturnType<typeof deferred<void>>> = [];
      pm.impl = async () => {
        const gate = deferred<void>();
        gates.push(gate);
        await gate.promise;
        return "suspended";
      };
      const { scheduler, advance } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), { now: 0 });
      scheduler.start();
      advance(MIN);
      const oldTick = scheduler.tick();
      await flushMicrotasks();
      expect(gates).toHaveLength(1);
      scheduler.clearAll(); // generation++ while old tick is still in flight
      // Re-seed activity so the new generation has an eligible expired room.
      scheduler.noteActivity(ROOM);
      advance(MIN);
      // new generation tick starts (not blocked by old tickingGeneration)
      const newTick = scheduler.tick();
      await flushMicrotasks();
      expect(gates).toHaveLength(2);
      gates[0]!.resolve();
      await oldTick; // finally must not clear ticking for gen 2
      expect(internals(scheduler).ticking).toBe(true);
      gates[1]!.resolve();
      await newTick;
      expect(internals(scheduler).ticking).toBe(false);
      scheduler.stop();
    }
  });

  it("D10b/D12: 日志带 [idle-suspend] 前缀; 成功后记录 suspended after N min; 定时器触发与手动 tick 不重复挂起", async () => {
    const pm = new FakePM({ [ROOM]: { running: true, label: "alpha" } });
    const { scheduler, advance, logs, notices } = makeScheduler(pm, snapshot({ idleSuspendMinutes: 1 }), {
      now: 0,
      intervalMs: 1_000,
    });
    vi.useFakeTimers();
    try {
      scheduler.start();
      advance(MIN);
      await vi.advanceTimersByTimeAsync(1_000);
      // Manual tick overlaps after timer already suspended → no repeat.
      await scheduler.tick();
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      expect(notices).toHaveLength(1);
      expect(logs.some((l) => l.startsWith(IDLE_SUSPEND_LOG_PREFIX) && l.includes("suspended after 1 min"))).toBe(true);
      expect(IDLE_SUSPEND_SWEEP_MS).toBe(30_000);
    } finally {
      vi.useRealTimers();
    }
    scheduler.stop();
  });
});

describe("IdleSuspendScheduler + real ProjectManager 集成 (issue #388 PR2)", () => {
  it("start → 到期 → notify → stop → suspended + binding kept; 下一条消息 lazy 恢复; stopAll clearAll", async () => {
    const { ProjectManager } = await import("../src/rpc/project-manager");
    const rpcs: Array<Record<string, unknown>> = [];
    const store = new ConfigStore(
      { multiProject: true, projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } },
      () => {}
    );
    let schedulerRef: IdleSuspendScheduler | undefined;
    const pm = new ProjectManager({
      defaultRpc: { stop: vi.fn(), start: vi.fn(), onEvent: vi.fn(), requireClient: vi.fn() } as never,
      baseOptions: { args: ["--continue"] },
      onRoomEvent: () => {},
      multiProject: true,
      store,
      onStopAll: () => schedulerRef?.clearAll(),
      rpcFactory: (() => {
        const rpc = {
          label: undefined,
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          onEvent: vi.fn(),
          onRestarted: vi.fn(() => () => {}),
          requireClient: vi.fn(() => ({
            getState: vi.fn().mockResolvedValue({ isStreaming: false, pendingMessageCount: 0 }),
          })),
        };
        rpcs.push(rpc);
        return rpc as never;
      }) as never,
    });
    await pm.getRpcForRoom(ROOM);
    let now = 0;
    const notices: string[] = [];
    const logs: string[] = [];
    const scheduler = new IdleSuspendScheduler({
      projectManager: pm,
      config: snapshot({ idleSuspendMinutes: 1 }),
      notifyRoom: (_roomId, text) => {
        notices.push(text);
      },
      now: () => now,
      warn: () => {},
      log: (m) => logs.push(m),
    });
    schedulerRef = scheduler;
    scheduler.start();
    now += MIN;
    await scheduler.tick();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("alpha");
    expect(notices[0]).toContain("1");
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM)).toBe(true);
    expect(pm.projectMap()[ROOM]).toBeDefined();
    expect(logs.some((l) => l.startsWith(IDLE_SUSPEND_LOG_PREFIX) && l.includes("suspended after"))).toBe(true);

    // next message spawns a fresh instance and clears the marker
    const next = await pm.getRpcForRoom(ROOM);
    expect(next).toBe(rpcs[1] as never);
    expect(rpcs).toHaveLength(2);
    expect(pm.isSuspended(ROOM)).toBe(false);

    // stopAll → onStopAll callback clears scheduler state
    internals(scheduler).notified.add(ROOM);
    await pm.stopAll();
    expect(internals(scheduler).lastActivity.size).toBe(0);
    expect(internals(scheduler).notified.size).toBe(0);
    scheduler.stop();
    expect(scheduler.isStarted()).toBe(false);
  });

  it("通知抛错不阻断挂起(best-effort 由 PM 门内吞掉); 日志前缀固定", async () => {
    const { ProjectManager } = await import("../src/rpc/project-manager");
    const rpc = {
      label: undefined,
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      onEvent: vi.fn(),
      onRestarted: vi.fn(() => () => {}),
      requireClient: vi.fn(() => ({
        getState: vi.fn().mockResolvedValue({ isStreaming: false, pendingMessageCount: 0 }),
      })),
    };
    const store = new ConfigStore(
      { multiProject: true, projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } },
      () => {}
    );
    const pm = new ProjectManager({
      defaultRpc: { stop: vi.fn() } as never,
      baseOptions: { args: ["--continue"] },
      onRoomEvent: () => {},
      multiProject: true,
      store,
      rpcFactory: (() => rpc) as never,
    });
    await pm.getRpcForRoom(ROOM);
    let now = 0;
    const scheduler = new IdleSuspendScheduler({
      projectManager: pm,
      config: snapshot({ idleSuspendMinutes: 1 }),
      notifyRoom: () => {
        throw new Error("room send failed");
      },
      now: () => now,
      warn: () => {},
      log: () => {},
    });
    scheduler.start();
    now += MIN;
    await scheduler.tick();
    expect(rpc.stop).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM)).toBe(true);
    scheduler.stop();
  });
});

describe("IdleSuspendScheduler 评审修复 F3:活动重置取消在途尝试", () => {
  it("通知窗口内 noteActivity(run settled) → 立即取消 token,不停止不标记,并重新计满空闲窗口", async () => {
    const { ProjectManager } = await import("../src/rpc/project-manager");
    const rpc = {
      label: undefined,
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      onEvent: vi.fn(),
      onRestarted: vi.fn(() => () => {}),
      requireClient: vi.fn(() => ({
        getState: vi.fn().mockResolvedValue({ isStreaming: false, pendingMessageCount: 0 }),
      })),
    };
    const store = new ConfigStore(
      { multiProject: true, projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } },
      () => {}
    );
    const pm = new ProjectManager({
      defaultRpc: { stop: vi.fn() } as never,
      baseOptions: { args: ["--continue"] },
      onRoomEvent: () => {},
      multiProject: true,
      store,
      rpcFactory: (() => rpc) as never,
    });
    await pm.getRpcForRoom(ROOM);
    let now = 0;
    let notifyCalls = 0;
    const notifyStarted = deferred<void>();
    const notifyGate = deferred<void>();
    const scheduler = new IdleSuspendScheduler({
      projectManager: pm,
      config: snapshot({ idleSuspendMinutes: 1 }),
      notifyRoom: async () => {
        notifyCalls++;
        if (notifyCalls === 1) {
          notifyStarted.resolve();
          await notifyGate.promise;
        }
      },
      now: () => now,
      warn: () => {},
      log: () => {},
    });
    scheduler.start();
    now = MIN;
    const tick = scheduler.tick();
    await notifyStarted.promise;
    expect(notifyCalls).toBe(1);
    // Simulate a finished turn (run settled) during the notice window: the
    // full idle window restarts from now and the in-flight attempt is void.
    scheduler.noteActivity(ROOM);
    notifyGate.resolve();
    await tick;
    expect(notifyCalls).toBe(1);
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(pm.isRunning(ROOM)).toBe(true);

    now = MIN + MIN - 1;
    await scheduler.tick();
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    now = MIN + MIN;
    await scheduler.tick();
    expect(notifyCalls).toBe(2); // fresh idle cycle notifies again
    expect(rpc.stop).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM)).toBe(true);
    scheduler.stop();
  });
});
