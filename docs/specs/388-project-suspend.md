# `/pmctl suspend`(手动挂起项目进程)spec #388(PR1)

来源 issue:#388(maintainer 评审意见拆分为 PR1 手动挂起 / PR2 自动挂起 `idleSuspendMinutes`;本文只覆盖 PR1)。

## Problem Statement

多工程模式下,每个项目房有自己的 pi 子进程(懒启动)。缺一个操作员动词:让某个项目的进程停掉、但绑定和 bot 都留在房里 —— 例如省资源、例如知道这个项目这几天不碰。现状只有两个极端:

- `/pmctl rm`:进程停了,但**绑定也删了**,bot 还退房 —— 回不来。
- 什么都不做:进程占着内存,session 一直续。

`/pmctl guard`/`/pmctl mv` 已有"停进程 + 从 `projectRpcs` 删掉、下一条消息再拉起"的模式,但没有一个只做这件事、不动绑定、不动目录、不动房间的命令。

## Solution

新增 `/pmctl suspend <name|roomId>` 与 `/pmctl resume <name|roomId>`:

1. **suspend**:复用 `guard`/`mv` 的 `stopWithWarn` + delete 模式 —— 停掉该房的 PiRpc,从 `projectRpcs` 删除;绑定(projects 映射)、bot、房间、工作目录全部保留。
2. **绝不复用已停实例**:停过的 PiRpc 监听器已清空,塞回映射会静默丢掉该房的事件绑定;下一条消息必须**新建**实例,重新挂监听器、重放预设(issue #119 语义不变)。
3. **挂起状态只在内存**(in-memory `Set<roomId>`),不落盘:桥重启后本就没有任何项目进程,状态自然坍缩为"未启动" —— 无需持久化,也没有迁移。`stopAll` 的代际在清空标记后再递增一次,因此**在 wipe 期间才开始**的挂起也不会把标记写回。
4. `/pmctl list` 第三状态:`⏸️ suspended`(已挂起),与"未启动"区分 —— 操作员能看见"这是我停的,不是坏了"。
5. **忙时拒绝、且与停止原子**(评审细节 2 + PR #392 评审阻塞项 2):房间有回合在跑(`isStreaming`)或队列非空(`pendingMessageCount > 0`)时,suspend **拒绝并明确回执**("回合进行中 —— 请等待或先 /stop"),绝不静默杀死正在生成的回答和排队消息。状态读不出来时按忙处理(安全侧);busy 探测有 5 秒上限,超时同样按忙处理,避免卡死的子进程把挂起门(以及等待门的 `/pmctl rm`)无限拖住。busy 检查与 stop 共用同一把挂起锁(`suspendProjectIfIdle`:先占 `suspending` 门、再在门内读状态)—— 检查与停止之间不存在可被消息钻入的缝隙。
6. **suspend 与 spawn 串行**(评审细节 1 + PR #392 评审阻塞项 1):挂起进行中(stop 未返回)到达的房间消息,`getRpcForRoom` 先 await 房间级"suspending" promise 再重新读绑定并 spawn —— 否则自动拉起场景下会出现在同一 session dir 上双进程的竞态。等待是**循环重读**的:当前实现下 owner 先删门、waiter 后恢复,单次等待已足够;循环是防御未来「门被替换而非仅在无门时安装」的实现变化(PR2 定时器)。手动 suspend 也走同一串行门。重叠的 suspend 调用(双命令并发、未来的自动挂起定时器)复用同一在途门,不互相覆盖;所有清理只删自己拥有的条目(ownership guard)。
7. **resume**:只清挂起标记,**不主动拉起** —— 回到懒启动路径,与从未挂起的项目一致;幂等。

PR2(`idleSuspendMinutes` 自动挂起)不在本 PR 范围;但第 5、6 条的 busy 检测与串行门是它复用的地基。

## User Stories

1. As 管理房里的操作员, I want `/pmctl suspend <name>` 停掉某项目的 pi 进程但保留绑定和 bot, so that 不碰的项目不占资源,回来时发条消息就能续上。
2. As 操作员, I want `/pmctl list` 显示 `⏸️ suspended` 第三状态, so that 一眼分清"我停的"和"没启动/坏了"。
3. As 操作员, I want 忙时 suspend 被拒绝并得到明确回执, so that 正在生成的回答和排队消息不会被静默杀死。
4. As 操作员, I want 挂起后的下一条消息拉起的是全新实例, so that 事件绑定和预设不因复用已停实例而静默丢失。
5. As 操作员, I want 挂起中的消息等挂起完成后再拉起, so that 同一 session dir 永远不会出现两个进程。
6. As 操作员, I want 桥重启后挂起状态自然消失, so that 不需要清理任何持久化状态,列表口径统一为"未启动"。
7. As 操作员, I want `/pmctl resume` 清除挂起标记而不拉起进程, so that 列表立即恢复口径,进程仍走懒启动。

## Acceptance

- 单测(测试即验收,`tests/project-manager.test.ts` + `tests/pmctl-controller.test.ts`):
  - binding 保留:suspend 后 projects 映射仍在,`removeProject` 从未被调用;
  - 进程停止:stop 被调、从 map 删除、`isRunning` false、无 respawn 触发;
  - 忙时拒绝:isStreaming / pendingMessageCount>0 / 状态不可读 → 不 suspend、回执明确;busy 检查与 stop 原子(同一锁内),busy 时锁释放不停进程;busy 探测 5s 超时同样按忙拒绝并释放门;
  - 串行竞态:stop 悬挂期间到达的 `getRpcForRoom` 等待后仅 spawn 一个新实例;重叠 suspend 复用在途门,不早释放、不删非自己拥有的条目;
  - 重启窗口:stopAll 进行中才开始的一次 suspend,wipe 完成后不得补写挂起标记;
  - 重生:`getRpcForRoom` 新建实例(非复用)、监听器重挂、预设重放、挂起标记清除;
  - 列表:挂起房显示 `⏸️ suspended`,resume 后不再显示;`/pmctl show` 同口径;rm/stopAll 清标记;
  - 未启动房 suspend 幂等(只标记不 spawn);未知目标回 `notFound` 不崩。
- 用户可见文案双表同步(`src/i18n/zh.ts` 键集基准,`en.ts` 镜像)。

---

# PR2:自动挂起 `idleSuspendMinutes`(issue #388)

来源:issue #388 维护者评论(2026-12-03)确认的 PR2 范围。本节在 PR1 规格之后追加,PR1 原文保留不动。

## Problem Statement

PR1 解决了"操作员主动停掉某个项目的进程"的手动缺口,但多项目部署的稳态问题仍在:每个收到过消息的项目房都会永远保留一个 `pi --mode rpc` 子进程(issue 实测约 220 MB RSS/空闲子进程),没人聊的项目也不会自己释放。手动 `/pmctl suspend` 要求操作员记得去管理房敲命令;需要一个配置驱动的自动挂起:**房间连续 `idleSuspendMinutes` 分钟没有活动时,自动走 PR1 的唯一挂起路径停掉该项目自己的专用进程,保留绑定和 bot,下一条消息懒启动并延续会话**。

PR1 已提供的可复用地基(见 `src/rpc/project-manager.ts`):

- 唯一的忙检查与停止路径 `suspendProjectIfIdle`(`src/rpc/project-manager.ts:539-585`),内部 `isRoomBusy`(`:615-638`)有 5 秒探测上限、不可读按忙;
- 房间级挂起串行门 `suspending: Map<string, Promise<...>>`(`:148`),`getRpcForRoom` 在门后重读绑定再 spawn(`:184-209`);
- 内存挂起标记 `suspended: Set<string>`(`:153`),`stopAll` 用 `suspendGeneration` 双层代次防迟到写回(`:750-772`);
- `stopWithWarn` + `projectRpcs.delete` 的停止模式(`:273-277`),`stopAll` 清空状态;
- `/pmctl list`/`show` 已能显示 `⏸️ suspended`(`src/rpc/pmctl-controller.ts:453-523`)。

PR2 不改这些语义,只在其上加配置解析、空闲计时、房间通知与调度器。

## Solution(总览)

1. **配置**:新增全局 `idleSuspendMinutes` 与项目级 `projects[roomId].idleSuspendMinutes`。缺省/`0` = 关闭,默认关闭;项目级覆盖全局(项目级 `0` 可单独关闭全局开启的项目);启动时快照,改配置后重启生效。非法值统一归一为 `0`(关闭),启动时告警一次,不崩溃、不误开启。
2. **空闲计时**:新模块 `IdleSuspendScheduler` 在内存维护 `lastActivity: Map<roomId, ms>`。重置点固定为:
   - 被接受的入站消息(router 新增 `onRoomActivity` 钩子:结果为 `accepted: true` 或本次消息经 `onTurnStarted` 启动了 prompt/turn;不再以 `executed: true` 泛化判定,见 §4);
   - 一轮回答结束(run settled:router 现有 `onRunSettled` 的两个收尾点 `agent_end(willRetry !== true)` / `agent_settled`);
   - 项目进程新启动(spawn 握手成功)、重启开始(`"restarting"`)与重启完成(`onRestarted` → `"restarted"`;覆盖 `/reload`、`/reload all`、登录后 `restartIdleRpcs`、L4 自动拉起);
   - 调度器 `start()` 启动时对已在运行的专用进程初始化;扫描时若遇到运行中但尚无时间戳的房间,也初始化为当前时刻并跳过本轮(防御性兜底)。`noteActivity` 在调度器未 `start()` 或已 `stop()` 后为 no-op,迟到回调不会重新写入已清理的状态。
3. **到期扫描**:单一定时器每 30 秒扫描(默认 `IDLE_SUSPEND_SWEEP_MS = 30_000`),只考察 `usesDedicatedProcess(roomId) && isRunning(roomId) && !isSuspended(roomId) && !isSuspending(roomId)` 的房间;只对**项目自己的、当前正在运行的专用进程**执行,绝不碰共享默认进程,不调用 `getRpcForRoom`(不拉从未启动的房间),也不把从未启动/手动挂起未运行/已停止的房间标成已挂起。调度器对单个房间的尝试设有总超时(`IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS = 60_000`),不会让单房卡死全局扫描。调度器持有 `generation`/尝试 token:`stop()`/`clearAll()` 递增 generation 并取消在途尝试;`autoSuspendIfIdle` 通过 `shouldContinue` 在通知前、通知后、停止前复核 token,`stop()` 后旧 tick 不再发通知、不停止、不写 `retryAfter`/`lastActivity`(见 §3、D2)。
4. **忙跳过与 prompt 串行**:扫描进入 PR1 同一把房间串行门后做 `isRoomBusy` + 桥侧 `extraBusy` + **入站 pipeline 租约/待启动回合租约**探测;`isStreaming`、`pendingMessageCount > 0`、状态不可读或 5 秒超时,桥侧在途工作(`!`/`/bash`、`/recap`、`/compact`、待回答的 extension_ui 提问),或该房有已通过 `roomBinding`、尚未结束的入站消息/刚发出尚未收到 `agent_start` 的 prompt,任一为忙 → 本轮跳过(不通知、不停止、不写挂起标记、不改空闲时钟),下一轮再试;**通知后还要重新执行完整忙碌探测**(覆盖通知 10 秒窗口里刚进入的 prompt/长命令),变忙 → `"busy"` 不停止。`roomBinding` 在解析 rpc **之前**登记入站租约,消息在 `handleIncoming` 结束释放;prompt 发送前登记待启动回合租约,`agent_start`/`agent_settled`/失败/30s 超时清理;旧 pipeline 缓存的 rpc 若在挂起门后失效,必须重新解析新实例(见 §4/§2)。长回合结束后由 run settled 重置完整空闲窗口,不会刚结束就被挂起。
5. **挂起前通知**:在门内确认不忙之后、停止进程之前,经注入的 `notifyRoom` 向房间发一条 `🛌 ... 已闲置 N 分钟，自动挂起 ...` 通知。通知 best-effort:异常、拒绝或 10 秒超时(`IDLE_SUSPEND_NOTICE_TIMEOUT_MS = 10_000`)只记 warn,绝不阻止挂起;仅门所有者、确实要停止运行的进程时发一次,重叠调用/重复扫描不会重复通知。**stop 失败重试不重复发通知**:调度器记住本空闲周期已通知的房间,失败冷却后重试时只尝试停止、不再发第二次通知;`noteActivity`/重启/`clearAll` 清除该记录。
6. **复用唯一挂起路径**:`autoSuspendIfIdle` 与 `suspendProjectIfIdle` 共用同一房间串行门 `suspending`、`isRoomBusy`、停止路径、`projectRpcs.delete`、ownership guard、generation guard 和 `suspended` 标记;绑定、bot、房间、目录保留;`/pmctl list` 状态、下一条消息懒启动 + `--continue` 会话延续、预设重放全部沿用 PR1。**停止失败安全语义**:所有 stop 走 30s 有界的 `stopRpcChecked`;失败/超时绝不把已清空监听器的实例留在 `projectRpcs` 供复用——把该实例移出映射并放入 `stopFailed` 隔离区,迟到 stop 完成/失败都有确定的隔离与清理规则,下一条消息不得复用旧实例。
7. **生命周期并发与清理**(评审阻断项修订):引入房间级 **生命周期 epoch**、**pending 计数/尾链**与统一房间串行门;`guard`/`mv`/`restart`(含 L4 自动拉起)/`rm`/`stopAll` 与自动/手动挂起参与同一套串行约束——同一房间任何时刻最多一个 stop/restart/挂起决策在飞。自动挂起在入口、忙检查后、通知后、再次忙检查后、stop 完成后、写挂起标记前多次复核 epoch/绑定/代次/实例所有权/token;任何重叠的 guard/mv/restart/rm/stopAll 都使自动挂起按 `"skipped"` 退出,不写标记、不覆盖其它操作的清理。`restart()` 返回 `"restarted" | "skipped"`,调用方(`/reload`、`/reload all`、登录摘要)如实报告跳过;`stopAll` 失败实例也进 `stopFailed` 隔离区。`rm` 对在途通知的等待是有界等待(见并发章节)。`/pmctl rm` 调 `forget(roomId)`;`stopAll` 清空调度器内存状态;桥重启过程内存自然为空(无持久化);`stop()` 清定时器与所有内存状态、递增 generation 使在途尝试失效且幂等;定时器 `unref()`,不拖住进程退出;挂起后 `forget(roomId)`。
8. **i18n 与文档**:新增中英双表文案(`src/i18n/zh.ts` 为键集基准,`en.ts` 镜像):`idleSuspend.announce`、`startup.idleSuspend.badValue`、`idleSuspend.stopPending`、`pmctl.suspend.failed`、`cmd.reload.skipped`;README 双语说明配置语义、优先级、非法值与行为;调度器日志使用固定前缀 `[idle-suspend]`,自动停止日志包含 `idle timeout` 标记。

## 配置模型

### 字段与类型

`src/types.ts`:

- `MsgBridgeConfig.idleSuspendMinutes?: number` — 全局默认,单位分钟;缺省/`0` = 关闭;默认关闭。
- `ProjectConfig.idleSuspendMinutes?: number` — 项目级覆盖,单位分钟;缺省 = 继承全局;`0` = 该项目关闭(即使全局开启);任何非 `undefined` 的非法值按 `0` 处理,不回落全局。

两字段都为手编配置、**不进 setup 向导**,与 `bashTimeoutMinutes` / `resilience.*` 同策略。

### 优先级与取值规则

从高到低:

1. **项目级 `projects[roomId].idleSuspendMinutes`** 存在(own key 且值不为 `undefined`)→ 以项目级原始值为准归一;即使归一结果是 `0`(显式关闭或非法值),也不回落全局。
2. **全局 `idleSuspendMinutes`** 存在 → 归一。
3. 都缺省 → `0`(关闭)。

生效值 `minutes` 的归一规则(`src/config.ts`,建议导出常量 `IDLE_SUSPEND_MINUTES_DEFAULT = 0`):

| 原始输入 | 归一结果 | 说明 |
|---|---|---|
| 缺省 / `undefined` | 未设置(继承上一层;全局最终 `0`) | `0`/缺省 = 关闭 |
| `0` / `-0` | `0`(合法,关闭) | 项目级 `0` 可覆盖全局关闭 |
| 有限数字 `v >= 1` 且 `Math.floor(v) * 60_000` 为有限数 | `Math.floor(v)` | 小数向下取整,如 `1.9 → 1` |
| `0 < v < 1` | `0`(非法,关闭) | 不产生亚分钟/0ms 计时,不误开启 |
| 负数、`NaN`、`±Infinity`、非数字(字符串/布尔/数组/对象/`null`)、溢出值 | `0`(非法,关闭) | 启动告警一次;项目级非法值覆盖全局为关闭 |

与现有派生函数一致,配置解释收在 `src/config.ts` 单一出口,不在调度器或 ProjectManager 里重复手写。

### 关键函数与启动快照

建议 `src/config.ts` 新增:

```ts
export const IDLE_SUSPEND_MINUTES_DEFAULT = 0;

export interface IdleSuspendProblem {
  path: string;      // "idleSuspendMinutes" 或实际 roomId 拼成的 "projects.!room:server:idleSuspendMinutes"
  value: string;     // 原始值的稳定、安全字符串表示(见下,永不抛)
}

export interface IdleSuspendConfig {
  globalMinutes: number;
  perRoom: Map<string, number>; // 仅含启动快照中显式配置的项目键(含归一为 0 的项)
  problems: IdleSuspendProblem[];
}

export function idleSuspendConfig(cfg: MsgBridgeConfig): IdleSuspendConfig;
```

- `idleSuspendConfig(cfg)` 对全局与 `cfg.projects` 全部条目做上述归一,返回独立快照与问题列表;纯函数、绝不抛错。`cfg`、`cfg.projects` 为 `null`/数组/字符串/非对象时必须安全降级(视为无项目/无值或相应 problem),不能因手编畸形配置崩溃。
- `IdleSuspendProblem.path` 使用**实际 roomId** 直接插值,格式与 `presetProblems` 同源:全局为 `"idleSuspendMinutes"`,项目级为 `projects.${roomId}:idleSuspendMinutes`(例如 `projects.!room:server:idleSuspendMinutes`),不写成字面 `<roomId>` 占位。
- `IdleSuspendProblem.value` 经安全的稳定字符串化生成:优先 `JSON.stringify(raw)`;`undefined`/`BigInt`/`Symbol`/循环引用/`JSON.stringify` 抛错或返回 `undefined` 时回退为 `String(raw)` 并承载 try/catch;若 `String(raw)` 自身也抛错(无原型对象、自定义 `toString` 抛错),最终返回固定占位串 `"[unprintable]"`,保证任何输入(包括测试里强转的 Symbol、循环对象、抛错 toString)都不抛错、格式可断言。
- 调度器只看这个快照,不在 tick 中读 `ConfigStore`;因此**改配置后必须重启生效**,与 `multiProject` / `resilience.*` 等配置一致。
- 运行时新增的项目(如 `/pmctl new`)不在启动快照的 `perRoom` 中 → 使用快照的 `globalMinutes`;启动快照中已有项目键则沿用其覆盖值(含 `0`/非法→`0`)。
- `standalone.ts` 启动时(现有 `presetProblems(store.get())` 循环附近)取一次快照;对每个 problem 用 `t("startup.idleSuspend.badValue", { path, value })` 打一行 warn,然后把同一快照交给调度器。`main()` 含单实例锁/控制口/信号处理/process.exit 等副作用且无既有单测夹具,因此**不写针对 `main()` 的单测**;问题列表与文案翻译用纯函数/单测覆盖,实际启动日志在真机场景 D 验收(见后)。
- 兼容说明:`ConfigStore.update()` 运行时修改此字段不改变已启动调度器的行为(restart-to-apply);测试要覆盖"快照后修改 store 不生效"的语义,或在重启构造新调度器后才生效。

## 模块边界与关键符号

### 1. `src/config.ts` 与 `src/types.ts`

- 只负责配置类型、单点归一、快照与 problems;不依赖 ProjectManager、router 或定时器。
- `types.ts` 的两处字段注释写明:0/缺省关闭、项目级覆盖、非法值视为关闭、手编配置重启生效。
- 不修改 `presetProblems` 的既有返回形状,避免影响现有预设校验消费方。

### 2. `src/rpc/project-manager.ts` + `src/rpc/pi-rpc.ts` + `src/rpc/pmctl-controller.ts`(自动挂起决策、生命周期 epoch、prompt 租约与隔离止损)

**新增/调整的公开接口与常量**:

```ts
export type AutoSuspendOutcome = "suspended" | "busy" | "skipped" | "failed";
export type ManualSuspendOutcome = "suspended" | "busy" | "failed";
export const IDLE_SUSPEND_NOTICE_TIMEOUT_MS = 10_000;
export const IDLE_SUSPEND_STOP_TIMEOUT_MS = 30_000;
export const IDLE_SUSPEND_RETRY_MS = 60_000;
export const TURN_START_LEASE_MS = 30_000;

// 手动入口:成功/忙语义不变,新增失败回执(见 stop 隔离)
async suspendProjectIfIdle(roomId: string): Promise<ManualSuspendOutcome>;

// 自动入口:token 可取消 + 通知前后双重复核
async autoSuspendIfIdle(
  roomId: string,
  opts?: {
    beforeStop?: () => Promise<void> | void;
    shouldContinue?: () => boolean; // 调度器 generation/取消 token
  }
): Promise<AutoSuspendOutcome>;

// prompt/入站 pipeline 与挂起门的握手(见下)
enterRoomInbound(roomId: string): void;
leaveRoomInbound(roomId: string): void;
noteTurnStarting(roomId: string): void;
clearTurnStarting(roomId: string): void;
```

**房间级生命周期串行化(评审阻断项的核心修法)**:

- 把现有 `suspending: Map<string, Promise<...>>` 扩展为**房间生命周期门**:挂起决策(手动/自动)、`setProjectGuard`、`updateProjectWorkdir`、项目进程 `restart` 的 stop/start 段、`removeProject` 的停止段都参与同一房间串行约束;同一房间任何时刻最多一个 stop/restart/挂起决策在飞。
- 新增 `private lifecycleEpoch = new Map<string, number>()`:每个房间一个单调 epoch,以下时刻**同步**递增:
  - `setProjectGuard` / `updateProjectWorkdir` 入口(在等待门之前);
  - 项目进程启动/重启开始(含 L4 自动拉起)、`removeProject` 入口、`spawnProjectRpc` 安装新实例、`stopAll` 开始与擦除后;
  - 自动挂起在门入口捕获 `epoch` + `generation = suspendGeneration`;在**忙检查后、通知后、再次忙检查后、stop 完成后写标记前**都重新核对 `epoch`、`generation`、绑定仍在、`usesDedicatedProcess`、`projectRpcs.get(roomId) === rpc`。
  - **清理**:`removeProject` 结束时删除该 room 的 epoch 条目;`stopAll` 结束时清空 `lifecycleEpoch`;防止长期运行 map 无界累积。
- **pending 计数/尾链(避免布尔值被先完成者清零)**:`private lifecyclePending = new Map<string, { count: number; tail: Promise<void> }>()`。`guard`/`mv`/`restart` 入口同步取得自己的 ticket(`count++`,登记 `tail`),`finally` 只释放自己的 ticket(`count--`;count=0 才删 map 条目/清 tail);`getRpcForRoom`、`removeProject`、`resumeProject`、自动挂起入口等待整个 `tail`(有界)并检查 `count>0`。**获取自身门的原子循环**:先等待当前 `suspending` 门与 `tail`;在同一个无 await 的同步段里确认 `suspending.get(roomId)` 仍为空后 `set` 自己的 promise;若发现已被别的操作安装则回到等待循环。旧 ownership guard 仍只在 `suspending.get===run` 时删除,绝不覆盖别人的门。`guard`/`mv` 仍保持现有"同步写绑定、再停旧实例"的顺序(保证 PR1 `mv while message waits` 测试中等待消息重读到新 workdir 的语义)。
- **guard/mv(明确可确定性验收,含失败处理)**:
  - 入口同步 bump epoch + pending ticket + 同步更新 `projects`(不破坏现有行为);
  - 等待当前在途门与 tail 后在自身门内停止旧实例;仅当 `projectRpcs.get(roomId) === old` 才调用停止(被在途挂起先停掉/删掉时跳过重复 stop),停止有 30s 上限(`stopRpcChecked`),ownership guard 删除仍归自己拥有的实例;
  - 若自动挂起已在忙检查或通知中,它看到 epoch 变化后返回 `"skipped"`、不通知/不停止/不标记;若自动挂起已在 stop await 中,它等停止完成、删除自己拥有的旧实例、看到 epoch 变化后返回 `"skipped"` 不写标记;guard/mv 随后在门内看到已无该实例,跳过重复 stop 并保留新绑定,消息在门与 pending 释放后按新 workdir/guard 启动;
  - **停止失败**:与自动挂起同一 `quarantineStoppedInstance` 规则——旧实例移出 `projectRpcs` 进 `stopFailed`,不删除/不复用/不制造第二个进程;迟到 stop 成功后清除隔离,下次消息按新 workdir/guard 启动全新实例;迟到失败或超时未决时 `getRpcForRoom` 抛出 `t("idleSuspend.stopPending")` 拒绝启动(安全侧,不双进程),直到重启清空内存或迟到 stop 成功。
- **restart(评审阻断项:同对象 `PiRpc.restart()` 身份不变 + 跳过可见性)**:
  - `PiRpcOptions` 新增可选 `restartHook?: (rpc: PiRpc, run: () => Promise<"restarted">) => Promise<"restarted" | "skipped">`;`PiRpc.restartInternal` 包住整段 `drainInFlight + stop + start + restartListeners` 并返回 `"restarted" | "skipped"`;`restart()` 签名改为 `Promise<"restarted" | "skipped">`,L4 自动拉起经同一 `restartInternal` 也经过 hook(默认无 hook 时返回 `"restarted"`,普通 rpc/既有调用忽略返回值仍逐字节兼容)。`restartInternal` 的 restartListeners 仍在成功后触发。
  - `spawnProjectRpc` 为项目 rpc 传 `restartHook: (target, run) => this.runProjectRestart(roomId, target, run)`。`runProjectRestart`:
    1. 同步 bump epoch + pending ticket;
    2. 等待已有门/tail 释放后以原子循环安装自身门(对挂起 rider 结果 `"skipped"`),避免自动挂起/消息在重启 stop/start 期间穿插;
    3. 门内复核绑定仍在且 `projectRpcs.get(roomId) === rpc`;若自动挂起/rm 已先停止并删除实例 → **不执行 `run()`**,返回 `"skipped"`(不复活已挂起进程,不产生孤儿/第二进程);
    4. 否则先发 `onProcessLifecycle(roomId, "restarting")`,再 `await run()`;成功后既有 `rpc.onRestarted` 回调发 `"restarted"` 并重放预设;无论成败 `finally` 释放门与 pending;返回 `run()` 的结果。
  - **调用方如实报告 skipped**(不可再把 skipped 当 restarted):
    - `restartIdleRpcs(rpcs)` 读取 `const outcome = await rpc.restart()`;`outcome === "skipped"` → `result.skipped.push(name)`,否则 `result.restarted.push(name)`(兼容旧 fake 返回 `undefined` 视作 restarted);`/reload all` 与登录成功摘要经 `formatReloadAllResult` 显示跳过,`tests/headless-login.test.ts`/命令测试补 skipped 用例。
    - 单房 `/reload` 在 `command-map.ts`:若 `outcome === "skipped"` 回执 `t("cmd.reload.skipped")`(不再调用 `requireClient().getState()` 时报错,口径一致);其余仍走成功/失败逻辑。
    - L4 自动拉起若 hook 返回 skipped 只记 debug/warn(进程已被挂起/移除),不报错、不复活。
- **prompt 串行与入站租约(新阻断项修法)**:
  - `ProjectManager` 维护 `private inboundRooms = new Map<string, number>()`(在途入站 pipeline 计数)与 `private turnStarting = new Map<string, number>()`(已发出 prompt/命令面 turn 启动但尚未收到 `agent_start` 的房 → 时间戳)。提供 `enterRoomInbound`/`leaveRoomInbound`、`noteTurnStarting`/`clearTurnStarting`。
  - Router `roomBinding` 阶段在 `await ctx.roomRpc()` **之前**调用 `projectManager.enterRoomInbound(msg.chatId)`;`handleIncoming` 的 `finally` 对已登记的房间调用 `leaveRoomInbound`。这样:`getRpcForRoom` 等待挂起门后再解析 rpc,缓存旧 rpc 的 pipeline 不再能钻进检查→停止窗口;若自动挂起正在通知,入站租约使通知后的忙碌复核判忙并跳过停止。
  - Prompt 握手:prompt 阶段在 `rpc.prompt` 前(以及命令面 `/queue` 有参、`/interrupt` 的 prompt 前、未识别斜杠透传前,统一经 `onTurnStarted` 回调)调用 `projectManager.noteTurnStarting(chatId)`;`clearTurnStarting` 在 `agent_start`/`agent_settled` 事件(router `handleEvent` 按房间)或 prompt 抛错/失败时调用;另设 `TURN_START_LEASE_MS = 30_000` 过期兜底,防止异常丢事件永久占忙。`/interrupt` 在 await `getState`/`abort`/`waitForIdle` 期间由 inbound 租约覆盖,不会在准备阶段被停。
  - **重新解析**:若消息在 `roomBinding` 阶段等待过挂起门(自动挂起已停止旧实例),`getRpcForRoom` 返回的是门后新建实例;prompt/命令面只用缓存 `rpcOnce` 中该新实例。禁止对已停止/已替换的旧实例发 prompt。
  - **自动挂起忙碌判定**两次执行:`isRoomAutoBusy(roomId)` = `isRoomBusy(roomId)`(Pi 状态/5s/不可读) + `extraBusy(roomId)`(桥侧四类) + `inboundRooms>0` + 新鲜 `turnStarting`;第 3 步(通知前)与第 6 步(通知后、停止前)**都**调用完整 `isRoomAutoBusy`;通知后若变忙 → 返回 `"busy"`,不停止不标记(通知可能已发出,由下一次空闲周期/活动重置处理;不再重复当前停止)。
- **stopAll**:
  - 入口同步 `suspendGeneration++`、置 `wiping = true`;自动挂起入口看到 `wiping` 直接返回 `"skipped"`(手动 PR1 路径保持原语义);
  - 对每个房间等待在途门与 pending(等待有界:忙 5s + 通知 10s + stop 30s 等)后再停止剩余实例;使用有界 `stopRpcChecked`;成功则 ownership delete;失败则按 `quarantineStoppedInstance` 移入 `stopFailed`(不把失败算入"不双重 spawn"的保证,后续 spawn 被隔离挡住直到迟到 stop 成功或重启),随后 `projectRpcs.clear()`、`suspended.clear()`、第二次 `suspendGeneration++`、`lifecycleEpoch.clear()`、`wiping = false`,再调用 `onStopAll`。`stopFailed` 条目**不随 stopAll 清空**(桥真实重启由新进程清空;同进程里防止旧进程仍活着时再 spawn)。`!wiping` 入口阻断自动挂起,停止成功后不再并发调用同一 `rpc.stop()`。
- **停止结果、超时与 `stopFailed` 隔离(新阻断项修法)**:
  - 新增私有 `stopRpcChecked(rpc)`——**所有**挂起(手动/自动)、guard、mv、remove、stopAll 共用:与 `rpc.stop()` 竞速 `IDLE_SUSPEND_STOP_TIMEOUT_MS`(30s,timer 清理);返回 `{ status: "stopped" | "failed", settled: Promise<"stopped" | "failed"> }`;底层 `settled` 由原始 `rpc.stop()` 落定(成功/失败,挂 `.catch` 防迟到 unhandled rejection)并带超时 `Promise.race` 判断。
  - `private stopFailed = new Map<string, { rpc: PiRpc; state: "pending" | "failed"; settled: Promise<"stopped" | "failed"> }>()`;`quarantineStoppedInstance(roomId, rpc, settled)`:
    1. 若 `projectRpcs.get(roomId) === rpc` 则立即 `delete`(绝不复用已清空监听器的实例;`isRunning` 变 false);
    2. 写入/保留 `stopFailed.set(roomId, { rpc, state: "pending", settled })`;`settled.then(status => ...)`:
       - 迟到 `"stopped"` → 若条目仍是该 rpc,`stopFailed.delete(roomId)`;下次消息 `getRpcForRoom` 新建全新的 PiRpc(重挂监听器 + 重放预设),旧实例从不复用;
       - 迟到 `"failed"` → 条目改 `state:"failed"` 并 warn 记录(保持隔离,阻止新 spawn 直到重启清空内存);
    3. 失败路径不写 `suspended` 标记。
  - `getRpcForRoom` / `spawnProjectRpc`:在门与 pending 后先检查 `stopFailed.get(roomId)`:存在则等待其 `settled` 至多 `IDLE_SUSPEND_STOP_TIMEOUT_MS`(有界);若期间 `"stopped"` 已清除隔离 → 继续正常 spawn 新实例;若超时/`"failed"` → 抛出 `new Error(t("idleSuspend.stopPending"))`,不 spawn、不复用旧实例(安全侧,宁可房间提示启动失败也不出双进程)。
  - 手动 `suspendProjectIfIdle`:同样走门/epoch/`stopRpcChecked`;遇到 `stopFailed` 条目返回 `"failed"`(不标记);停止失败/超时调用 quarantine、返回 `"failed"`;controller 在 `suspend` 中遇到 `"failed"` 回执 `t("pmctl.suspend.failed", { name })`(新增文案,见 §6),其余 PR1 `suspended`/`busy` 行为不变。
  - 自动挂起:`"failed"` 时不再保留死实例在 `projectRpcs`,也不标记;房间进入 `stopFailed` 隔离,返回 `"failed"`;调度器冷却 60s 且不会重复通知(见 §3/§7)。
  - `guard`/`mv`/`removeProject`/`stopAll` 的失败同样走 `quarantineStoppedInstance`,不再出现"旧进程可能活着 + 映射已删 + 下一条消息 spawn 第二实例"的路径;成功时保持 PR1 清理语义。
- **`autoSuspendIfIdle` 完整顺序**:
  - 入口:`shouldContinue?.() === false`(调度器已 stop/超时/代次失效)或 `wiping` 或该房 `lifecyclePending` → `"skipped"`;若已有在途门 → 返回 owner 结果(`suspended`/`busy`/`skipped`/`failed`),**不调用 `beforeStop`**(不重复通知;手动 owner 已在管理房回执);
  - owner 在门内:
    1. 捕获 `generation`、`epoch`;
    2. 前置检查:`projectMap()[roomId]`、`usesDedicatedProcess(roomId)`、`projectRpcs.get(roomId)`;任一不满足 → `"skipped"`(不通知/不标记,未启动房永不标记);
    3. 忙碌检查:`isRoomAutoBusy(roomId)` 为忙(含不可读/5s 超时/extraBusy/inbound/turnStarting) → `"busy"`;`isRoomBusy` 返回 `undefined`(探测中进程消失)→ `"skipped"`;
    4. 复核 `shouldContinue`、`epoch`/`generation`/绑定/`usesDedicatedProcess`/`projectRpcs.get === rpc`/`lifecyclePending`/`wiping`;不满足 → `"skipped"`;
    5. **通知**:再次确认 `shouldContinue` 后调用 `beforeStop`;try/catch 同步异常/rejection + `IDLE_SUSPEND_NOTICE_TIMEOUT_MS` 超时;超时/失败 warn 后**继续**停止;若 `shouldContinue` 在通知期间变 false → 返回 `"skipped"`,不停止不标记;
    6. 通知后再执行:**(a)** `shouldContinue` 复核;**(b)** 第 4 步完整生命周期复核;**(c)** **重新执行 `isRoomAutoBusy` 忙碌探测**(覆盖通知期间进入的 prompt/长命令);任一不满足 → `"busy"`/`"skipped"`,不停止不标记;
    7. 记录自动停止日志(含固定标记 `idle timeout`),`const stop = await this.stopRpcChecked(rpc)`;若 `stop.status === "failed"` → `quarantineStoppedInstance`、不标记、返回 `"failed"`;
    8. `stop.status === "stopped"`:若 `projectRpcs.get(roomId) === rpc` 则 `delete`(删除已停旧实例;即使 epoch 已变也安全——其它操作在门内复核);仅当 `shouldContinue()` 仍真、绑定仍在、`generation === suspendGeneration`、`epoch` 未变、`usesDedicatedProcess` 仍真、`!wiping` 时 `suspended.add(roomId)` 并返回 `"suspended"`;否则返回 `"skipped"`(不写标记)。
  - `autoSuspendIfIdle` 对未启动房永远 `"skipped"`;只在"确实停止了自己当前拥有的运行中专用实例且期间无生命周期变更/token 未失效"时返回 `"suspended"`。
- **`suspendProjectIfIdle` 手动路径**:
  - rider 若遇到 owner 返回 `"skipped"`/`"failed"`(guard/mv/restart/自动失败占门),循环等待门释放后按手动语义重新决策;自身 stop 失败/超时按上面 quarantine 返回 `"failed"`,不写标记。
- **`extraBusy` 与入站租约边界**:
  - `ProjectManagerOptions.extraBusy?: (roomId: string) => boolean`;自动路径门内调用;返回 true 或抛错按忙处理。组合根接 router `isBridgeBusy(roomId)`(显式四类:`!`/`/bash`、`/recap`、`/compact`、extension_ui 待答)。`inboundRooms`/`turnStarting` 覆盖整个入站 pipeline(含 `/new`、`/model`、`/sessions` 等在被 `handleIncoming` await 期间;以及 prompt 发出到 `agent_start` 窗口);**明确边界**:脱离 pipeline 且未登记者(例如外部 TUI 操作)不在桥侧忙保证范围内,仍由 Pi `getState` 尽量覆盖。`/compact` 等由于其 `handleSlashCommand` 在 router 内被 await,inbound 租约已原子覆盖,`isBridgeBusy` 四类是跨出 pipeline 持续工作的补充。
- **`ProjectManagerOptions` 其它注入缝**:
  - `onProcessLifecycle?: (roomId: string, event: "started" | "restarting" | "restarted") => void;`
    - `spawnProjectRpc` 在 `await rpc.start()` 成功后、`applyPresets` 前发 `"started"`;
    - `runProjectRestart` 在调用真实 `run()` 前发 `"restarting"`;
    - `spawnProjectRpc` 的 `rpc.onRestarted` 回调入口发 `"restarted"`(覆盖 `/reload`、`/reload all`、登录、L4 自动拉起;新进程就绪后);
    - 回调抛错只 warn,不得破坏进程启动/重启。
  - `onStopAll?: () => void;` — `stopAll()` 在 `suspended.clear()` 与最后 `suspendGeneration++` 之后同步调用;抛错只 warn,不得破坏 stopAll。
- 保留 PR1 的所有清理与保护:`removeProject` 同步删绑定/标记并等待门与 pending;`resumeProject` 等待门与 pending 后删标记;`sessionDirFor`/预设/重生逻辑不变;`allRpcs`/`roomForRpc` 不变;`stopAll` 代次保护继续让迟到自动挂起无法写回标记。
- 不在这里读配置、不建定时器、不发房间通知文本(通知文本与发送由调度器注入)。

### 3. 新模块 `src/rpc/idle-suspend.ts`(空闲扫描调度器)

建议类名 `IdleSuspendScheduler`;只负责时间与扫描,不直接碰 PiRpc/ProjectManager 内部字段。

```ts
export const IDLE_SUSPEND_SWEEP_MS = 30_000;         // 扫描节拍,到期后最多延迟一个节拍
export const IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS = 60_000; // 单房一次尝试总上限,防 tick 被卡死
export const IDLE_SUSPEND_LOG_PREFIX = "[idle-suspend]";

export interface IdleSuspendSchedulerDeps {
  projectManager: ProjectManager; // 只用公开方法
  config: IdleSuspendConfig;      // 启动快照(restart-to-apply)
  notifyRoom: (roomId: string, text: string) => Promise<void> | void; // best-effort 注入
  now?: () => number;             // 默认 Date.now
  intervalMs?: number;            // 默认 IDLE_SUSPEND_SWEEP_MS;测试可调
  warn?: (message: string) => void; // 默认 logger.warn;输出保留 [idle-suspend] 前缀
  log?: (message: string) => void;  // 默认 logger.info;输出保留 [idle-suspend] 前缀
}

export class IdleSuspendScheduler {
  start(): void;
  stop(): void;
  isStarted(): boolean;           // 测试可观测定时器生命周期,无需访问私有 timer
  async tick(): Promise<void>;
  noteActivity(roomId: string): void;
  forget(roomId: string): void;
  clearAll(): void;
}
```

**字段与生命周期**:

- `private lastActivity = new Map<string, number>()` — roomId → 最近活动时刻(ms)。
- `private retryAfter = new Map<string, number>()` — 上次自动挂起返回 `"failed"` 的房间专用冷却截止时刻(防每 30s 重试风暴);`noteActivity`/生命周期重置/`forget`/`clearAll` 清除对应项。
- `private notified = new Set<string>()` — 本空闲周期已发过自动挂起通知的房间;stop 失败重试时不再重复通知;`noteActivity`/生命周期重置/`forget`/`clearAll` 清除。
- `private generation = 0`;**每次 `start()`、`stop()`、`clearAll()` 递增**;`private attempts = new Set<{ roomId: string; generation: number; cancelled: boolean }>()` — 每个在途 `autoSuspendIfIdle` 尝试登记一个 token;`stop()`/`clearAll()`/`forget(roomId)` 将对应 token 标 `cancelled=true`(并按需从集合移除)。
- `private timer: NodeJS.Timeout | undefined`; `private started = false`; `private ticking = false`; `private tickingGeneration = 0`(旧代次 tick 的 `finally` 不得清掉新一代的 `ticking`)。
- `start()`:幂等;`generation++`、清除 `notified`;对当前 `listProjects()` 中 `usesDedicatedProcess(roomId) && isRunning(roomId)` 的房间写入 `lastActivity.set(roomId, now())`;然后 `timer = setInterval(() => { void this.tick().catch(...) }, intervalMs)` 并 `timer.unref?.()`。`intervalMs` 缺省 `IDLE_SUSPEND_SWEEP_MS`;测试可用 fake timers 直接推进 `IDLE_SUSPEND_SWEEP_MS` 或注入小值,不需要访问私有 timer;unref 可在单测里用 `vi.spyOn(globalThis, "setInterval")`/timer 注入缝断言 `.unref()` 被调用(或由实现暴露等价只读测试缝),不再把 SIGTERM 强制退出当作 unref 证据。
- `stop()`:幂等;**`generation++`、取消所有在途 attempt token、`clearInterval(timer)`、`timer=undefined`、`started=false`、`ticking=false`**;调用内部 `clearState()` 清空 `lastActivity`/`retryAfter`/`notified`/中间态;**在途 tick/auto 的 `shouldContinue()` 立即返回 false**:它们不再调用 `beforeStop`/`notifyRoom`、不再进入 `stopRpcChecked`(若已进入 stop 则仅完成既有停止,不写 marker/retryAfter/lastActivity),结果处理按 token 失效全部丢弃;停止后 `tick()`/`noteActivity()` 直接 no-op。`isStarted()` 返回 `started`。
- `clearAll()`:供 `stopAll` 回调与组合根重启清理使用:**`generation++`、取消在途 token**、清空所有房间内存状态(`lastActivity`/`retryAfter`/`notified`),不保留 roomId 条目;已停止状态下不改 `started`(timer 若在由调用方决定 `stop()`),但旧 tick 已失效,不会再写回状态或继续通知/停止(遵循 `shouldContinue`)。
- `forget(roomId)`:删除单房计时/重试/已通知状态,并取消该房在途 attempt token;供 `/pmctl rm`/`unbind` 与自动挂起成功后调用。
- `noteActivity(roomId)`:**若 `started === false`(未启动或已 stop)直接 no-op**,迟到钩子不会重新写入已清理状态;若该房在快照中生效分钟数为 `0`(关闭或非法→关闭),或 `projectManager.usesDedicatedProcess(roomId)` 为假,直接忽略(不制造非项目 map 条目);否则清除该房 `retryAfter` 与 `notified` 并 `lastActivity.set(roomId, now())`。回调异常由调用方吞掉或本方法自保,永不影响消息/进程链路。
- `tick()`:
  - 仅 `started === true` 时工作;若 `ticking` 为 true 且 `tickingGeneration === generation` 则重入直接跳过(单飞),否则新代次可开始;记录 `myGeneration = generation` 与 `tickingGeneration = myGeneration`;`finally` 只在 `generation === myGeneration` 时复位 `ticking=false`。所有单房失败在内部 catch 并 `warn`(带 `[idle-suspend]` 前缀),不让定时器产生未处理拒绝;
  - 清理已失效条目:不在 `listProjects()` 中或不再 `usesDedicatedProcess` 的房间从 `lastActivity`/`retryAfter`/`notified` 删除;
  - 候选房间过滤:`usesDedicatedProcess(roomId) && isRunning(roomId) && !isSuspended(roomId) && !isSuspending(roomId)`;从不调用 `getRpcForRoom`/不 spawn;
  - 生效分钟数 `minutes = config.perRoom.has(roomId) ? config.perRoom.get(roomId)! : config.globalMinutes`;`minutes <= 0` 跳过;`retryAfter.get(roomId) > now()` 跳过(等待失败冷却,`noteActivity`/重启/重置会清);
  - 无时间戳的运行中房间:写入 `now()` 并跳过本轮(初始化,不让它立即到期);
  - `now() - lastActivity.get(roomId)! < minutes * 60_000` → 跳过;
  - 到期 → 为该房创建 token `{ roomId, generation: this.generation, cancelled: false }` 并登记 `attempts`;定义:
    - `shouldContinue = () => this.started && this.generation === token.generation && !token.cancelled`;
    - `beforeStop = this.notified.has(roomId) ? undefined : () => { if (!shouldContinue()) return; this.notified.add(roomId); return this.announce(roomId, minutes); }`;
      * `announce` 用 `t("idleSuspend.announce", { name: projectManager.labelForRoom(roomId) ?? roomId, minutes })` 组装文本并调 `deps.notifyRoom`;首次尝试才通知;stop 失败后的重试因 `notified` 已有记录不再重复通知(直到活动重置/重启/clearAll);
    - 调 `projectManager.autoSuspendIfIdle(roomId, { beforeStop, shouldContinue })`;
  - **单房尝试总超时**:每次调用 `autoSuspendIfIdle` 用 `Promise.race` 包 `IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS`(timer 清理;底层 promise 挂 `.catch` 防 unhandled);超时记 `[idle-suspend]` warn、**将 token 标 `cancelled=true`**(使底层在下次检查点 `shouldContinue()` 变 false,即便已进入 stop 也按 token 失效丢弃结果),然后继续其它房间。ProjectManager 内部各阶段本身有界(忙 5s + 通知 10s + stop 30s),这一层是最后防线,保证任一房间/操作卡死不会令 `ticking` 永久为 true;
  - **结果处理(先验 token)**:若 `!this.started || this.generation !== token.generation || token.cancelled` → **完全忽略**(不写 `retryAfter`/`lastActivity`/`notified`,不记成功/失败状态);否则:
    - `"suspended"` → `forget(roomId)` 并记 `[idle-suspend] room <id> suspended after <minutes> min`;
    - `"busy"` → 保留时间戳,等下一轮(回合结束会由 run settled 重置完整窗口);若本次已发通知且停后因忙跳过,由后续活动/下一轮处理,不重复同一尝试;
    - `"skipped"` → 若已不在运行则 `forget(roomId)`,否则保留;
    - `"failed"` → 保留时间戳但写 `retryAfter = now() + IDLE_SUSPEND_RETRY_MS`,记 `[idle-suspend] room <id> stop failed; retry after ...`(`notified` 保留,冷却后重试不再通知);任何意外异常 warn 后继续其它房间;
  - 各房间尝试互相隔离(可用 `Promise.allSettled`);`tick()` 等待本轮全部尝试 settle(或各自到总超时)后返回,便于测试与单飞控制。
- 通知文本只由调度器用 `t()` 组装并交给注入的 `notifyRoom`;发送超时/异常由 `autoSuspendIfIdle` 门内统一 best-effort 兜底。日志统一带固定前缀 `IDLE_SUSPEND_LOG_PREFIX = "[idle-suspend]"`,便于真机验收 grep。

### 4. `src/rpc/message-router.ts` + `src/rpc/extension-questions.ts`(活动复位、入站/prompt 租约与桥侧忙查询)

- `MessageRouterDeps` 新增可选钩子:

```ts
/** 该条入站消息真正被本房消耗为活动(送达 agent,或命令面启动了 turn)——
 *  issue #388 PR2 空闲计时重置。门禁拒绝/只读查询/纯回执不算。 */
onRoomActivity?: (chatId: string) => void;
```

- **活动判定收窄(评审阻断项修法)**:
  - 在 `handleIncoming(msg)` 内维护局部 `turnStarted = false`;`ctx.onTurnStarted` 被调用时置 `turnStarted = true`(现有 prompt 阶段、命令面 `/queue` 有参、`/interrupt`、未识别斜杠透传等 prompt 落点都在发 prompt 前调用它)`;最终 outcome 确定后、返回前仅在 **`outcome.accepted === true` 或 `turnStarted === true`** 时触发一次 `onRoomActivity(chatId)`。
  - **不再以 `outcome.executed === true` 作为判定**。因此 `pmctl` 阶段标记 `executes: true` 的门禁拒绝/用法回执/只读查询(`/pmctl list|show` 在单工程/非管理房/admin 门被拒或正常只读返回 true)、`/toggletools status`、`/schedule list`、`/queue` 无参查看队列、`/help` 等纯回执/只读命令即使 outcome 为 executed 也**不触发**重置;
  - 仍不触发:`emptyText`、未授权/房间模式/guest 门禁、`refused`、`deniesCreator`、`deliveryFailed`、`rpcStart` 失败、`noStage`;
  - 回调异常只 warn,绝不影响 `handleIncoming` 返回。
- **入站租约与 prompt 握手(评审阻断项修法)**:
  - `roomBinding` 阶段在 `await ctx.roomRpc()` **之前**调用 `projectManager.enterRoomInbound(msg.chatId)`;`handleIncoming` 的 `finally` 对已登记房间调用 `leaveRoomInbound`(每条进入 roomBinding 的消息一个租约;即使后续被 pmctl 拒绝/失败也释放)。这样 auto 在通知前/通知后忙检查都会看到 `inboundRooms>0`,不会在消息已通过 roomBinding 之后的 `mirrors.ensureFreshContext`、`/interrupt` 的 `getState/abort/waitForIdle` 窗口内停进程。
  - 若 auto 已持有门,`roomBinding` 的 `ctx.roomRpc()`(即 `getRpcForRoom`)等待门与 pending 释放后重新解析绑定;**等待过门的 pipeline 必须使用门后新建的实例**(重新绑定回复目标到新 rpc,不保留旧 rpcOnce 结果);禁止向已停止/已替换旧实例发 prompt。
  - `ctx.onTurnStarted` 包装:在移动 serving 标记的同时调用 `projectManager.noteTurnStarting(msg.chatId)`;prompt/命令面 prompt 抛错或 `handleIncoming` 判定 `deliveryFailed`/失败时调用 `clearTurnStarting(chatId)`;router `handleEvent` 对该房间的 `agent_start`/`agent_settled` 调用 `clearTurnStarting`;`TURN_START_LEASE_MS`(30s)过期兜底。`inbound ↔ turnStarting` 共同封锁 roomBinding→prompt→agent_start 的检查→停止窗口。
  - 保留已有 `onRoomServed`(prompt 被接受时移动 shared 默认进程服务房标记,语义不能改)与 `onRunSettled`(run 收尾)不变;调度器不使用 `onRoomServed` 代替 `onRoomActivity`。
- 新增 `MessageRouter.isBridgeBusy(roomId: string): boolean`(供 ProjectManager `extraBusy` 在自动挂起门内调用):
  - 取 `runningRpcForRoom(roomId)`(不 spawn);无 rpc 返回 false;
  - 显式四类:当前房 rpc 的 `bashTracker.list(rpc).length > 0`(`!`/`!!`/`/bash` 长命令在跑);`recapLedger.hasCapture(rpc)`(`/recap` 捕获中);`compactInFlight.has(rpc)`(router `slashCommands` 阶段登记/移除,与 inbound 租约同处 await 生命周期);待回答 extension_ui 提问(`ExtensionQuestions` 新增 `hasPending(rpc): boolean`,检查该 rpc 的 FIFO 非空)。
  - 查询必须轻量、同步、绝不抛错(spawn/通知/IO 一律不做)。**边界说明**:`/new`、`/model`、`/sessions` 等在被 `handleIncoming` await 的桥侧命令由入站租约覆盖;跨出 pipeline 持续运行的异步工作只保证已登记的上述四类;外部 TUI 操作不在桥侧保证范围,由 `isStreaming`/`pendingMessageCount` 尽量覆盖。
- 保留现有 `ExtensionQuestions` 行为;只新增只读查询 `hasPending(rpc): boolean` 并在重启/超时/回答清空时自然变 false。

### 5. `src/standalone.ts`(组合根接线)

1. 启动时解析 config 后:
   - `const idleConfig = idleSuspendConfig(store.get())`(在 `presetProblems` 附近取一次快照);
   - 遍历 `idleConfig.problems`,用 `t("startup.idleSuspend.badValue", { path, value })` 逐条 `logger.warn`;
   - 调度器构造时传这个快照,从此不读 store。
2. 声明 `let idleSuspendScheduler: IdleSuspendScheduler | undefined`(ProjectManager 的闭包需要晚绑定,同文件既有 `sendReply`/`router` 风格)。
3. `ProjectManager` 选项接线:
   - `onProcessLifecycle: (roomId, _event) => idleSuspendScheduler?.noteActivity(roomId)`(started/restarting/restarted 都重置;调度器未 start 前 no-op,start 时初始化);
   - `extraBusy: (roomId) => router.isBridgeBusy(roomId)`(延迟解引用 `router`,与现有 `onRoomEvent` 闭包同风格;自动挂起门内调用);
   - `onProjectRemoved`:在现有吊销控制 token 之外加 `idleSuspendScheduler?.forget(roomId)`;
   - `onStopAll: () => idleSuspendScheduler?.clearAll()`.
4. 在 `sendReplyStrict` 定义后、`createMessageRouter` 之前构造:
   ```ts
   idleSuspendScheduler = new IdleSuspendScheduler({
     projectManager,
     config: idleConfig,
     notifyRoom: (roomId, text) => sendReplyStrict(roomId, text), // 失败由 PM 门内 catch，best-effort
   });
   ```
5. 传给 `createMessageRouter`:
   - 新增 `onRoomActivity: (chatId) => idleSuspendScheduler?.noteActivity(chatId)`;
   - 现有 `onRunSettled` 中追加 `idleSuspendScheduler?.noteActivity(chatId)`(保留 `turnRooms.settled` 与 `scheduleClock.markRunFinished`)。
6. 在 `rpc.start()` 成功之后(与 `scheduleClock.start()` 同阶段、`ready` 日志前)调用 `idleSuspendScheduler.start()`;若 rpc 启动失败退出路径不启动调度器。
7. 优雅退出:`createShutdownChain` 的 `stopRpc` 先 `idleSuspendScheduler?.stop()` 再 `await rpc.stop()`(保证退出前清定时器/内存状态;即使未显式 stop,`unref` 也不拖住退出);崩溃/磁盘硬退同走该链。桥重启后新进程重新构造调度器,空状态。
8. 组合根 `main()` 的副作用(单实例锁/控制口/信号/`process.exit`)不引入 standalone 单测夹具:接线正确性由各钩子的单元测试 + 真机验收场景 A–E(日志/房间通知/PID/列表)覆盖。

### 6. i18n 文案(`src/i18n/zh.ts` 键集基准)

新增五键,`en.ts` 逐键镜像:

- `idleSuspend.announce`(房间通知;占位 `{name}` `{minutes}`):
  - zh:`"🛌 「{name}」已闲置 {minutes} 分钟，正在自动挂起该项目的 agent。\n在本房发条消息即可重新唤醒，会话会接着上次继续。"`
  - en:`"🛌 {name} has been idle for {minutes} minutes — auto-suspending this project's agent.\nSend a message in this room to wake it again; the session picks up where it left off."`
- `startup.idleSuspend.badValue`(启动告警;占位 `{path}` `{value}`):
  - zh:`"⚠️ 配置 {path}:「{value}」不是有效的闲置挂起分钟数(须为 ≥1 的数字，0/缺省 = 关闭)；已按关闭处理"`
  - en:`"⚠️ Config {path}: \"{value}\" is not a valid idle-suspend interval (needs a number ≥ 1; 0/absent = off) — treating it as off"`
- `idleSuspend.stopPending`(上一实例停止未决/失败时拒绝 spawn;无占位):
  - zh:`"上一次项目进程尚未确认停止，已拒绝启动新实例以免出现两个进程；请稍后重试或查看日志"`
  - en:`"The previous project process has not confirmed it stopped; refusing to start a new instance to avoid two processes. Retry shortly or check the logs."`
- `pmctl.suspend.failed`(手动 `/pmctl suspend` 停止失败回执;占位 `{name}`):
  - zh:`"❌ 「{name}」挂起失败：进程未能确认停止，已隔离旧实例以免重复启动；请稍后重试或查看日志。"`
  - en:`"❌ Failed to suspend {name}: the process did not confirm it stopped; the old instance is quarantined to avoid a duplicate start. Retry shortly or check the logs."`
- `cmd.reload.skipped`(单房 `/reload` 因房间已挂起/无实例而跳过;无占位):
  - zh:`"⏸️ 该房间当前没有运行中的实例(可能已挂起)，未执行重启；下一条消息会按需启动。"`
  - en:`"⏸️ This room has no running instance right now (it may be suspended); nothing was restarted. The next message will start it on demand."`

不加其余文案;`/pmctl list`/`show` 的 `pmctl.statusSuspended` 已存在,复用 PR1 文案;`/reload all` 与登录摘要复用既有 `skipped` 列表文案。`tests/i18n.test.ts` 的键对齐用例必须继续通过。

## 空闲计时与重置点(汇总)

| 重置时机 | 触发位置 | 说明 |
|---|---|---|
| 被接受的入站消息 | router 在 `outcome.accepted === true` 或本次消息触发过 `onTurnStarted`(prompt/命令面启动 turn)时 → `onRoomActivity(chatId)` → `noteActivity` | **不再以 `executed` 为准**;未授权/拒绝/被门禁吞掉/空文本/发送失败/只读与纯回执命令(`/pmctl list|show` 被拒或只读、`/toggletools status`、`/schedule list`、`/queue` 无参、`/help` 等)不重置;调度器只记录有绑定的专用项目房 |
| 一轮回答结束(run settled) | router `onRunSettled(chatId)`(`agent_end` 且 `willRetry !== true`,以及 `agent_settled`)→ `noteActivity` | 长回合运行期间忙跳过;结束后重置完整空闲窗口,避免刚答完就被挂起 |
| 进程新启动 | `spawnProjectRpc` 在 `rpc.start()` 成功后发 `onProcessLifecycle(roomId,"started")` | 首次懒启动/急启动后从启动时刻计时 |
| 进程重启开始/完成 | `runProjectRestart` 在真实 `run()` 前发 `"restarting"`;`rpc.onRestarted` 回调发 `"restarted"` | 覆盖 `/reload`、`/reload all`、登录后 `restartIdleRpcs`、L4 自动拉起;重启开始与完成都重置,避免重启期间/刚结束被误挂起 |
| 调度器启动 | `IdleSuspendScheduler.start()` 对已运行专用房间写 `now()` | 防御启动顺序,已有进程不被旧时间戳误杀 |
| 扫描兜底 | `tick()` 遇到运行中但无时间戳 → 写 `now()` 并跳过本轮 | 防漏钩子导致立即到期 |
| 未 start / 已 stop | `noteActivity` 直接 no-op;在途 tick 由 `shouldContinue` token 失效 | 防止迟到钩子或仍在 await 的旧 tick 在 `stop()` 后继续通知/停止/写回内存 |

其余事件(如普通读取、状态轮询、无关房间消息、管理房命令)不重置项目房时钟。

## 扫描、忙跳过与自动挂起流程

1. 定时器每 30 秒调用 `tick()`(单飞:仅同一 `generation` 的 tick 重入跳过;生产 interval 回调内部 catch,测试可直接 `await tick()` 或 fake timers 推进)。
2. 清理失效计时条目;筛选运行中、未挂起、未在挂起中、有专用进程的项目房;`retryAfter` 冷却中的房间跳过。
3. 有效分钟数为 0 或未到期 → 跳过;无时间戳 → 初始化为 `now()` 并跳过。
4. 到期 → 创建该房 attempt token(`generation`/`cancelled`),构造 `shouldContinue` 与首次 `beforeStop`(已在本空闲周期通知过则不传),调用 `autoSuspendIfIdle(roomId, { beforeStop, shouldContinue })`;单房总尝试超时 `IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS` 超时会取消 token。
5. 在 `suspending`/生命周期门内:
   - 入口若 `shouldContinue()===false`、`wiping` 或 `lifecyclePending` → `"skipped"`;已有在途门 → 骑 owner 结果,不重复通知;
   - 前置条件(绑定存在、专用进程、实例仍在)不满足 → `"skipped"`,绝不标记从未启动的房;
   - 忙碌检查 `isRoomAutoBusy`:`isRoomBusy`(`isStreaming` / `pendingMessageCount > 0` / `getState` 抛错 / 5s 超时)+ `extraBusy`(桥侧四类)+ `inboundRooms>0` + 新鲜 `turnStarting` → `"busy"`,本轮跳过(不通知、不停、不标记);`isRoomBusy` 返回 `undefined`(进程不存在)→ `"skipped"`;
   - 不忙 → 复核 `shouldContinue`/epoch/generation/绑定/ownership/pending/wiping → `beforeStop` 通知(best-effort,10 秒上限;若 `shouldContinue` 在通知前/中失效则返回 `"skipped"` 不通知/不停止)→ **再次执行完整复核 + 重新 `isRoomAutoBusy` 忙碌探测**(通知 10 秒窗口可能进入新 prompt/长命令)→ 有界 stop 检查(30 秒)→ 仅停止成功才删除自己拥有的实例;失败/超时移入 `stopFailed` 隔离、不标记、`"failed"`;绑定仍在、代次/epoch 未变、token 仍有效、未 wiping 才 `suspended.add` → `"suspended"`,否则 `"skipped"`。
6. 成功后调度器 `forget(roomId)`;进程归零;下一条消息走 `getRpcForRoom` 等待门与 pending 后新建实例、`--continue` 延续会话、清除挂起标记并触发 `started` 重置计时。`stop()` 后旧 tick 的 `shouldContinue` 恒 false,不通知/不停止/不写状态。
7. 忙跳过不改时间戳;回合结束时 run settled 重置完整窗口;即使忙状态一直读不到,也永远按安全侧不停止任何进程。

## 通知顺序、失败与并发细节

- **顺序**:门内 `isRoomAutoBusy` 返回不忙 → 前置/epoch/代次/ownership 复核 → `beforeStop` 通知 → 再次完整生命周期复核 + 重新 `isRoomAutoBusy` → `stopRpcChecked`。通知发生在确认不忙之后、停止进程之前;busy/failed/skipped/未启动/已停止绝不通知;通知后变忙则不停止不标记。
- **best-effort**:`notifyRoom` 同步抛错、Promise reject、`IDLE_SUSPEND_NOTICE_TIMEOUT_MS`(10 秒,常量导出可测,timer 清理)超时都只记 warn,继续停止与标记;不重试、不阻塞挂起;通知发送用 `sendReplyStrict` 以便失败可见,但异常由 ProjectManager 门内吞掉。
- **恰好一次 & stop 后不重发**:只有 owner 在真正进入停止分支时调用 `beforeStop`;rider 复用 owner 结果不调用;扫描跳过 `isSuspending` 的房间;调度器 `notified` 记录本空闲周期已通知,stop 失败冷却后重试只尝试停止、不再通知;`noteActivity`/生命周期/重启/`clearAll` 清除记录;挂起成功后 `isRunning=false` 且调度器 `forget`。手动 suspend 与自动 suspend 重叠时:自动为 owner → 自动通知一次 + 手动收到 `suspended` 回执;手动为 owner → 手动回执、自动不通知(房间收到**至多一次**自动通知)。
- **通知期间新消息与 prompt 串行(评审阻断项修法)**:
  - `roomBinding` 在解析 rpc 前 `enterRoomInbound`;消息 pipeline 持有租约到 `handleIncoming` 结束;因此消息已通过 roomBinding 后,即使 auto 在 `ensureFreshContext`/`/interrupt` 的 await 窗口拿门,也会在通知前/通知后 busy 复核看到 `inboundRooms>0` → `"busy"` 不停止,或在门内等待并重解析新 rpc;不会出现"auto 停掉旧 rpc、旧 pipeline 再向旧 rpc prompt"。
  - prompt 发出前 `noteTurnStarting`(经 `onTurnStarted`)并在 `agent_start`/`agent_settled`/失败/30s 过期清理;`isRoomAutoBusy` 覆盖 prompt→agent_start 的间隙;若通知期间进入新 prompt,通知后重新忙碌探测判忙 → `"busy"` 不停止。
  - 消息被接受后 `noteActivity` 重置时钟;若消息在挂起门后启动,使用新实例而非缓存旧实例。
  - 调度器 `stop()`/超时取消 token:`stop()` 后旧 tick 的 `shouldContinue()` 为 false,不再通知/停止/写 `retryAfter`;单房 60s 超时也置 token cancelled,底层到达检查点即退出。
- **通知/停止期间 guard、mv、restart(含 L4)**:
  - 三者入口同步 bump epoch(+pending 计数 ticket),自动挂起在忙检查后/通知后/stop 后任一点看到 epoch 变化即按 `"skipped"` 退出:不写挂起标记;若自动挂起已开始 stop,停止完成后只清理自己拥有的已停实例,不覆盖 guard/mv 的新绑定,也不复活/删除 restart 的新进程;
  - guard/mv 等待在途自动门结束后在自己的门内停止仍归自己拥有的旧实例(已被挂起先停掉/删掉时跳过重复 stop),通过 `getRpcForRoom` 等待 pending 释放后使用新 workdir/guard 启动;停止失败进 `stopFailed` 隔离,不双进程;
  - restart 通过 `PiRpc.restartHook` 串行化整段 stop/start并返回 `"restarted" | "skipped"`;若自动挂起已先停止并删除实例,restart 门内复核失败返回 `"skipped"`、不复活进程,调用方 `/reload`/`/reload all`/登录摘要如实报跳过;若 restart 先占门,自动挂起入口骑行得到 `"skipped"` 且不通知,重启完成后的 `"restarted"` 重置空闲窗口;
  - 同一房间任何时刻最多一个 stop/restart/挂起决策在飞;确定性时序测试见 B12。
- **通知/停止期间 rm**:
  - `removeProject` 仍同步删绑定与挂起标记并等待门与 pending。若自动挂起正在 5s 忙探测 + 10s 通知 + 30s 有界 stop 内,`/pmctl rm` 最多有界等待,上限 = `BUSY_STATE_TIMEOUT_MS(5s) + IDLE_SUSPEND_NOTICE_TIMEOUT_MS(10s) + IDLE_SUSPEND_STOP_TIMEOUT_MS(30s)`(实际通常远小于上限);等待期间自动挂起在通知后复核看到绑定已删 → 不停止/不标记并释放门,rm 随后按既有规则停止剩余实例;正确契约是**有界等待**,B12 用 fake timers 断言上限。
- **通知/停止期间 stopAll**:
  - `stopAll` 入口同步 bump generation、置 `wiping`;自动挂起入口看到 `wiping` 直接 `"skipped"`;已在门内的自动挂起被 stopAll 等待(有界),其代次/epoch 复核失败 → 不标记;stopAll 随后只对仍存在的实例执行有界 stop,避免与自动挂起并发调用同一 `rpc.stop()`;失败实例进 `stopFailed` 隔离(不把失败算入"不双重 spawn"保证);`onStopAll` 清空调度器并递增其 generation。
- **stop 失败/超时与隔离**:
  - `stopRpcChecked`(30s)失败/超时后 `quarantineStoppedInstance`:把旧实例移出 `projectRpcs`、写入 `stopFailed`,不标记 `suspended`;迟到 `"stopped"` 后清除隔离、下次消息按新 spawn 重挂监听器/预设(绝不复用已清空监听器的旧实例);迟到 `"failed"`/未决则 `getRpcForRoom` 有界等待后抛 `t("idleSuspend.stopPending")` 拒绝 spawn,防止旧进程仍在时出现第二实例。
  - 自动挂起返回 `"failed"`,调度器设 `IDLE_SUSPEND_RETRY_MS`(60s)冷却且不重复通知;手动 suspend 返回 `"failed"`,controller 回 `pmctl.suspend.failed`;guard/mv/rm/stopAll 失败同样隔离,不删除监听器旧实例留作复用。
  - 底层 `rpc.stop()` 迟到 rejection 被捕获;`stopFailed` 条目在真实桥重启(新进程)清空,同进程内不随 stopAll 清除。
- **忙碌判定**:复用 `isRoomBusy` 的 5 秒上限 + 桥侧 `extraBusy` + `inboundRooms` + `turnStarting`;状态不可读、无 client、超时、`extraBusy` 抛错一律按忙拒绝;`isRoomBusy` 返回 `undefined` 仅表示进程不存在,自动路径按 `"skipped"` 处理,不标记。

## 清理与生命周期

| 事件 | ProjectManager 内存状态 | IdleSuspendScheduler 内存状态 |
|---|---|---|
| `/pmctl rm` / `/pmctl unbind` → `removeProject` | 同步删绑定与 `suspended` 标记并 bump epoch,等待门与 pending,停止/隔离旧实例,删除该房 epoch/pending 条目 | 组合根 `onProjectRemoved` 调 `forget(roomId)`(取消该房在途 token、清计时/重试/通知记录);在途自动挂起因绑定/epoch/代次复核 skip,不写回标记;rm 对在途通知为有界等待 |
| `stopAll()` | 同步 `suspendGeneration++`、`wiping=true`;等待在途门/pending(有界)后停止剩余 rpcs,失败进 `stopFailed`;`projectRpcs.clear()`、`suspended.clear()`、再次 `suspendGeneration++`、`lifecycleEpoch.clear()`、`wiping=false`;回调 `onStopAll` | `onStopAll` → `clearAll()` 递增 generation、取消在途 token、清空 `lastActivity`/`retryAfter`/`notified`;迟到自动挂起被 wiping/代次/token 击败,无法重新加标记或写状态 |
| 桥重启/退出 | 进程退出,内存状态自然消失(含 `stopFailed`/epoch/pending);无任何落盘 | 新进程新 scheduler 空状态;`shutdownChain` 调 `stop()`(递增 generation、取消 token、清定时器/内存);timer `unref` 由单测验证;迟到钩子/in-flight tick 在 stopped 后 no-op |
| `scheduler.stop()` | 不再被调度器调用 | 递增 generation、取消所有在途 attempt token、清 interval、`started=false`、清空全部内存状态;幂等;之后 `tick()`/`noteActivity()` no-op;已在 await 的旧 tick 不再通知/停止/写回 |
| 自动挂起成功 | `suspended.add`、`projectRpcs.delete`、绑定保留 | `forget(roomId)`;下条消息 spawn 触发 `started` 重新计时 |
| 自动挂起失败 | 旧实例移出 `projectRpcs` 进 `stopFailed` 隔离、不标记 | `retryAfter` 冷却 60s、`notified` 保留(不重发通知);`noteActivity`/生命周期/`clearAll` 清除 |
| `/pmctl resume` | 等待门与 pending 后删挂起标记,不 spawn(PR1 不变) | 无需额外清理;若进程仍在跑则维持原计时(手动 resume 本就不停进程),若进程已停则无候选 |

- 不持久化 `lastActivity`/`suspended`/调度器状态;重启后 `/pmctl list` 回到"未启动"口径(PR1 语义)。
- 定时器只用一个 `setInterval`(非每房 `setTimeout`),避免 Node 2^31ms 上限与大量句柄;`unref()` 不影响前景服务,但不会阻止进程退出;`unref` 用单测 timer spy/注入缝直接断言(不把 SIGTERM/process.exit 当证据)。
- 扫描过程中 room 被移除/停止:`tick()` 每个候选先过滤并在 outcome 后先验 token;`Promise.allSettled` + 单房尝试总超时 60s 隔离单房异常/卡死;不会因为一个坏房拖住整轮或让定时器拒绝未处理。
- 单工程 guarded 绑定:`usesDedicatedProcess` 为真,自动挂起同样生效(日志/房间通知/PID 可观察);但 `/pmctl list|show|resume` 在单工程模式被 controller 拒绝(`src/rpc/pmctl-controller.ts:190-194`),操作员要恢复只能发消息懒启动或在配置级设 `idleSuspendMinutes: 0` 后重启;真机场景 D4 按日志/PID/通知验收,不误用 `/pmctl list`。

## 错误处理

- 非法配置:归一为 `0` + 启动 warn,绝不抛错、绝不意外开启;项目级非法值覆盖全局为关闭,不回落全局。`IdleSuspendProblem.value` 安全字符串化(`JSON.stringify` → `String` → 最终固定 `"[unprintable]"`,Symbol/循环对象/抛错 toString 都不会让归一函数崩溃)。
- 配置读取/ `idleSuspendConfig` 遇到畸形 projects(`null`/数组/字符串/非对象等)或畸形条目:安全降级/收进 problems,归一函数绝不抛错。
- 通知失败/超时:warn 后继续停止,不重试、不阻断;不因通知失败改变挂起结果。
- 状态探测失败/超时:按忙跳过,不停止、不通知、不标记;下轮重试;不会误杀在跑的回合。通知后重新探测变忙同样不停止。
- 自动/手动挂起停止失败/超时:`stopRpcChecked` 返回 `{ status: "failed", settled }`,旧实例移出 `projectRpcs` 进 `stopFailed` 隔离、不标记、返回 `"failed"`,warn 记录;调度器冷却 60s 且不重复通知;迟到 stop 决出结果后按规则清理隔离;`getRpcForRoom` 隔离未决时拒绝 spawn(`idleSuspend.stopPending`),绝不制造双进程或复用无监听器实例。
- guard/mv/rm/stopAll 停止失败:同一 `quarantineStoppedInstance` 隔离与后续处理;不把 stopAll 失败算入"不双重 spawn"保证;成功时保持 PR1 清理语义。
- 调度器 `tick`/`autoSuspendIfIdle` 意外异常:单房 catch + warn,本轮其余房间继续;单房尝试总超时 60s 取消 token 防 `ticking` 永久卡死;interval 回调永不产生 unhandled rejection;`stop()` 后在途尝试不通知/不停止/不写状态。
- 钩子异常:`onProcessLifecycle`、`onStopAll`、`onRoomActivity`、`extraBusy`、`restartHook` 抛错只 warn/按忙处理,不得破坏 spawn/重启/消息管道/stopAll。
- 并发:房间生命周期门 + pending 计数/原子获取 + epoch/generation/ownership/token 多处复核 + 单飞 tick + 有界 stop + 有界通知;guard/mv/restart/rm/stopAll 与挂起不并发调用同一 rpc.stop(),不重复通知、不双重 spawn、不给已删/从未启动/已重置房间留挂起标记。

## 测试用例清单

以下用例全部在 `npm test` 中运行;新增共享夹具若需要放 `tests/helpers.ts`(遵守 `docs/TESTING.md`:内存 store `new ConfigStore(init, () => {})`,绝不写真实配置)。

### A. 配置归一与优先级(`tests/config.test.ts` 或新 `tests/config-idle-suspend.test.ts`)

1. 缺省 `{}` → `globalMinutes=0`, `perRoom` 为空,无 problems(默认关闭)。
2. 全局 `0`、`-0` → 0,合法,无问题。
3. 全局有效值 `1`、`30`、`1.9` → 1/30/1;无问题。
4. 非法值(负数、`0.5`、`NaN`、`Infinity`、`-Infinity`、字符串 `"5"`、`true`、`null`、数组、对象,以及具体溢出 fixture `1e308`:`Math.floor(1e308) * 60_000 === Infinity`)→ 归 0,有 problem 且 path=`idleSuspendMinutes`,不抛错。
5. 项目级覆盖:全局 60 + 项目 5 → 项目 5,其它项目 60;全局 60 + 项目 0 → 项目 0(关闭);全局 0 + 项目 5 → 项目 5;项目缺省 → 继承全局。
6. 项目级非法值(如 `"5"` / `-1` / `null` / `0.5`)→ 归 0 且**不回落全局**,有 problem 且 path 为实际 roomId 拼成的 `projects.!room:server:idleSuspendMinutes`(断言具体字符串,与 `presetProblems` 的 `${roomId}` 插值同源,不是字面 `<roomId>`)。
7. 项目值显式 `undefined` 视为缺省继承全局。
8. 快照独立性:从 config 取 `idleSuspendConfig` 后修改原 config/store,快照值与 perRoom 不变(restart-to-apply 语义)。
9. 畸形输入安全:`projects` 自身为 `null`/数组/字符串/数字、条目为 `null`/数组、`IdleSuspendProblem.value` 遇 `Symbol`/循环对象/抛错 `toString`(含无原型对象)等强转输入 → `idleSuspendConfig` 不抛错,problem 的 `value` 输出稳定安全字符串;最终兜底断言为 `"[unprintable]"`。
10. 启动告警文案:`t("startup.idleSuspend.badValue", { path, value })` 在 zh/en 下正确插值;不针对带副作用的 `standalone.main()` 写单测,实际启动日志在真机场景 D 验证。

### B. ProjectManager 自动挂起、门、epoch 与确定性时序(`tests/project-manager.test.ts` + `tests/pi-rpc-respawn.test.ts`)

1. `autoSuspendIfIdle` 空闲运行中专用房 → `"suspended"`,stop 被调、从 `projectRpcs` 删除、`isRunning=false`、`isSuspended=true`、绑定仍在;`onProjectRemoved` 未被调。
2. 自动挂起停进程走 `stop()`(expectedExit,不触发 L4 respawn;结合现有 PiRpc respawn 测试口径)。
3. 从未启动房:调度器/直接调用 `autoSuspendIfIdle` → `"skipped"`,不 spawn、不通知、不写挂起标记;手动 `suspendProjectIfIdle` 对未启动房仍幂等标记(PR1 回归)。
4. 已手动挂起/未运行房:`autoSuspendIfIdle` 返回 `"skipped"` 或外部扫描跳过,不重复通知、不重复标记。
5. 只操作专用进程:`usesDedicatedProcess` 为假的共享默认房不会成为目标;调度器不调用 `getRpcForRoom`,默认 rpc 的 stop 永不被调;单项目 guarded 绑定(有专用进程)可作为目标(按设计)。
6. 忙跳过:`isStreaming=true`、`pendingMessageCount>0`、`getState` 抛错、5s 超时 → `"busy"`;`extraBusy` 返回 true 或抛错 → `"busy"`;`inboundRooms>0` 或新鲜 `turnStarting` → `"busy"`;不通知、不停止、不标记、门释放;状态恢复后可再挂起。**通知后重新探测**:`beforeStop` deferred 期间把 `isStreaming` 改为 true / 注入 `inboundRooms` / `turnStarting` / `extraBusy` 变 true → 通知后返回 `"busy"`,不停止不标记。
7. 通知顺序(仅 PM 职责,文本/次数归调度器 D9):事件记录为 `getState` → `beforeStop` 被调/完成 → `stop()`;busy/skipped/failed 时 `beforeStop` 未被调;`beforeStop` 只被调一次;token `shouldContinue` 在通知前/中变 false 时不通知/停止。
8. 通知 best-effort:同步 throw、Promise reject、永远不 resolve(使用导出的 `IDLE_SUSPEND_NOTICE_TIMEOUT_MS` + fake timers 推进 10s)→ `stop()` 仍被调且返回 `"suspended"`,warn 记录,不抛出;通知超时定时器被清理。
9. 回调异常不影响流程:`onProcessLifecycle` / `onStopAll` 抛错仅 warn,spawn/重启/stopAll 正常完成;`extraBusy` 抛错按忙处理。
10. 生命周期事件与 restart 状态:`spawnProjectRpc` 成功触发 `onProcessLifecycle(room,"started")`;`PiRpc.restart()` 走 `restartHook` 触发 `"restarting"`,新进程就绪后 `onRestarted` 触发 `"restarted"`;`runProjectRestart` 跳过时 `restart()` 返回 `"skipped"`;正常完成返回 `"restarted"`;启动失败不触发 started;预设重放失败不影响回调顺序。`tests/pi-rpc-respawn.test.ts` 断言 `restartHook` 同时包住手动 `restart()` 与 L4 自动拉起、默认无 hook 返回 `"restarted"`、hook 返回 `"skipped"` 时不 start/不复活。`tests/headless-login.test.ts` 与 command-map 测试断言 `restartIdleRpcs` 把 skipped 放入 `result.skipped`、单房 `/reload` 回复 `cmd.reload.skipped`(不误报成功、不再 requireClient 报错)。
11. 并发/重叠:
    - 两个自动调用重叠:复用在途门,只停一次、只通知一次(owner 执行 beforeStop),rider 不通知;
    - 自动 owner + 手动 rider:只停一次/通知一次,手动得到 `suspended`(或 `busy`);
    - 手动 owner + 自动 rider:自动不通知、不重复停;
    - 自动 owner 得到 `"busy"` 时手动 rider 也得到 `"busy"`,无人停/通知;
    - 自动 owner 返回 `"skipped"`/`"failed"` 时手动 rider 按手动语义继续(未启动可标记,不覆盖门);
    - message 在门内/生命周期 pending 期间到达等待,停止后只 spawn 一个新实例;通知期间到达的消息同样等待。
12. **确定性并发时序(拆开,用 deferred promise/fake timers 控制,不用"或")**:
    - **B12a guard 在自动忙探测期间进入**:提示 `getState` 挂起 → 调 `setProjectGuard` → guard 同步 bump epoch/挂 pending ticket 并等门 → 放行 getState → 自动挂起返回 `"skipped"`,不通知、不停止、不标记;guard 在门内停止旧实例一次、更新绑定;消息等待门/pending 后按新 guard 启动。
    - **B12b guard/mv 在自动通知期间进入**:`beforeStop` 用 deferred 挂起 → 调 `setProjectGuard`/`updateProjectWorkdir`(同步改绑定 + bump epoch + 等门)→ 放行通知 → 自动挂起通知后复核发现 epoch/门变化 → `"skipped"`、不停止、不标记;guard/mv 随后停止旧实例(若仍在)一次、ownership 正确;`updateProjectWorkdir` 用例断言消息重读到新 workdir(PR1 测试兼容)。
    - **B12c guard/mv 在自动 stop await 期间进入**:`rpc.stop()` 用 deferred 挂起 → 调 `setProjectGuard`/`updateProjectWorkdir`(等门)→ 放行 stop → 自动挂起 `"stopped"` 后删除自己拥有的已停实例、看到 epoch 变化返回 `"skipped"` 不写标记;guard/mv 门内发现实例已不在/不归自己 → 不重复调用 stop(断言 `stop` 总调用次数为 1,且两次操作串行非并发);最终无挂起标记,guard/mv 绑定生效。
    - **B12d restart 在自动通知/停止期间进入(`/reload all` 与 L4 同一 hook)**:
      * restart 先于自动挂起取得门:自动挂起入口骑行返回 `"skipped"`、不通知;restart 返回 `"restarted"`、触发 `"restarting"`/`"restarted"`,调度器时钟重置;同一实例仍在 map,无双进程;
      * 自动挂起先进入通知/stop:restart 同步 bump epoch/挂 pending ticket 等门;自动挂起返回 `"skipped"` 不写标记;若自动挂起已停止并删除实例,restart 门内复核发现 `projectRpcs.get !== rpc` → **不执行 start/不复活进程**,`restart()` 返回 `"skipped"`,调用方列入 skipped/回 `cmd.reload.skipped`;若自动挂起未删除(停止失败 `"failed"` 已隔离),restart 门内复核失败/实例在隔离区 → skipped,不双进程;断言无孤儿监听器丢失、无挂起标记、stop 不并发。
    - **B12e rm 在自动通知期间进入(有界等待断言)**:`beforeStop` 挂起 → 调 `removeProject`:绑定/标记同步删除,rm 等待门;放行/或 fake timers 推进 `IDLE_SUSPEND_NOTICE_TIMEOUT_MS + IDLE_SUSPEND_STOP_TIMEOUT_MS` 上限 → 自动挂起通知后复核绑定已删 → `"skipped"` 不停止不标记;rm 在本轮有界完成(记录等待时长 ≤ 忙 5s + 通知 10s + stop 30s 上限),随后按 rm 既有规则停止遗留实例一次;断言无挂起标记。
    - **B12f rm 在自动 stop await 期间进入**:放行 stop 后自动挂起删除实例、绑定已删 → `"skipped"` 不标记;rm 等待门结束后不再重复 stop(总 stop 次数 1)。
    - **B12g stopAll 在自动通知/stop 期间进入**:stopAll 先 bump generation + `wiping` 并等门 → 自动挂起复核失败 `"skipped"` 不标记;stopAll 停止剩余实例(若自动已停则不重复 stop,断言总 stop 次数 ≤1/无并发),`suspended` 清空、`lifecycleEpoch` 清空、`onStopAll` 调用一次;另一个时序:stopAll 先开始(处于 wipe 中)时调用自动入口直接 `"skipped"`。
    - **B12h stop 失败/超时与隔离**:`rpc.stop()` reject → 自动挂起 `"failed"`,旧实例**移出 `projectRpcs` 进入 `stopFailed`**、`isSuspended=false`、warn 记录;`rpc.stop()` 永不 resolve → fake timers 推进 `IDLE_SUSPEND_STOP_TIMEOUT_MS`(30s)后返回 `"failed"`、进入隔离、不标记、迟到 rejection 无 unhandled;`stop()` 从未复用清空监听器的旧实例。**迟到完成**:deferred `rpc.stop()` 在超时后才 resolve → `stopFailed` 清空,下一条消息 `getRpcForRoom` 新建实例(旧实例绝不出现)、监听器重挂、预设重放;`stop()` 返回 `"stopped"` 场景仍走正常删除。**迟到失败/未决**:`getRpcForRoom` 有界等待后抛 `t("idleSuspend.stopPending")`,不 spawn;手动 `suspendProjectIfIdle` 遇 `stopFailed`/停止失败返回 `"failed"` 且 pmctl 回执 `pmctl.suspend.failed`,不标记。fake timers 推进期间 `autoSuspendIfIdle` 不卡住调度器(配合 D10)。
    - **B12i 既有 PR1 全部 `suspendProjectIfIdle` 测试保持全绿**(签名/行为不变;`stopAll`/`resume`/`rm`/`mv` 旧时序用例有界兼容);新增手动 stop 失败用例断言 `"failed"`/无标记/隔离与 controller 回执。
    - **B12j 消息已过 roomBinding 的 prompt 串行**:在 router/fixture 驱动:消息通过 roomBinding 解析旧 rpc 后卡在 `mirrors.ensureFreshContext`(defer `getState`/switchSession)或 `/interrupt` 的 `getState` → 此时触发自动挂起到期:因 `enterRoomInbound` 租约,自动挂起在通知前/通知后复核为 `"busy"` 不停止(或若 auto 已占门,roomBinding 等门后重新解析新 rpc);放行 pipeline 后 prompt 只发给有效实例,不会向已停旧 rpc 发 prompt;prompt 发出后 `turnStarting` 令 auto 在 `agent_start` 前保持忙;`agent_start`/`agent_settled` 或失败/30s 清理租约;消息接受后 `noteActivity` 重置时钟。
    - **B12k pending 并发与隔离**:`setProjectGuard` 与 `restart()` 并发、`updateProjectWorkdir` 与 `restart()` 并发:两者各自 pending ticket 计数/尾链正确清自己的 ticket(先完成者不清后者),原子循环获取门不覆盖先安装者,最终全部串行完成,无丢失/无并发 stop/restart,epoch/binding 最终一致;`removeProject`/`stopAll` 清理 epoch 条目、`stopFailed` 保留(隔离未决)。
    - **B12l guard/mv/rm 停止失败隔离**:guard/mv 的旧实例 stop reject/timeout → 旧实例进 `stopFailed` 不在 `projectRpcs`,不再次 stop、不标记,消息 `getRpcForRoom` 等待隔离/失败时拒绝 spawn(不双进程);迟到 stop 成功后按新 workdir/guard 启动全新实例并重挂监听器/预设;`stopAll` 失败进入隔离且不计入"不双重 spawn"保证(测试记录该语义)。
13. 自动挂起后下一条消息:`getRpcForRoom` 新建实例(非复用)、监听器重挂、预设重放、`isSuspended=false`、会话 `--continue` 参数不变。
14. 生命周期入口/出口互斥:`getRpcForRoom` 在 guard/mv/restart pending 或门期间不 spawn;`resumeProject`/`removeProject` 等待门与 pending 后再删标记;`stopAll` 后 `wiping` 复位;`removeProject`/`stopAll` 清 epoch 防累积。

### C. Router 活动钩子与桥侧忙查询(`tests/router-idle-activity.test.ts` 新 或并入现有 router 测试)

1. 普通文本 prompt 被接受(`accepted:true`)→ `onRoomActivity(chatId)` 调用一次。
2. 命令面启动 turn:`/queue 文本`、`/interrupt 文本`、未识别斜杠透传通过 `onTurnStarted` 启动 prompt → 调用一次;这些路径 `turnStarted` 为真(即使 outcome `executed`/accepted 各异)。
3. extension/login capture 被接受(`delivers` → `accepted:true`)→ 调用一次。
4. **门禁拒绝与只读命令不触发**(评审阻断项):项目房发送被 `pmctl` 门禁拒绝或只读的 `/pmctl list|show`(outcome `{accepted:false, consumedBy:pmctl, executed:true}`)、`/toggletools status`、`/schedule list`、`/queue` 无参、`/help`、`/commands` 等纯回执命令 → **不调用** `onRoomActivity`;同时未授权/群聊未启用/房间模式门/guest 拦截/`refused`/空文本/`rpcStart` 失败/仅被 backlog 门吞掉 → **不调用**。
5. 回调抛错不影响 `handleIncoming` 返回值与后续管道;`onRoomServed` 原有语义测试全绿。
6. `onRunSettled` 两个收尾点都要有直接单测:`agent_end` 且 `willRetry !== true` 触发一次;`agent_end` 且 `willRetry === true` 不触发;`agent_settled` 触发一次(补上现有 schedule 测试只覆盖 `agent_end` 的缺口)。组合根把它接到 `noteActivity` 由真机/日志验收(不 mock `standalone.main()` 全链路)。
7. **入站租约**:通过 roomBinding 的消息在 `handleIncoming` 结束前 `inboundRooms>0`;`onRoomActivity` 与 `leaveRoomInbound` 顺序正确,失败/拒绝路径也释放;`roomBinding` 在 `ctx.roomRpc()` 前登记(可用 spy 断言调用顺序);门等待后 `getRpcForRoom` 返回新实例且 prompt 使用新实例(配合 B12j)。
8. **turnStarting 生命周期**:`onTurnStarted`→`noteTurnStarting`;`agent_start`/`agent_settled`/prompt 失败/30s 过期清除;到期后不再阻塞自动挂起。
9. `isBridgeBusy`——`!`/`/bash` 在跑:fake rpc 的 `bash` promise 未落定前为 true,落定后 false;`/bash` 与 `!` 均覆盖。
10. `isBridgeBusy`——extension_ui:发出 `confirm/select/input` 提问未回答/未超时为 true;回答或重启清空后为 false。
11. `isBridgeBusy`——`/compact`:fake rpc 的 `compact()` deferred 期间为 true,完成后为 false。
12. `isBridgeBusy`——`/recap` 捕获中为 true(可用 recap 夹具驱动 `recapLedger` 捕获状态),结束/重置后 false;未启动/已挂起房间返回 false;方法绝不调用 `getRpcForRoom`/不 spawn、不抛错;`/new`、`/model`、`/sessions` 等由入站租约覆盖的测试(在等待期间 `inboundRooms>0`)。

### D. IdleSuspendScheduler(`tests/idle-suspend.test.ts`)

1. `start()`:`isStarted()` 为 true;启动时给当前运行专用房初始化时间戳;幂等不重复建定时器;注入 `intervalMs`(或使用导出的 `IDLE_SUSPEND_SWEEP_MS`)配合 fake timers 到点触发 `tick`;`stop()` 后 `isStarted()===false` 且 `vi.getTimerCount()===0`(不访问私有 timer);**`unref` 直接用单测断言**:spy `globalThis.setInterval` 捕获返回 timer 断言 `unref` 被调用(或使用等价 timer 注入缝),不再把 SIGTERM/process.exit 当 unref 证据。
2. `stop()`:递增 generation、取消在途 token、清 interval + `lastActivity`/`retryAfter`/`notified` + 标 stopped;幂等;停止后 `tick()` no-op,不再调用 PM/notify;`noteActivity()`/迟到的 `onRoomActivity`/`onProcessLifecycle` 在未 start 或已 stop 后 no-op(不重新填充 map)。
3. **`stop()` 使在途尝试失效(deferred beforeStop)**:启动 → tick 到期进入 `autoSuspendIfIdle`,fake PM 的 `beforeStop` 用 deferred 挂起、`shouldContinue()` 为 true → 调 `scheduler.stop()`(generation++/token cancelled/清状态)→ 放行 `beforeStop` / fake PM 后续检查 `shouldContinue()` 为 false → 断言 **stop 后不再调用 `notifyRoom`(若尚未调用)、不再调用 `stopRpcChecked`/不停止、不写 `retryAfter`/`lastActivity`、`isSuspended` false**;底层 auto 结果(即使模拟迟到返回 `"failed"`/`"suspended"`)被忽略、无状态回写、无 unhandled rejection;随后 `start()` 新 generation 可正常工作。另测 `stop()` 在通知已发出、进入 stop await 时调用:旧 token 失效,旧结果不回写任何状态。
4. `clearAll()` / `forget(roomId)`:清空/单房清理(含 `retryAfter`/`notified`),`clearAll` 递增 generation 取消在途 token,`forget` 取消该房 token;`/pmctl rm` 接线后不再持有该房条目/在途结果不写回。
5. 到期判定:精确边界 `elapsed === minutes*60_000` 触发;提前 1ms 不触发;到期后扫描一次只挂起一次,下一轮不再重复通知/挂起。
6. 配置关闭/`0`:全局 0 无动作;项目 `0` 覆盖全局 1 → 该项目永不自动挂起;全局 0 项目覆盖 1 → 仅该项目到期挂起;快照后修改源 config/store 不影响已启动调度器(restart-to-apply)。
7. 活动重置:start 后 `noteActivity` 重新计完整窗口并清 `notified`/`retryAfter`;`noteActivity` 对关闭/非专用房忽略;无时间戳运行房在 `tick` 被初始化且本轮不挂起。
8. 只挑专用运行房:共享默认进程、未映射 DM、未启动绑定、`suspended` 标记房、`isSuspending` 房均被跳过;调度器不 spawn 任何进程(`rpcs.length` 不增加)。
9. 忙跳过:到期时 fake PM 返回 `"busy"`(或 PM 集成中 `extraBusy`/`inboundRooms`/`turnStarting` 为真)→ 不通知、不停止,无冷却;下一轮可再次尝试;回合结束由 `noteActivity` 重置后不会立即挂起。
10. 通知文本/次数(从 PM 测试拆到此处):到期调用 PM 时传 `beforeStop`;通知文本含项目 label 与生效分钟数,zh/en 两语言断言;`notifyRoom` reject/throw 时 PM 仍停止且调度器不重复通知;同一次到期只调一次通知。**失败重试不重发**:fake PM 首次返回 `"failed"`(通知已发出)→ 60s 冷却后再次尝试时断言 `beforeStop` 未再传/未调用 `notifyRoom`,只尝试停止;`noteActivity`/重启/`clearAll` 后再到期才可重新通知。
11. 失败冷却/超时隔离:
    - fake PM 返回 `"failed"` → 保留时间戳但 60s 内不再尝试,记录 `[idle-suspend]` 日志、`notified` 保留;`noteActivity`/重启/`clearAll` 清冷却/通知记录后可再尝试。
    - fake PM `autoSuspendIfIdle` 永不 resolve → fake timers 推进 `IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS`(60s)后 `tick()` 返回,token 被标记 cancelled(底层 `shouldContinue()` 之后为 false、不停止/不写状态),另一房间仍被处理,`ticking` 正确复位,旧代次 `finally` 不误清新代次,无 unhandled rejection;
    - 单房抛错不中断其他房扫描;同一 generation 的 `tick()` 单飞(重入立即返回);`stop()` 后新 `start()` 的新代次 tick 可运行。
12. 并发/集成顺序:定时器触发与手动 tick/手动 suspend 重叠不重复停止/通知;start → 到期 → notify 文本 → stop → `isSuspended` true、绑定仍在;`/pmctl list` 输出 `⏸️ 已挂起`(pmctl controller 既有映射,可用真实 PM+scheduler 或组合夹具断言);下一条消息 spawn 新实例并清除状态;`stopAll` 后状态清空/generation 取自增;`isStarted`/日志前缀 `[idle-suspend]` 可断言。

### E. i18n / 文档 / 门禁

1. `tests/i18n.test.ts` 键对齐通过;五个新键(`idleSuspend.announce`、`startup.idleSuspend.badValue`、`idleSuspend.stopPending`、`pmctl.suspend.failed`、`cmd.reload.skipped`)zh/en 文案非空且占位符一致;`cmd.reload.skipped` / `formatReloadAllResult` skipped 输出有命令层测试。
2. README 双语(见下)包含配置示例、优先级、0/缺省/非法值规则、restart-to-apply、忙碌跳过(含桥侧在途)、通知 best-effort、专用进程范围、恢复/列表说明、单工程 guarded 限制。
3. 门禁原样执行(`docs/TESTING.md` §1):`npm run lint`、`npm run typecheck`、`npm run build`、`npm test`;不吞退出码。
4. 配置写入哨兵(`docs/TESTING.md` §3)在隔离 HOME 下执行:
   ```bash
   V=$(mktemp -d)
   HOME=$V node scripts/ci-config-sentinel.mjs seed
   HOME=$V npm test
   HOME=$V node scripts/ci-config-sentinel.mjs verify
   ```
5. 固定日志标记可 grep:调度器日志以 `[idle-suspend]` 开头;自动停止日志包含 `idle timeout`;真机验收用这两个串核对无共享默认进程的自动停止记录(该日志标记在实现中固定,不在测试/验收时临时起名)。

## 真机验收方案(隔离 HOME + 真实 Matrix 测试账号 + 实际部署)

目的:验证定时器、通知、列表、恢复、忙碌跳过、restart-to-apply 与清理在真实 Matrix/E2EE、真实 pi 子进程上的行为;不触碰生产配置。

### 准备

1. 用当前分支构建:`npm run build`;确认四门禁通过(见上)。
2. **隔离 HOME + 彻底清环境**:Linux 布局下 config/data/state 全在 HOME 内,pi 自身配置在固定的 `$HOME/.pi/agent/`(`src/paths.ts`:piHome 恒 `homedir/.pi`,不随 configDir 迁移)。用 `env -i` 白名单启动,避免继承生产 `PI_MATRIX_*`、`PI_WORKDIR`、`PI_ATTACHMENTS_DIR`、`PI_ATTACHMENTS_MAX_MB`、`PI_LOG_LEVEL`、`PI_CLI_PATH`、`PI_LANGUAGE`、`XDG_*`、`HTTP(S)_PROXY` 等把测试实例指到生产目录/覆盖 language:
   ```bash
   TEST_HOME=$(mktemp -d /tmp/pi-courier-idle-XXXXXX)
   # 只读复制 pi 的 LLM provider 配置(README §3 Step 0 的 models.json/auth.json/settings.json),保持 0600,不修改原件:
   mkdir -p "$TEST_HOME/.pi/agent"
   cp -p "$HOME/.pi/agent/models.json" "$HOME/.pi/agent/auth.json" "$HOME/.pi/agent/settings.json" "$TEST_HOME/.pi/agent/"
   # 关闭继承的生产环境;PATH 保留以便解析 node/pi;如网络需要代理显式传入测试值
   env -i HOME="$TEST_HOME" PATH="$PATH" LANG=C.UTF-8 TERM=dumb \
       node dist/standalone.js
   ```
   说明:`pi` CLI 若不在 PATH 中,先在清理后的环境确认 `command -v pi` / `node` 可用,或把绝对 `cliPath` 写入测试配置(不要依赖被清掉的 `PI_CLI_PATH`);provider 配置必须可用,否则场景 A(回复)、B(会话延续)、C(90s bash 工具调用)无法成立。生产部署机(10.88.88.88)上同样用临时 HOME 跑测试实例,绝不改生产 `~/.config/pi-courier/pi-courier.json` 或 `~/.pi/agent/*`;必须时只读复制。
3. 使用**真实 Matrix 测试账号**(按 `~/.zcode/MatrixRegisterTestAccount.md` 注册,用户名带时间戳、唯一不可复用;记录 username/MXID):在 `$TEST_HOME/.config/pi-courier/pi-courier.json` 写入矩阵 homeserver/token、`multiProject: true`、`auth.trustedUsers/adminUserId`、`language: "zh"`、`idleSuspendMinutes: 1`(全局 1 分钟便于验收)及至少两个 `projects` 条目(一个开启、一个项目级 `idleSuspendMinutes: 0`),记录配置文件 sha256 与 test account MXID;配置中的 workdir 指向 `$TEST_HOME` 内隔离目录,不指向生产项目。
4. 启动日志确认:transports connected、pi RPC ready、无配置告警(或按场景出现预期 `startup.idleSuspend.badValue`),`/pmctl list` 可达。
5. **收尾/销毁测试账号(必须)**:验收结束保存证据后,按 `~/.zcode/MatrixRegisterTestAccount.md` 用管理员 token 调 `/_synapse/admin/v1/deactivate/@${USERNAME}:matrix.purplelin.com`(`{"erase":true}`)销毁测试账号,并用登录接口确认返回 `M_FORBIDDEN`;记录销毁结果;测试临时 HOME 中的 token/配置/会话按安全方式清理或留待用户决定,绝不保留可用凭据/影响生产。

### 场景 A:到期自动挂起 + 通知 + 列表

1. 给项目房 A 发一条消息;确认项目进程 PID 存在(`ps -ef | grep -- '--session-dir'`,记 PID/session 路径)。
2. 等待 `1 分钟 + 扫描节拍(≤30s)+ 余量`(建议 2 分钟);观察:
   - 房间先收到 `idleSuspend.announce` 通知(时间戳早于进程退出);
   - 进程 PID 消失,`/pmctl list` 显示 `⏸️ 已挂起`,绑定仍在配置中、bot 仍在房间、目录未变;`/pmctl show` 状态一致;
   - `/pmctl list` 中共享默认/管理房不受影响;项目级 0 的项目 B 进程保持运行。
3. 再等一个空闲周期:确认没有重复通知/重复挂起/异常日志。

### 场景 B:下一条消息懒启动 + 会话延续 + resume + restart 竞争

1. 在已自动挂起的项目房 A 发一条追问(引用上一轮内容);确认新 PID 启动、回复延续上一轮上下文、`/pmctl list` 变 `✅ 运行中`、挂起标记消失、监听/预设正常。
2. 手动 `/pmctl suspend A` 后再 `/pmctl resume A`(不发消息):列表不再显示 `⏸️ 已挂起`,进程仍停(不主动 spawn);发消息才启动。
3. 手动 `/pmctl suspend A` 与自动到期时间接近时(可把全局设为 1 分钟并等接近到期手动执行):**至多一次自动通知 + 手动回执**、一次停止、列表状态正确,无双重回执/异常(手动 owner 胜出时不会发自动通知)。
4. `/reload all`(或 `/reload`)与自动到期窗口竞争:在项目房 A 刚闲置接近 1 分钟时发 `/reload all`;确认进程重启成功、日志出现 `"restarting"`/`"restarted"` 对应生命周期重置、房间没有随后立刻收到自动挂起通知/被停止;再等完整 1 分钟才到期。**失败/跳过可见性**:若恰好挂起先完成,确认不会出现被重启复活的孤儿进程(日志无重启后新 PID 残留、无挂起标记错乱),且 `/reload` 单房回执为 `cmd.reload.skipped`、`/reload all`/登录摘要把该房计入 skipped 而非 restarted。

### 场景 C:忙碌跳过与回合结束重置

1. 在项目房 A 发起一个明显超过 1 分钟的长任务(例如让 agent 执行一个 90 秒的 bash 命令,制造 streaming/队列);等待超过 `1 分钟 + 扫描节拍`:
   - 期间不出现挂起通知、PID 不消失、`/pmctl list` 保持运行;(`pendingMessageCount>0` 时同理,可再发 `/queue`)
   - 回合结束后再等完整 1 分钟以上才出现自动挂起通知与停止;不会在回答刚结束立即挂起。
2. **桥侧长命令**:在项目房 A 发 `! sleep 90`(或 `/bash sleep 90`),等待超过 `1 分钟 + 扫描节拍`:期间不出现挂起通知、PID 不消失(由 `extraBusy` 的 bashTracker 判定覆盖);命令结束后再等完整空闲周期才自动挂起。可另用 extension_ui 提问(若测试扩展可用)观察待答期间不挂起;`/compact`/`/recap` 同理可在测试实例验证。
3. 制造一次不可读状态(可选,如强杀/暂停测试账号对应的 pi 子进程或模拟探测超时):确认安全侧不误停、下轮重试,不崩溃。

### 场景 D:非法配置 / 默认关闭 / 共享默认 / 未启动 / 单工程 guarded

1. 将全局改为非法值(如 `"1"`、`1e308` 或 `-5`),重启测试实例:启动日志出现 `startup.idleSuspend.badValue` 告警,不崩溃;等待超过 2 分钟不自动挂起(视为关闭)。
2. 移除 `idleSuspendMinutes` 或设 `0`,重启:不自动挂起。
3. 绑定一个从未发过消息的项目房(如 `/pmctl bind`):等待超过周期后仍为"未启动",**不是**"已挂起",无通知、无进程。
4. 单工程模式 + guarded 绑定(若环境允许):该房有专用进程,可按配置自动挂起;普通共享房/默认进程不受影响。注意单工程模式 `/pmctl list|show|resume` 会被 controller 以 `pmctl.singleProjectMode` 拒绝(`src/rpc/pmctl-controller.ts:190-194`),因此本项只用**房间通知 + 日志(`[idle-suspend]` / `idle timeout`)+ PID 消失 + 下一条消息懒恢复**验收,不把 `/pmctl` 列表/恢复作为单工程验收步骤;同时可验证在配置级设 `idleSuspendMinutes: 0` 重启后不再挂起。

### 场景 E:清理与重启

1. 自动挂起前后执行 `/pmctl rm`(确认流程):无幽灵挂起标记、无残留计时日志、无通知发往已退出的房间;若 rm 与通知窗口重叠,确认 rm 在有界时间内完成(B 单测已给 fake-timer 上限,真机记录观察时长)。
2. 对测试实例发送 SIGTERM:确认显式 `shutdownChain` 调用 `scheduler.stop()` 后进程迅速退出、日志正常关停;重启实例后 `/pmctl list` 显示"未启动"而非残留"已挂起"。**证据界定**:SIGTERM 走 `stop()` 后有 `process.exit`,不能证明 `unref`;`unref` 由 D1 单元测试(spy `setInterval`/timer 注入缝断言 `.unref()` 调用)作为证据,此处只验证关停清理与不写回。
3. `stopAll`/重启清理:在测试/组合夹具中触发 stopAll 后确认调度器状态清空、`onStopAll` 调用;真机重启后无残留内存状态。
4. 检查日志:无未处理 Promise rejection、无重复停进程、无 `idle timeout`/`[idle-suspend]` 对共享默认进程的自动停止记录;固定按 `[idle-suspend]` 与 `idle timeout` 两个日志标记 grep;保存验收证据(关键日志片段、`/pmctl list` 输出、PID 前后对照、四门禁输出)到 PR 描述或 `docs/reviews/` 下留档。

## 实施小票拆分(4 张)

### 票 1:配置字段、归一/快照与 i18n 文案

- **涉及文件**:`src/types.ts`、`src/config.ts`、`src/i18n/zh.ts`、`src/i18n/en.ts`、`tests/config.test.ts`(或新 `tests/config-idle-suspend.test.ts`)、`tests/i18n.test.ts`。
- **内容**:新增 `MsgBridgeConfig.idleSuspendMinutes` / `ProjectConfig.idleSuspendMinutes` 类型与注释;实现 `IDLE_SUSPEND_MINUTES_DEFAULT`、`idleSuspendConfig(cfg)`(全局+项目级归一、非法值→0、实际 roomId 路径、安全 value 字符串化(最终 `"[unprintable]"`)、畸形输入安全、独立快照);新增 zh/en 五个文案键;补配置与 i18n 测试。
- **验收点**:测试用例 A1–A10、E1 全绿;非法值(含 `1e308`/Symbol/循环对象/抛错 toString/畸形 projects)不抛错不误开启;项目级 `0`/非法不回落全局;快照后修改 store 不生效;`npm run typecheck`、`npm run lint` 通过。

### 票 2:ProjectManager 生命周期门/epoch/prompt 租约、stopFailed 隔离、restart 状态与通知顺序

- **涉及文件**:`src/rpc/project-manager.ts`、`src/rpc/pi-rpc.ts`、`src/rpc/pmctl-controller.ts`、`src/rpc/command-map.ts`、`src/auth/headless-login.ts`、`tests/project-manager.test.ts`、`tests/pi-rpc-respawn.test.ts`、`tests/pmctl-controller.test.ts`、`tests/headless-login.test.ts`(相关 command 测试)。
- **内容**:实现房间生命周期门、`lifecycleEpoch`(rm/stopAll 清理)、pending 计数/尾链/原子获取、`guard`/`mv`/`rm`/`resume`/`stopAll` 串行化与失败隔离;`PiRpcOptions.restartHook` 包住 `restartInternal`(手动 + L4)并返回 `"restarted" | "skipped"`,更新 `restartIdleRpcs`/`/reload`/登录摘要如实报告 skipped;`autoSuspendIfIdle(roomId, opts)`(`suspended`/`busy`/`skipped`/`failed`)、手动 `suspendProjectIfIdle` 新增 `"failed"` 与 pmctl 失败回执、`stopRpcChecked`(30s 有界)+ `stopFailed` 隔离(移出映射/迟到完成清隔离/未决拒绝 spawn)、`IDLE_SUSPEND_NOTICE_TIMEOUT_MS`/`IDLE_SUSPEND_STOP_TIMEOUT_MS`/`IDLE_SUSPEND_RETRY_MS`/`TURN_START_LEASE_MS` 导出;`enterRoomInbound`/`leaveRoomInbound`/`noteTurnStarting`/`clearTurnStarting` 与 `isRoomAutoBusy` 通知前后双探测;`extraBusy` 门内调用;`onProcessLifecycle`(started/restarting/restarted)与 `onStopAll`;保持 PR1 核心语义与 `stopAll` 代次保护。
- **验收点**:测试用例 B1–B14 全绿(尤其 B6/B8/B10/B12a–B12l 确定性时序与隔离/restart 跳过/prompt 串行);现有 PR1 `tests/project-manager.test.ts`、`tests/pi-rpc-respawn.test.ts`、`tests/pmctl-controller.test.ts` 全绿;`npm run typecheck` 通过。

### 票 3:空闲调度器 generation/token、Router 活动/入站租约/桥侧忙钩子与 standalone 组合根接线

- **涉及文件**:`src/rpc/idle-suspend.ts`(新)、`src/rpc/message-router.ts`、`src/rpc/extension-questions.ts`、`src/standalone.ts`、`tests/idle-suspend.test.ts`(新)、`tests/router-idle-activity.test.ts`(新,或并入现有 router 测试)、`tests/helpers.ts`(如共享 ProjectManager stub 需要补方法)。
- **内容**:实现 `IdleSuspendScheduler`(单定时器 30s、unref、导出 `IDLE_SUSPEND_SWEEP_MS`/`IDLE_SUSPEND_ATTEMPT_TIMEOUT_MS`/`IDLE_SUSPEND_LOG_PREFIX`、`isStarted()`、start/stop/tick/noteActivity/forget/clearAll、generation + attempt token/cancelled + `shouldContinue`、stop 后旧 tick 不通知/不停止/不写状态、未 start/stop 后 noteActivity no-op、单飞、失败冷却、通知不重发、单房尝试总超时、`[idle-suspend]` 日志);router 新增 `onRoomActivity`(accepted 或 turnStarted,pmctl 拒绝/只读不触发)、`roomBinding` 的 `enterRoomInbound`/`leaveRoomInbound`、`onTurnStarted`→`noteTurnStarting`/清理、`isBridgeBusy`(bashTracker/recap/compact/extension_ui),`ExtensionQuestions.hasPending`;standalone 取配置快照、启动告警、构造/启动/停止调度器、接 `onProcessLifecycle`/`extraBusy`/`onProjectRemoved`/`onStopAll`/`onRoomActivity`/`onRunSettled`。
- **验收点**:测试用例 C1–C12、D1–D12 全绿;`stop()` 后旧 tick 不发通知/不停止/不写回且无残留 timer/内存;共享默认/未启动/挂起/忙碌(含桥侧在途/prompt 租约)房被跳过;通知文本与次数只由调度器负责且先于停止、失败重试不重发;`npm run lint`、`npm run typecheck`、`npm run build` 通过。

### 票 4:README 双语文档与真机验收

- **涉及文件**:`README.md`、`README.zh-CN.md`(验收记录按要求放 PR 描述或 `docs/reviews/388-pr2-acceptance.md`;不改生产配置)。
- **内容**:双语补充多工程配置说明:字段位置与示例、全局/项目级优先级、`0`/缺省/非法值规则、重启生效、空闲重置点(含 restarting/restarted)、忙碌跳过(含桥侧在途/prompt 租约)、通知 best-effort、仅专用运行进程、单工程 guarded 的 `/pmctl` 限制、列表/恢复与下一条消息懒启动/会话延续、扫描节拍与延迟上限、固定日志标记 `[idle-suspend]`/`idle timeout`;按"真机验收方案"在隔离 HOME(清全环境 + 只读复制 pi provider 配置)+ 真实 Matrix 测试账号 + 实际部署完成场景 A–E,并执行测试账号销毁/校验与留证据。
- **验收点**:README 双语内容对齐;四门禁原样通过(`npm run lint`、`npm run typecheck`、`npm run build`、`npm test`);配置哨兵通过;真机场景 A(自动挂起/通知/列表)、B(恢复/延续/resume/restart 竞争与 skipped 回执)、C(忙碌跳过/桥侧长命令/回合重置)、D(非法/关闭/默认/未启动/单工程 guarded 日志验收)、E(rm 有界等待/退出/重启/stopAll 清理)全部有可核对记录;隔离环境未继承生产 `PI_*`/`XDG_*`,测试 provider 配置可回复,测试账号已按文档销毁并验证 `M_FORBIDDEN`,生产配置与真实用户数据零改动。
