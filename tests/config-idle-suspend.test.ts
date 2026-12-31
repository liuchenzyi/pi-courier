import { afterEach, describe, expect, it } from "bun:test";
import { ConfigStore, IDLE_SUSPEND_MINUTES_DEFAULT, idleSuspendConfig } from "../src/config";
import { setLocale, t } from "../src/i18n/index";
import type { MsgBridgeConfig } from "../src/types";

/** A raw config object typed loosely: the parser must survive hand-edited JSON
 *  of any shape (issue #388 PR2). */
function cfg(value: unknown): MsgBridgeConfig {
  return value as MsgBridgeConfig;
}

afterEach(() => setLocale("zh"));

describe("idleSuspendConfig — 归一与优先级 (issue #388 PR2)", () => {
  it("A1: 缺省 {} → 关闭, perRoom 空, 无 problems", () => {
    const snap = idleSuspendConfig({});
    expect(IDLE_SUSPEND_MINUTES_DEFAULT).toBe(0);
    expect(snap.globalMinutes).toBe(0);
    expect(snap.perRoom.size).toBe(0);
    expect(snap.problems).toEqual([]);
  });

  it("A2: 全局 0 / -0 是合法关闭, 无问题", () => {
    for (const raw of [0, -0]) {
      const snap = idleSuspendConfig({ idleSuspendMinutes: raw });
      expect(snap.globalMinutes).toBe(0);
      expect(snap.problems).toEqual([]);
    }
  });

  it("A3: 全局有效值 1 / 30 / 1.9 → floor", () => {
    expect(idleSuspendConfig({ idleSuspendMinutes: 1 }).globalMinutes).toBe(1);
    expect(idleSuspendConfig({ idleSuspendMinutes: 30 }).globalMinutes).toBe(30);
    const decimal = idleSuspendConfig({ idleSuspendMinutes: 1.9 });
    expect(decimal.globalMinutes).toBe(1);
    expect(decimal.problems).toEqual([]);
  });

  it("A4: 非法全局值全部归一为 0 并记路径 idleSuspendMinutes", () => {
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
    for (const [raw, expectedValue] of invalid) {
      const snap = idleSuspendConfig({ idleSuspendMinutes: raw } as MsgBridgeConfig);
      expect(snap.globalMinutes, `raw=${String(raw)}`).toBe(0);
      expect(snap.problems, `raw=${String(raw)}`).toHaveLength(1);
      expect(snap.problems[0]!.path).toBe("idleSuspendMinutes");
      expect(snap.problems[0]!.value).toBe(expectedValue);
    }
  });

  it("A5: 项目级覆盖全局(含 0 关闭与全局 0 项目开启)", () => {
    const a = idleSuspendConfig({
      idleSuspendMinutes: 60,
      projects: {
        "!a:s": { name: "a", workdir: "/w/a", idleSuspendMinutes: 5 },
        "!b:s": { name: "b", workdir: "/w/b", idleSuspendMinutes: 0 },
        "!c:s": { name: "c", workdir: "/w/c" },
      },
    });
    expect(a.globalMinutes).toBe(60);
    expect(a.perRoom.get("!a:s")).toBe(5);
    expect(a.perRoom.get("!b:s")).toBe(0);
    expect(a.perRoom.has("!c:s")).toBe(false);
    expect(a.problems).toEqual([]);

    const b = idleSuspendConfig({
      idleSuspendMinutes: 0,
      projects: { "!a:s": { name: "a", workdir: "/w/a", idleSuspendMinutes: 5 } },
    });
    expect(b.globalMinutes).toBe(0);
    expect(b.perRoom.get("!a:s")).toBe(5);

    const c = idleSuspendConfig({
      projects: {
        "!a:s": { name: "a", workdir: "/w/a", idleSuspendMinutes: 5 },
        "!b:s": { name: "b", workdir: "/w/b" },
      },
    });
    expect(c.perRoom.get("!a:s")).toBe(5);
    expect(c.perRoom.has("!b:s")).toBe(false);
  });

  it("A6: 项目级非法值归 0 且不回落全局; path 用实际 roomId 插值", () => {
    for (const raw of ["5", -1, null, 0.5]) {
      const snap = idleSuspendConfig({
        idleSuspendMinutes: 60,
        projects: {
          "!room:server": { name: "x", workdir: "/w/x", idleSuspendMinutes: raw } as never,
        },
      });
      expect(snap.globalMinutes).toBe(60);
      expect(snap.perRoom.get("!room:server")).toBe(0);
      expect(snap.perRoom.has("!room:server")).toBe(true);
      expect(snap.problems).toHaveLength(1);
      expect(snap.problems[0]!.path).toBe("projects.!room:server:idleSuspendMinutes");
      expect(snap.problems[0]!.path).not.toContain("<roomId>");
    }
  });

  it("A7: 项目值显式 undefined 视为缺省, 继承全局(不进 perRoom)", () => {
    const snap = idleSuspendConfig({
      idleSuspendMinutes: 12,
      projects: { "!a:s": { name: "a", workdir: "/w/a", idleSuspendMinutes: undefined } },
    });
    expect(snap.perRoom.has("!a:s")).toBe(false);
    expect(snap.problems).toEqual([]);
  });

  it("A8: 快照独立 — 修改源 config / store 不影响已取得的快照", () => {
    const source: MsgBridgeConfig = {
      idleSuspendMinutes: 10,
      projects: { "!a:s": { name: "a", workdir: "/w/a", idleSuspendMinutes: 3 } },
    };
    const snap = idleSuspendConfig(source);
    source.idleSuspendMinutes = 99;
    source.projects!["!a:s"]!.idleSuspendMinutes = 77;
    expect(snap.globalMinutes).toBe(10);
    expect(snap.perRoom.get("!a:s")).toBe(3);

    const store = new ConfigStore({ idleSuspendMinutes: 4, projects: {} }, () => {});
    const storeSnap = idleSuspendConfig(store.get());
    store.update({ idleSuspendMinutes: 8 });
    expect(storeSnap.globalMinutes).toBe(4);
    expect(idleSuspendConfig(store.get()).globalMinutes).toBe(8);
  });

  it("A9: 畸形输入安全(projects 非对象/畸形条目/危险值字符串化)", () => {
    for (const projects of [null, [], "nope", 42, true]) {
      expect(() => idleSuspendConfig({ projects: projects as never })).not.toThrow();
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

    // Symbol → String(Symbol) fallback (JSON.stringify returns undefined).
    const symbolSnap = idleSuspendConfig({ idleSuspendMinutes: Symbol("x") as never });
    expect(symbolSnap.globalMinutes).toBe(0);
    expect(symbolSnap.problems[0]!.path).toBe("idleSuspendMinutes");
    expect(symbolSnap.problems[0]!.value).toBe("Symbol(x)");

    // Circular object → JSON.stringify throws → String(obj) fallback.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const circularSnap = idleSuspendConfig({ idleSuspendMinutes: circular as never });
    expect(circularSnap.problems[0]!.value).toBe("[object Object]");

    // BigInt → JSON.stringify throws → String(1n) fallback.
    const bigSnap = idleSuspendConfig({ idleSuspendMinutes: BigInt(5) as never });
    expect(bigSnap.problems[0]!.value).toBe("5");

    // Both JSON.stringify and String throw (null-prototype + throwing toJSON) → placeholder.
    const hostile = Object.create(null) as Record<string, unknown>;
    hostile.toJSON = () => {
      throw new Error("no json");
    };
    const hostileSnap = idleSuspendConfig({ idleSuspendMinutes: hostile as never });
    expect(hostileSnap.globalMinutes).toBe(0);
    expect(hostileSnap.problems[0]!.value).toBe("[unprintable]");

    // Throwing toString with no JSON representation.
    const throwingToString = {
      toJSON: () => undefined,
      toString: () => {
        throw new Error("no string");
      },
    };
    const throwingSnap = idleSuspendConfig({ idleSuspendMinutes: throwingToString as never });
    expect(throwingSnap.problems[0]!.value).toBe("[unprintable]");

    // Malformed cfg top-level (null/array/string) degrades safely.
    for (const raw of [null, [], "x", 3]) {
      expect(() => idleSuspendConfig(raw as never)).not.toThrow();
      const snap = idleSuspendConfig(raw as never);
      expect(snap.globalMinutes).toBe(0);
      expect(snap.perRoom.size).toBe(0);
    }
  });

  it("A10: startup.idleSuspend.badValue 文案 zh/en 正确插值", () => {
    setLocale("zh");
    const zhText = t("startup.idleSuspend.badValue", {
      path: "projects.!room:server:idleSuspendMinutes",
      value: '"5"',
    });
    expect(zhText).toContain("配置 projects.!room:server:idleSuspendMinutes");
    expect(zhText).toContain('「"5"」');
    expect(zhText).toContain("已按关闭处理");

    setLocale("en");
    const enText = t("startup.idleSuspend.badValue", {
      path: "projects.!room:server:idleSuspendMinutes",
      value: '"5"',
    });
    expect(enText).toContain("Config projects.!room:server:idleSuspendMinutes");
    expect(enText).toContain('""5""');
    expect(enText).toContain("treating it as off");
  });
});
