import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ConfigStore } from "../src/config";
import { setLocale, t } from "../src/i18n/index";
import type { PiRpc } from "../src/rpc/pi-rpc";
import {
  IDLE_SUSPEND_NOTICE_TIMEOUT_MS,
  IDLE_SUSPEND_STOP_TIMEOUT_MS,
  LIFECYCLE_WAIT_TIMEOUT_MS,
  ProjectManager,
  TURN_START_LEASE_MS,
} from "../src/rpc/project-manager";
import type { ProjectConfig } from "../src/types";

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

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function idleClient(overrides: Record<string, unknown> = {}) {
  return {
    getState: vi.fn().mockResolvedValue({ isStreaming: false, pendingMessageCount: 0 }),
    setModel: vi.fn().mockResolvedValue(undefined),
    setThinkingLevel: vi.fn().mockResolvedValue(undefined),
    getAvailableModels: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

type FakeRpc = {
  label?: string;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  onEvent: ReturnType<typeof vi.fn>;
  onRestarted: ReturnType<typeof vi.fn>;
  restartCallbacks: Array<(rpc: unknown) => void>;
  requireClient: ReturnType<typeof vi.fn>;
};

function makeFakeRpc(): FakeRpc {
  const rpc: FakeRpc = {
    label: undefined,
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    onRestarted: vi.fn(),
    restartCallbacks: [],
    requireClient: vi.fn(),
  };
  rpc.onRestarted.mockImplementation((cb: (rpc: unknown) => void) => {
    rpc.restartCallbacks.push(cb);
    return () => {};
  });
  rpc.requireClient.mockReturnValue(idleClient());
  return rpc;
}

interface PMFixtureOptions {
  projects?: Record<string, ProjectConfig>;
  multiProject?: boolean;
  extraBusy?: (roomId: string) => boolean;
  onStopAll?: () => void;
  customizeRpc?: (rpc: FakeRpc, index: number, options: Record<string, unknown>) => void;
}

function makeIdlePM(opts: PMFixtureOptions = {}) {
  const projects = opts.projects ?? { "!a:s": { name: "alpha", workdir: "/w/alpha" } };
  const multiProject = opts.multiProject !== false;
  const rpcs: FakeRpc[] = [];
  const spawnOpts: Array<Record<string, unknown>> = [];
  const removed: string[] = [];
  const lifecycle: Array<[string, string]> = [];
  const notices: Array<{ roomId: string; text: string }> = [];
  const defaultRpc = makeFakeRpc();
  const store = new ConfigStore(
    {
      projects,
      managementRooms: [],
      workdir: "/home/u/Projects",
      ...(multiProject ? { multiProject: true } : {}),
    },
    () => {}
  );
  let stopAllCalls = 0;
  const pm = new ProjectManager({
    defaultRpc: defaultRpc as unknown as PiRpc,
    baseOptions: { args: ["--continue"] },
    onRoomEvent: () => {},
    multiProject,
    store,
    rpcFactory: ((options: Record<string, unknown>) => {
      const rpc = makeFakeRpc();
      rpc.label = options.label as string | undefined;
      const index = rpcs.length;
      opts.customizeRpc?.(rpc, index, options);
      rpcs.push(rpc);
      spawnOpts.push(options);
      return rpc as unknown as PiRpc;
    }) as never,
    notifyRoom: (roomId, text) => notices.push({ roomId, text }),
    platform: "linux",
    onProjectRemoved: (roomId) => removed.push(roomId),
    extraBusy: opts.extraBusy,
    onProcessLifecycle: (roomId, event) => {
      lifecycle.push([roomId, event]);
    },
    onStopAll: () => {
      stopAllCalls++;
      opts.onStopAll?.();
    },
  });
  return { pm, rpcs, spawnOpts, defaultRpc, store, removed, lifecycle, notices, stopAllCalls: () => stopAllCalls };
}

function faceOf(rpc: FakeRpc) {
  return rpc.requireClient as ReturnType<typeof vi.fn>;
}

afterEach(() => {
  vi.useRealTimers();
  setLocale("zh");
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const ROOM = "!a:s";

describe("ProjectManager idle auto-suspend (issue #388 PR2)", () => {
  it("B1: autoSuspendIfIdle 空闲运行中专用房 → suspended; stop/删除/标记/绑定保留", async () => {
    const { pm, rpcs, removed } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    expect(pm.isRunning(ROOM)).toBe(true);
    const beforeStop = vi.fn();
    const outcome = await pm.autoSuspendIfIdle(ROOM, { beforeStop });
    expect(outcome).toBe("suspended");
    expect(beforeStop).toHaveBeenCalledTimes(1);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isRunning(ROOM)).toBe(false);
    expect(pm.isSuspended(ROOM)).toBe(true);
    expect(pm.projectMap()[ROOM]).toBeDefined();
    expect(removed).toEqual([]);
    expect(pm.isSuspending(ROOM)).toBe(false);
  });

  it("B3: 从未启动房 auto → skipped, 不 spawn/不通知/不标记; 手动 suspend 幂等标记", async () => {
    const { pm, rpcs, spawnOpts } = makeIdlePM();
    const beforeStop = vi.fn();
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("skipped");
    expect(beforeStop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(rpcs).toHaveLength(0);
    expect(spawnOpts).toHaveLength(0);

    expect(await pm.suspendProjectIfIdle(ROOM)).toBe("suspended");
    expect(pm.isSuspended(ROOM)).toBe(true);
    expect(rpcs).toHaveLength(0);
  });

  it("B4: 已手动挂起/未运行房 auto → skipped, 不重复通知/标记", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    expect(await pm.suspendProjectIfIdle(ROOM)).toBe("suspended");
    expect(pm.isSuspended(ROOM)).toBe(true);
    const beforeStop = vi.fn();
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("skipped");
    expect(beforeStop).not.toHaveBeenCalled();
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM)).toBe(true);
  });

  it("B5: 只操作专用进程; 共享默认房永不成为目标; 单项目 guarded 可作为目标", async () => {
    const shared = makeIdlePM({ multiProject: false });
    expect(await shared.pm.autoSuspendIfIdle(ROOM)).toBe("skipped");
    expect(shared.defaultRpc.stop).not.toHaveBeenCalled();
    expect(shared.rpcs).toHaveLength(0);

    const root = tempDir("pm-idle-guard-");
    const guarded = makeIdlePM({
      multiProject: false,
      projects: { [ROOM]: { name: "g", workdir: root, guard: true } },
    });
    await guarded.pm.getRpcForRoom(ROOM);
    expect(guarded.rpcs).toHaveLength(1);
    expect(await guarded.pm.autoSuspendIfIdle(ROOM)).toBe("suspended");
    expect(guarded.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(guarded.defaultRpc.stop).not.toHaveBeenCalled();
  });

  it("B6: 忙跳过 — isStreaming / pendingMessageCount / 状态不可读 / 5s 超时 / extraBusy / inbound / turnStarting", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const rpc = rpcs[0]!;
    const beforeStop = vi.fn();

    faceOf(rpc).mockReturnValue(idleClient({ getState: vi.fn().mockResolvedValue({ isStreaming: true, pendingMessageCount: 0 }) }));
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");

    faceOf(rpc).mockReturnValue(idleClient({ getState: vi.fn().mockResolvedValue({ isStreaming: false, pendingMessageCount: 2 }) }));
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");

    faceOf(rpc).mockImplementation(() => {
      throw new Error("no client");
    });
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");

    // 5s timeout
    faceOf(rpc).mockReturnValue(idleClient({ getState: vi.fn(() => new Promise(() => {})) }));
    vi.useFakeTimers();
    try {
      const timedOut = pm.autoSuspendIfIdle(ROOM, { beforeStop });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await timedOut).toBe("busy");
    } finally {
      vi.useRealTimers();
    }
    expect(beforeStop).not.toHaveBeenCalled();
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(pm.isSuspending(ROOM)).toBe(false);

    // idle state restored; extraBusy true / throw → busy
    faceOf(rpc).mockReturnValue(idleClient());
    const throwingExtra = makeIdlePM({
      extraBusy: () => {
        throw new Error("boom");
      },
    });
    await throwingExtra.pm.getRpcForRoom(ROOM);
    expect(await throwingExtra.pm.autoSuspendIfIdle(ROOM)).toBe("busy");
    expect(throwingExtra.rpcs[0]!.stop).not.toHaveBeenCalled();

    const busyExtra = makeIdlePM({ extraBusy: () => true });
    await busyExtra.pm.getRpcForRoom(ROOM);
    expect(await busyExtra.pm.autoSuspendIfIdle(ROOM)).toBe("busy");
    expect(busyExtra.rpcs[0]!.stop).not.toHaveBeenCalled();

    // inbound lease
    pm.enterRoomInbound(ROOM);
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");
    pm.leaveRoomInbound(ROOM);
    expect(beforeStop).not.toHaveBeenCalled();

    // turnStarting lease (fresh busy; after 30s expired no longer blocks)
    pm.noteTurnStarting(ROOM);
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(TURN_START_LEASE_MS + 1);
      expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("suspended");
    } finally {
      vi.useRealTimers();
    }
    expect(rpc.stop).toHaveBeenCalledTimes(1);
    expect(beforeStop).toHaveBeenCalledTimes(1);
  });

  it("B6b: 通知后重新探测变忙 → busy, 不停止不标记", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const rpc = rpcs[0]!;
    const notifyStarted = deferred<void>();
    const release = deferred<void>();
    const auto = pm.autoSuspendIfIdle(ROOM, {
      beforeStop: async () => {
        notifyStarted.resolve();
        await release.promise;
        // A prompt entered while we were notifying.
        faceOf(rpc).mockReturnValue(
          idleClient({ getState: vi.fn().mockResolvedValue({ isStreaming: true, pendingMessageCount: 0 }) })
        );
      },
    });
    await notifyStarted.promise;
    release.resolve();
    expect(await auto).toBe("busy");
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(pm.isRunning(ROOM)).toBe(true);
    expect(pm.isSuspending(ROOM)).toBe(false);
  });

  it("B6c: 通知后 inbound / turnStarting / extraBusy 变忙 → busy", async () => {
    for (const makeBusy of [
      (pm: ProjectManager) => pm.enterRoomInbound(ROOM),
      (pm: ProjectManager) => pm.noteTurnStarting(ROOM),
      (_pm: ProjectManager) => {},
    ]) {
      let extra = false;
      const { pm, rpcs } = makeIdlePM({ extraBusy: (roomId) => roomId === ROOM && extra });
      await pm.getRpcForRoom(ROOM);
      const notifyStarted = deferred<void>();
      const release = deferred<void>();
      const auto = pm.autoSuspendIfIdle(ROOM, {
        beforeStop: async () => {
          notifyStarted.resolve();
          await release.promise;
          makeBusy(pm);
          extra = true;
        },
      });
      await notifyStarted.promise;
      release.resolve();
      expect(await auto).toBe("busy");
      expect(rpcs[0]!.stop).not.toHaveBeenCalled();
      expect(pm.isSuspended(ROOM)).toBe(false);
    }
  });

  it("B7: 通知顺序与 shouldContinue 取消(通知前/中)", async () => {
    const events: string[] = [];
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const rpc = rpcs[0]!;
    faceOf(rpc).mockReturnValue(
      idleClient({
        getState: vi.fn().mockImplementation(async () => {
          events.push("getState");
          return { isStreaming: false, pendingMessageCount: 0 };
        }),
      })
    );
    rpc.stop.mockImplementation(async () => {
      events.push("stop");
    });
    const outcome = await pm.autoSuspendIfIdle(ROOM, {
      beforeStop: async () => {
        events.push("beforeStop");
      },
    });
    expect(outcome).toBe("suspended");
    expect(events[0]).toBe("getState");
    expect(events.indexOf("beforeStop")).toBeGreaterThan(events.indexOf("getState"));
    expect(events.indexOf("stop")).toBeGreaterThan(events.indexOf("beforeStop"));
    expect(events.filter((e) => e === "beforeStop")).toHaveLength(1);
    expect(events.filter((e) => e === "stop")).toHaveLength(1);
  });

  it("B7b: shouldContinue 在通知前/中变 false → 不通知/不停止/不标记", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const rpc = rpcs[0]!;
    let allow = false;
    const beforeStop1 = vi.fn();
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop: beforeStop1, shouldContinue: () => allow })).toBe("skipped");
    expect(beforeStop1).not.toHaveBeenCalled();
    expect(rpc.stop).not.toHaveBeenCalled();

    allow = true;
    const beforeStop2 = vi.fn(() => {
      allow = false; // token invalidated while notifying
    });
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop: beforeStop2, shouldContinue: () => allow })).toBe("skipped");
    expect(beforeStop2).toHaveBeenCalledTimes(1);
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(pm.isRunning(ROOM)).toBe(true);
    expect(pm.isSuspending(ROOM)).toBe(false);
  });

  it("B8: 通知 best-effort — 同步 throw / reject / 超时 10s 仍停止并 suspended", async () => {
    for (const failure of ["sync", "reject"] as const) {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const beforeStop =
        failure === "sync"
          ? () => {
              throw new Error("sync boom");
            }
          : async () => {
              throw new Error("reject boom");
            };
      const outcome = await pm.autoSuspendIfIdle(ROOM, { beforeStop });
      expect(outcome).toBe("suspended");
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(pm.isSuspended(ROOM)).toBe(true);
    }

    // never resolves → 10s timeout, still stops, timer cleaned up
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    vi.useFakeTimers();
    try {
      const auto = pm.autoSuspendIfIdle(ROOM, { beforeStop: () => new Promise<void>(() => {}) });
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_NOTICE_TIMEOUT_MS);
      expect(await auto).toBe("suspended");
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(pm.isSuspended(ROOM)).toBe(true);
  });

  it("B9: 钩子异常不影响流程(onProcessLifecycle / onStopAll / extraBusy)", async () => {
    const rpcs: FakeRpc[] = [];
    const store = new ConfigStore({ projects: { [ROOM]: { name: "a", workdir: "/w/a" } }, multiProject: true }, () => {});
    const defaultRpc = makeFakeRpc();
    const pm = new ProjectManager({
      defaultRpc: defaultRpc as unknown as PiRpc,
      baseOptions: { args: ["--continue"] },
      onRoomEvent: () => {},
      multiProject: true,
      store,
      rpcFactory: ((options: Record<string, unknown>) => {
        const r = makeFakeRpc();
        r.label = options.label as string | undefined;
        rpcs.push(r);
        return r as unknown as PiRpc;
      }) as never,
      onProcessLifecycle: () => {
        throw new Error("lifecycle hook boom");
      },
      onStopAll: () => {
        throw new Error("stopAll hook boom");
      },
    });
    await expect(pm.getRpcForRoom(ROOM)).resolves.toBeDefined();
    await expect(pm.stopAll()).resolves.toBeUndefined();
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isRunning(ROOM)).toBe(false);
  });

  it("B10: 生命周期事件与 restart 状态(started/restarting/restarted, skipped, 启动失败)", async () => {
    const { pm, rpcs, spawnOpts, lifecycle } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    expect(lifecycle).toEqual([[ROOM, "started"]]);

    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    expect(typeof hook).toBe("function");
    const events: string[] = [];
    const outcome = await hook(rpcs[0]!, async () => {
      events.push("run");
      // PiRpc.restartInternal fires restartListeners after a successful start.
      for (const cb of rpcs[0]!.restartCallbacks) cb(rpcs[0]);
      return "restarted";
    });
    expect(outcome).toBe("restarted");
    expect(events).toEqual(["run"]);
    expect(lifecycle).toEqual([
      [ROOM, "started"],
      [ROOM, "restarting"],
      [ROOM, "restarted"],
    ]);

    // Start failure must not emit started.
    const failing = makeIdlePM();
    failing.rpcs.length = 0;
    // Re-create with a failing rpc factory by overriding after spawn would be too
    // late; build a dedicated PM.
    const failRpcs: FakeRpc[] = [];
    const failLifecycle: Array<[string, string]> = [];
    const store = new ConfigStore({ projects: { [ROOM]: { name: "a", workdir: "/w/a" } }, multiProject: true }, () => {});
    const failPm = new ProjectManager({
      defaultRpc: makeFakeRpc() as unknown as PiRpc,
      baseOptions: { args: ["--continue"] },
      onRoomEvent: () => {},
      multiProject: true,
      store,
      rpcFactory: (() => {
        const r = makeFakeRpc();
        r.start.mockRejectedValue(new Error("handshake failed"));
        failRpcs.push(r);
        return r as unknown as PiRpc;
      }) as never,
      onProcessLifecycle: (roomId, event) => failLifecycle.push([roomId, event]),
    });
    await expect(failPm.getRpcForRoom(ROOM)).rejects.toThrow("handshake failed");
    expect(failLifecycle).toEqual([]);
  });

  it("B10b: runProjectRestart 跳过(实例已被挂起/移除)→ skipped, 不执行 run()", async () => {
    const { pm, rpcs, spawnOpts } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    await pm.suspendProjectIfIdle(ROOM);
    const run = vi.fn(async () => "restarted" as const);
    expect(await hook(rpcs[0]!, run)).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
    expect(pm.isRunning(ROOM)).toBe(false);
    expect(pm.isSuspended(ROOM)).toBe(true);
    expect(rpcs).toHaveLength(1);
  });

  it("B11: 重叠调用 — auto+auto / auto owner+manual / manual owner+auto / busy / skipped+manual", async () => {
    // auto owner + auto rider + manual rider: one stop, one notice
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const gate = deferred<void>();
      const beforeStop = vi.fn(async () => {
        await gate.promise;
      });
      const first = pm.autoSuspendIfIdle(ROOM, { beforeStop });
      const second = pm.autoSuspendIfIdle(ROOM, { beforeStop });
      const manual = pm.suspendProjectIfIdle(ROOM);
      await flushMicrotasks();
      gate.resolve();
      expect(await Promise.all([first, second, manual])).toEqual(["suspended", "suspended", "suspended"]);
      expect(beforeStop).toHaveBeenCalledTimes(1);
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    }

    // manual owner + auto rider: auto does not notify
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const stopGate = deferred<void>();
      rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
      const manual = pm.suspendProjectIfIdle(ROOM);
      const beforeStop = vi.fn();
      const auto = pm.autoSuspendIfIdle(ROOM, { beforeStop });
      await flushMicrotasks();
      stopGate.resolve();
      expect(await Promise.all([manual, auto])).toEqual(["suspended", "suspended"]);
      expect(beforeStop).not.toHaveBeenCalled();
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    }

    // auto owner busy → manual rider busy, nobody stops/notifies
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const stateGate = deferred<void>();
      faceOf(rpcs[0]!).mockReturnValue(
        idleClient({
          getState: vi.fn(async () => {
            await stateGate.promise;
            return { isStreaming: true, pendingMessageCount: 0 };
          }),
        })
      );
      const beforeStop = vi.fn();
      const auto = pm.autoSuspendIfIdle(ROOM, { beforeStop });
      const manual = pm.suspendProjectIfIdle(ROOM);
      await flushMicrotasks();
      stateGate.resolve();
      expect(await Promise.all([auto, manual])).toEqual(["busy", "busy"]);
      expect(beforeStop).not.toHaveBeenCalled();
      expect(rpcs[0]!.stop).not.toHaveBeenCalled();
    }

    // auto owner skipped (unstarted) → manual rider re-decides and marks
    {
      const { pm, rpcs } = makeIdlePM();
      const auto = pm.autoSuspendIfIdle(ROOM);
      const manual = pm.suspendProjectIfIdle(ROOM);
      expect(await Promise.all([auto, manual])).toEqual(["skipped", "suspended"]);
      expect(pm.isSuspended(ROOM)).toBe(true);
      expect(rpcs).toHaveLength(0);
    }

    // auto owner failed (stop rejected) → manual rider sees quarantine and returns failed
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      rpcs[0]!.stop.mockRejectedValue(new Error("no stop"));
      const auto = pm.autoSuspendIfIdle(ROOM);
      const manual = pm.suspendProjectIfIdle(ROOM);
      expect(await Promise.all([auto, manual])).toEqual(["failed", "failed"]);
      expect(pm.isSuspended(ROOM)).toBe(false);
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    }
  });

  it("B12a: guard 在自动忙探测期间进入 → 自动 skipped 不通知/停止/标记; guard 手动停旧实例一次; 消息按新 guard 启动", async () => {
    const root = tempDir("pm-idle-b12a-");
    const { pm, rpcs, spawnOpts, store } = makeIdlePM({
      projects: { [ROOM]: { name: "alpha", workdir: root } },
    });
    await pm.getRpcForRoom(ROOM);
    const stateGate = deferred<void>();
    faceOf(rpcs[0]!).mockReturnValue(
      idleClient({
        getState: vi.fn(async () => {
          await stateGate.promise;
          return { isStreaming: false, pendingMessageCount: 0 };
        }),
      })
    );
    const beforeStop = vi.fn();
    const auto = pm.autoSuspendIfIdle(ROOM, { beforeStop });
    await flushMicrotasks();
    expect(pm.isSuspending(ROOM)).toBe(true);
    const guard = pm.setProjectGuard(ROOM, true);
    const message = pm.getRpcForRoom(ROOM);
    await flushMicrotasks();
    stateGate.resolve();
    expect(await auto).toBe("skipped");
    expect(beforeStop).not.toHaveBeenCalled();
    await guard;
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    const after = await message;
    expect(rpcs).toHaveLength(2);
    expect(after).toBe(rpcs[1] as unknown as PiRpc);
    expect(spawnOpts[1]!.cwd).toBe(root);
    expect(spawnOpts[1]!.guard).toBeDefined();
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(store.get().projects![ROOM]!.guard).toBe(true);
  });

  it("B12b: guard / mv 在自动通知期间进入 → 自动 skipped, 不停止不标记; guard/mv 停旧实例一次", async () => {
    for (const kind of ["guard", "mv"] as const) {
      const root = kind === "guard" ? tempDir("pm-idle-b12b-") : "/w/old";
      const { pm, rpcs, spawnOpts } = makeIdlePM({
        projects: { [ROOM]: { name: "alpha", workdir: root } },
      });
      await pm.getRpcForRoom(ROOM);
      const notifyStarted = deferred<void>();
      const release = deferred<void>();
      const auto = pm.autoSuspendIfIdle(ROOM, {
        beforeStop: async () => {
          notifyStarted.resolve();
          await release.promise;
        },
      });
      await notifyStarted.promise;
      const op = kind === "guard" ? pm.setProjectGuard(ROOM, true) : pm.updateProjectWorkdir(ROOM, "/w/new");
      await flushMicrotasks();
      release.resolve();
      expect(await auto).toBe("skipped");
      expect(rpcs[0]!.stop).not.toHaveBeenCalled(); // auto never stopped it
      await op;
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1); // guard/mv stopped it once
      expect(pm.isSuspended(ROOM)).toBe(false);
      const after = await pm.getRpcForRoom(ROOM);
      expect(after).toBe(rpcs[1] as unknown as PiRpc);
      expect(spawnOpts[1]!.cwd).toBe(kind === "guard" ? root : "/w/new");
      if (kind === "guard") expect(spawnOpts[1]!.guard).toBeDefined();
    }
  });

  it("B12c: guard / mv 在自动 stop await 期间进入 → 自动停一次并删除,返回 skipped 不标记; 不重复 stop", async () => {
    for (const kind of ["guard", "mv"] as const) {
      const root = kind === "guard" ? tempDir("pm-idle-b12c-") : "/w/old";
      const { pm, rpcs, spawnOpts } = makeIdlePM({
        projects: { [ROOM]: { name: "alpha", workdir: root } },
      });
      await pm.getRpcForRoom(ROOM);
      const stopGate = deferred<void>();
      rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
      const auto = pm.autoSuspendIfIdle(ROOM);
      await flushMicrotasks(12);
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      const op = kind === "guard" ? pm.setProjectGuard(ROOM, true) : pm.updateProjectWorkdir(ROOM, "/w/new");
      const message = pm.getRpcForRoom(ROOM);
      await flushMicrotasks();
      stopGate.resolve();
      expect(await auto).toBe("skipped");
      await op;
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      const after = await message;
      expect(after).toBe(rpcs[1] as unknown as PiRpc);
      expect(spawnOpts[1]!.cwd).toBe(kind === "guard" ? root : "/w/new");
      expect(pm.isSuspended(ROOM)).toBe(false);
    }
  });

  it("B12d: restart 先占门 → auto skipped 不通知; restart 返回 restarted, 实例仍在 map", async () => {
    const { pm, rpcs, spawnOpts, lifecycle } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const runGate = deferred<void>();
    const restart = hook(rpcs[0]!, async () => {
      await runGate.promise;
      for (const cb of rpcs[0]!.restartCallbacks) cb(rpcs[0]);
      return "restarted";
    });
    const beforeStop = vi.fn();
    const auto = pm.autoSuspendIfIdle(ROOM, { beforeStop });
    expect(await auto).toBe("skipped");
    expect(beforeStop).not.toHaveBeenCalled();
    runGate.resolve();
    expect(await restart).toBe("restarted");
    expect(pm.isRunning(ROOM)).toBe(true);
    expect(await pm.getRpcForRoom(ROOM)).toBe(rpcs[0] as unknown as PiRpc);
    expect(rpcs).toHaveLength(1);
    expect(lifecycle.map(([, e]) => e)).toEqual(["started", "restarting", "restarted"]);
    expect(pm.isSuspended(ROOM)).toBe(false);
  });

  it("B12d2: restart 在自动通知期间进入 → 自动 skipped; 实例仍在 → restart 正常完成", async () => {
    const { pm, rpcs, spawnOpts } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const notifyStarted = deferred<void>();
    const releaseNotice = deferred<void>();
    const auto = pm.autoSuspendIfIdle(ROOM, {
      beforeStop: async () => {
        notifyStarted.resolve();
        await releaseNotice.promise;
      },
    });
    await notifyStarted.promise;
    const run = vi.fn(async () => {
      for (const cb of rpcs[0]!.restartCallbacks) cb(rpcs[0]);
      return "restarted" as const;
    });
    const restart = hook(rpcs[0]!, run);
    await flushMicrotasks();
    releaseNotice.resolve();
    expect(await auto).toBe("skipped");
    expect(await restart).toBe("restarted");
    expect(run).toHaveBeenCalledTimes(1);
    expect(rpcs[0]!.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(pm.isRunning(ROOM)).toBe(true);
  });

  it("B12d3: restart 在自动 stop await 期间进入 → 自动删除实例并 skipped; restart 返回 skipped 不复活", async () => {
    const { pm, rpcs, spawnOpts, lifecycle } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    const auto = pm.autoSuspendIfIdle(ROOM);
    await flushMicrotasks(12);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    const run = vi.fn(async () => "restarted" as const);
    const restart = hook(rpcs[0]!, run);
    await flushMicrotasks();
    stopGate.resolve();
    expect(await auto).toBe("skipped");
    expect(await restart).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
    expect(pm.isRunning(ROOM)).toBe(false);
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(rpcs).toHaveLength(1);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.filter(([, e]) => e === "restarting")).toEqual([]);
  });

  it("B12d4: 自动 stop 失败隔离后 restart 也 skipped(不双进程)", async () => {
    const { pm, rpcs, spawnOpts } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    vi.useFakeTimers();
    try {
      const auto = pm.autoSuspendIfIdle(ROOM);
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_STOP_TIMEOUT_MS);
      expect(await auto).toBe("failed");
      const run = vi.fn(async () => "restarted" as const);
      expect(await hook(rpcs[0]!, run)).toBe("skipped");
      expect(run).not.toHaveBeenCalled();
      expect(pm.isSuspended(ROOM)).toBe(false);
      stopGate.resolve();
      await flushMicrotasks();
    } finally {
      vi.useRealTimers();
    }
  });

  it("B12e: rm 在自动通知期间进入 → 有界等待, 自动 skipped 不停止不标记; rm 停遗留实例一次", async () => {
    const { pm, rpcs, store } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const notifyStarted = deferred<void>();
    vi.useFakeTimers();
    try {
      const auto = pm.autoSuspendIfIdle(ROOM, {
        beforeStop: async () => {
          notifyStarted.resolve();
          await new Promise<void>(() => {}); // hangs until notice timeout
        },
      });
      await notifyStarted.promise;
      const waitStart = Date.now();
      const rm = pm.removeProject(ROOM);
      // Binding + marker deleted synchronously at entry.
      expect(store.get().projects![ROOM]).toBeUndefined();
      expect(pm.isSuspended(ROOM)).toBe(false);
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_NOTICE_TIMEOUT_MS);
      expect(await auto).toBe("skipped");
      await rm;
      const waited = Date.now() - waitStart;
      expect(waited).toBeLessThanOrEqual(
        5_000 + IDLE_SUSPEND_NOTICE_TIMEOUT_MS + IDLE_SUSPEND_STOP_TIMEOUT_MS
      );
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1); // rm's stop only
      expect(pm.isSuspended(ROOM)).toBe(false);
      expect(pm.isRunning(ROOM)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("B12f: rm 在自动 stop await 期间进入 → 自动删除实例并 skipped; rm 不重复 stop", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    const auto = pm.autoSuspendIfIdle(ROOM);
    await flushMicrotasks(12);
    const rm = pm.removeProject(ROOM);
    await flushMicrotasks();
    stopGate.resolve();
    expect(await auto).toBe("skipped");
    await rm;
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(pm.isRunning(ROOM)).toBe(false);
  });

  it("B12g: stopAll 在自动通知/stop 期间进入 → 自动 skipped 不标记; stopAll 只停一次; onStopAll 一次", async () => {
    // during notice
    {
      const { pm, rpcs, stopAllCalls } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const notifyStarted = deferred<void>();
      const releaseNotice = deferred<void>();
      const auto = pm.autoSuspendIfIdle(ROOM, {
        beforeStop: async () => {
          notifyStarted.resolve();
          await releaseNotice.promise;
        },
      });
      await notifyStarted.promise;
      const wipe = pm.stopAll();
      releaseNotice.resolve();
      expect(await auto).toBe("skipped");
      await wipe;
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(pm.isSuspended(ROOM)).toBe(false);
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(stopAllCalls()).toBe(1);
    }
    // during stop await
    {
      const { pm, rpcs, stopAllCalls } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const stopGate = deferred<void>();
      rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
      const auto = pm.autoSuspendIfIdle(ROOM);
      await flushMicrotasks(12);
      const wipe = pm.stopAll();
      await flushMicrotasks();
      stopGate.resolve();
      expect(await auto).toBe("skipped");
      await wipe;
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(stopAllCalls()).toBe(1);
      expect(pm.isSuspended(ROOM)).toBe(false);
    }
    // auto entry while wiping → skipped immediately
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const stopGate = deferred<void>();
      rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
      const wipe = pm.stopAll();
      await flushMicrotasks();
      expect(await pm.autoSuspendIfIdle(ROOM)).toBe("skipped");
      stopGate.resolve();
      await wipe;
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    }
  });

  it("B12h: stop 失败/超时 → failed, 旧实例移出 map 进隔离, 不标记; 迟到完成清隔离并按新实例启动", async () => {
    // reject
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      rpcs[0]!.stop.mockRejectedValue(new Error("stop failed"));
      expect(await pm.autoSuspendIfIdle(ROOM)).toBe("failed");
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(pm.isSuspended(ROOM)).toBe(false);
      await expect(pm.getRpcForRoom(ROOM)).rejects.toThrow(t("idleSuspend.stopPending"));
      expect(rpcs).toHaveLength(1);
    }
    // timeout + late resolve
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const stopGate = deferred<void>();
      rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
      vi.useFakeTimers();
      try {
        const auto = pm.autoSuspendIfIdle(ROOM);
        await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_STOP_TIMEOUT_MS);
        expect(await auto).toBe("failed");
        expect(pm.isRunning(ROOM)).toBe(false);
        expect(pm.isSuspended(ROOM)).toBe(false);
        // Late stop confirmation clears the quarantine.
        stopGate.resolve();
        await flushMicrotasks();
        const fresh = await pm.getRpcForRoom(ROOM);
        expect(fresh).not.toBe(rpcs[0] as unknown as PiRpc);
        expect(rpcs).toHaveLength(2);
        expect(rpcs[1]!.onEvent).toHaveBeenCalledTimes(1);
        expect(pm.isRunning(ROOM)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }
    // timeout + never resolve → getRpcForRoom refuses spawn (bounded wait)
    {
      const { pm, rpcs } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      let rejectStop!: (err: Error) => void;
      rpcs[0]!.stop.mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          rejectStop = reject;
        })
      );
      vi.useFakeTimers();
      try {
        const auto = pm.autoSuspendIfIdle(ROOM);
        await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_STOP_TIMEOUT_MS);
        expect(await auto).toBe("failed");
        const attempt = pm.getRpcForRoom(ROOM);
        // Attach the rejection assertion before advancing so no unhandled rejection.
        const assertion = expect(attempt).rejects.toThrow(t("idleSuspend.stopPending"));
        await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_STOP_TIMEOUT_MS);
        await assertion;
        expect(rpcs).toHaveLength(1);
        // Late rejection is swallowed (no unhandled rejection) and keeps the quarantine.
        rejectStop(new Error("late failure"));
        await flushMicrotasks();
        await expect(pm.suspendProjectIfIdle(ROOM)).resolves.toBe("failed");
        expect(pm.isSuspended(ROOM)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("B12i: 手动 suspend 停止失败 → failed, 无标记, 隔离; 迟到完成后恢复懒启动", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    vi.useFakeTimers();
    try {
      const manual = pm.suspendProjectIfIdle(ROOM);
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_STOP_TIMEOUT_MS);
      expect(await manual).toBe("failed");
      expect(pm.isSuspended(ROOM)).toBe(false);
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(await pm.suspendProjectIfIdle(ROOM)).toBe("failed");
      stopGate.resolve();
      await flushMicrotasks();
      const fresh = await pm.getRpcForRoom(ROOM);
      expect(fresh).toBe(rpcs[1] as unknown as PiRpc);
      expect(rpcs).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("B12j: 入站租约/n turn 租约与挂起互斥(PM 层;router 集成见 router 测试)", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    pm.enterRoomInbound(ROOM);
    expect(await pm.autoSuspendIfIdle(ROOM)).toBe("busy");
    pm.noteTurnStarting(ROOM);
    pm.leaveRoomInbound(ROOM);
    expect(await pm.autoSuspendIfIdle(ROOM)).toBe("busy");
    pm.clearTurnStarting(ROOM);
    expect(await pm.autoSuspendIfIdle(ROOM)).toBe("suspended");
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("B12k: guard / mv 与 restart 并发 → 串行, 不覆盖门, 无并发 stop/restart, ticket 分别释放", async () => {
    for (const kind of ["guard", "mv"] as const) {
      const root = kind === "guard" ? tempDir("pm-idle-b12k-") : "/w/old";
      const { pm, rpcs, spawnOpts } = makeIdlePM({
        projects: { [ROOM]: { name: "alpha", workdir: root } },
      });
      await pm.getRpcForRoom(ROOM);
      const hook = spawnOpts[0]!.restartHook as (
        rpc: unknown,
        run: () => Promise<"restarted">
      ) => Promise<"restarted" | "skipped">;
      const runGate = deferred<void>();
      const runEvents: string[] = [];
      const restart = hook(rpcs[0]!, async () => {
        runEvents.push("run-start");
        await runGate.promise;
        runEvents.push("run-end");
        return "restarted";
      });
      await flushMicrotasks();
      const op = kind === "guard" ? pm.setProjectGuard(ROOM, true) : pm.updateProjectWorkdir(ROOM, "/w/new");
      const message = pm.getRpcForRoom(ROOM);
      await flushMicrotasks();
      // guard/mv must wait: no stop yet while restart's run is in flight.
      expect(rpcs[0]!.stop).not.toHaveBeenCalled();
      runGate.resolve();
      expect(await restart).toBe("restarted");
      await op;
      // guard/mv then stops the same instance once (sequential, never concurrent).
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(runEvents).toEqual(["run-start", "run-end"]);
      const after = await message;
      expect(after).toBe(rpcs[1] as unknown as PiRpc);
      expect(pm.isRunning(ROOM)).toBe(true);
      expect(spawnOpts[1]!.cwd).toBe(kind === "guard" ? root : "/w/new");
    }

    // reverse order: guard first, restart waits and skips once the instance is gone
    {
      const { pm, rpcs, spawnOpts } = makeIdlePM();
      await pm.getRpcForRoom(ROOM);
      const hook = spawnOpts[0]!.restartHook as (
        rpc: unknown,
        run: () => Promise<"restarted">
      ) => Promise<"restarted" | "skipped">;
      const guard = pm.setProjectGuard(ROOM, true);
      const run = vi.fn(async () => "restarted" as const);
      const restart = hook(rpcs[0]!, run);
      expect(await guard).toBeUndefined();
      expect(await restart).toBe("skipped");
      expect(run).not.toHaveBeenCalled();
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(pm.isRunning(ROOM)).toBe(false);
    }
  });

  it("B12k2: removeProject / stopAll 清理 epoch; stopAll 保留 stopFailed 隔离", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    rpcs[0]!.stop.mockRejectedValue(new Error("never dies"));
    expect(await pm.autoSuspendIfIdle(ROOM)).toBe("failed");
    await pm.stopAll();
    // stopFailed survives stopAll in the same process: a new start is refused.
    await expect(pm.getRpcForRoom(ROOM)).rejects.toThrow(t("idleSuspend.stopPending"));
    expect(rpcs).toHaveLength(1);
  });

  it("B12l: guard / mv 停止失败隔离; 消息等待隔离/失败时拒绝 spawn; 迟到成功后按新配置启动全新实例", async () => {
    for (const kind of ["guard", "mv"] as const) {
      const root = kind === "guard" ? tempDir("pm-idle-b12l-") : "/w/old";
      const { pm, rpcs, spawnOpts } = makeIdlePM({
        projects: { [ROOM]: { name: "alpha", workdir: root } },
      });
      await pm.getRpcForRoom(ROOM);
      const stopGate = deferred<void>();
      rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
      vi.useFakeTimers();
      try {
        const op = kind === "guard" ? pm.setProjectGuard(ROOM, true) : pm.updateProjectWorkdir(ROOM, "/w/new");
        await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_STOP_TIMEOUT_MS);
        await op;
        expect(pm.isRunning(ROOM)).toBe(false); // moved out of projectRpcs
        expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1); // never stopped twice
        expect(pm.isSuspended(ROOM)).toBe(false);
        // Late stop confirmation clears quarantine → next message starts fresh.
        stopGate.resolve();
        await flushMicrotasks();
        const fresh = await pm.getRpcForRoom(ROOM);
        expect(fresh).toBe(rpcs[1] as unknown as PiRpc);
        expect(rpcs).toHaveLength(2);
        expect(rpcs[1]!.onEvent).toHaveBeenCalledTimes(1);
        expect(spawnOpts[1]!.cwd).toBe(kind === "guard" ? root : "/w/new");
        if (kind === "guard") expect(spawnOpts[1]!.guard).toBeDefined();
        expect(pm.isRunning(ROOM)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("B13: 自动挂起后下一条消息 lazy 启动新实例(非复用), 重挂监听器, 预设重放, 清除标记, --continue 不变", async () => {
    const { pm, rpcs, spawnOpts, notices } = makeIdlePM({
      projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha", model: "p/m" } },
    });
    await pm.getRpcForRoom(ROOM);
    expect(notices).toHaveLength(1); // preset applied
    expect(rpcs[0]!.onEvent).toHaveBeenCalledTimes(1);
    expect(await pm.autoSuspendIfIdle(ROOM)).toBe("suspended");
    expect(pm.isSuspended(ROOM)).toBe(true);
    const fresh = await pm.getRpcForRoom(ROOM);
    expect(fresh).toBe(rpcs[1] as unknown as PiRpc);
    expect(rpcs).toHaveLength(2);
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(rpcs[1]!.onEvent).toHaveBeenCalledTimes(1);
    const client1 = (rpcs[1]!.requireClient as unknown as () => ReturnType<typeof idleClient>)();
    expect(client1.setModel).toHaveBeenCalledWith("p", "m");
    expect(notices.length).toBeGreaterThanOrEqual(2);
    expect(spawnOpts[1]!.args as string[]).toContain("--continue");
    expect(spawnOpts[1]!.args as string[]).toContain("--session-dir");
  });

  it("B14: 生命周期入口/出口互斥 — getRpcForRoom 在 guard pending 时不 spawn; stopAll 后 wiping 复位", async () => {
    const root = tempDir("pm-idle-b14-");
    const { pm, rpcs } = makeIdlePM({ projects: { [ROOM]: { name: "alpha", workdir: root } } });
    await pm.getRpcForRoom(ROOM);
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    const guard = pm.setProjectGuard(ROOM, true);
    const message = pm.getRpcForRoom(ROOM);
    await flushMicrotasks();
    expect(rpcs).toHaveLength(1); // not spawned while pending/gate
    stopGate.resolve();
    await guard;
    expect(await message).toBe(rpcs[1] as unknown as PiRpc);
    expect(rpcs).toHaveLength(2);
    expect(pm.isSuspended(ROOM)).toBe(false);

    // stopAll resets wiping: after a wipe, a fresh spawn can be suspended again.
    await pm.stopAll();
    const fresh = await pm.getRpcForRoom(ROOM);
    expect(fresh).toBe(rpcs[2] as unknown as PiRpc);
    expect(await pm.autoSuspendIfIdle(ROOM)).toBe("suspended");
  });
});

describe("ProjectManager 评审修复回归 F2/F3/F4/F6", () => {
  it("F2: spawn 握手进行中 rm 进入 → spawn 不把旧实例返回给管道,旧实例被停止,消息回退默认进程", async () => {
    const startGate = deferred<void>();
    const startCalled = deferred<void>();
    const { pm, rpcs, defaultRpc, store } = makeIdlePM({
      customizeRpc: (rpc, index) => {
        if (index !== 0) return;
        rpc.start.mockImplementation(() => {
          startCalled.resolve();
          return startGate.promise;
        });
      },
    });
    const msg = pm.getRpcForRoom(ROOM);
    await startCalled.promise;
    const rm = pm.removeProject(ROOM);
    await flushMicrotasks();
    expect(store.get().projects![ROOM]).toBeUndefined();
    startGate.resolve();
    await expect(msg).resolves.toBe(defaultRpc as unknown as PiRpc);
    await rm;
    expect(rpcs).toHaveLength(1);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isRunning(ROOM)).toBe(false);
    expect(pm.isSuspended(ROOM)).toBe(false);
  });

  it("F2: spawn 握手进行中 guard 进入 → 停掉旧握手实例一次,消息改用新 guard 实例,无孤儿/双进程", async () => {
    const root = tempDir("pm-idle-f2-guard-");
    const startGate = deferred<void>();
    const startCalled = deferred<void>();
    const { pm, rpcs, spawnOpts, store } = makeIdlePM({
      projects: { [ROOM]: { name: "alpha", workdir: root } },
      customizeRpc: (rpc, index) => {
        if (index !== 0) return;
        rpc.start.mockImplementation(() => {
          startCalled.resolve();
          return startGate.promise;
        });
      },
    });
    const msg = pm.getRpcForRoom(ROOM);
    await startCalled.promise;
    const guard = pm.setProjectGuard(ROOM, true);
    await flushMicrotasks();
    startGate.resolve();
    const after = await msg;
    await guard;
    expect(rpcs).toHaveLength(2);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(after).toBe(rpcs[1] as unknown as PiRpc);
    expect(spawnOpts[1]!.cwd).toBe(root);
    expect(spawnOpts[1]!.guard).toBeDefined();
    expect(store.get().projects![ROOM]!.guard).toBe(true);
    expect(pm.isRunning(ROOM)).toBe(true);
    expect(pm.isSuspended(ROOM)).toBe(false);
  });

  it("F2: spawn 握手进行中 mv 进入 → 停掉旧握手实例一次,消息按新 workdir 启动", async () => {
    const startGate = deferred<void>();
    const startCalled = deferred<void>();
    const { pm, rpcs, spawnOpts } = makeIdlePM({
      projects: { [ROOM]: { name: "alpha", workdir: "/w/old" } },
      customizeRpc: (rpc, index) => {
        if (index !== 0) return;
        rpc.start.mockImplementation(() => {
          startCalled.resolve();
          return startGate.promise;
        });
      },
    });
    const msg = pm.getRpcForRoom(ROOM);
    await startCalled.promise;
    const mv = pm.updateProjectWorkdir(ROOM, "/w/new");
    await flushMicrotasks();
    startGate.resolve();
    const after = await msg;
    await mv;
    expect(rpcs).toHaveLength(2);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(after).toBe(rpcs[1] as unknown as PiRpc);
    expect(spawnOpts[1]!.cwd).toBe("/w/new");
    expect(pm.isSuspended(ROOM)).toBe(false);
  });

  it("F2: spawn 握手进行中 stopAll 进入 → 新实例被清理并停止,wipe 后不在背后重生,消息报 stopPending", async () => {
    const startGate = deferred<void>();
    const startCalled = deferred<void>();
    const { pm, rpcs, stopAllCalls } = makeIdlePM({
      customizeRpc: (rpc, index) => {
        if (index !== 0) return;
        rpc.start.mockImplementation(() => {
          startCalled.resolve();
          return startGate.promise;
        });
      },
    });
    const msg = pm.getRpcForRoom(ROOM);
    await startCalled.promise;
    const wipe = pm.stopAll();
    await flushMicrotasks();
    startGate.resolve();
    const assertion = expect(msg).rejects.toThrow(t("idleSuspend.stopPending"));
    await assertion;
    await wipe;
    expect(rpcs).toHaveLength(1);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isRunning(ROOM)).toBe(false);
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(stopAllCalls()).toBe(1);
  });

  it("F6: 首次 start 失败后重试成功 → 只发一次 started,清理挂起标记并重放预设;已启动实例不重复 started", async () => {
    let attempts = 0;
    const { pm, rpcs, spawnOpts, lifecycle, notices } = makeIdlePM({
      projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha", model: "p/m" } },
      customizeRpc: (rpc, index) => {
        if (index !== 0) return;
        rpc.start.mockImplementation(() => {
          attempts++;
          if (attempts === 1) return Promise.reject(new Error("handshake failed"));
          return Promise.resolve();
        });
      },
    });
    await expect(pm.getRpcForRoom(ROOM)).rejects.toThrow("handshake failed");
    expect(rpcs).toHaveLength(1);
    expect(lifecycle).toEqual([]);
    expect(notices).toEqual([]);

    const retried = await pm.getRpcForRoom(ROOM);
    expect(retried).toBe(rpcs[0] as unknown as PiRpc);
    expect(rpcs).toHaveLength(1);
    expect(lifecycle).toEqual([[ROOM, "started"]]);
    expect(notices.some((n) => n.text.includes("预设") || n.text.includes("preset"))).toBe(true);

    // A later message reuses the running instance without another started.
    await expect(pm.getRpcForRoom(ROOM)).resolves.toBe(rpcs[0] as unknown as PiRpc);
    expect(lifecycle).toEqual([[ROOM, "started"]]);
    expect(spawnOpts).toHaveLength(1);
  });

  it("F3: LIFECYCLE_WAIT_TIMEOUT_MS 覆盖两次忙探测 + 通知 + stop(50s)", () => {
    expect(LIFECYCLE_WAIT_TIMEOUT_MS).toBe(50_000);
    expect(LIFECYCLE_WAIT_TIMEOUT_MS).toBe(
      5_000 * 2 + IDLE_SUSPEND_NOTICE_TIMEOUT_MS + IDLE_SUSPEND_STOP_TIMEOUT_MS
    );
  });

  it("F3: 最坏路径(两次 5s 忙探测 + 10s 通知 + 30s stop)下等待门的有界调用仍在 50s 预算内完成", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const rpc = rpcs[0]!;
    let probes = 0;
    vi.useFakeTimers();
    try {
      faceOf(rpc).mockReturnValue(
        idleClient({
          getState: vi.fn(() => {
            probes++;
            // Each busy probe takes ~4.9s then reports idle (two probes total).
            return new Promise((resolve) =>
              setTimeout(() => resolve({ isStreaming: false, pendingMessageCount: 0 }), 4_900)
            );
          }),
        })
      );
      rpc.stop.mockReturnValue(new Promise<void>(() => {})); // stop never confirms
      const auto = pm.autoSuspendIfIdle(ROOM, { beforeStop: () => new Promise<void>(() => {}) });
      const startedAt = Date.now();
      // resumeProject waits for the gate with the same bounded budget and does
      // not change the binding (unlike rm, which makes auto skip after notice).
      const resume = pm.resumeProject(ROOM);
      await vi.advanceTimersByTimeAsync(LIFECYCLE_WAIT_TIMEOUT_MS);
      expect(await auto).toBe("failed");
      await resume;
      expect(Date.now() - startedAt).toBeLessThanOrEqual(LIFECYCLE_WAIT_TIMEOUT_MS);
      expect(probes).toBe(2);
      expect(rpc.stop).toHaveBeenCalledTimes(1);
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(pm.isSuspended(ROOM)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("F3: restart run 卡死占门时 rm 仍有界返回并隔离中止旧实例,不无限等待", async () => {
    const { pm, rpcs, spawnOpts } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const runGate = deferred<"restarted">();
    const runStarted = deferred<void>();
    const restart = hook(rpcs[0]!, async () => {
      runStarted.resolve();
      return await runGate.promise;
    });
    await runStarted.promise; // restart holds the lifecycle gate
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const rm = pm.removeProject(ROOM);
      await vi.advanceTimersByTimeAsync(LIFECYCLE_WAIT_TIMEOUT_MS);
      await rm;
      expect(Date.now() - startedAt).toBeLessThanOrEqual(LIFECYCLE_WAIT_TIMEOUT_MS);
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(pm.isSuspended(ROOM)).toBe(false);
      runGate.resolve("restarted");
      await restart;
    } finally {
      vi.useRealTimers();
    }
  });

  it("F3: restart run 卡死占门时 stopAll 仍有界完成并清理", async () => {
    const { pm, rpcs, spawnOpts, stopAllCalls } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const runGate = deferred<"restarted">();
    const runStarted = deferred<void>();
    const restart = hook(rpcs[0]!, async () => {
      runStarted.resolve();
      return await runGate.promise;
    });
    await runStarted.promise;
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const wipe = pm.stopAll();
      await vi.advanceTimersByTimeAsync(LIFECYCLE_WAIT_TIMEOUT_MS);
      await wipe;
      expect(Date.now() - startedAt).toBeLessThanOrEqual(LIFECYCLE_WAIT_TIMEOUT_MS);
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(stopAllCalls()).toBe(1);
      runGate.resolve("restarted");
      await restart;
    } finally {
      vi.useRealTimers();
    }
  });

  it("F4: stopAll 进行中 restart 取门被串行化 → restart skipped 不复活,stop 只一次", async () => {
    const { pm, rpcs, spawnOpts, stopAllCalls } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    const wipe = pm.stopAll();
    await flushMicrotasks(12);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const run = vi.fn(async () => "restarted" as const);
    const restart = hook(rpcs[0]!, run);
    await flushMicrotasks();
    expect(run).not.toHaveBeenCalled();
    stopGate.resolve();
    await wipe;
    expect(await restart).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isRunning(ROOM)).toBe(false);
    expect(stopAllCalls()).toBe(1);
  });

  it("F4: stopAll 进行中手动 suspend 与 wipe 串行 → 只停一次、不写标记、不双重停止", async () => {
    const { pm, rpcs, stopAllCalls } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    const wipe = pm.stopAll();
    await flushMicrotasks(12);
    const manual = pm.suspendProjectIfIdle(ROOM);
    await flushMicrotasks();
    stopGate.resolve();
    expect(await manual).toBe("suspended");
    await wipe;
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isRunning(ROOM)).toBe(false);
    expect(pm.isSuspended(ROOM)).toBe(false);
    expect(stopAllCalls()).toBe(1);
  });

  it("F4: wipe 期间到达的 getRpcForRoom 不被放行重生(代次变化拒绝),stopAll 后无运行实例", async () => {
    const { pm, rpcs } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    const wipe = pm.stopAll();
    await flushMicrotasks(12);
    const msg = pm.getRpcForRoom(ROOM);
    await flushMicrotasks();
    stopGate.resolve();
    await expect(msg).rejects.toThrow(t("idleSuspend.stopPending"));
    await wipe;
    expect(rpcs).toHaveLength(1);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isRunning(ROOM)).toBe(false);
    // A message arriving after the wipe starts a fresh instance normally.
    const fresh = await pm.getRpcForRoom(ROOM);
    expect(fresh).toBe(rpcs[1] as unknown as PiRpc);
    expect(rpcs).toHaveLength(2);
  });
});

describe("ProjectManager 评审修复回归第二轮 F1/F2/F4/F8", () => {
  it("F1: rm 等待超时后放行的 restart 被判定 skipped,不复活孤儿,不产生新实例", async () => {
    const { pm, rpcs, spawnOpts, store } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const runGate = deferred<"restarted">();
    const runStarted = deferred<void>();
    const restart = hook(rpcs[0]!, async () => {
      runStarted.resolve();
      return await runGate.promise;
    });
    await runStarted.promise;
    vi.useFakeTimers();
    try {
      const rm = pm.removeProject(ROOM);
      await vi.advanceTimersByTimeAsync(LIFECYCLE_WAIT_TIMEOUT_MS);
      await rm;
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(pm.isRunning(ROOM)).toBe(false);
      runGate.resolve("restarted");
      await expect(restart).resolves.toBe("skipped");
      expect(rpcs).toHaveLength(1);
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(pm.isSuspended(ROOM)).toBe(false);
      expect(store.get().projects![ROOM]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("F1: stopAll 等待超时后放行的 restart 被判定 skipped,不复活孤儿", async () => {
    const { pm, rpcs, spawnOpts, stopAllCalls } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    const runGate = deferred<"restarted">();
    const runStarted = deferred<void>();
    const restart = hook(rpcs[0]!, async () => {
      runStarted.resolve();
      return await runGate.promise;
    });
    await runStarted.promise;
    vi.useFakeTimers();
    try {
      const wipe = pm.stopAll();
      await vi.advanceTimersByTimeAsync(LIFECYCLE_WAIT_TIMEOUT_MS);
      await wipe;
      expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(pm.isRunning(ROOM)).toBe(false);
      runGate.resolve("restarted");
      await expect(restart).resolves.toBe("skipped");
      expect(rpcs).toHaveLength(1);
      expect(pm.isRunning(ROOM)).toBe(false);
      expect(stopAllCalls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("F2: stopAll 同步完成 wipe 时正在解析的首条消息不再背后 spawn", async () => {
    const { pm, rpcs } = makeIdlePM();
    const msg = pm.getRpcForRoom(ROOM);
    const wipe = pm.stopAll();
    await wipe;
    await expect(msg).rejects.toThrow(t("idleSuspend.stopPending"));
    await flushMicrotasks();
    expect(rpcs).toHaveLength(0);
    expect(pm.isRunning(ROOM)).toBe(false);
  });

  it("F4: stopAll wipe 挂起期间共享默认房(DM)仍正常返回 defaultRpc,不报项目停止未决", async () => {
    const { pm, rpcs, defaultRpc } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const stopGate = deferred<void>();
    rpcs[0]!.stop.mockImplementation(() => stopGate.promise);
    const wipe = pm.stopAll();
    await flushMicrotasks(12);
    // The default room resolves immediately while the wipe is still pending.
    await expect(pm.getRpcForRoom("!dm:server")).resolves.toBe(defaultRpc as unknown as PiRpc);
    stopGate.resolve();
    await wipe;
  });

  it("F8: rm 后的迟到 restart 直接 skipped 且不留下 lifecycleEpoch 条目", async () => {
    const { pm, rpcs, spawnOpts } = makeIdlePM();
    await pm.getRpcForRoom(ROOM);
    const hook = spawnOpts[0]!.restartHook as (
      rpc: unknown,
      run: () => Promise<"restarted">
    ) => Promise<"restarted" | "skipped">;
    await pm.removeProject(ROOM);
    const epochs = (pm as unknown as { lifecycleEpoch: Map<string, number> }).lifecycleEpoch;
    expect(epochs.size).toBe(0);
    const run = vi.fn(async () => "restarted" as const);
    await expect(hook(rpcs[0]!, run)).resolves.toBe("skipped");
    expect(run).not.toHaveBeenCalled();
    expect(epochs.size).toBe(0);
    expect(epochs.has(ROOM)).toBe(false);
  });
});
