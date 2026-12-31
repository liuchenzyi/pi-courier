/**
 * Independent acceptance tests for issue #388 PR2 — idleSuspendMinutes
 * automatic project suspend.
 *
 * Written from docs/specs/388-project-suspend.md (PR2 section) and the current
 * implementation. Deliberately uses its own fixtures instead of the feature's
 * unit-test helpers, so a regression in one fixture cannot hide a product bug.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ConfigStore, IDLE_SUSPEND_MINUTES_DEFAULT, idleSuspendConfig } from "../src/config";
import { setLocale, t } from "../src/i18n/index";
import {
  IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS,
  IDLE_SUSPEND_LOG_PREFIX,
  IDLE_SUSPEND_SWEEP_MS,
  IdleSuspendScheduler,
} from "../src/rpc/idle-suspend";
import { PmctlController } from "../src/rpc/pmctl-controller";
import type { PiRpc } from "../src/rpc/pi-rpc";
import {
  IDLE_SUSPEND_NOTICE_TIMEOUT_MS,
  IDLE_SUSPEND_STOP_TIMEOUT_MS,
  ProjectManager,
  TURN_START_LEASE_MS,
  type AutoSuspendOutcome,
} from "../src/rpc/project-manager";
import type { RoomOps } from "../src/transports/interface";
import type { MsgBridgeConfig, ProjectConfig } from "../src/types";
import { makeMsg, makeRouterFixture } from "./helpers";

const ROOM = "!a:s";
const MIN = 60_000;
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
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

async function flushMicrotasks(times = 30): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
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
type FakeClient = ReturnType<typeof idleClient>;

interface FakeRpc {
  label?: string;
  client: FakeClient;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  onEvent: ReturnType<typeof vi.fn>;
  onRestarted: ReturnType<typeof vi.fn>;
  restartCallbacks: Array<(rpc: unknown) => void>;
  requireClient: ReturnType<typeof vi.fn>;
}

function makeRpc(): FakeRpc {
  const client = idleClient();
  const rpc: FakeRpc = {
    label: undefined,
    client,
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    onRestarted: vi.fn(),
    restartCallbacks: [],
    requireClient: vi.fn(() => client),
  };
  rpc.onRestarted.mockImplementation((cb: (rpc: unknown) => void) => {
    rpc.restartCallbacks.push(cb);
    return () => {};
  });
  return rpc;
}

interface PMFixtureOptions {
  projects?: Record<string, ProjectConfig>;
  multiProject?: boolean;
  idleSuspendMinutes?: number;
  extraBusy?: (roomId: string) => boolean;
  onProcessLifecycle?: (roomId: string, event: "started" | "restarting" | "restarted") => void;
  onProjectRemoved?: (roomId: string) => void;
  onStopAll?: () => void;
  customizeRpc?: (rpc: FakeRpc, index: number, options: Record<string, unknown>) => void;
}

function makePM(opts: PMFixtureOptions = {}) {
  const projects = opts.projects ?? { [ROOM]: { name: "alpha", workdir: "/w/alpha" } };
  const multiProject = opts.multiProject !== false;
  const rpcs: FakeRpc[] = [];
  const spawnOpts: Array<Record<string, unknown>> = [];
  const notices: Array<{ roomId: string; text: string }> = [];
  const removed: string[] = [];
  const lifecycle: Array<[string, string]> = [];
  const defaultRpc = makeRpc();
  const initial: MsgBridgeConfig = {
    projects,
    managementRooms: [],
    workdir: "/home/u/Projects",
    ...(multiProject ? { multiProject: true } : {}),
    ...(opts.idleSuspendMinutes !== undefined ? { idleSuspendMinutes: opts.idleSuspendMinutes } : {}),
  };
  const store = new ConfigStore(initial, () => {});
  let stopAllCalls = 0;
  const pm = new ProjectManager({
    defaultRpc: defaultRpc as unknown as PiRpc,
    baseOptions: { args: ["--continue"] },
    onRoomEvent: () => {},
    multiProject,
    store,
    rpcFactory: ((options: Record<string, unknown>) => {
      const rpc = makeRpc();
      rpc.label = options.label as string | undefined;
      rpcs.push(rpc);
      spawnOpts.push(options);
      opts.customizeRpc?.(rpc, rpcs.length - 1, options);
      return rpc as unknown as PiRpc;
    }) as never,
    notifyRoom: (roomId, text) => notices.push({ roomId, text }),
    platform: "linux",
    onProjectRemoved: (roomId) => {
      removed.push(roomId);
      opts.onProjectRemoved?.(roomId);
    },
    extraBusy: opts.extraBusy,
    onProcessLifecycle: (roomId, event) => {
      lifecycle.push([roomId, event]);
      opts.onProcessLifecycle?.(roomId, event);
    },
    onStopAll: () => {
      stopAllCalls++;
      opts.onStopAll?.();
    },
  });
  return {
    pm,
    defaultRpc,
    rpcs,
    spawnOpts,
    store,
    notices,
    removed,
    lifecycle,
    stopAllCalls: () => stopAllCalls,
  };
}

interface AutoOpts {
  beforeStop?: () => Promise<void> | void;
  shouldContinue?: () => boolean;
}

interface FakeRoomState {
  dedicated: boolean;
  running: boolean;
  suspended: boolean;
  suspending: boolean;
  label: string;
}

/** Minimal ProjectManager facade for scheduler-only scenarios. */
class FakePM {
  rooms = new Map<string, FakeRoomState>();
  impl: (roomId: string, opts?: AutoOpts) => Promise<AutoSuspendOutcome>;
  autoSuspendIfIdle = vi.fn((roomId: string, opts?: AutoOpts) => this.impl(roomId, opts));
  getRpcForRoom = vi.fn();

  constructor(rooms: Record<string, Partial<FakeRoomState>>) {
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
      const room = this.rooms.get(roomId);
      if (room) room.running = false;
      return "suspended";
    };
  }

  listProjects(): Array<[string, { name: string; workdir: string }]> {
    return [...this.rooms.keys()].map((roomId) => [
      roomId,
      { name: this.rooms.get(roomId)!.label, workdir: `/w/${roomId}` },
    ]);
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

function makeScheduler(
  pm: ProjectManager | FakePM,
  cfg: MsgBridgeConfig,
  opts: {
    now?: () => number;
    intervalMs?: number;
    notifyRoom?: (roomId: string, text: string) => Promise<void> | void;
  } = {}
) {
  const notices: Array<{ roomId: string; text: string }> = [];
  const warns: string[] = [];
  const logs: string[] = [];
  const scheduler = new IdleSuspendScheduler({
    projectManager: pm as unknown as ProjectManager,
    config: idleSuspendConfig(cfg),
    notifyRoom:
      opts.notifyRoom ??
      ((roomId, text) => {
        notices.push({ roomId, text });
      }),
    now: opts.now ?? (() => Date.now()),
    intervalMs: opts.intervalMs,
    warn: (message) => warns.push(message),
    log: (message) => logs.push(message),
  });
  return { scheduler, notices, warns, logs };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocale("zh");
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ── 1. Global / project config priority, 0 = off, invalid values ─────────────

describe("PR2 配置：全局/项目级优先级、0 关闭、非法值处理", () => {
  it("缺省关闭；0/-0 合法关闭；合法值向下取整；非法值归 0 且记录路径", () => {
    expect(IDLE_SUSPEND_MINUTES_DEFAULT).toBe(0);
    const defaults = idleSuspendConfig({});
    expect(defaults.globalMinutes).toBe(0);
    expect(defaults.perRoom.size).toBe(0);
    expect(defaults.problems).toEqual([]);

    for (const raw of [0, -0]) {
      const snap = idleSuspendConfig({ idleSuspendMinutes: raw });
      expect(snap.globalMinutes).toBe(0);
      expect(snap.problems).toEqual([]);
    }
    expect(idleSuspendConfig({ idleSuspendMinutes: 1 }).globalMinutes).toBe(1);
    expect(idleSuspendConfig({ idleSuspendMinutes: 30 }).globalMinutes).toBe(30);
    expect(idleSuspendConfig({ idleSuspendMinutes: 1.9 }).globalMinutes).toBe(1);

    const invalid: Array<[unknown, string]> = [
      [-1, "-1"],
      [0.5, "0.5"],
      [Number.NaN, "null"],
      [Number.POSITIVE_INFINITY, "null"],
      [Number.NEGATIVE_INFINITY, "null"],
      ["5", '"5"'],
      [true, "true"],
      [null, "null"],
      [[], "[]"],
      [{}, "{}"],
      [1e308, "1e+308"],
    ];
    for (const [raw, value] of invalid) {
      const snap = idleSuspendConfig({ idleSuspendMinutes: raw } as MsgBridgeConfig);
      expect(snap.globalMinutes, `raw=${String(raw)}`).toBe(0);
      expect(snap.problems, `raw=${String(raw)}`).toEqual([{ path: "idleSuspendMinutes", value }]);
    }
  });

  it("项目级覆盖全局：显式 0 可关全局、非法值归 0 不回落全局、缺省/undefined 继承全局", () => {
    const snap = idleSuspendConfig({
      idleSuspendMinutes: 60,
      projects: {
        "!five:s": { name: "five", workdir: "/w/five", idleSuspendMinutes: 5 },
        "!off:s": { name: "off", workdir: "/w/off", idleSuspendMinutes: 0 },
        "!inherit:s": { name: "inherit", workdir: "/w/inherit" },
        "!undef:s": { name: "undef", workdir: "/w/undef", idleSuspendMinutes: undefined },
        "!bad:s": { name: "bad", workdir: "/w/bad", idleSuspendMinutes: "5" as never },
        "!fraction:s": { name: "fraction", workdir: "/w/fraction", idleSuspendMinutes: 2.9 },
      },
    });
    expect(snap.globalMinutes).toBe(60);
    expect(snap.perRoom.get("!five:s")).toBe(5);
    expect(snap.perRoom.get("!off:s")).toBe(0);
    expect(snap.perRoom.has("!inherit:s")).toBe(false);
    expect(snap.perRoom.has("!undef:s")).toBe(false);
    expect(snap.perRoom.get("!bad:s")).toBe(0); // explicit invalid overrides global → off
    expect(snap.perRoom.get("!fraction:s")).toBe(2);
    expect(snap.problems).toEqual([{ path: "projects.!bad:s:idleSuspendMinutes", value: '"5"' }]);

    // Project-level value can enable a room while the global default is off.
    const globalOffProjectOn = idleSuspendConfig({
      idleSuspendMinutes: 0,
      projects: {
        "!on:s": { name: "on", workdir: "/w/on", idleSuspendMinutes: 3 },
        "!inherit:s": { name: "inherit", workdir: "/w/inherit" },
      },
    });
    expect(globalOffProjectOn.globalMinutes).toBe(0);
    expect(globalOffProjectOn.perRoom.get("!on:s")).toBe(3);
    expect(globalOffProjectOn.perRoom.has("!inherit:s")).toBe(false);
  });

  it("畸形配置与危险原始值安全降级不抛错；快照独立于源配置/store 的后续修改", () => {
    for (const raw of [null, [], "x", 42]) {
      expect(() => idleSuspendConfig(raw as never)).not.toThrow();
      const snap = idleSuspendConfig(raw as never);
      expect(snap.globalMinutes).toBe(0);
      expect(snap.perRoom.size).toBe(0);
      expect(snap.problems).toEqual([]);
    }
    for (const projects of [null, [], "x", 42, true]) {
      const snap = idleSuspendConfig({ projects: projects as never });
      expect(snap.perRoom.size).toBe(0);
    }
    const badEntries = idleSuspendConfig({
      projects: {
        "!null:s": null as never,
        "!arr:s": [] as never,
        "!str:s": "x" as never,
        "!ok:s": { name: "ok", workdir: "/w/ok" },
      },
    });
    expect(badEntries.perRoom.size).toBe(0);
    expect(badEntries.problems).toEqual([]);

    const symbolSnap = idleSuspendConfig({ idleSuspendMinutes: Symbol("sym") as never });
    expect(symbolSnap.globalMinutes).toBe(0);
    expect(symbolSnap.problems[0]?.value).toBe("Symbol(sym)");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(idleSuspendConfig({ idleSuspendMinutes: circular as never }).problems[0]?.value).toBe(
      "[object Object]"
    );

    const unprintable = {
      toJSON: () => undefined,
      toString: () => {
        throw new Error("cannot print");
      },
    };
    expect(idleSuspendConfig({ idleSuspendMinutes: unprintable as never }).problems[0]?.value).toBe(
      "[unprintable]"
    );

    const source: MsgBridgeConfig = {
      idleSuspendMinutes: 7,
      projects: { "!a:s": { name: "a", workdir: "/w/a", idleSuspendMinutes: 2 } },
    };
    const snap = idleSuspendConfig(source);
    source.idleSuspendMinutes = 0;
    source.projects!["!a:s"]!.idleSuspendMinutes = 0;
    expect(snap.globalMinutes).toBe(7);
    expect(snap.perRoom.get("!a:s")).toBe(2);
  });

  it("调度器按生效分钟数扫描：项目级 0/非法关闭不挂起，全局继承与项目级合法值各自到期", async () => {
    const cfg: MsgBridgeConfig = {
      idleSuspendMinutes: 1,
      projects: {
        "!off:s": { name: "off", workdir: "/w/off", idleSuspendMinutes: 0 },
        "!bad:s": { name: "bad", workdir: "/w/bad", idleSuspendMinutes: "oops" as never },
        "!two:s": { name: "two", workdir: "/w/two", idleSuspendMinutes: 2 },
        "!inherit:s": { name: "inherit", workdir: "/w/inherit" },
      },
    };
    const roomIds = Object.keys(cfg.projects!);
    const rpcIndex = (roomId: string) => roomIds.indexOf(roomId);
    let now = 0;
    const fx = makePM({ projects: cfg.projects });
    for (const roomId of roomIds) await fx.pm.getRpcForRoom(roomId);
    const h = makeScheduler(fx.pm, cfg, { now: () => now });
    h.scheduler.start();

    now = MIN;
    await h.scheduler.tick();
    expect(fx.pm.isSuspended("!inherit:s")).toBe(true);
    expect(fx.pm.isSuspended("!two:s")).toBe(false);
    expect(fx.pm.isSuspended("!off:s")).toBe(false);
    expect(fx.pm.isSuspended("!bad:s")).toBe(false);
    expect(h.notices.map((n) => n.roomId)).toEqual(["!inherit:s"]);
    expect(h.notices[0]!.text).toContain("inherit");
    expect(h.notices[0]!.text).toContain("1");

    now = 2 * MIN;
    await h.scheduler.tick();
    expect(fx.pm.isSuspended("!two:s")).toBe(true);
    expect(fx.pm.isSuspended("!off:s")).toBe(false);
    expect(fx.pm.isSuspended("!bad:s")).toBe(false);
    expect(h.notices.map((n) => n.roomId)).toEqual(["!inherit:s", "!two:s"]);
    expect(h.notices[1]!.text).toContain("two");
    expect(h.notices[1]!.text).toContain("2");

    expect(fx.rpcs[rpcIndex("!off:s")]!.stop).not.toHaveBeenCalled();
    expect(fx.rpcs[rpcIndex("!bad:s")]!.stop).not.toHaveBeenCalled();
    expect(fx.rpcs[rpcIndex("!two:s")]!.stop).toHaveBeenCalledTimes(1);
    expect(fx.rpcs[rpcIndex("!inherit:s")]!.stop).toHaveBeenCalledTimes(1);
    expect(fx.defaultRpc.stop).not.toHaveBeenCalled();
    h.scheduler.stop();
  });

  it("配置快照 restart-to-apply：启动后修改 store 不影响已启动调度器", async () => {
    let now = 0;
    const fx = makePM({
      projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
      idleSuspendMinutes: 1,
    });
    await fx.pm.getRpcForRoom(ROOM);
    const snapshot = idleSuspendConfig(fx.store.get());
    fx.store.update({ idleSuspendMinutes: 0 }); // changes the store, not the snapshot

    const notices: Array<{ roomId: string; text: string }> = [];
    const scheduler = new IdleSuspendScheduler({
      projectManager: fx.pm,
      config: snapshot,
      notifyRoom: (roomId, text) => {
        notices.push({ roomId, text });
      },
      now: () => now,
      warn: () => {},
      log: () => {},
    });
    scheduler.start();
    now = MIN;
    await scheduler.tick();
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(notices).toHaveLength(1);
    expect(idleSuspendConfig(fx.store.get()).globalMinutes).toBe(0);
    scheduler.stop();
  });
});

// ── 2. Idle threshold boundary and activity resets ───────────────────────────

describe("PR2 空闲阈值边界与活动重置", () => {
  it("精确边界：提前 1ms 不挂起，恰好到期挂起一次；noteActivity 重置完整窗口", async () => {
    let now = 0;
    const fx = makePM({
      projects: {
        "!a:s": { name: "alpha", workdir: "/w/a" },
        "!b:s": { name: "beta", workdir: "/w/b" },
      },
    });
    await fx.pm.getRpcForRoom("!a:s");
    await fx.pm.getRpcForRoom("!b:s");
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
    h.scheduler.start();

    now = MIN - 1;
    await h.scheduler.tick();
    expect(fx.pm.isRunning("!a:s")).toBe(true);
    expect(fx.pm.isSuspended("!a:s")).toBe(false);
    expect(h.notices).toHaveLength(0);

    // Reset B at t=30s so its full window ends at t=90s.
    now = 30_000;
    h.scheduler.noteActivity("!b:s");

    now = MIN;
    await h.scheduler.tick();
    expect(fx.pm.isSuspended("!a:s")).toBe(true);
    expect(fx.pm.isSuspended("!b:s")).toBe(false);
    expect(h.notices.map((n) => n.roomId)).toEqual(["!a:s"]);

    now = 90_000 - 1; // B elapsed = 59_999ms
    await h.scheduler.tick();
    expect(fx.pm.isSuspended("!b:s")).toBe(false);

    now = 90_000; // B elapsed = 60_000ms → due
    await h.scheduler.tick();
    expect(fx.pm.isSuspended("!b:s")).toBe(true);
    expect(h.notices.map((n) => n.roomId)).toEqual(["!a:s", "!b:s"]);
    h.scheduler.stop();
  });

  it("router 活动钩子：接受入站与 run settled 重置窗口；只读命令与 willRetry 不重置", async () => {
    const DM = "!dm:server";

    // Accepted inbound resets the full window.
    {
      let now = 0;
      const pm = new FakePM({ [DM]: { running: true, label: "dm" } });
      const h = makeScheduler(pm, { idleSuspendMinutes: 1 }, { now: () => now });
      const fx = makeRouterFixture({
        extra: { onRoomActivity: (chatId: string) => h.scheduler.noteActivity(chatId) },
      });
      h.scheduler.start();
      now = 40_000;
      const outcome = await fx.router.handleIncoming(makeMsg({ text: "hello", chatId: DM }));
      expect(outcome).toEqual({ accepted: true });
      now = 99_999;
      await h.scheduler.tick();
      expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();
      now = 100_000;
      await h.scheduler.tick();
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      h.scheduler.stop();
    }

    // A read-only command that is "executed" must NOT reset the clock.
    {
      let now = 0;
      const pm = new FakePM({ [DM]: { running: true, label: "dm" } });
      const h = makeScheduler(pm, { idleSuspendMinutes: 1 }, { now: () => now });
      const fx = makeRouterFixture({
        extra: { onRoomActivity: (chatId: string) => h.scheduler.noteActivity(chatId) },
      });
      h.scheduler.start();
      now = MIN;
      await fx.router.handleIncoming(makeMsg({ text: "/pmctl list", chatId: DM }));
      await h.scheduler.tick();
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      h.scheduler.stop();
    }

    // agent_end (terminal) and agent_settled reset; agent_end with willRetry=true does not.
    for (const scenario of ["agent_end", "agent_settled", "willRetry"] as const) {
      let now = 0;
      const pm = new FakePM({ [DM]: { running: true, label: "dm" } });
      const h = makeScheduler(pm, { idleSuspendMinutes: 1 }, { now: () => now });
      const fx = makeRouterFixture({
        extra: { onRunSettled: (chatId: string) => h.scheduler.noteActivity(chatId) },
      });
      h.scheduler.start();
      // Bind the rpc→room reply target without resetting via onRoomActivity.
      await fx.router.handleIncoming(makeMsg({ text: "hello", chatId: DM }));
      now = 50_000;
      if (scenario === "agent_end") {
        fx.router.handleEvent({ type: "agent_end", willRetry: false }, fx.rpc);
      } else if (scenario === "agent_settled") {
        fx.router.handleEvent({ type: "agent_settled" }, fx.rpc);
      } else {
        fx.router.handleEvent({ type: "agent_end", willRetry: true }, fx.rpc);
      }

      if (scenario === "willRetry") {
        now = MIN; // time 0 → elapsed 60s: no reset happened
        await h.scheduler.tick();
        expect(pm.autoSuspendIfIdle, scenario).toHaveBeenCalledTimes(1);
      } else {
        now = 50_000 + MIN - 1;
        await h.scheduler.tick();
        expect(pm.autoSuspendIfIdle, scenario).not.toHaveBeenCalled();
        now = 50_000 + MIN;
        await h.scheduler.tick();
        expect(pm.autoSuspendIfIdle, scenario).toHaveBeenCalledTimes(1);
      }
      h.scheduler.stop();
    }
  });

  it("spawn started 与 restarting/restarted 都重置空闲窗口", async () => {
    // Spawn ("started") sets the window from the handshake moment.
    {
      let now = 0;
      let scheduler: IdleSuspendScheduler | undefined;
      const fx = makePM({
        projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
        onProcessLifecycle: (roomId) => scheduler?.noteActivity(roomId),
      });
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      scheduler = h.scheduler;
      scheduler.start(); // no running room yet → no timestamp

      now = 5 * MIN;
      await fx.pm.getRpcForRoom(ROOM);
      expect(fx.lifecycle).toEqual([[ROOM, "started"]]);

      now = 5 * MIN + MIN - 1;
      await scheduler.tick();
      expect(fx.pm.isRunning(ROOM)).toBe(true);
      now = 6 * MIN;
      await scheduler.tick();
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
      expect(h.notices).toHaveLength(1);
      scheduler.stop();
    }

    // Restart completion ("restarted") resets the window.
    {
      let now = 0;
      let scheduler: IdleSuspendScheduler | undefined;
      const fx = makePM({
        projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
        onProcessLifecycle: (roomId) => scheduler?.noteActivity(roomId),
      });
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      scheduler = h.scheduler;
      await fx.pm.getRpcForRoom(ROOM);
      scheduler.start();
      const hook = fx.spawnOpts[0]!.restartHook as (
        rpc: unknown,
        run: () => Promise<"restarted">
      ) => Promise<"restarted" | "skipped">;
      const runGate = deferred<void>();
      now = 50_000;
      const restart = hook(fx.rpcs[0]!, async () => {
        await runGate.promise;
        for (const cb of fx.rpcs[0]!.restartCallbacks) cb(fx.rpcs[0]);
        return "restarted" as const;
      });
      await flushMicrotasks();
      now = 100_000;
      runGate.resolve();
      expect(await restart).toBe("restarted");
      expect(fx.lifecycle.map(([, event]) => event)).toEqual(["started", "restarting", "restarted"]);

      now = 100_000 + MIN - 1;
      await scheduler.tick();
      expect(fx.pm.isRunning(ROOM)).toBe(true);
      now = 100_000 + MIN;
      await scheduler.tick();
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
      expect(h.notices).toHaveLength(1);
      scheduler.stop();
    }

    // "restarting" alone (restart fails before "restarted") still resets.
    {
      let now = 0;
      let scheduler: IdleSuspendScheduler | undefined;
      const fx = makePM({
        projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
        onProcessLifecycle: (roomId) => scheduler?.noteActivity(roomId),
      });
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      scheduler = h.scheduler;
      await fx.pm.getRpcForRoom(ROOM);
      scheduler.start();
      const hook = fx.spawnOpts[0]!.restartHook as (
        rpc: unknown,
        run: () => Promise<"restarted">
      ) => Promise<"restarted" | "skipped">;
      now = 50_000;
      await expect(
        hook(fx.rpcs[0]!, async () => {
          throw new Error("restart blew up");
        })
      ).rejects.toThrow("restart blew up");
      expect(fx.lifecycle.map(([, event]) => event)).toEqual(["started", "restarting"]);

      now = 50_000 + MIN - 1;
      await scheduler.tick();
      expect(fx.pm.isRunning(ROOM)).toBe(true);
      now = 50_000 + MIN;
      await scheduler.tick();
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
      scheduler.stop();
    }
  });
});

// ── 3. Busy skip ─────────────────────────────────────────────────────────────

describe("PR2 忙碌跳过", () => {
  it("streaming / pending queue / 状态不可读 / 5s 超时 / 桥侧租约都拒绝挂起且不通知不停止", async () => {
    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await fx.pm.getRpcForRoom(ROOM);
    const rpc = fx.rpcs[0]!;
    const beforeStop = vi.fn();

    rpc.requireClient.mockReturnValue(
      idleClient({
        getState: vi.fn().mockResolvedValue({ isStreaming: true, pendingMessageCount: 0 }),
      })
    );
    expect(await fx.pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");

    rpc.requireClient.mockReturnValue(
      idleClient({
        getState: vi.fn().mockResolvedValue({ isStreaming: false, pendingMessageCount: 3 }),
      })
    );
    expect(await fx.pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");

    rpc.requireClient.mockImplementation(() => {
      throw new Error("state unreadable");
    });
    expect(await fx.pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");

    rpc.requireClient.mockReturnValue(
      idleClient({ getState: vi.fn(() => new Promise(() => {})) })
    );
    vi.useFakeTimers();
    try {
      const pending = fx.pm.autoSuspendIfIdle(ROOM, { beforeStop });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toBe("busy");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    rpc.requireClient.mockReturnValue(idleClient());
    fx.pm.enterRoomInbound(ROOM);
    expect(await fx.pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");
    fx.pm.leaveRoomInbound(ROOM);

    fx.pm.noteTurnStarting(ROOM);
    expect(await fx.pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");
    fx.pm.clearTurnStarting(ROOM);

    expect(beforeStop).not.toHaveBeenCalled();
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    expect(fx.pm.isSuspending(ROOM)).toBe(false);

    // Recovered idle → now suspends cleanly.
    rpc.requireClient.mockReturnValue(idleClient());
    expect(await fx.pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("suspended");
    expect(rpc.stop).toHaveBeenCalledTimes(1);
    expect(beforeStop).toHaveBeenCalledTimes(1);

    // extraBusy true / throw → busy.
    for (const makeExtra of [() => true, () => { throw new Error("probe crashed"); }]) {
      const extra = makePM({
        projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
        extraBusy: makeExtra,
      });
      await extra.pm.getRpcForRoom(ROOM);
      expect(await extra.pm.autoSuspendIfIdle(ROOM)).toBe("busy");
      expect(extra.rpcs[0]!.stop).not.toHaveBeenCalled();
    }
  });

  it("调度器到期遇忙：不通知、保留时间戳、无失败冷却，状态恢复后下一轮即可挂起", async () => {
    let now = 0;
    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await fx.pm.getRpcForRoom(ROOM);
    const rpc = fx.rpcs[0]!;
    rpc.requireClient.mockReturnValue(
      idleClient({
        getState: vi.fn().mockResolvedValue({ isStreaming: true, pendingMessageCount: 0 }),
      })
    );
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
    h.scheduler.start();

    now = MIN;
    await h.scheduler.tick();
    expect(h.notices).toHaveLength(0);
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(fx.pm.isSuspended(ROOM)).toBe(false);

    rpc.requireClient.mockReturnValue(idleClient());
    await h.scheduler.tick(); // same tick time, still expired — retries immediately
    expect(h.notices).toHaveLength(1);
    expect(rpc.stop).toHaveBeenCalledTimes(1);
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    h.scheduler.stop();
  });

  it("通知后的完整忙碌复检：通知窗口内变忙则不停止不标记", async () => {
    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await fx.pm.getRpcForRoom(ROOM);
    const rpc = fx.rpcs[0]!;
    const noticeStarted = deferred<void>();
    const releaseNotice = deferred<void>();
    const auto = fx.pm.autoSuspendIfIdle(ROOM, {
      beforeStop: async () => {
        noticeStarted.resolve();
        await releaseNotice.promise;
        // A prompt started while the notice was being sent.
        rpc.requireClient.mockReturnValue(
          idleClient({
            getState: vi.fn().mockResolvedValue({ isStreaming: true, pendingMessageCount: 0 }),
          })
        );
      },
    });
    await noticeStarted.promise;
    expect(rpc.stop).not.toHaveBeenCalled();
    releaseNotice.resolve();
    expect(await auto).toBe("busy");
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    expect(fx.pm.isRunning(ROOM)).toBe(true);
    expect(fx.pm.isSuspending(ROOM)).toBe(false);
  });
});

// ── 4. Notification before stop; notification failures never block ───────────

describe("PR2 通知顺序与失败不阻塞", () => {
  it("通知先于停止且恰好一次；通知文本含项目名与分钟；再次扫描不重复", async () => {
    let now = 0;
    const events: string[] = [];
    const notices: Array<{ roomId: string; text: string }> = [];
    const fx = makePM({
      projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
      customizeRpc: (rpc) => {
        rpc.requireClient.mockReturnValue(
          idleClient({
            getState: vi.fn(async () => {
              events.push("getState");
              return { isStreaming: false, pendingMessageCount: 0 };
            }),
          })
        );
        rpc.stop.mockImplementation(async () => {
          events.push("stop");
        });
      },
    });
    await fx.pm.getRpcForRoom(ROOM);
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, {
      now: () => now,
      notifyRoom: (roomId, text) => {
        events.push("notify");
        notices.push({ roomId, text });
      },
    });
    h.scheduler.start();
    now = MIN;
    await h.scheduler.tick();

    expect(events).toEqual(["getState", "notify", "getState", "stop"]);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.roomId).toBe(ROOM);
    expect(notices[0]!.text).toBe(t("idleSuspend.announce", { name: "alpha", minutes: 1 }));
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(fx.pm.isRunning(ROOM)).toBe(false);
    expect(fx.pm.projectMap()[ROOM]).toBeDefined();
    expect(fx.removed).toEqual([]);
    expect(h.logs.some((l) => l.startsWith(IDLE_SUSPEND_LOG_PREFIX) && l.includes("suspended after 1 min"))).toBe(
      true
    );

    now += 10 * MIN;
    await h.scheduler.tick();
    expect(notices).toHaveLength(1);
    expect(events.filter((e) => e === "stop")).toHaveLength(1);
    h.scheduler.stop();
    expect(IDLE_SUSPEND_SWEEP_MS).toBe(30_000);
  });

  it("通知同步 throw / reject / 10s 超时都继续挂起，超时定时器被清理", async () => {
    for (const mode of ["sync", "reject"] as const) {
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      await fx.pm.getRpcForRoom(ROOM);
      const beforeStop =
        mode === "sync"
          ? () => {
              throw new Error("sync notify failure");
            }
          : async () => {
              throw new Error("reject notify failure");
            };
      expect(await fx.pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("suspended");
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
    }

    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await fx.pm.getRpcForRoom(ROOM);
    vi.useFakeTimers();
    try {
      const auto = fx.pm.autoSuspendIfIdle(ROOM, { beforeStop: () => new Promise<void>(() => {}) });
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_NOTICE_TIMEOUT_MS);
      expect(await auto).toBe("suspended");
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(IDLE_SUSPEND_NOTICE_TIMEOUT_MS).toBe(10_000);
    expect(IDLE_SUSPEND_STOP_TIMEOUT_MS).toBe(30_000);
  });

  it("调度器通知出口 reject 时仍完成挂起，且本周期不重复通知", async () => {
    let now = 0;
    let notifyCalls = 0;
    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await fx.pm.getRpcForRoom(ROOM);
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, {
      now: () => now,
      notifyRoom: async () => {
        notifyCalls++;
        throw new Error("matrix send failed");
      },
    });
    h.scheduler.start();
    now = MIN;
    await h.scheduler.tick();
    expect(notifyCalls).toBe(1);
    expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    now += 10 * MIN;
    await h.scheduler.tick();
    expect(notifyCalls).toBe(1);
    h.scheduler.stop();
  });
});

// ── 5. Timer / serial gate races with manual suspend, rm, stopAll, ticks ─────

describe("PR2 定时器、串行门与清理竞态", () => {
  it("timer 调用了 unref；定时器到点自动扫描挂起一次；stop 清掉 interval 与内存状态", async () => {
    // unref is asserted directly (not via process exit).
    {
      const pm = new FakePM({ [ROOM]: { running: true } });
      const unref = vi.fn();
      const spy = vi.spyOn(globalThis, "setInterval").mockReturnValue({ unref } as unknown as NodeJS.Timeout);
      try {
        const h = makeScheduler(pm, { idleSuspendMinutes: 1 });
        h.scheduler.start();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(unref).toHaveBeenCalledTimes(1);
        h.scheduler.stop();
      } finally {
        spy.mockRestore();
      }
    }

    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      await fx.pm.getRpcForRoom(ROOM);
      const notices: Array<{ roomId: string; text: string }> = [];
      const scheduler = new IdleSuspendScheduler({
        projectManager: fx.pm,
        config: idleSuspendConfig({ idleSuspendMinutes: 1 }),
        notifyRoom: (roomId, text) => {
        notices.push({ roomId, text });
      },
        intervalMs: IDLE_SUSPEND_SWEEP_MS,
        warn: () => {},
        log: () => {},
      });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_SWEEP_MS); // 30s: not due
      expect(fx.rpcs[0]!.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_SWEEP_MS); // 60s: due
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
      expect(notices).toHaveLength(1);
      scheduler.stop();
      expect(vi.getTimerCount()).toBe(0);
      await scheduler.tick(); // stopped → no-op
      scheduler.noteActivity(ROOM);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    // stop clears state; a late noteActivity after stop must not repopulate it.
    {
      const pm = new FakePM({ [ROOM]: { running: true } });
      let now = 0;
      const h = makeScheduler(pm, { idleSuspendMinutes: 1 }, { now: () => now });
      h.scheduler.start();
      now = MIN;
      h.scheduler.stop();
      h.scheduler.noteActivity(ROOM); // late hook after stop: no-op
      pm.rooms.get(ROOM)!.running = false;
      h.scheduler.start();
      pm.rooms.get(ROOM)!.running = true;
      now = 2 * MIN;
      await h.scheduler.tick(); // missing timestamp → init at 120s + skip this pass
      expect(pm.autoSuspendIfIdle).not.toHaveBeenCalled();
      now = 3 * MIN;
      await h.scheduler.tick();
      expect(pm.autoSuspendIfIdle).toHaveBeenCalledTimes(1);
      h.scheduler.stop();
    }
  });

  it("调度器 stop() 取消在途自动尝试：通知阶段不再停止；已进入 stop 也只完成停止不写标记", async () => {
    // stop() while the notice is in flight → no stop, no marker.
    {
      let now = 0;
      const noticeStarted = deferred<void>();
      const releaseNotice = deferred<void>();
      const notices: Array<{ roomId: string; text: string }> = [];
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      await fx.pm.getRpcForRoom(ROOM);
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, {
        now: () => now,
        notifyRoom: async (roomId, text) => {
          notices.push({ roomId, text });
          noticeStarted.resolve();
          await releaseNotice.promise;
        },
      });
      h.scheduler.start();
      now = MIN;
      const tick = h.scheduler.tick();
      await noticeStarted.promise;
      expect(notices).toHaveLength(1);
      h.scheduler.stop();
      releaseNotice.resolve();
      await tick;
      expect(fx.rpcs[0]!.stop).not.toHaveBeenCalled();
      expect(fx.pm.isSuspended(ROOM)).toBe(false);
      expect(fx.pm.isRunning(ROOM)).toBe(true);
      expect(h.scheduler.isStarted()).toBe(false);
    }

    // stop() while rpc.stop() is already awaiting → stop completes, no marker.
    {
      let now = 0;
      const stopStarted = deferred<void>();
      const stopGate = deferred<void>();
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      await fx.pm.getRpcForRoom(ROOM);
      fx.rpcs[0]!.stop.mockImplementation(async () => {
        stopStarted.resolve();
        await stopGate.promise;
      });
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      h.scheduler.start();
      now = MIN;
      const tick = h.scheduler.tick();
      await stopStarted.promise;
      h.scheduler.stop();
      stopGate.resolve();
      await tick;
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(fx.pm.isSuspended(ROOM)).toBe(false);
      expect(fx.pm.isRunning(ROOM)).toBe(false);
      expect(h.scheduler.isStarted()).toBe(false);
    }
  });

  it("手动 suspend 与自动挂起串行：自动 owner 时手动骑行结果，只停一次、只通知一次", async () => {
    let now = 0;
    const noticeStarted = deferred<void>();
    const releaseNotice = deferred<void>();
    const notices: Array<{ roomId: string; text: string }> = [];
    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await fx.pm.getRpcForRoom(ROOM);
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, {
      now: () => now,
      notifyRoom: async (roomId, text) => {
        notices.push({ roomId, text });
        noticeStarted.resolve();
        await releaseNotice.promise;
      },
    });
    h.scheduler.start();
    now = MIN;
    const tick = h.scheduler.tick();
    await noticeStarted.promise;
    const manual = fx.pm.suspendProjectIfIdle(ROOM);
    await flushMicrotasks();
    releaseNotice.resolve();
    await tick;
    expect(await manual).toBe("suspended");
    expect(notices).toHaveLength(1);
    expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(fx.pm.isSuspending(ROOM)).toBe(false);
    h.scheduler.stop();
  });

  it("手动 suspend 在途时扫描跳过该房；并发 tick 单飞只尝试一次", async () => {
    // Manual suspend owns the gate → scheduler scan skips the room.
    {
      let now = 0;
      const stopStarted = deferred<void>();
      const stopGate = deferred<void>();
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      await fx.pm.getRpcForRoom(ROOM);
      fx.rpcs[0]!.stop.mockImplementation(async () => {
        stopStarted.resolve();
        await stopGate.promise;
      });
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      h.scheduler.start();
      const manual = fx.pm.suspendProjectIfIdle(ROOM);
      await stopStarted.promise;
      now = MIN;
      await h.scheduler.tick();
      expect(h.notices).toHaveLength(0);
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      stopGate.resolve();
      expect(await manual).toBe("suspended");
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      h.scheduler.stop();
    }

    // Re-entrant tick while the first one waits on the notice returns immediately.
    {
      let now = 0;
      const noticeStarted = deferred<void>();
      const releaseNotice = deferred<void>();
      const notices: Array<{ roomId: string; text: string }> = [];
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      await fx.pm.getRpcForRoom(ROOM);
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, {
        now: () => now,
        notifyRoom: async (roomId, text) => {
          notices.push({ roomId, text });
          noticeStarted.resolve();
          await releaseNotice.promise;
        },
      });
      h.scheduler.start();
      now = MIN;
      const first = h.scheduler.tick();
      await noticeStarted.promise;
      await h.scheduler.tick(); // single-flight: returns without starting another attempt
      expect(notices).toHaveLength(1);
      expect(fx.rpcs[0]!.stop).not.toHaveBeenCalled();
      releaseNotice.resolve();
      await first;
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
      h.scheduler.stop();
    }
  });

  it("rm 与自动通知竞态：绑定同步删、自动不停止不标记；rm 停一次；forget 清掉该房状态", async () => {
    let now = 0;
    const notifyStarted = deferred<void>();
    const releaseNotice = deferred<void>();
    const notices: Array<{ roomId: string; text: string }> = [];
    let schedulerRef: IdleSuspendScheduler | undefined;
    const fx = makePM({
      projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
      onProjectRemoved: (roomId) => schedulerRef?.forget(roomId),
      onProcessLifecycle: (roomId) => schedulerRef?.noteActivity(roomId),
    });
    await fx.pm.getRpcForRoom(ROOM);
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, {
      now: () => now,
      notifyRoom: async (roomId, text) => {
        notices.push({ roomId, text });
        notifyStarted.resolve();
        await releaseNotice.promise;
      },
    });
    schedulerRef = h.scheduler;
    h.scheduler.start();
    now = MIN;
    const tick = h.scheduler.tick();
    await notifyStarted.promise;

    const rm = fx.pm.removeProject(ROOM);
    // Binding is gone synchronously at rm entry.
    expect(fx.store.get().projects![ROOM]).toBeUndefined();
    expect(fx.removed).toContain(ROOM);
    releaseNotice.resolve();
    await rm;
    await tick;

    expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1); // rm's stop only
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    expect(fx.pm.isRunning(ROOM)).toBe(false);
    expect(fx.pm.isSuspending(ROOM)).toBe(false);
    expect(notices).toHaveLength(1);

    // forget cleared notified/lastActivity: rebind + spawn + full window notifies again.
    fx.pm.registerProject(ROOM, "/w/alpha2", "alpha2");
    await fx.pm.getRpcForRoom(ROOM); // "started" resets clock
    now += MIN;
    await h.scheduler.tick();
    expect(notices).toHaveLength(2);
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    h.scheduler.stop();
  });

  it("stopAll 与自动通知竞态：自动 skipped 不标记、stopAll 停一次；clearAll 清状态后新周期可再通知", async () => {
    let now = 0;
    const notifyStarted = deferred<void>();
    const releaseNotice = deferred<void>();
    const notices: Array<{ roomId: string; text: string }> = [];
    let schedulerRef: IdleSuspendScheduler | undefined;
    const fx = makePM({
      projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
      onProcessLifecycle: (roomId) => schedulerRef?.noteActivity(roomId),
      onStopAll: () => schedulerRef?.clearAll(),
    });
    await fx.pm.getRpcForRoom(ROOM);
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, {
      now: () => now,
      notifyRoom: async (roomId, text) => {
        notices.push({ roomId, text });
        notifyStarted.resolve();
        await releaseNotice.promise;
      },
    });
    schedulerRef = h.scheduler;
    h.scheduler.start();
    now = MIN;
    const tick = h.scheduler.tick();
    await notifyStarted.promise;

    const wipe = fx.pm.stopAll();
    releaseNotice.resolve();
    await wipe;
    await tick;
    expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    expect(fx.pm.isRunning(ROOM)).toBe(false);
    expect(fx.stopAllCalls()).toBe(1);
    expect(notices).toHaveLength(1);
    expect(fx.pm.isSuspending(ROOM)).toBe(false);

    // fresh spawn + full window: clearAll cleared notified/lastActivity, so notify again.
    await fx.pm.getRpcForRoom(ROOM);
    now += MIN;
    await h.scheduler.tick();
    expect(notices).toHaveLength(2);
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(fx.rpcs[1]!.stop).toHaveBeenCalledTimes(1);
    h.scheduler.stop();

    // Auto entry while a stopAll wipe is in progress returns skipped immediately.
    const wipeFx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await wipeFx.pm.getRpcForRoom(ROOM);
    const stopStarted = deferred<void>();
    const stopGate = deferred<void>();
    wipeFx.rpcs[0]!.stop.mockImplementation(async () => {
      stopStarted.resolve();
      await stopGate.promise;
    });
    const wiping = wipeFx.pm.stopAll();
    await stopStarted.promise;
    expect(await wipeFx.pm.autoSuspendIfIdle(ROOM)).toBe("skipped");
    stopGate.resolve();
    await wiping;
    // wiping flag cleared: a fresh spawn can be auto-suspended again.
    await wipeFx.pm.getRpcForRoom(ROOM);
    expect(await wipeFx.pm.autoSuspendIfIdle(ROOM)).toBe("suspended");
  });

  it("单房尝试卡死由 60s 总超时取消，另一房照常完成，ticking 复位", async () => {
    const pm = new FakePM({
      "!hang:s": { running: true },
      "!ok:s": { running: true },
    });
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
    let now = 0;
    vi.useFakeTimers();
    try {
      const h = makeScheduler(pm, { idleSuspendMinutes: 1 }, {
        now: () => now,
        intervalMs: 10 * MIN,
      });
      h.scheduler.start();
      now = MIN;
      const first = h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS);
      await first;
      expect(pm.rooms.get("!ok:s")!.running).toBe(false);
      expect(hangOpts?.shouldContinue?.()).toBe(false);
      expect(h.warns.some((w) => w.startsWith(IDLE_SUSPEND_LOG_PREFIX) && w.includes("timed out"))).toBe(
        true
      );

      // ticking was reset: a new tick re-attempts the hanging room.
      const attemptsBefore = pm.autoSuspendIfIdle.mock.calls.length;
      const second = h.scheduler.tick();
      await vi.advanceTimersByTimeAsync(IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS);
      await second;
      expect(pm.autoSuspendIfIdle.mock.calls.length).toBeGreaterThan(attemptsBefore);
      h.scheduler.stop();
      expect(IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── 6. Unstarted rooms and shared/default processes are never targets ────────

describe("PR2 未启动房与共享默认进程不被误挂起", () => {
  it("未启动项目房：调度器不扫描不 spawn 不通知不标记；扫描兜底初始化后下一轮才到期", async () => {
    let now = 0;
    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
    h.scheduler.start();

    now = 10 * MIN;
    await h.scheduler.tick();
    expect(fx.rpcs).toHaveLength(0);
    expect(fx.pm.isRunning(ROOM)).toBe(false);
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    expect(h.notices).toHaveLength(0);
    expect(await fx.pm.autoSuspendIfIdle(ROOM)).toBe("skipped");
    expect(fx.rpcs).toHaveLength(0);
    expect(fx.pm.isSuspended(ROOM)).toBe(false);

    // Manual suspend of an unstarted room stays idempotent (PR1).
    expect(await fx.pm.suspendProjectIfIdle(ROOM)).toBe("suspended");
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(fx.rpcs).toHaveLength(0);
    await fx.pm.resumeProject(ROOM);
    expect(fx.pm.isSuspended(ROOM)).toBe(false);

    // Spawn without a lifecycle hook: tick initializes the missing timestamp and
    // skips that pass; only a full window later does it become due.
    await fx.pm.getRpcForRoom(ROOM);
    expect(fx.rpcs).toHaveLength(1);
    now = 11 * MIN;
    await h.scheduler.tick();
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    now = 12 * MIN;
    await h.scheduler.tick();
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    h.scheduler.stop();
  });

  it("多工程未映射房/默认进程与单工程非 guarded 绑定不受影响；单工程 guarded 专用房可挂起", async () => {
    // Multi-project: unmapped room shares the default process → never suspended.
    {
      let now = 0;
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      const shared = await fx.pm.getRpcForRoom("!dm:server");
      expect(shared).toBe(fx.defaultRpc as unknown as PiRpc);
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      h.scheduler.start();
      now = 10 * MIN;
      await h.scheduler.tick();
      expect(fx.defaultRpc.stop).not.toHaveBeenCalled();
      expect(await fx.pm.autoSuspendIfIdle("!dm:server")).toBe("skipped");
      expect(fx.defaultRpc.stop).not.toHaveBeenCalled();
      expect(fx.pm.isSuspended("!dm:server")).toBe(false);
      expect(fx.rpcs).toHaveLength(0);
      h.scheduler.stop();
    }

    // Multi-project: only the dedicated project process is stopped.
    {
      let now = 0;
      const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
      await fx.pm.getRpcForRoom("!dm:server");
      await fx.pm.getRpcForRoom(ROOM);
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      h.scheduler.start();
      now = MIN;
      await h.scheduler.tick();
      expect(fx.pm.isSuspended(ROOM)).toBe(true);
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(fx.defaultRpc.stop).not.toHaveBeenCalled();
      h.scheduler.stop();
    }

    // Single-project unguarded binding: room uses the shared default process.
    {
      let now = 0;
      const fx = makePM({
        multiProject: false,
        projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } },
      });
      const rpc = await fx.pm.getRpcForRoom(ROOM);
      expect(rpc).toBe(fx.defaultRpc as unknown as PiRpc);
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      h.scheduler.start();
      now = 10 * MIN;
      await h.scheduler.tick();
      expect(fx.defaultRpc.stop).not.toHaveBeenCalled();
      expect(await fx.pm.autoSuspendIfIdle(ROOM)).toBe("skipped");
      expect(fx.pm.isSuspended(ROOM)).toBe(false);
      expect(fx.pm.isRunning(ROOM)).toBe(false);
      expect(fx.rpcs).toHaveLength(0);
      h.scheduler.stop();
    }

    // Single-project guarded binding owns a dedicated process → valid target.
    {
      const root = tempDir("idle-acc-guard-");
      let now = 0;
      const fx = makePM({
        multiProject: false,
        projects: { "!g:s": { name: "guarded", workdir: root, guard: true } },
      });
      await fx.pm.getRpcForRoom("!g:s");
      expect(fx.rpcs).toHaveLength(1);
      const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
      h.scheduler.start();
      now = MIN;
      await h.scheduler.tick();
      expect(fx.pm.isSuspended("!g:s")).toBe(true);
      expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
      expect(fx.defaultRpc.stop).not.toHaveBeenCalled();
      h.scheduler.stop();
    }
  });
});

// ── 7. Suspended status in /pmctl list + lazy rebuild semantics ──────────────

describe("PR2 挂起状态列表与下一条消息重建实例", () => {
  it("自动挂起后 list/show 显示已挂起；下一条消息新建实例、重挂监听、重放预设、--continue；resume 只清标记", async () => {
    let now = 0;
    let schedulerRef: IdleSuspendScheduler | undefined;
    const fx = makePM({
      projects: {
        [ROOM]: { name: "alpha", workdir: "/w/alpha", model: "p/m" },
      },
      onProcessLifecycle: (roomId) => schedulerRef?.noteActivity(roomId),
    });
    const rpc0 = await fx.pm.getRpcForRoom(ROOM);
    expect(fx.rpcs).toHaveLength(1);
    expect(fx.rpcs[0]!.onEvent).toHaveBeenCalledTimes(1);
    expect(fx.rpcs[0]!.client.setModel).toHaveBeenCalledWith("p", "m");

    const roomOps = { getBotUserId: vi.fn().mockReturnValue("@bot:server") } as unknown as RoomOps;
    const controller = new PmctlController({ projectManager: fx.pm, roomOps, store: fx.store });
    const call = {
      chatId: "!mgmt:server",
      senderMxid: "@barry:server",
      isManagementRoom: true,
      isAdmin: true,
    };
    const replies: string[] = [];
    const handle = async (text: string): Promise<string> => {
      replies.length = 0;
      await controller.handle(text, call, async (replyText) => {
        replies.push(replyText);
      });
      return replies.join("\n");
    };

    const h = makeScheduler(fx.pm, { idleSuspendMinutes: 1 }, { now: () => now });
    schedulerRef = h.scheduler;
    h.scheduler.start();
    now = MIN;
    await h.scheduler.tick();
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(fx.pm.isRunning(ROOM)).toBe(false);
    expect(fx.pm.projectMap()[ROOM]).toBeDefined();
    expect(fx.removed).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.text).toContain("alpha");
    expect(h.notices[0]!.text).toContain("1");

    const listSuspended = await handle("/pmctl list");
    expect(listSuspended).toContain(t("pmctl.statusSuspended"));
    expect(listSuspended).toContain("alpha");
    const showSuspended = await handle("/pmctl show alpha");
    expect(showSuspended).toContain(t("pmctl.statusSuspended"));

    // Next message rebuilds a fresh instance (never reuses the stopped one).
    const fresh = await fx.pm.getRpcForRoom(ROOM);
    expect(fresh).toBe(fx.rpcs[1] as unknown as PiRpc);
    expect(fresh).not.toBe(rpc0);
    expect(fx.rpcs).toHaveLength(2);
    expect(fx.rpcs[1]!.onEvent).toHaveBeenCalledTimes(1);
    expect(fx.rpcs[1]!.client.setModel).toHaveBeenCalledWith("p", "m");
    const args = fx.spawnOpts[1]!.args as string[];
    expect(args).toContain("--continue");
    expect(args).toContain("--session-dir");
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    expect(fx.pm.isRunning(ROOM)).toBe(true);

    const listRunning = await handle("/pmctl list");
    expect(listRunning).toContain(t("pmctl.statusRunning"));
    expect(listRunning).not.toContain(t("pmctl.statusSuspended"));

    // Manual suspend + resume: marker cleared, no spawn.
    expect(await fx.pm.suspendProjectIfIdle(ROOM)).toBe("suspended");
    expect(fx.pm.isSuspended(ROOM)).toBe(true);
    expect(await handle("/pmctl list")).toContain(t("pmctl.statusSuspended"));
    await handle("/pmctl resume alpha");
    expect(fx.pm.isSuspended(ROOM)).toBe(false);
    expect(fx.pm.isRunning(ROOM)).toBe(false);
    expect(fx.rpcs).toHaveLength(2); // resume never spawns
    const listResumed = await handle("/pmctl list");
    expect(listResumed).not.toContain(t("pmctl.statusSuspended"));
    expect(listResumed).not.toContain(t("pmctl.statusRunning"));

    // Next message after resume lazily spawns yet another fresh instance.
    await fx.pm.getRpcForRoom(ROOM);
    expect(fx.rpcs).toHaveLength(3);
    expect(fx.pm.isRunning(ROOM)).toBe(true);
    h.scheduler.stop();
  });

  it("turnStarting 租约 30s 过期后不再阻塞自动挂起", async () => {
    const fx = makePM({ projects: { [ROOM]: { name: "alpha", workdir: "/w/alpha" } } });
    await fx.pm.getRpcForRoom(ROOM);
    fx.pm.noteTurnStarting(ROOM);
    expect(await fx.pm.autoSuspendIfIdle(ROOM)).toBe("busy");
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(TURN_START_LEASE_MS + 1);
      expect(await fx.pm.autoSuspendIfIdle(ROOM)).toBe("suspended");
    } finally {
      vi.useRealTimers();
    }
    expect(fx.rpcs[0]!.stop).toHaveBeenCalledTimes(1);
  });
});
