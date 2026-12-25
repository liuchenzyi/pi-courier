# Issue #388 PR2 `idleSuspendMinutes` 自动挂起 —— Windows 真机验收报告

- 验收日期：2026-12-25（UTC 06:44–06:54）
- 验收机器：`DESKTOP-INF6AUF`（用户 `shanbin song`），Windows 10/11 + PowerShell，Node `v24.16.0`、npm `11.13.0`
- 分支：`feat/388-idle-suspend`（源码提交 `2b92a73` + 文档同步 `73469d2`）
- 结论：**5 个 Windows 真机场景全部通过**；项目级覆盖、忙碌跳过、回合结束重置、会话延续与进程退出均已验证。
- 本次验收使用 Linux 验证时相同的打包产物：`pi-courier-1.10.0.tgz`
  - sha256：`ba638ff22d200cbafe1fd324f4bec2be68b5406411372afb6c2cd1828a25a84c`（与 Linux 真机验收报告的 tarball 一致）
  - 安装方式：`npm install --prefix <temp>\prefix --omit=dev --no-audit --no-fund <tarball>`（added 318 packages，退出 0）
  - 运行入口：`<temp>\prefix\node_modules\pi-courier\dist\standalone.js`，pi CLI 使用隔离安装的 `@earendil-works/pi-coding-agent/dist/cli.js`

## 隔离环境

- 临时目录：`C:\Temp\pi388-win-e2e`（验收后已整体删除）
- 隔离 HOME：`C:\Temp\pi388-win-e2e\home`（`USERPROFILE`、`HOME`、`APPDATA`、`LOCALAPPDATA`、`TEMP` 全部指向临时目录）
- 隔离配置：`C:\Temp\pi388-win-e2e\home\.pi\pi-courier.json`（Windows 布局，含 bot token，验收后随目录删除）
- 关键配置：
  - `matrix.encryption = false`（与 Linux 验收一致，简化真实 Matrix 收发）
  - `multiProject = true`、`idleSuspendMinutes = 1`（全局）
  - 重启后 `projects[proj-on].idleSuspendMinutes = 1`、`projects[proj-off].idleSuspendMinutes = 0`
  - `auth.trustedUsers / adminUserId = ["matrix:<tester MXID>"]`
  - `space.enabled = false`、`language = "zh"`、`logLevel = "debug"`
- 模型后端：本地假 OpenAI 端点（`127.0.0.1:18766`），同时实现 `/v1/responses` 与 `/v1/chat/completions`，回显全部 user 消息；带 `[SLOW]` 的请求延迟 95 秒。未使用真实模型凭据，未复制或改写真实 `~/.pi` 凭据。
- 进程启动：`env` 剥除全部代理变量，子进程 `USERPROFILE` 等指向隔离 HOME；bridge 与 fake server 均由本次验收脚本持有 PID，结束后只按 PID 停止。

## 测试账号

本次自行注册两个 Matrix 测试账号（唯一时间戳用户名，仅注册一次，凭据只存在临时目录，验收后删除）：

- bot：`@idle388winbot1798180227:matrix.purplelin.com`
- tester：`@idle388wintester1798180227:matrix.purplelin.com`

验收结束后通过 Matrix client API 自助停用：

- bot：`POST /_matrix/client/v3/account/deactivate` 返回 `200`（`id_server_unbind_result: success`），登录校验返回 `403 M_FORBIDDEN`
- tester：同上，`200` / 登录校验 `403 M_FORBIDDEN`

## 环境观察（预先存在，不是 #388 PR2 引入）

本机 Windows Time 服务未启动（`w32tm /query /status` 报 `服务尚未启动 (0x80070426)`），本机时钟比 Matrix 服务器快约 **70.6 秒**。桥的入站过滤以本地 `Date.now()` 记录 `connectedAt`，并与 Matrix 事件的服务器 `origin_server_ts` 比较；本机时钟领先时，桥启动后约 70 秒内收到的消息会被判定为 `stale` 丢弃（这是仓库既有逻辑，与本次 PR2 无关）。

验证期间的处理：在每次 bridge ready 后等待 `skew + 8s`（约 78.6 秒）再发送第一条消息，使事件服务器时间晚于 `connectedAt`；随后所有消息均正常进入桥。该现象已记录，未改产品代码。

## 真机场景结果（5/5 通过）

> 时间戳：`host` 为本机时钟（比服务器快约 70s）；`server` 为 Matrix `origin_server_ts` 换算的 UTC。

| 场景 | 结果 | 关键证据 |
| --- | --- | --- |
| 1. 正常启动与项目房首条消息触发项目 pi 进程并回复 | passed | tester 于 host `06:48:23.253Z` 发 `WIN-S1-MARKER-388-ALPHA: 首轮消息，请回显确认。`；bridge 日志 `06:48:24.523Z` `[proj-on] project pi process started: ...\projects\proj-on`；新项目 pi PID `29432`；回复 server `06:47:17.850Z`（host received `06:48:28.846Z`）回显 1 条用户消息。 |
| 2. 静置超过 1 分钟自动挂起（通知/日志/list/PID） | passed | 挂起通知 server `06:48:22.633Z`（host received `06:50:14.907Z`）：`🛌 「proj-on」已闲置 1 分钟，正在自动挂起该项目的 agent。`；bridge 日志 `06:49:33.217Z` `project pi process suspended (idle timeout...)` 与 `06:49:33.249Z` `[idle-suspend] ... suspended after 1 min`；`proj-on` 子进程已消失；`/pmctl list` 显示 `proj-on — ⏸️ 已挂起`、`proj-off — ✅ 运行中`。 |
| 3. 再发消息自动拉起新进程、会话延续、列表恢复运行 | passed | 发 `WIN-S3-MARKER-388-BETA`；新项目 pi PID `24380`（旧 PID `29432` 已不在）；回复 server `06:49:10.820Z` 回显 `[user#1] WIN-S1-MARKER-388-ALPHA` 与 `[user#2] WIN-S3-MARKER-388-BETA`（会话延续）；`/pmctl list` 显示 `proj-on — ✅ 运行中`。 |
| 4. 忙碌跳过与回合结束重置 | passed | `[SLOW] WIN-S4-MARKER-388-GAMMA`（host 发起 `06:50:25.997Z`，fake slow 95s）：+75s 检查 `notices=0`、PID `24380` 存活、`/pmctl list` 运行中；回复 server `06:50:51.104Z`（host `06:52:01.4Z`）完成；再等 95s 后挂起通知 server `06:51:52.699Z`（host `06:53:02.7Z`），bridge 日志 `06:53:03.227Z` suspend、`06:53:03.241Z` idle-suspend，PID 消失，`/pmctl list` 显示 `proj-on — ⏸️ 已挂起`。 |
| 5. 项目级 `idleSuspendMinutes` 覆盖（proj-off=0 关闭全局自动挂起） | passed | 全局 `1`、`proj-off=0`（重启生效）；发 `WIN-S5-MARKER-388-PROJ-OFF` 并回显；等待 95s 后 `proj-off` 子进程 PID `28260` 仍存活、挂起通知 0 条、`/pmctl list` 显示 `proj-off — ✅ 运行中`；日志无 `proj-off` 的 idle-suspend 记录。 |

## 清理记录

- bridge 与假 OpenAI 进程已按 PID 停止，无 `pi388-win-e2e` 相关进程残留。
- 已删除整个 `C:\Temp\pi388-win-e2e`（含隔离 HOME、配置、账号凭据、安装 prefix、日志与 evidence）。
- bot/tester 测试账号已自助停用并校验 `M_FORBIDDEN`；未留下运行中的测试服务或监听端口。
- 本地 Linux 传输 HTTP 服务与临时脚本目录已停止/删除；Linux 侧 `docs/verification/` 仅保留本报告。

## 未覆盖/限制

- 使用假 OpenAI 端点验证消息链路，未调用真实模型 provider。
- Windows 测试配置 `encryption=false`（与 Linux 验收一致）；E2EE 路径不在本次 PR2 真机范围。
- Windows 路径护栏（POSIX-only）不适用；本次验证未开启 guard。
- 未在 Windows 上重复跑全量 `npm test`（Linux 上四条门禁全绿 + 本次真实部署/5 场景端到端验收覆盖）。
