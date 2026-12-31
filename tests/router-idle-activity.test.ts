import { afterEach, describe, expect, it, vi } from "bun:test";
import { ConfigStore, idleSuspendConfig } from "../src/config";
import { setLocale } from "../src/i18n/index";
import { IdleSuspendScheduler } from "../src/rpc/idle-suspend";
import { PiRpc } from "../src/rpc/pi-rpc";
import { ProjectManager } from "../src/rpc/project-manager";
import { RECAP_MIN_TURNS } from "../src/rpc/recap";
import { makeFakeRpc, makeMsg, makeProjectManagerStub, makeRouterFixture } from "./helpers";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(times = 60): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function rpcWithExtras() {
  const rpc = makeFakeRpc();
  (rpc as unknown as Record<string, unknown>).respondExtensionUI = vi.fn().mockResolvedValue(undefined);
  return rpc;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocale("zh");
});

describe("Router 活动钩子与租约 (issue #388 PR2)", () => {
  it("C1: 普通文本 prompt 被接受 → onRoomActivity 调用一次, 入站租约登记/释放, turnStarting 登记", async () => {
    const onRoomActivity = vi.fn();
    const fx = makeRouterFixture({ extra: { onRoomActivity } });
    const outcome = await fx.router.handleIncoming(makeMsg({ text: "hello" }));
    expect(outcome).toEqual({ accepted: true });
    expect(onRoomActivity).toHaveBeenCalledTimes(1);
    expect(onRoomActivity).toHaveBeenCalledWith("!dm:server");
    expect(fx.projectManager.enterRoomInbound).toHaveBeenCalledWith("!dm:server");
    expect(fx.projectManager.leaveRoomInbound).toHaveBeenCalledWith("!dm:server");
    expect(fx.projectManager.noteTurnStarting).toHaveBeenCalledWith("!dm:server");
  });

  it("C2: 命令面启动 turn(/queue 文本 / /interrupt 文本 / 未识别斜杠) → onRoomActivity 各一次", async () => {
    for (const text of ["/queue follow up", "/interrupt carry on", "/skill:demo"]) {
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(makeMsg({ text }));
      expect(onRoomActivity, text).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ accepted: false, consumedBy: "slashCommands" }); // command plane outcomes vary
      const promptMock = fx.rpc.prompt as unknown as ReturnType<typeof vi.fn>;
      const queuedMock = (fx.rpc as unknown as { promptQueued: ReturnType<typeof vi.fn> }).promptQueued;
      expect(promptMock.mock.calls.length + queuedMock.mock.calls.length).toBeGreaterThan(0);
    }
  });

  it("C3: extension capture 被接受(delivers → accepted) → onRoomActivity 一次", async () => {
    const onRoomActivity = vi.fn();
    const rpc = rpcWithExtras();
    const fx = makeRouterFixture({ rpc, extra: { onRoomActivity } });
    await fx.router.handleIncoming(makeMsg({ text: "hi" })); // binds reply target
    onRoomActivity.mockClear();
    fx.router.handleEvent(
      {
        type: "extension_ui_request",
        id: "q1",
        method: "confirm",
        title: "Proceed?",
        message: "run it",
      },
      rpc
    );
    const outcome = await fx.router.handleIncoming(makeMsg({ text: "y" }));
    expect(outcome).toEqual({ accepted: true });
    expect(onRoomActivity).toHaveBeenCalledTimes(1);
    expect(rpc.respondExtensionUI).toHaveBeenCalledWith({ id: "q1", confirmed: true });
  });

  it("C4: 门禁拒绝与只读/纯回执命令不触发 onRoomActivity", async () => {
    // /pmctl list (gate / read-only), /queue no args, /help, /commands, /schedule list
    for (const text of ["/pmctl list", "/queue", "/help", "/commands", "/schedule list", "/toggletools status"]) {
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ extra: { onRoomActivity } });
      await fx.router.handleIncoming(makeMsg({ text }));
      expect(onRoomActivity, text).not.toHaveBeenCalled();
    }

    // empty text
    {
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(makeMsg({ text: "   " }));
      expect(outcome).toEqual({ accepted: false, consumedBy: "emptyText" });
      expect(onRoomActivity).not.toHaveBeenCalled();
    }

    // unauthorized sender
    {
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(
        makeMsg({ text: "hello", userId: "@stranger:server", username: "stranger" })
      );
      expect(outcome.accepted).toBe(false);
      expect(onRoomActivity).not.toHaveBeenCalled();
    }

    // group chat channel disabled
    {
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(
        makeMsg({ text: "hello", chatId: "!room:server", isGroupChat: true, wasMentioned: true })
      );
      expect(outcome.accepted).toBe(false);
      expect(onRoomActivity).not.toHaveBeenCalled();
    }

    // refused (bad /toggletools argument in project room requires multiProject + admin)
    {
      const onRoomActivity = vi.fn();
      const rpc = makeFakeRpc();
      const pm = makeProjectManagerStub(rpc, {
        isMultiProject: true,
        isProjectRoom: vi.fn().mockReturnValue(true),
        modeForRoom: vi.fn().mockReturnValue("owner"),
      });
      const fx = makeRouterFixture({ rpc, projectManager: pm, extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(
        makeMsg({ text: "/toggletools bogus", chatId: "!proj:server", isGroupChat: true, wasMentioned: true })
      );
      expect(outcome).toMatchObject({ accepted: false, refused: true });
      expect(onRoomActivity).not.toHaveBeenCalled();
    }

    // rpc start failure
    {
      const onRoomActivity = vi.fn();
      const rpc = makeFakeRpc();
      const pm = makeProjectManagerStub(rpc, {
        getRpcForRoom: vi.fn().mockRejectedValue(new Error("spawn failed")),
      });
      const fx = makeRouterFixture({ rpc, projectManager: pm, extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(makeMsg({ text: "hello" }));
      expect(outcome).toEqual({ accepted: false, consumedBy: "rpcStart" });
      expect(onRoomActivity).not.toHaveBeenCalled();
      expect(pm.leaveRoomInbound).toHaveBeenCalledWith("!dm:server");
    }

    // backlog swallowed (replayed message buffered by the inbox stage)
    {
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(makeMsg({ text: "old message", replayed: true, messageId: "old-1" }));
      expect(outcome.accepted).toBe(false);
      expect(onRoomActivity).not.toHaveBeenCalled();
    }
  });

  it("C5: onRoomActivity 回调抛错不影响 handleIncoming 返回值与后续管道", async () => {
    const onRoomActivity = vi.fn(() => {
      throw new Error("callback boom");
    });
    const fx = makeRouterFixture({ extra: { onRoomActivity } });
    const outcome = await fx.router.handleIncoming(makeMsg({ text: "hello" }));
    expect(outcome).toEqual({ accepted: true });
    expect(onRoomActivity).toHaveBeenCalledTimes(1);
    expect(fx.rpc.prompt).toHaveBeenCalledTimes(1);
  });

  it("C6: onRunSettled 两个收尾点 — agent_end(willRetry!==true) 与 agent_settled; willRetry===true 不触发", async () => {
    const onRunSettled = vi.fn();
    const fx = makeRouterFixture({ extra: { onRunSettled } });
    await fx.router.handleIncoming(makeMsg({ text: "hello" })); // binds target
    fx.router.handleEvent({ type: "agent_end", willRetry: true }, fx.rpc);
    expect(onRunSettled).not.toHaveBeenCalled();
    fx.router.handleEvent({ type: "agent_end", willRetry: false }, fx.rpc);
    expect(onRunSettled).toHaveBeenCalledTimes(1);
    expect(onRunSettled).toHaveBeenLastCalledWith("!dm:server");
    fx.router.handleEvent({ type: "agent_settled" }, fx.rpc);
    expect(onRunSettled).toHaveBeenCalledTimes(2);
  });

  it("C7: 入站租约先于 roomRpc 登记, 结束时(onRoomActivity 之后)释放; 拒绝路径也释放", async () => {
    const events: string[] = [];
    const rpc = makeFakeRpc();
    const base = makeProjectManagerStub(rpc);
    const pm = makeProjectManagerStub(rpc, {
      enterRoomInbound: vi.fn(() => events.push("enter")),
      leaveRoomInbound: vi.fn(() => events.push("leave")),
      noteTurnStarting: vi.fn(() => events.push("turnStarting")),
      clearTurnStarting: vi.fn(() => events.push("clearTurnStarting")),
      getRpcForRoom: vi.fn(() => {
        events.push("getRpc");
        return rpc;
      }),
      runningRpcForRoom: base.runningRpcForRoom,
    });
    const fx = makeRouterFixture({
      rpc,
      projectManager: pm,
      extra: {
        onRoomActivity: () => events.push("activity"),
      },
    });
    const outcome = await fx.router.handleIncoming(makeMsg({ text: "hello" }));
    expect(outcome).toEqual({ accepted: true });
    expect(events).toEqual(["enter", "getRpc", "turnStarting", "activity", "leave"]);

    // refusal path still releases the lease
    events.length = 0;
    await fx.router.handleIncoming(makeMsg({ text: "/pmctl list" }));
    expect(events).toContain("enter");
    expect(events.at(-1)).toBe("leave");
    expect(events).not.toContain("activity");

    // rpcStart failure releases too
    events.length = 0;
    const failingPm = makeProjectManagerStub(rpc, {
      enterRoomInbound: vi.fn(() => events.push("enter")),
      leaveRoomInbound: vi.fn(() => events.push("leave")),
      getRpcForRoom: vi.fn(() => {
        events.push("getRpc");
        return Promise.reject(new Error("no spawn"));
      }),
    });
    const fx2 = makeRouterFixture({ rpc, projectManager: failingPm });
    await fx2.router.handleIncoming(makeMsg({ text: "hello" }));
    expect(events).toEqual(["enter", "getRpc", "leave"]);
  });

  it("C8: turnStarting 生命周期 — onTurnStarted 登记; agent_start/agent_settled/prompt 失败清除", async () => {
    // success path: cleared on agent_start and agent_settled
    {
      const rpc = makeFakeRpc();
      const pm = makeProjectManagerStub(rpc);
      const fx = makeRouterFixture({ rpc, projectManager: pm });
      await fx.router.handleIncoming(makeMsg({ text: "hello" }));
      expect(pm.noteTurnStarting).toHaveBeenCalledWith("!dm:server");
      fx.router.handleEvent({ type: "agent_start" }, rpc);
      expect(pm.clearTurnStarting).toHaveBeenCalledWith("!dm:server");
      (pm.clearTurnStarting as ReturnType<typeof vi.fn>).mockClear();
      fx.router.handleEvent({ type: "agent_settled" }, rpc);
      expect(pm.clearTurnStarting).toHaveBeenCalledWith("!dm:server");
    }
    // prompt failure path clears and does not count activity
    {
      const rpc = makeFakeRpc();
      (rpc.prompt as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("pipe broken"));
      const pm = makeProjectManagerStub(rpc);
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ rpc, projectManager: pm, extra: { onRoomActivity } });
      const outcome = await fx.router.handleIncoming(makeMsg({ text: "hello" }));
      expect(outcome).toMatchObject({ accepted: false, deliveryFailed: true });
      expect(pm.noteTurnStarting).toHaveBeenCalledWith("!dm:server");
      expect(pm.clearTurnStarting).toHaveBeenCalledWith("!dm:server");
      expect(onRoomActivity).not.toHaveBeenCalled();
    }
    // command-plane prompt failure path clears too
    {
      const rpc = makeFakeRpc();
      (rpc.prompt as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("pipe broken"));
      const pm = makeProjectManagerStub(rpc);
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ rpc, projectManager: pm, extra: { onRoomActivity } });
      await fx.router.handleIncoming(makeMsg({ text: "/skill:demo" }));
      expect(pm.noteTurnStarting).toHaveBeenCalledWith("!dm:server");
      expect(pm.clearTurnStarting).toHaveBeenCalledWith("!dm:server");
      expect(onRoomActivity).not.toHaveBeenCalled();
    }
  });

  it("C7b: /new 等命令 await 期间入站租约保持, 结束后释放", async () => {
    const rpc = makeFakeRpc();
    const gate = deferred<void>();
    const idle = (rpc.requireClient as unknown as () => Record<string, unknown>)();
    idle.newSession = vi.fn(async () => {
      await gate.promise;
      return { cancelled: false };
    });
    const pm = makeProjectManagerStub(rpc);
    const fx = makeRouterFixture({ rpc, projectManager: pm });
    const incoming = fx.router.handleIncoming(makeMsg({ text: "/new" }));
    await flushMicrotasks();
    expect(pm.enterRoomInbound).toHaveBeenCalledTimes(1);
    expect(pm.leaveRoomInbound).not.toHaveBeenCalled();
    gate.resolve();
    await incoming;
    expect(pm.leaveRoomInbound).toHaveBeenCalledTimes(1);
  });
});

describe("Router.isBridgeBusy (issue #388 PR2)", () => {
  it("C9/F5: ! / !! / /bash 在跑时 true, 落定后 false; 完成后才报告活动重置", async () => {
    for (const text of ["! sleep 90", "!! sleep 90", "/bash sleep 90"]) {
      const rpc = rpcWithExtras();
      const gate = deferred<{ output: string; exitCode: number; cancelled: boolean; truncated: boolean }>();
      (rpc.bash as ReturnType<typeof vi.fn>).mockReturnValue(gate.promise);
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ rpc, extra: { onRoomActivity } });
      const incoming = fx.router.handleIncoming(makeMsg({ text }));
      await flushMicrotasks();
      expect(fx.router.isBridgeBusy("!dm:server"), text).toBe(true);
      expect(onRoomActivity, text).not.toHaveBeenCalled();
      gate.resolve({ output: "done", exitCode: 0, cancelled: false, truncated: false });
      await incoming;
      await flushMicrotasks();
      expect(fx.router.isBridgeBusy("!dm:server"), text).toBe(false);
      expect(onRoomActivity, text).toHaveBeenCalledTimes(1);
      expect(onRoomActivity, text).toHaveBeenCalledWith("!dm:server");
    }
    // A failed `!` command still resets (the bridge-side work ended).
    {
      const rpc = rpcWithExtras();
      (rpc.bash as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("bash failed"));
      const onRoomActivity = vi.fn();
      const fx = makeRouterFixture({ rpc, extra: { onRoomActivity } });
      await fx.router.handleIncoming(makeMsg({ text: "! false" }));
      await flushMicrotasks();
      expect(onRoomActivity).toHaveBeenCalledTimes(1);
    }
  });

  it("C10: extension_ui 待回答为 true; 回答或重启清空后 false", async () => {
    // answered
    {
      const rpc = rpcWithExtras();
      const fx = makeRouterFixture({ rpc });
      await fx.router.handleIncoming(makeMsg({ text: "hi" }));
      fx.router.handleEvent(
        { type: "extension_ui_request", id: "q1", method: "confirm", title: "T", message: "M" },
        rpc
      );
      expect(fx.router.isBridgeBusy("!dm:server")).toBe(true);
      await fx.router.handleIncoming(makeMsg({ text: "y" }));
      expect(fx.router.isBridgeBusy("!dm:server")).toBe(false);
    }
    // restart clears
    {
      const rpc = rpcWithExtras();
      const fx = makeRouterFixture({ rpc });
      await fx.router.handleIncoming(makeMsg({ text: "hi" }));
      fx.router.handleEvent(
        { type: "extension_ui_request", id: "q2", method: "input", title: "T" },
        rpc
      );
      expect(fx.router.isBridgeBusy("!dm:server")).toBe(true);
      const restartHandler = (rpc.onRestarted as ReturnType<typeof vi.fn>).mock.calls.find(
        (call) => typeof call[0] === "function"
      )?.[0] as ((rpc: PiRpc) => void) | undefined;
      expect(restartHandler).toBeTypeOf("function");
      restartHandler!(rpc);
      expect(fx.router.isBridgeBusy("!dm:server")).toBe(false);
    }
  });

  it("C11/F5: /compact 压缩中为 true, 完成后 false 并报告活动重置", async () => {
    const rpc = rpcWithExtras();
    const gate = deferred<{ kind: "ok"; result: { tokensBefore: number; summary: string } }>();
    (rpc.compact as ReturnType<typeof vi.fn>).mockReturnValue(gate.promise);
    const onRoomActivity = vi.fn();
    const fx = makeRouterFixture({ rpc, extra: { onRoomActivity } });
    const incoming = fx.router.handleIncoming(makeMsg({ text: "/compact" }));
    await flushMicrotasks();
    expect(fx.router.isBridgeBusy("!dm:server")).toBe(true);
    expect(onRoomActivity).not.toHaveBeenCalled();
    gate.resolve({ kind: "ok", result: { tokensBefore: 1, summary: "s" } });
    await incoming;
    expect(fx.router.isBridgeBusy("!dm:server")).toBe(false);
    expect(onRoomActivity).toHaveBeenCalledTimes(1);
    expect(onRoomActivity).toHaveBeenCalledWith("!dm:server");
  });

  it("C12: /recap 捕获中为 true, 结束/重置后 false; 未启动/已挂起房间 false; 不调用 getRpcForRoom/不抛错", async () => {
    const rpc = rpcWithExtras();
    const pm = makeProjectManagerStub(rpc, {
      runningRpcForRoom: vi.fn().mockReturnValue(rpc),
    });
    const fx = makeRouterFixture({ rpc, projectManager: pm });
    // Need at least RECAP_MIN_TURNS completed turns.
    for (let i = 0; i < RECAP_MIN_TURNS; i++) {
      fx.router.handleEvent({ type: "turn_end", message: { stopReason: "stop", content: [] } }, rpc);
    }
    const incoming = fx.router.handleIncoming(makeMsg({ text: "/recap" }));
    await flushMicrotasks();
    expect(fx.router.isBridgeBusy("!dm:server")).toBe(true);
    // settle the capture with a final answer
    fx.router.handleEvent(
      { type: "turn_end", message: { stopReason: "stop", content: [{ type: "text", text: "summary body" }] } },
      rpc
    );
    await incoming;
    await flushMicrotasks();
    expect(fx.router.isBridgeBusy("!dm:server")).toBe(false);
    expect(pm.getRpcForRoom).toHaveBeenCalledTimes(1); // the /recap pipeline itself, not isBridgeBusy
    (pm.getRpcForRoom as unknown as ReturnType<typeof vi.fn>).mockClear();
    expect(fx.router.isBridgeBusy("!dm:server")).toBe(false);
    expect(pm.getRpcForRoom).not.toHaveBeenCalled();

    // no running rpc / suspended room → false, no spawn
    const nonePm = makeProjectManagerStub(rpc, {
      runningRpcForRoom: vi.fn().mockReturnValue(undefined),
    });
    const fx2 = makeRouterFixture({ rpc, projectManager: nonePm });
    expect(fx2.router.isBridgeBusy("!suspended:server")).toBe(false);
    expect(nonePm.getRpcForRoom).not.toHaveBeenCalled();

    // Never throws, and a probe failure reports busy (safe side, review F5).
    const throwPm = makeProjectManagerStub(rpc, {
      runningRpcForRoom: vi.fn(() => {
        throw new Error("boom");
      }),
    });
    const fx3 = makeRouterFixture({ rpc, projectManager: throwPm });
    expect(() => fx3.router.isBridgeBusy("!dm:server")).not.toThrow();
    expect(fx3.router.isBridgeBusy("!dm:server")).toBe(true);
  });
});

describe("Router + real ProjectManager 入站租约集成 (B12j / issue #388 PR2)", () => {
  function buildIntegration() {
    const rpcs: Array<ReturnType<typeof rpcWithExtras>> = [];
    const store = new ConfigStore(
      { multiProject: true, projects: { "!proj:server": { name: "proj", workdir: "/w/proj" } } },
      () => {}
    );
    const defaultRpc = rpcWithExtras();
    const pm = new ProjectManager({
      defaultRpc: defaultRpc as unknown as PiRpc,
      baseOptions: { args: ["--continue"] },
      onRoomEvent: (_roomId, event, rpc) => {
        fx.router.handleEvent(event, rpc);
      },
      multiProject: true,
      store,
      rpcFactory: (() => {
        const rpc = rpcWithExtras();
        (rpc as unknown as Record<string, unknown>).start = vi.fn().mockResolvedValue(undefined);
        (rpc as unknown as Record<string, unknown>).stop = vi.fn().mockResolvedValue(undefined);
        rpcs.push(rpc);
        return rpc as unknown as PiRpc;
      }) as never,
    });
    const onRoomActivity = vi.fn((chatId: string) => {
      // mirror standalone wiring: activity resets scheduler clocks
      void chatId;
    });
    const fx = makeRouterFixture({
      projectManager: pm,
      store,
      channels: { "!proj:server": { enabled: true, mode: "trusted-only" } },
      extra: { onRoomActivity },
    });
    return { pm, fx, rpcs, defaultRpc, store, onRoomActivity };
  }

  const ROOM = "!proj:server";

  it("消息卡在 /interrupt 的 getState 时入站租约让自动挂起 busy; 放行后 prompt 只发给有效实例; turnStarting 保持忙直到 agent_start", async () => {
    const { pm, fx, rpcs, onRoomActivity } = buildIntegration();
    await pm.getRpcForRoom(ROOM); // spawn rpc0
    const rpc = rpcs[0]!;
    const stateGate = deferred<{ isStreaming: boolean; pendingMessageCount: number }>();
    const stateCalled = deferred<void>();
    (rpc.requireClient as ReturnType<typeof vi.fn>).mockReturnValue({
      getState: vi.fn(() => {
        stateCalled.resolve();
        return stateGate.promise;
      }),
      abort: vi.fn().mockResolvedValue(undefined),
      waitForIdle: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue({ success: true, data: { steering: [], followUp: [] } }),
      newSession: vi.fn().mockResolvedValue({ cancelled: false }),
    });
    const beforeStop = vi.fn();
    const incoming = fx.router.handleIncoming(
      makeMsg({ text: "/interrupt carry on", chatId: ROOM, isGroupChat: true, wasMentioned: true })
    );
    await stateCalled.promise;
    // The message holds the inbound lease while awaiting getState.
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");
    expect(beforeStop).not.toHaveBeenCalled();
    expect(rpc.stop).not.toHaveBeenCalled();
    stateGate.resolve({ isStreaming: false, pendingMessageCount: 0 });
    await incoming;
    expect(rpc.prompt).toHaveBeenCalledTimes(1);
    expect(onRoomActivity).toHaveBeenCalledTimes(1);

    // turnStarting lease: busy until agent_start.
    expect(await pm.autoSuspendIfIdle(ROOM, { beforeStop })).toBe("busy");
    expect(rpc.stop).not.toHaveBeenCalled();
    // The pipeline released its inbound lease, so agent_start clears the only blocker.
    fx.router.handleEvent({ type: "agent_start" }, rpc);
    expect(await pm.autoSuspendIfIdle(ROOM)).toBe("suspended");
    expect(rpc.stop).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM)).toBe(true);
  });

  it("auto 通知期间到达的消息 -> 通知后复核 busy 不停止; 消息使用同一有效实例 prompt", async () => {
    const { pm, fx, rpcs } = buildIntegration();
    await pm.getRpcForRoom(ROOM);
    const rpc = rpcs[0]!;
    const notifyStarted = deferred<void>();
    const releaseNotice = deferred<void>();
    const beforeStop = vi.fn(async () => {
      notifyStarted.resolve();
      await releaseNotice.promise;
    });
    // auto-suspend enters the gate and sits in beforeStop
    const auto = pm.autoSuspendIfIdle(ROOM, { beforeStop });
    await notifyStarted.promise;
    const incoming = fx.router.handleIncoming(
      makeMsg({ text: "wake up", chatId: ROOM, isGroupChat: true, wasMentioned: true })
    );
    await flushMicrotasks(12);
    releaseNotice.resolve();
    expect(await auto).toBe("busy");
    expect(rpc.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM)).toBe(false);
    await incoming;
    expect(rpc.prompt).toHaveBeenCalledTimes(1);
    expect(rpcs).toHaveLength(1); // no second spawn
  });

  it("auto 已在 stop await 时到达的消息等待门后重解析并启动新实例, 旧实例不收 prompt", async () => {
    const { pm, fx, rpcs } = buildIntegration();
    await pm.getRpcForRoom(ROOM);
    const oldRpc = rpcs[0]!;
    const stopGate = deferred<void>();
    (oldRpc.stop as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => stopGate.promise);
    const auto = pm.autoSuspendIfIdle(ROOM);
    await flushMicrotasks(12);
    expect(oldRpc.stop).toHaveBeenCalledTimes(1);
    const incoming = fx.router.handleIncoming(
      makeMsg({ text: "after suspend", chatId: ROOM, isGroupChat: true, wasMentioned: true })
    );
    await flushMicrotasks(12);
    stopGate.resolve();
    expect(await auto).toBe("suspended");
    await incoming;
    expect(rpcs).toHaveLength(2);
    expect(oldRpc.prompt).not.toHaveBeenCalled();
    expect(rpcs[1]!.prompt).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM)).toBe(false); // fresh spawn cleared marker
  });
});


describe("Router + ProjectManager + IdleSuspendScheduler 桥侧长命令完成重置 (F5)", () => {
  it("! 命令运行中由 isBridgeBusy 忙跳过; 完成后重置完整空闲窗口, 到期才自动挂起", async () => {
    const ROOM2 = "!f5:server";
    const MIN = 60_000;
    let now = 0;
    const rpcs: Array<ReturnType<typeof rpcWithExtras>> = [];
    const store = new ConfigStore(
      { multiProject: true, projects: { [ROOM2]: { name: "alpha", workdir: "/w/alpha" } } },
      () => {}
    );
    let routerRef: ReturnType<typeof makeRouterFixture>["router"] | undefined;
    const pm = new ProjectManager({
      defaultRpc: rpcWithExtras() as unknown as PiRpc,
      baseOptions: { args: ["--continue"] },
      onRoomEvent: (_roomId, event, rpc) => {
        routerRef?.handleEvent(event, rpc);
      },
      multiProject: true,
      store,
      rpcFactory: (() => {
        const rpc = rpcWithExtras();
        (rpc as unknown as Record<string, unknown>).start = vi.fn().mockResolvedValue(undefined);
        (rpc as unknown as Record<string, unknown>).stop = vi.fn().mockResolvedValue(undefined);
        rpcs.push(rpc);
        return rpc as unknown as PiRpc;
      }) as never,
      extraBusy: (roomId) => routerRef?.isBridgeBusy(roomId) ?? false,
    });
    const notices: string[] = [];
    const scheduler = new IdleSuspendScheduler({
      projectManager: pm,
      config: idleSuspendConfig({ idleSuspendMinutes: 1 }),
      notifyRoom: (_roomId, text) => {
        notices.push(text);
      },
      now: () => now,
      warn: () => {},
      log: () => {},
    });
    const fixture = makeRouterFixture({
      projectManager: pm,
      store,
      channels: { [ROOM2]: { enabled: true, mode: "trusted-only" } },
      extra: {
        onRoomActivity: (chatId) => scheduler.noteActivity(chatId),
        onRunSettled: (chatId) => scheduler.noteActivity(chatId),
      },
    });
    routerRef = fixture.router;

    // Start the project process with a normal prompt, then finish its turn lease.
    await fixture.router.handleIncoming(
      makeMsg({ text: "hi", chatId: ROOM2, isGroupChat: true, wasMentioned: true })
    );
    expect(rpcs).toHaveLength(1);
    fixture.router.handleEvent({ type: "agent_start" }, rpcs[0]!);
    fixture.router.handleEvent({ type: "agent_settled" }, rpcs[0]!);
    scheduler.start(); // initializes lastActivity for the running dedicated room at now=0

    // 30s before expiry, start a long `!` command.
    now = MIN - 30_000;
    const bashGate = deferred<{ output: string; exitCode: number; cancelled: boolean; truncated: boolean }>();
    (rpcs[0]!.bash as ReturnType<typeof vi.fn>).mockReturnValue(bashGate.promise);
    await fixture.router.handleIncoming(
      makeMsg({ text: "! sleep 90", chatId: ROOM2, isGroupChat: true, wasMentioned: true })
    );
    // Past the original deadline while the command still runs: extraBusy skips.
    now = MIN + 30_000;
    await scheduler.tick();
    expect(notices).toHaveLength(0);
    expect(rpcs[0]!.stop).not.toHaveBeenCalled();
    expect(pm.isSuspended(ROOM2)).toBe(false);

    // Command completes → onRoomActivity resets the full idle window from now.
    bashGate.resolve({ output: "done", exitCode: 0, cancelled: false, truncated: false });
    await flushMicrotasks(60);
    now = MIN + 30_000 + MIN - 1;
    await scheduler.tick();
    expect(rpcs[0]!.stop).not.toHaveBeenCalled();
    now += 1;
    await scheduler.tick();
    expect(notices).toHaveLength(1);
    expect(rpcs[0]!.stop).toHaveBeenCalledTimes(1);
    expect(pm.isSuspended(ROOM2)).toBe(true);
    scheduler.stop();
  });
});
