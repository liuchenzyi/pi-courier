import { describe, expect, it, vi } from "bun:test";
import { setLocale, t } from "../src/i18n/index";
import { handleSlashCommand } from "../src/rpc/command-map";
import type { PiRpc } from "../src/rpc/pi-rpc";

function makeRpc(overrides: Record<string, unknown> = {}): PiRpc {
  const rpc: Record<string, unknown> = {
    label: "p",
    restart: vi.fn().mockResolvedValue("restarted"),
    requireClient: vi.fn(() => ({
      getState: vi.fn().mockResolvedValue({ model: { id: "m" }, isStreaming: false, pendingMessageCount: 0 }),
      abort: vi.fn().mockResolvedValue(undefined),
      waitForIdle: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue({ success: true, data: { steering: [], followUp: [] } }),
    })),
    prompt: vi.fn().mockResolvedValue(undefined),
    promptQueued: vi.fn().mockResolvedValue(undefined),
    onRestarted: vi.fn(() => () => {}),
    onEvent: vi.fn(),
    ...overrides,
  };
  return rpc as unknown as PiRpc;
}

async function run(text: string, rpc: PiRpc, extra: Record<string, unknown> = {}) {
  const replies: string[] = [];
  const ctx = {
    rpc,
    reply: async (replyText: string) => {
      replies.push(replyText);
    },
    ...extra,
  };
  const handled = await handleSlashCommand(text, ctx as never);
  return { handled, replies };
}

describe("command-map /reload skipped (issue #388 PR2)", () => {
  it("单房 /reload 遇到 skipped 回 cmd.reload.skipped,不误报成功也不 requireClient 报错", async () => {
    setLocale("zh");
    const rpc = makeRpc({ restart: vi.fn().mockResolvedValue("skipped") });
    const { handled, replies } = await run("/reload", rpc);
    expect(handled).toBe(true);
    expect(replies).toEqual([t("cmd.reload.inProgress"), t("cmd.reload.skipped")]);
    expect(replies[1]).toBe("⏸️ 该房间当前没有运行中的实例(可能已挂起)，未执行重启；下一条消息会按需启动。");
    expect(rpc.requireClient).not.toHaveBeenCalled();
  });

  it("单房 /reload 正常 restarted 仍回成功(兼容 undefined 旧 fake)", async () => {
    setLocale("zh");
    const rpc = makeRpc({ restart: vi.fn().mockResolvedValue(undefined) });
    const { replies } = await run("/reload", rpc);
    expect(replies.at(-1)).toBe(t("cmd.reload.ok", { model: "m" }));
  });
});

describe("command-plane prompt failure (issue #388 PR2)", () => {
  it("/queue 文本 prompt 失败:调用 onTurnFailed 并回通用错误", async () => {
    setLocale("zh");
    const onTurnStarted = vi.fn();
    const onTurnFailed = vi.fn();
    const rpc = makeRpc({ promptQueued: vi.fn().mockRejectedValue(new Error("pipe broke")) });
    const { replies } = await run("/queue hello", rpc, { onTurnStarted, onTurnFailed });
    expect(onTurnStarted).toHaveBeenCalledTimes(1);
    expect(onTurnFailed).toHaveBeenCalledTimes(1);
    expect(replies.at(-1)).toContain("pipe broke");
  });

  it("未识别斜杠透传 prompt 失败:调用 onTurnFailed", async () => {
    const onTurnStarted = vi.fn();
    const onTurnFailed = vi.fn();
    const rpc = makeRpc({ prompt: vi.fn().mockRejectedValue(new Error("boom")) });
    const { replies } = await run("/skill:x", rpc, { onTurnStarted, onTurnFailed });
    expect(onTurnStarted).toHaveBeenCalledTimes(1);
    expect(onTurnFailed).toHaveBeenCalledTimes(1);
    expect(replies.at(-1)).toContain("boom");
  });
});
