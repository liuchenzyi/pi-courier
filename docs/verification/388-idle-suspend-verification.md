# Issue #388 PR2 `idleSuspendMinutes` 自动挂起 —— 隔离真实 Matrix 实例真机验收报告

- 验收日期：2026-12-25（首轮 UTC 05:24–05:40；补充复核 UTC 05:47:53–05:53:16；本地 CST 13:24–13:53）
- 结论：**任务要求的 5 个真机场景全部通过**（场景 1–3、场景 4（相位对齐忙碌跳过与完成重置）、场景 5）；补充复核运行（证据落盘）再次全部通过。
- 环境目录：`/tmp/pi-idle-e2e-1798176234`（下称 `$ENV`）；复核后已按要求清理并删除（见 §8 清理记录）。**含密文件曾有两处**：`$ENV/secrets/accounts.json` 与 `$ENV/home/.config/pi-courier/pi-courier.json`（均 0600），已随 `$ENV` 删除；本报告与最终结果不含任何 token/密码/注册令牌。
- 未修改任何产品源码或已有测试，未连接远程生产机。真实配置 `~/.config/pi-courier/pi-courier.json` 未被改写（mtime 仍为 2026-12-02）；未复制或改写真实凭据，现有检查（既有文件 mtime/atime）无证据显示验收期间读取了 `~/.pi/agent/auth.json`；但 `~/.pi/agent` 目录自身 mtime 在验收/复核窗口内观察到更新（见 §6“真实 HOME 边界”），故不能宣称“未触碰 `~/.pi`”。

## 1. 代码版本与构建产物

- 分支：`feat/388-idle-suspend`
- HEAD：`88d6bb7e8421dc047b34addd09ff06cb65d91e3c`
- 工作区状态：**包含未提交的 PR2 改动**（`git status` 显示 19 个已有文件修改 + 未跟踪 `src/rpc/idle-suspend.ts` 及 6 个新测试文件；本次验收从该工作区实际构建，而非旧 `dist` 或 HEAD 单独提交）。
- 构建/打包命令（实际执行）：
  - `npm run build`（`clean-dist.mjs && tsc`，退出 0）
  - `npm pack --pack-destination /tmp/pi-idle-e2e-1798176234` → `pi-courier-1.10.0.tgz`
  - tarball sha256：`ba638ff22d200cbafe1fd324f4bec2be68b5406411372afb6c2cd1828a25a84c`
  - 真实安装到隔离 prefix：`npm install --prefix /tmp/pi-idle-e2e-1798176234/prefix --omit=dev --no-audit --no-fund /tmp/pi-idle-e2e-1798176234/pi-courier-1.10.0.tgz`（added 318 packages；仅 npm registry 下载使用代理，运行期不继承代理）
- 运行版本：
  - Node `v24.20.0`、npm `11.19.0`、Linux `6.12.96+deb13-amd64`
  - pi-courier `1.10.0`（来自上述 tarball；入口 `prefix/node_modules/pi-courier/dist/standalone.js`）
  - 全局 `pi` CLI `1.0.0`（桥通过 `which pi` 解析，实际 spawn 的子进程为它）
  - 安装 prefix 时 npm 自动带入了 peer 依赖 `@earendil-works/pi-coding-agent@1.11.0`（仅导致欢迎卡显示 `v1.11.0`；实际子进程仍是全局 `pi 1.0.0`，未影响本次行为验证）

## 2. 隔离环境与部署

- 隔离环境目录：`$ENV=/tmp/pi-idle-e2e-1798176234`
- 隔离 HOME：`$ENV/home`；配置路径 `$ENV/home/.config/pi-courier/pi-courier.json`（chmod 600）
- 配置文件 sha256（配置写入后、首轮结束、补充复核结束后均一致）：`7b940204f633ac5e4fb77cb6ecff5cca043e44ba3a48b31b8c3658a828284298`
- 关键配置（token 已脱敏）：
  - `matrix.homeserverUrl = https://matrix.purplelin.com`
  - `matrix.accessToken = <bot 账号 token；仅存于 $ENV 内两处含密文件：隔离配置与 secrets/accounts.json，均 0600>`
  - `matrix.encryption = false`
  - `multiProject = true`
  - `idleSuspendMinutes = 1`（全局）
  - `projects["!eqJfOYfVpdWUASutvf:matrix.purplelin.com"].idleSuspendMinutes = 1`（proj-on）
  - `projects["!cmrSqRSWEUbVCVTNKP:matrix.purplelin.com"].idleSuspendMinutes = 0`（proj-off，项目级关闭）
  - `auth.trustedUsers / adminUserId = ["matrix:<tester MXID>"]`
  - `workdir = $ENV/projects`
  - `space.enabled = false`
  - `language = "zh"`、`logLevel = "debug"`、`instanceName = "idle388-e2e"`
- 假 OpenAI 端点（无真实模型凭据方案）：
  - 本地 Node 服务 `$ENV/fake-openai.mjs` 监听 `127.0.0.1:18765`
  - 同时实现 `/v1/responses`（SSE：`response.created` → `response.output_item.added`（含 `output_index:0`）→ `response.output_text.delta` → `response.output_item.done` → `response.completed`（`status:"completed"`））与 `/v1/chat/completions`
  - 回复内容为**回显收到的全部 user 消息**，从而确定性地验证会话延续；最新 user 消息含 `[SLOW]` 时延迟 75 秒（首个 delta 立即发出，确保 pi 处于 streaming/忙碌状态）
  - 隔离 HOME 扩展 `$ENV/home/.pi/agent/extensions/override-openai.ts`：`export default function (pi) { pi.registerProvider("openai", { baseUrl: "http://127.0.0.1:18765/v1" }); }`
  - `OPENAI_API_KEY=fake-key`（占位假值）；**未复制** `~/.pi/agent/auth.json` 中的真实凭据，既有文件 atime/mtime 检查无证据显示验收期间读取了它（见 §6“真实 HOME 边界”）
- 启动方式（`env -i` 彻底隔离环境，剥掉全部代理变量，避免 127.0.0.1 被代理）：

  ```bash
  env -i HOME="$ENV/home" \
    PATH="/home/barry/.nvm/versions/node/v24.20.0/bin:/usr/local/bin:/usr/bin:/bin" \
    TERM=dumb LANG=C.UTF-8 OPENAI_API_KEY=fake-key \
    /home/barry/.nvm/versions/node/v24.20.0/bin/node \
    "$ENV/prefix/node_modules/pi-courier/dist/standalone.js"
  ```

- 启动日志关键行（`$ENV/logs/bridge-setup.log` 首次启动；`$ENV/logs/bridge-main.log` 加载项目级覆盖后重启；`$ENV/logs/bridge-recheck.log` 补充复核重启）：
  - `[2026-12-25T05:26:44.807Z] [INFO] ✅ transports connected: matrix=up`
  - `[2026-12-25T05:26:47.576Z] [INFO] ✅ pi RPC connected (model: gpt-5.5, session: 01a2abaa-7e2d-76b2-b341-7eef39266ddc)`
  - `[2026-12-25T05:28:53.796Z] [INFO] ✅ transports connected: matrix=up`
  - `[2026-12-25T05:28:55.922Z] [INFO] ✅ pi RPC connected (model: gpt-5.5, session: 01a2abaa-7e2d-76b2-b341-7eef39266ddc)`
  - `[2026-12-25T05:47:58.093Z] [INFO] ✅ pi RPC connected (model: gpt-5.5, session: 01a2abaa-7e2d-76b2-b341-7eef39266ddc)`
  - `[2026-12-25T05:47:58.095Z] [INFO] 🚀 pi-courier ready. Waiting for messages...`

## 3. 测试账号与房间

本次新注册 2 个 Matrix 测试账号（时间戳用户名、仅注册一次）。凭据只写入 `$ENV` 内两处含密文件：`$ENV/secrets/accounts.json`（0600，含两个账号的密码/accessToken）与桥运行必需的隔离配置 `$ENV/home/.config/pi-courier/pi-courier.json`（0600，含 bot accessToken）；两处均未进入仓库/报告/结果，清理时两处都需删除。

- bot：`@idle388bot1798176255:matrix.purplelin.com`
- tester：`@idle388tester1798176255:matrix.purplelin.com`

房间与建立过程（均通过 tester 的 Matrix HTTP API 驱动，脚本 `$ENV/mx.py`）：

1. tester 调用 `POST /createRoom`（`is_direct: true`、`preset: trusted_private_chat`、邀请 bot）创建 DM：`!ZkVnmgyLWnPmwHnPrC:matrix.purplelin.com`；bot 自动加入。
2. tester 在 DM 发消息 `管理房初始化测试`；桥将其收养为管理房：
   - 日志：`[2026-12-25T05:27:30.500Z] [INFO] [project] management room initialized: !ZkVnmgyLWnPmwHnPrC:matrix.purplelin.com (项目管理（idle388-e2e）)`
   - 房间收到管理房帮助文本（orig 05:27:30.349Z）。
3. 在管理房执行 `/pmctl new proj-on` 与 `/pmctl new proj-off`，tester 接受邀请加入项目房：
   - `proj-on`：`!eqJfOYfVpdWUASutvf:matrix.purplelin.com`，workdir `$ENV/projects/proj-on`
   - `proj-off`：`!cmrSqRSWEUbVCVTNKP:matrix.purplelin.com`，workdir `$ENV/projects/proj-off`
4. 停止桥并在配置中写入项目级 `idleSuspendMinutes`（proj-on=1、proj-off=0），重启桥后两项目均为 `⏸️ 未启动`（按需懒启动），从而让“项目房首条消息触发项目 pi 进程”可被真实验证。

## 4. 真机场景验证（首轮验收，UTC 05:26–05:40）

> 时间均为 UTC；日志取自桥 stdout 日志；房间消息优先采用 Matrix `origin_server_ts`。
> **证据界定**：首轮运行中的 PID/`ps`/`pgrep` 观测当时只打印在会话输出里、**未保存为文件**，相关子进程现已退出，无法事后独立复核；因此首轮 PID 级陈述视为会话记录。**§5 的补充复核运行已把每个场景的 ps/pgrep、`/pmctl list` 回执与摘要落盘到 `$ENV/evidence/`，是可以事后独立核查的进程状态证据。** 首轮的启动/挂起日志、房间通知、`/pmctl list` 事件与会话文件仍可相互印证。

### 场景 1：正常启动与项目房首条消息触发项目 pi 进程并得到回复

- 步骤：
  1. 重启后 `/pmctl list` 确认两项目未启动（Matrix orig `05:29:08.548Z`）：`proj-on — ⏸️ 未启动`、`proj-off — ⏸️ 未启动`；桥子进程仅有默认 pi（当时观察到 PID 2927277）。
  2. tester 在 `proj-on` 发送首条消息（orig `05:29:13.100Z`）：
     `SCENARIO1-MARKER-388-ALPHA: 第一轮消息，请回显确认。`
- 期望：桥拉起 proj-on 专用 pi 子进程并返回回复；日志出现启动行。
- 实际：
  - 日志 `$ENV/logs/bridge-main.log:12`：`[2026-12-25T05:29:13.394Z] [INFO] [proj-on] 🚀 project pi process started: /tmp/pi-idle-e2e-1798176234/projects/proj-on`
  - 进程（会话观察，未落盘；可核查复验见 §5）：新子进程 **PID 2927494**（PPID 2927193，桥进程 PID 2927193）。
  - 收到回复（orig `05:29:14.211Z`，received `05:29:14.897Z`）：
    ```
    [FAKE-MODEL-ECHO] 共收到 1 条用户消息:
    [user#1] SCENARIO1-MARKER-388-ALPHA: 第一轮消息，请回显确认。
    ```
  - 会话文件生成：`$ENV/projects/proj-on/.pi-session/2026-12-25T05-29-13-831Z_01a2abac-bb66-75ae-9d11-a8d9f47b13dc.jsonl`（内容含 `SCENARIO1-MARKER-388-ALPHA`）。
- 结论：**passed**。

### 场景 2：静置超过 1 分钟自动挂起（通知 / 日志 / 列表 / PID）

- 步骤：场景 1 回合于 `05:29:14.104Z` settled 后不再发送消息，等待到期。
- 期望：房间先收自动挂起通知；桥日志出现 `[idle-suspend]` 与 `idle timeout`；`/pmctl list` 显示 `⏸️ 已挂起`；项目 pi 子进程退出。
- 实际：
  - 房间通知（orig `05:30:25.978Z`，received `05:30:26.201Z`；距 settled 约 71.9s）：
    ```
    🛌 「proj-on」已闲置 1 分钟，正在自动挂起该项目的 agent。
    在本房发条消息即可重新唤醒，会话会接着上次继续。
    ```
  - 日志 `$ENV/logs/bridge-main.log:31-32`：
    - `[2026-12-25T05:30:26.116Z] [INFO] [proj-on] 🛑 project pi process suspended (idle timeout; next message starts a fresh instance)`
    - `[2026-12-25T05:30:26.137Z] [INFO] [idle-suspend] room !eqJfOYfVpdWUASutvf:matrix.purplelin.com suspended after 1 min`
  - 通知的 `origin_server_ts`（05:30:25.978Z）早于停止日志（05:30:26.116Z），顺序为“先通知后停止”。
  - 进程（会话观察，未落盘；可核查复验见 §5）：PID 2927494 **已消失**；桥剩余子进程仅默认 pi（当时观察到 PID 2927277）。
  - `/pmctl list`（orig `05:30:31.403Z`）：`proj-on — ⏸️ 已挂起`；`proj-off — ⏸️ 未启动`。
  - `/pmctl show proj-on`（received `05:30:39.852Z`）：`状态: ⏸️ 已挂起`，工作目录与会话路径保留。
- 结论：**passed**。

### 场景 3：再发消息自动拉起新进程、会话延续、列表恢复运行

- 步骤：tester 在已挂起的 `proj-on` 发消息（orig `05:30:45.741Z`）：
  `SCENARIO3-MARKER-388-BETA: 唤醒后继续上一轮，请回显全部用户消息。`
- 期望：桥自动拉起新项目 pi 进程（新 PID）；回复中包含上一轮标记文本（会话延续）；`/pmctl list` 恢复 `✅ 运行中`。
- 实际：
  - 日志 `$ENV/logs/bridge-main.log:38`：`[2026-12-25T05:30:46.358Z] [INFO] [proj-on] 🚀 project pi process started: /tmp/pi-idle-e2e-1798176234/projects/proj-on`
  - 进程（会话观察，未落盘；可核查复验见 §5）：新子进程 **PID 2928466**（旧 PID 2927494 已不在）。
  - 回复（orig `05:30:47.142Z`，received `05:30:47.870Z`）：
    ```
    [FAKE-MODEL-ECHO] 共收到 2 条用户消息:
    [user#1] SCENARIO1-MARKER-388-ALPHA: 第一轮消息，请回显确认。
    [user#2] SCENARIO3-MARKER-388-BETA: 唤醒后继续上一轮，请回显全部用户消息。
    ```
  - 会话文件仍为同一文件 `2026-12-25T05-29-13-831Z_01a2abac-bb66-75ae-9d11-a8d9f47b13dc.jsonl`，且含两轮标记。
  - `/pmctl list`（orig `05:30:49.877Z`）：`proj-on — ✅ 运行中`。
- 结论：**passed**。

### 场景 4：忙碌跳过与回合结束重置

本场景实际做了两次 `[SLOW]` 回合：第一次（4A）验证完成重置；因调度器扫描节拍恰好落在慢速回合之外，另做了一次**相位对齐**的慢速回合（4B），确保一次扫描明确落在 `[60s, 75s]` 忙碌窗口内，并在补充复核中落盘了进程证据。

**4A（完成重置基线）**

- 发送（orig `05:31:01.195Z`；桥收到 `05:31:01.702Z`）：`[SLOW] SCENARIO4-SLOW-388-GAMMA: 慢速任务，请回显并延迟约75秒完成。`
- 假端点日志 `$ENV/logs/fake-openai.log`：`responses.slow.start` 05:31:01.716Z → `responses.slow.done` 05:32:16.720Z（75.004s）。
- 期间检查（`05:32:06Z`，发送后 66s，已越过 1 分钟阈值）：无新增挂起通知（全房间仅场景 2 的 1 条旧通知）；当时观察到 PID 2928466 存活；`/pmctl list`（orig `05:32:09.392Z`）显示 `proj-on — ✅ 运行中`。
- 回复（orig `05:32:16.782Z`）包含 3 条用户消息；桥 `[proj-on] [agent] settled` 在 `05:32:16.728Z`。
- 完成后的挂起：通知 orig `05:33:25.996Z`（距 settled 约 69.3s，> 60s）；日志 `$ENV/logs/bridge-main.log:75-76`：
  - `[05:33:26.174Z] [INFO] [proj-on] 🛑 project pi process suspended (idle timeout; next message starts a fresh instance)`
  - `[05:33:26.200Z] [INFO] [idle-suspend] room !eqJfOYfVpdWUASutvf:matrix.purplelin.com suspended after 1 min`
  - 当时观察到 PID 2928466 消失；`/pmctl list`（orig `05:33:27.018Z`）显示 `proj-on — ⏸️ 已挂起`。
- 说明：4A 中扫描节拍相对发送时刻为 +24s/+54s/+84s，因此没有节拍直接落在 60–75s 区间；4A 证明了“完成后重置窗口并延迟挂起”，忙碌跳过由 4B 与复核补充运行验证。

**4B（相位对齐：扫描节拍落在忙碌窗口内）**

- 重启桥（`$ENV/logs/bridge-main2.log`）：`[2026-12-25T05:36:43.120Z] [INFO] 🚀 pi-courier ready. Waiting for messages...`。调度器 `start()` 在 `src/standalone.ts:1262`（ready 日志在 `src/standalone.ts:1292` 之前），扫描间隔 `IDLE_SUSPEND_SWEEP_MS = 30_000`（`src/rpc/idle-suspend.ts:27`），故**推断**节拍约在 ready 后每 30s（约 `:13.1` / `:43.1`）。
- 发送并接收：脚本在本地时刻 `05:37:11.572Z` 发起；Matrix 事件 `origin_server_ts=05:37:11.402Z`（服务器时钟略先于本地时钟）；桥接收日志为 `$ENV/logs/bridge-main2.log:8` 的 `05:37:11.627Z`：
  `[SLOW] SCENARIO4B-SLOW-388-DELTA: 相位对齐慢速任务，用于验证忙碌跳过。`
- 假端点（`$ENV/logs/fake-openai2.log`，因同时写文件与 stdout 重定向导致每行重复一次）：请求 `05:37:12.394Z`，slow start `05:37:12.396Z`，slow done `05:38:27.400Z`（75.004s）；pi 在 `05:37:12.412Z` 即发出首个 delta（streaming 开始）。
- **关键忙碌窗口（推断依据）**：按上述 30s 节拍推断，一次到期扫描约在 `05:38:13.1Z`（桥接收后约 61.5s，已过 60s 阈值且距慢速回合结束约 14s），此时慢速回合仍在进行（settled `05:38:27.415Z`）。`src/rpc/idle-suspend.ts:330-332` 的 `busy` 分支不写日志，因此无法从日志直接看到该次扫描；首轮脚本在计划时刻 `05:38:18.120Z` 执行了 ps/list 检查，但该次 ps/pgrep 输出未落盘（会话记录显示 PID 2932265 存活），不能事后独立复核。
- 扫描后检查（首轮会话记录）：本回合期间挂起通知数 = **0**；子进程 PID 2932265 仍存活（`ps` 显示 PPID 2931941）；`/pmctl list`（orig `05:38:20.502Z`）显示 `proj-on — ✅ 运行中`、`proj-off — ⏸️ 未启动`。
- 回复（orig `05:38:27.539Z`）包含 4 条用户消息；桥 settled 于 `05:38:27.415Z`。
- 完成后的挂起：通知 orig `05:39:43.336Z`（距回复/完成约 75.8s，> 60s）；日志 `$ENV/logs/bridge-main2.log:30-31`：
  - `[2026-12-25T05:39:43.492Z] [INFO] [proj-on] 🛑 project pi process suspended (idle timeout; next message starts a fresh instance)`
  - `[2026-12-25T05:39:43.520Z] [INFO] [idle-suspend] room !eqJfOYfVpdWUASutvf:matrix.purplelin.com suspended after 1 min`
  - 当时观察到 PID 2932265 消失；`/pmctl list`（orig `05:39:46.653Z`）显示 `proj-on — ⏸️ 已挂起`。
- 结论：**passed**（忙碌期间跨越 1 分钟阈值未挂起、未发通知；回合结束重置完整空闲窗口，之后静置 > 1 分钟才挂起）。可独立核查的落盘复验见 §5。

### 场景 5：项目级 `idleSuspendMinutes` 覆盖（proj-off = 0 关闭全局自动挂起）

- 配置：全局 `idleSuspendMinutes = 1`；`projects["!cmrSqRSWEUbVCVTNKP:matrix.purplelin.com"].idleSuspendMinutes = 0`（proj-off）；重启生效（`$ENV/logs/bridge-main.log`）。
- 步骤：
  1. tester 在 `proj-off` 发送（orig `05:33:32.167Z`）：`SCENARIO5-PROJ-OFF-MARKER-388: 项目级关闭自动挂起验证。`
  2. 桥拉起 proj-off 专用进程：`[2026-12-25T05:33:32.451Z] [INFO] [proj-off] 🚀 project pi process started: /tmp/pi-idle-e2e-1798176234/projects/proj-off`，当时观察到子进程 **PID 2930042**（PPID 2927193）。
  3. 回复（orig `05:33:33.269Z`）回显 1 条用户消息；回合 settled 于 `05:33:33.163Z`。
  4. 静置等待 95 秒（检查时刻 `05:35:14Z`，距 settled 约 101 秒，超过“全局 1 分钟 + ≤30 秒扫描节拍”上限）。
- 期望：proj-off 不被自动挂起，无挂起通知，PID 存活，列表保持 `✅ 运行中`。
- 实际：
  - 当时观察到 PID 2930042 存活（`ps`: `2930042 2927193 01:42 pi`；首轮未落盘，可核查复验见 §5）。
  - proj-off 房间消息 3 条（欢迎卡、用户消息、回复），挂起通知 **0 条**。
  - `/pmctl list`（orig `05:35:21.305Z`）：`proj-on — ⏸️ 已挂起`，`proj-off — ✅ 运行中`。
  - 该段日志的 `[idle-suspend]`/`idle timeout` 仅出现 proj-on 的两次挂起，无 proj-off 记录。
- 结论：**passed**。

## 5. 补充复核运行（证据落盘，UTC 05:47:53–05:53:16）

目的：把每个场景的进程状态证据（`ps`/`pgrep` 原始输出、`/pmctl list` 回执、通知、日志摘录与时间戳）落盘到 `$ENV/evidence/`（共 32 个文件，总摘要 `$ENV/evidence/recheck-summary.json`），并对全部 5 个场景复验。脚本 `$ENV/recheck.py`；桥日志 `$ENV/logs/bridge-recheck.log`；假端点日志 `$ENV/logs/fake-openai-recheck.log`。

- 启动：桥 PID 2938885，`[05:47:58.095Z] ready`（`bridge-recheck.log:7`）；基线子进程只有默认 pi **PID 2938922**（`evidence/baseline-children.txt`，ps 输出）。
- 配置未变，sha256 仍为 `7b940204f633ac5e4fb77cb6ecff5cca043e44ba3a48b31b8c3658a828284298`；重启后 proj-on/proj-off 均为 `⏸️ 未启动`（`evidence/s1-pmctl-list-before.txt`）。

### 复核场景 1（passed）

- 发送 `RECHECK-S1-MARKER-388: 首条消息触发项目进程与回复。`：origin `05:48:06.826Z`，桥接收 `bridge-recheck.log:11` `05:48:07.074Z`。
- 子进程启动日志 `bridge-recheck.log:12`：`[05:48:07.207Z] [INFO] [proj-on] 🚀 project pi process started: .../projects/proj-on`。
- 进程证据：`evidence/s1-children-before.txt` 仅有 PID 2938922；`evidence/s1-children-after.txt` 为 PID 2938922 + **2939024**（PPID 2938885，均保存了完整 `ps` 输出与快照时刻）→ 新项目子进程 **PID 2939024**。
- 回复：origin `05:48:08.044Z`（`evidence/s1-reply.txt`，received `05:48:08.798Z`），回显 5 条历史 user 消息（含本轮 `RECHECK-S1-MARKER-388`）。

### 复核场景 2（passed）

- 静置后通知：origin `05:49:28.306Z`（`evidence/s2-notice.txt`，距 s1 settled `05:48:07.928Z` 约 80.4s），文本为 `🛌 「proj-on」已闲置 1 分钟，正在自动挂起该项目的 agent。…`。
- 挂起日志：`bridge-recheck.log:29-30`：
  - `[2026-12-25T05:49:28.523Z] [INFO] [proj-on] 🛑 project pi process suspended (idle timeout; next message starts a fresh instance)`
  - `[2026-12-25T05:49:28.549Z] [INFO] [idle-suspend] room !eqJfOYfVpdWUASutvf:matrix.purplelin.com suspended after 1 min`
- 进程证据：`evidence/s2-ps-project-pid.txt` 记录 `ps -o pid,ppid,etime,args -p 2939024` → `exit_code: 1`、输出无该进程；`evidence/s2-children-after-suspend.txt` 快照只剩默认 pi PID 2938922。
- `/pmctl list`：`evidence/s2-pmctl-list.txt`（received `05:49:39.115Z`，orig `05:49:38.961Z`）显示 `proj-on — ⏸️ 已挂起`、`proj-off — ⏸️ 未启动`。

### 复核场景 3（passed）

- 发送 `RECHECK-S3-MARKER-388: 唤醒后继续上一轮并回显全部消息。`：origin `05:49:39.666Z`，桥接收 `bridge-recheck.log:33` `05:49:39.892Z`。
- 启动日志 `bridge-recheck.log:34`：`[05:49:39.950Z] [INFO] [proj-on] 🚀 project pi process started: .../projects/proj-on`。
- 进程证据：`evidence/s3-children-after.txt` 为 PID 2938922 + **2939897**（PPID 2938885），即新项目子进程 PID 2939897（旧 2939024 已不在）。
- 回复：origin `05:49:40.723Z`（`evidence/s3-reply.txt`，received `05:49:42.437Z`）回显 6 条 user 消息，包含 `RECHECK-S1-MARKER-388` 与 `RECHECK-S3-MARKER-388`（会话延续）。
- `/pmctl list`：`evidence/s3-pmctl-list.txt`（received `05:49:48.825Z`，orig `05:49:48.557Z`）显示 `proj-on — ✅ 运行中`。

### 复核场景 4 与 5（并发运行；均 passed）

- 先在 proj-off 触发（场景 5）：origin `05:49:49.110Z`，桥接收 `bridge-recheck.log:52` `05:49:49.316Z`，启动日志 `:53` `[05:49:49.435Z]`；回复 origin `05:49:51.012Z`（`evidence/s5-reply.txt`）；`evidence/s5-children-started.txt` 捕获新子进程 **PID 2940005**（此前子进程集合为 [2938922, 2939897]，新增 2940005）。
- 场景 4B 相位对齐计划（写入 `evidence/recheck-summary.json`）：
  - `ready_epoch=1798177678.095`（`05:47:58.095Z`）；`IDLE_SUSPEND_SWEEP_MS=30_000`（`src/rpc/idle-suspend.ts:27`）；`idleSuspendScheduler.start()` 在 `src/standalone.ts:1262`（ready 日志 `src/standalone.ts:1292` 之前）。
  - 计划发送 `T=05:50:23.095Z`，预期到期扫描 `05:51:28.095Z`（ready + 7×30s，为**基于源码与 ready 日志的推断**；`busy` 分支不写日志：`src/rpc/idle-suspend.ts:330-332`）。
- 实际发送：本地 `05:50:23.095Z`；Matrix origin `05:50:23.285Z`；桥接收 `bridge-recheck.log:70` `05:50:23.532Z`；假端点 `05:50:23.558Z` 请求，slow start `05:50:23.559Z`，slow done `05:51:38.564Z`（75.005s）。
- 预期扫描时刻 `05:51:28.095Z` = 桥接收后 **64.56s**（已超过 60s 阈值，距慢速回合结束约 10.5s），慢速回合仍在进行；实际检查在 `05:51:33Z`（预期扫描后约 5s，仍处于慢速回合内，保存于 `evidence/s4b-mid-children.txt` 的 `at` 字段）：
  - `evidence/s4b-mid-children.txt`：子进程快照 `[2938922(默认), 2939897(proj-on), 2940005(proj-off)]`，**proj-on 项目进程 PID 2939897 存活**（PPID 2938885）。
  - `evidence/s4b-mid-notices.txt` 为 `[]`：本回合期间挂起通知 0 条。
  - `evidence/s4b-mid-pmctl-list.txt`（received `05:51:36.306Z`，orig `05:51:35.225Z`）：`proj-on — ✅ 运行中`、`proj-off — ✅ 运行中`。
- 回复：orig `05:51:38.629Z`（`evidence/s4b-reply.txt`，回显 7 条 user 消息）；settled 日志 `bridge-recheck.log:87` `[05:51:38.572Z]`。
- 完成后的挂起：通知 orig `05:52:59.299Z`（`evidence/s4b-notice.txt`；距 settled/reply 约 80.7s > 60s）；日志 `bridge-recheck.log:89-90`：
  - `[2026-12-25T05:52:59.462Z] [INFO] [proj-on] 🛑 project pi process suspended (idle timeout; next message starts a fresh instance)`
  - `[2026-12-25T05:52:59.483Z] [INFO] [idle-suspend] room !eqJfOYfVpdWUASutvf:matrix.purplelin.com suspended after 1 min`
  - 进程证据：`evidence/s4b-ps-project-pid.txt`（`ps -p 2939897` → `exit_code: 1` 无该进程）；`evidence/s4b-children-after-suspend.txt`（`at 05:53:00Z`）只剩默认 pi 2938922 与 proj-off 2940005（proj-on 2939897 已退出）。
  - `/pmctl list`：`evidence/s4b-pmctl-list-after.txt`（orig `05:53:07.601Z`）显示 `proj-on — ⏸️ 已挂起`、`proj-off — ✅ 运行中`。
- 场景 5 最终检查（`evidence/s5-children-after-wait.txt`，`at 05:53:08Z`，距 proj-off 触发已 **199.3s**）：
  - 子进程仍为默认 pi 2938922 + **proj-off PID 2940005**；`evidence/s5-ps-project-pid.txt` 中 `ps -p 2940005` → `exit_code: 0`，输出 `2940005 2938885 03:18 pi`（存活）。
  - `evidence/s5-notices.json` 为 `[]`：proj-off 挂起通知 0 条。
  - `evidence/s5-pmctl-list.txt`（orig `05:53:14.358Z`）：`proj-on — ⏸️ 已挂起`、`proj-off — ✅ 运行中`。
  - 日志无 proj-off 的 `idle timeout` / `[idle-suspend]` 记录。
- 结论：**passed**（4B 忙碌期间跨过 1 分钟阈值未挂起/未通知，完成后 > 60s 才挂起；proj-off 项目级 0 覆盖在 199.3s 后仍运行）。

## 6. 额外观察与限制 / 未覆盖项

- **进程与关停**：
  - 首轮桥收到 SIGTERM 后约 2 秒内退出并断开 Matrix（`bridge-setup.log`: `05:28:45.791Z SIGTERM received`，`05:28:45.807Z Disconnected`；`bridge-main2.log`: `05:39:46.858Z` / `05:39:46.871Z`）。
  - 补充复核桥：`bridge-recheck.log:95-96` `[05:53:15.177Z] SIGTERM received` / `[05:53:15.190Z] Disconnected`，进程退出码 0（`evidence/recheck-summary.json`）。复核结束后 `ps -eo pid,args | grep pi-idle-e2e-1798176234` 无命中，端口 18765 未监听；假端点亦已停止。
- **日志错误统计（已修正）**：
  - 首轮三份桥日志共 **8 条** `[ERROR] ... {"errcode":"M_NOT_FOUND","error":"Event not found."}`：`bridge-setup.log:10/33/38`（3 条）、`bridge-main.log:9/29/97`（3 条）、`bridge-main2.log:19/28`（2 条）。
  - 补充复核日志 `bridge-recheck.log:9/27/68` 另有 3 条同类错误；四份桥日志合计 **11 条**，全部为 Matrix SDK 对不存在事件的查询噪声，不影响功能。
  - 全部桥日志 `[WARN]` 为 **0 条**；`grep -niE 'unhandled|uncaught|rejection'` 无命中（均已按 `logs/*.log` 实跑核对）。
- **首轮 PID 证据界定（已修正）**：首轮运行未把 `ps`/`pgrep` 输出写入文件，且日志不含子进程 PID（`grep -nE '2927494|2928466|2932265|2930042|2927277' logs/*.log` 无命中），这些进程现已退出，故首轮 PID 级陈述无法事后独立复核。补充复核运行已将全部进程状态证据保存到 `$ENV/evidence/`（见 §5，文件共 32 个，含 `recheck-summary.json`）。
- **场景 4B 推断标注（已修正）**：扫描节拍落在忙碌窗口的时间基于 `IDLE_SUSPEND_SWEEP_MS=30_000`（`src/rpc/idle-suspend.ts:27`）、`idleSuspendScheduler.start()`（`src/standalone.ts:1262`）先于 ready 日志（`src/standalone.ts:1292`）与 `busy` 分支无日志（`src/rpc/idle-suspend.ts:330-332`）推断；复核运行已在预期扫描后 5s 落盘 `ps` 快照、`/pmctl list` 回执与 0 条通知文件，可核查“预期扫描时刻项目进程仍存活且未挂起”。
- **真实 HOME 边界（已修正）**：
  - 未复制或改写 `~/.pi/agent/auth.json`、`settings.json`、`models-store.json` 等真实凭据/配置内容；`stat` 显示这些文件 mtime 保持原值（auth.json 2026-10-14、settings.json 2026-10-28、models-store.json 2026-11-10），atime 均早于验收开始（auth.json/settings.json 2026-12-25 08:45、models-store.json 08:48；本机 relatime 下无法完全排除读取，但无验收期间读取的证据）。`~/.config/pi-courier/pi-courier.json` mtime 仍为 2026-12-02 15:45:22、atime 08:44。
  - 但 `~/.pi/agent` **目录自身** mtime/ctime 在验收/复核窗口内发生更新（复核员记录 13:35:35.577；本次复核 `stat` 观察到 13:43:51.001971105），`find ~/.pi/agent -maxdepth 2 -newermt '2026-12-25 00:00:00'` 只列出目录本身。验收中曾执行只读 `pi --version`（未隔离 HOME），也可能来自其他外部进程；现有材料无法判定该目录元数据变更是否由本验收触发。因此本报告**不宣称“未触碰 ~/.pi”**，仅确认既有配置文件内容/时间戳未见改动。
- **凭据位置（已修正）**：本次签发的真实 secret 值扫描全仓与 `$ENV`，仅命中两处孤立含密文件：`$ENV/secrets/accounts.json`（两账号密码/accessToken）与 `$ENV/home/.config/pi-courier/pi-courier.json`（bot accessToken），均 chmod 600；另命中仓库既有 `docs/DEVLOG.md` 中的历史通用测试密码约定记录（非本次新签发凭据）。报告、最终结果、桥日志与 `evidence/` 均无 token/密码。
- **清理遗留（已补充）**：
  - `$ENV` 内待清理：`secrets/accounts.json`、`home/.config/pi-courier/pi-courier.json`（含密，均 0600）、`home/.local/share/pi-courier/` 运行数据、`projects/` 测试会话、`evidence/`、`logs/`、`prefix/`、tarball 与脚本等。
  - `$ENV` 外遗留：`/tmp/pi-idle-e2e-current-dir`（内容为 `$ENV` 路径字符串）、`/tmp/pi-idle-e2e-ts`（内容为时间戳 `1798176234`）、`/tmp/pi-idle-e2e-secrets`（空目录，13:23 创建）。三者不含凭据，但清理时应一并删除。
  - 当前 `$ENV` 下无运行中进程（复核结束后已核对进程与 18765 端口）。
- **未在本轮真机覆盖的项**（由单测/既有自动化覆盖，见 `docs/reviews/388-pr2-acceptance.md`；本报告不宣称已真机执行）：
  - 非法全局/项目级配置值启动告警（`startup.idleSuspend.badValue`）、缺省/全局 0 默认关闭；
  - 从未启动房间、单工程 guarded 绑定、手动 `/pmctl suspend|resume`、`/reload all` 与到期竞争、`/pmctl rm` 与通知窗口竞争；
  - `!`/`!!`/`/bash`/`/compact` 桥侧忙碌钩子与 extension_ui 待答（本轮忙碌跳过验证的是 pi 进程 streaming 状态路径）；
  - 挂起状态下重启桥后 `/pmctl list` 应显示“未启动”而非残留“已挂起”的显式断言（本轮重启发生在首次挂起之前，以及最后一次挂起后停机未再重启）。
- **测试账号销毁（复核后已执行）**：复核时环境未提供管理员 token，改用 Matrix client API `POST /_matrix/client/v3/account/deactivate`（`erase:true` + 密码 UIA）自助停用两个账号；bot 与 tester 均返回 HTTP 200（响应含 `id_server_unbind_result`），随后登录校验均返回 HTTP 403 `M_FORBIDDEN`。两个账号仅本次验收使用，凭据文件已随 `$ENV` 删除；清理记录见 §8。
- **假端点日志重复行说明**：`fake-openai2.log` / `fake-openai-recheck.log` 早期配置把服务 stdout 重定向到与 `FAKE_OPENAI_LOG` 同一文件，导致每行出现两次；复核脚本已分离 stdout（`fake-openai-recheck.stdout`）与日志文件（`fake-openai-recheck.log`），复核日志无重复。不影响请求/延迟时间判定。

## 7. 证据文件索引（复核清理前位于 `$ENV=/tmp/pi-idle-e2e-1798176234`；`$ENV` 与 `/tmp/pi-idle-e2e-*` 已于复核后删除，以下为当时索引留档）

| 文件 | 内容 |
|---|---|
| `logs/bridge-setup.log` | 首轮：首次启动、管理房收养、`/pmctl new` 建房与优雅停机 |
| `logs/bridge-main.log` | 首轮：写入项目级配置并重启后的启动、场景 1–5（含 4A）完整日志 |
| `logs/bridge-main2.log` | 首轮：相位对齐忙碌跳过（4B）日志 |
| `logs/bridge-recheck.log` | 补充复核：启动、场景 1–5 复验、SIGTERM 关停完整日志 |
| `logs/fake-openai.log`、`logs/fake-openai2.log`、`logs/fake-openai-recheck.log` | 假 OpenAI 端点请求/延迟日志（不含任何请求头/凭据） |
| `logs/fake-openai-recheck.stdout` | 补充复核假端点 stdout（与日志文件分离） |
| `evidence/`（32 个文件） | **补充复核落盘证据**：`recheck-summary.json`、各场景 `s*-children*.txt`、`s*-ps-project-pid.txt`、`s*-reply.txt`、`s*-notice.txt`、`s*-pmctl-list*.txt`、`s4b-mid-notices.txt`、`s5-notices.json`、`startup.txt` 等 |
| `events.jsonl` | tester 视角收集的房间消息事件（含 `origin_server_ts` 与 `received_at`） |
| `state.json` | 房间别名/sync token（非 Matrix 凭据） |
| `mx.py`、`fake-openai.mjs`、`run_s4b.py`、`recheck.py` | 本次验收与复核脚本 |
| `secrets/accounts.json` | **含密**：两个测试账号的登录凭据（chmod 600，清理时删除） |
| `home/.config/pi-courier/pi-courier.json` | **含密**：隔离配置（含 bot accessToken，chmod 600；清理时删除） |
| `home/`、`projects/` | 隔离 HOME 运行数据与项目会话文件（测试数据） |
| `pi-courier-1.10.0.tgz`、`prefix/` | 本次实际部署的打包产物与隔离安装 |
| `/tmp/pi-idle-e2e-current-dir`、`/tmp/pi-idle-e2e-ts`、`/tmp/pi-idle-e2e-secrets`（$ENV 外） | 指向 `$ENV` 的路径/时间戳指针文件与空目录（不含凭据，已一并删除） |

## 8. 复核后清理记录（2026-12-25）

- 进程检查：记录的 `bridge.pid=2938885`、`fake-openai.pid=2938871` 均不在 `/proc`；`ps -eo pid,ppid,user,args | grep -E "pi-idle-e2e-1798176234|fake-openai|idle388"` 无命中；18765 端口未监听（此前各轮桥均已 SIGTERM 正常退出，无子进程残留）。
- 账号自助停用：`POST https://matrix.purplelin.com/_matrix/client/v3/account/deactivate`（`erase:true`，`m.login.password` UIA，使用各自 access token）对 bot 与 tester 均返回 HTTP 200（`id_server_unbind_result`）；随后同凭据登录校验均返回 HTTP 403 `M_FORBIDDEN`。
- 文件清理：已删除整个 `$ENV=/tmp/pi-idle-e2e-1798176234`（隔离 HOME、配置、`secrets/accounts.json`、会话、安装 prefix、日志与 `evidence/`）以及 `/tmp/pi-idle-e2e-current-dir`、`/tmp/pi-idle-e2e-ts`、`/tmp/pi-idle-e2e-secrets`；`ls -ld /tmp/pi-idle-e2e*` 确认无残留。保留本报告 `docs/verification/388-idle-suspend-verification.md`。
