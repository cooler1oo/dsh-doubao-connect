---
status: accepted
date: 2026-12-03
---

# ADR-0006: 工作任务模型切换为去 Local_PC 壳的 B-mode3 协议并彻底清除 tool_local

## 背景与问题

此前选择工作任务模型（`seed-lite-7b`、`5`、`9` 及线上发现的 `taskOnly` 模型）时，插件在 `/chat/completion` 中同时开启了豆包客户端本地运行时壳（`agent_mode: 1`、`general_task_param.runtime_type: 2`、`enable_sandbox: true`、`agent_task_param` 等），并在回合内伴随启动 Lane B `tool_local` 轮询通道（`/alice/office/tool_local/msg/ack`、`upload_command_result`、`msg/complete`）。

在真机编码回合中，当服务端将请求路由进 `Agent-GeneralTask` / `Local_PC` 运行时后，即使 DSH 已通过 `doubao-tool` 契约提供工具调用，豆包服务端仍会周期性派发内置本地命令并等待桌面端运行时回传，触发 `STREAM_TIMEOUT_CONTROL` 并在未完成有效输出前卡死。

## 真机对照实验证据

在同账号、同模型、同网页指纹下完成了 A/B/C 三组与 B-mode1/B-mode3 真机对照实验：

1. **A 组（保留 `Local_PC` 壳、仅关闭沙盒 `enable_sandbox: false`）**：2.56s 即卡死，无法规避服务端 `Agent-GeneralTask` 本地运行时等待。
2. **C 组（保留 `Local_PC` 壳、叠加系统提示词强禁令）**：3/3 次触发 `STREAM_TIMEOUT_CONTROL`，其中 2/3 次彻底卡死，说明单靠提示词约束无法阻止服务端进入本地工具编排状态机。
3. **B-mode3 组（去掉 `Local_PC` 壳，保留工作任务模型参数：`mode_id: "3"`、`conversation_mode: 2`、256k 上下文、`need_deep_think: 10001`、`reasoning_effort`，同时固定 `agent_mode: 2` 与 `general_task_param: { server_do_compare: true }`）**：**0 次触发 `STREAM_TIMEOUT_CONTROL`**，3.5–6.1s 稳定输出合法 `doubao-tool` 工具调用，思考链可见且会员额度计费正常（较 B-mode1 完整保留工作任务编码模型能力与 256k 窗口）。

## 决策

1. **工作任务模型统一切换为 `B-mode3` 协议**：
   - `buildChatBody()` 在命中工作任务模型（`isTaskModel(model.id) || options.taskMode === true`）时，继续下发 `mode_id: '3'`、首轮 `conversation_mode: 2`、`model_extra_params: { input_token_limit: '256k', ... }`、`need_deep_think: 10001`（未显式指定 `deepThink` 时）与 `reasoning_effort`；
   - `agent_mode` 恒定为 `CHAT_AGENT_MODE`（`2`），`general_task_param` 恒定为 `{ server_do_compare: true }`，绝不再发送 `runtime_type`、`client_option`、`enable_sandbox`、`agent_task_param`、`sandbox_auth_type`、`local_device_id`、`local_app_id`。
2. **彻底清除 `Local_PC` 与 `tool_local` 死代码（不留回滚备份）**：
   - 删除 `src/infra/upstream/tool-local-responder.ts`、`src/infra/upstream/task-env.ts`、`src/domain/tools/workspace-bridge.ts` 及对应测试 `tests/tool-local-risk-control.test.ts`；
   - 清理 `static-catalog.ts`、`wire/types.ts`、`wire/request-body.ts`、`default-client.ts`、`upstream-transport.ts`、`turn-executor.ts` 中所有不再使用的 `Local_PC` / `tool_local` 符号及 `710010702` 降级普通聊天分支；
   - 完整保留 `AccountSession` Lane A 租约、Fail-Closed 网页指纹、`710022004` 风控熔断与 `710020202` 重试节流等全部防风控能力。
3. **术语对齐**：更新 `GLOSSARY.md` 中 `TaskMode（工作任务模式）` 定义，明确其由 `B-mode3` 工作任务编码模型配合 DSH `doubao-tool` 工具调用驱动，不再依赖 `Local_PC` 与 `tool_local`。

## 影响

- 消除工作任务模型编码回合因 `Local_PC` 运行时不可达导致的 `STREAM_TIMEOUT_CONTROL` 与卡死；
- 大幅缩减 `infra/upstream` 与 `domain/tools` 代码体积，降低维护面与额外 HTTP 轮询风控暴露面；
- 若未来豆包服务端改变 `mode_id: "3"` 与 `agent_mode: 2` 的兼容行为，可基于 `tests/request-body.test.ts` 的 `B-mode3` 协议回归断言快速定位并调整。
