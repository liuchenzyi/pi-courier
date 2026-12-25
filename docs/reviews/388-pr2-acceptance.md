# Issue #388 PR2 自动挂起验收记录

范围：`docs/specs/388-project-suspend.md` 的 PR2 部分（`idleSuspendMinutes` 自动挂起）。
状态：**自动化验收与真机验收均已执行并通过**。自动化门禁见下表；真机 5 个场景的隔离部署、真实 Matrix 账号操作、日志/PID/`/pmctl list` 证据与测试账号停用校验见 `docs/verification/388-idle-suspend-verification.md`（验收时工作区 HEAD 为 `88d6bb7`，PR2 改动随后提交为 `2b92a73`）。

## 自动化门禁（本次工作区实际执行）

| 命令 | 结果 |
|---|---|
| `npm run lint` | 通过：`Checked 137 files in 273ms. No fixes applied.` |
| `npm run typecheck` | 通过：`tsc --noEmit && tsc --noEmit -p tsconfig.test.json` 无错误 |
| `npm run build` | 通过：`clean-dist.mjs && tsc` 无错误 |
| `npm test` | 通过：`156 files passed`，`2674 passed | 4 skipped (2678)` |
| 定向 PR2 套件 | 通过：11 个文件 / 347 个用例（config-idle-suspend、project-manager、project-manager-idle-suspend、idle-suspend、idle-suspend-acceptance、router-idle-activity、pi-rpc-respawn、headless-login、pmctl-controller、command-map-idle-suspend、i18n） |
| 隔离 HOME 配置哨兵 | 通过：`ci-config-sentinel.mjs seed` → `HOME=$V npm test`（退出码 0）→ `ci-config-sentinel.mjs verify` 输出 `OK ... unchanged` |

## 规格验收点覆盖（自动化）

- 配置归一/优先级（A1–A10）：`tests/config-idle-suspend.test.ts`、`tests/idle-suspend-acceptance.test.ts`。
- ProjectManager 生命周期门/epoch/pending、自动与手动挂起、stopFailed 隔离、restartHook/skipped、通知顺序与 best-effort、资源竞态（B1–B14）：`tests/project-manager.test.ts`、`tests/project-manager-idle-suspend.test.ts`、`tests/idle-suspend-acceptance.test.ts`、`tests/pi-rpc-respawn.test.ts`、`tests/pmctl-controller.test.ts`、`tests/headless-login.test.ts`、`tests/command-map-idle-suspend.test.ts`。
- Router 活动钩子、入站/turnStarting 租约、桥侧忙查询（C1–C12）：`tests/router-idle-activity.test.ts`。
- 调度器生命周期/代次/token/冷却/通知去重/超时（D1–D12）：`tests/idle-suspend.test.ts`、`tests/idle-suspend-acceptance.test.ts`。
- i18n 双表对齐（E1）：`tests/i18n.test.ts`；README 双语文档（E2）：`README.md`、`README.zh-CN.md`。

## 评审修复回归（F1–F8）

- F1：`tests/idle-suspend-acceptance.test.ts` 两处 `notifyRoom` 改为块体箭头函数，typecheck 恢复通过。
- F2：`spawnProjectRpc` 参与房间生命周期门 + pending ticket，闸门内重读绑定并在握手成功后复核 epoch/绑定/所有权/wiping；无效化实例经 `cleanupInvalidSpawn` 有界停止/隔离，`getRpcForRoom` 重新解析；覆盖于 `tests/project-manager-idle-suspend.test.ts` F2 用例（rm/guard/mv/stopAll 四个并发入口）。
- F3：`LIFECYCLE_WAIT_TIMEOUT_MS` 覆盖两次 5s 忙探测 + 10s 通知 + 30s stop = 50s；`removeProject`/`resumeProject`/`stopAll` 改为有界等待 + 有界取门（超时走隔离后台停止），不再回落到无界 `acquireLifecycleGate`；`stopRpcChecked` 按实例去重并发 stop；覆盖于 F3 用例（常量、restart 占门时 rm/stopAll 有界完成、最坏 50s 路径）。
- F4：`stopAll` 收尾清理循环也经生命周期门（带 epoch 递增 + 有界等待），并与 restart/manual suspend/getRpcForRoom 串行；wipe 期间 getRpc 不在背后重生；覆盖于 F4 用例。
- F5：`!`/`!!`/`/bash` 与 `/compact` 完成（含失败）后调用 `onRoomActivity` 重置完整空闲窗口；覆盖于 `tests/router-idle-activity.test.ts` 的 C9/C11/F5 用例（含真实 PM + 调度器 + router 的 90s bash 建模）。
- F6：首次 `start()` 失败后经 existing 分支重试成功会补发 `started`、清理挂起标记并重放预设（`startedRpcs` 去重）；覆盖于 F6 用例。
- F7：`tests/project-manager-idle-suspend.test.ts` 增加临时目录集中清理与上述并发/边界回归用例；`tests/idle-suspend-acceptance.test.ts` 自带临时目录清理。
- F8：`docs/promo/`、`promo/`、`docs/reviews/pr-387-author-reply-round2..6.md` 为工作区既有且与本 PR 无关的未跟踪残留，按任务约束未改动/未删除；提交时须按路径选择性 `git add`，禁止 `git add -A`。本文件记录自动化证据；真机验收见 `docs/verification/388-idle-suspend-verification.md`。

### 第二轮独立评审修复

- F1：`PiRpcOptions.restartGuard` 在 drain/stop/start 各检查点复核生命周期（rm/stopAll 移走绑定或进入 wipe 时停在 skipped，不启动新子进程）；`runProjectRestart` 在 `run()` 后复核绑定/所有权/wiping/代次，失效则 `cleanupInvalidRestart` 有界停止+隔离并返回 skipped。回归：`tests/project-manager-idle-suspend.test.ts`（rm/stopAll 超时后放行 restart 均 skipped、无新实例）、`tests/pi-rpc-respawn.test.ts`（restartGuard 三例）。
- F2：`getRpcForRoom` 在等待后在“确认是专用房”分支再校验 stopAll 代次，同步 stopAll 完成时不再背后 spawn。回归：`tests/project-manager-idle-suspend.test.ts` F2 用例。
- F3：`IdleSuspendScheduler.noteActivity` 取消该房在途 attempt token（`cancelAttemptsForRoom`），通知/探测窗口内发生 run settled 等活动重置会令 PM 复核 `shouldContinue` 为 false 并按 skipped 退出，不停止不标记且重新计满窗口。回归：`tests/idle-suspend.test.ts` F3 用例（真实 PM+调度器）。
- F4：`getRpcForRoom` 对非专用房（DM/管理房/未映射）提前直接返回 `defaultRpc`，不等待/不拒绝于项目 stopAll wipe。回归：`tests/project-manager-idle-suspend.test.ts` F4 用例。
- F5：`router.isBridgeBusy` 异常时不再返回 false，而是返回 true（安全侧忙），使 PM 的 extraBusy 安全分支在组合根可达。回归：`tests/router-idle-activity.test.ts` C12。
- F6：README 双语补充全局 + 项目级覆盖（含项目级 `0` 关闭）的 `idleSuspendMinutes` JSON 配置示例。回归：README.md / README.zh-CN.md 文本。
- F7（自动化阶段历史状态）：真机 A–E 当时尚未执行；后续部署阶段已在 `docs/verification/388-idle-suspend-verification.md` 完成 5 个真机场景（含测试账号停用与 `M_FORBIDDEN` 校验），本条保留历史记录。
- F8：`runProjectRestart` 先同步复核绑定/所有权再 `bumpEpoch`，迟到的已删除房间 restart 直接 skipped 不再留下 `lifecycleEpoch` 条目。回归：`tests/project-manager-idle-suspend.test.ts` F8 用例。
