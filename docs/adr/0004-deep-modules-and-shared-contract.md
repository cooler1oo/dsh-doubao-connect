---
status: accepted
date: 2026-12-03
---

# ADR-0004: 四大核心深模块边界与前后端共享契约

为消除 11 个超长文件、25 处全局可变状态及 4 个已核实的运行时缺陷，我们确立以下四条模块边界：
1. **`AccountSession`（`src/infra/account/`）**：封装单账号的 DPAPI 凭据、网页指纹（含重登录热刷新）、`renewals`、独立 2 秒节流队列与独立 60 分钟风控熔断，对外提供统一失效入口；阶段一挂单账号适配器，阶段二挂多账号池适配器；登录浏览器模块在内部拆分为登录状态机与本机 Chrome 遥控器。
2. **`ModelRegistry`（`src/domain/catalog/` + `src/infra/discovery/`）**：作为模型清单、思考档位阶梯与入站 `(model, reasoning_effort) → 上游参数` 的唯一真源，删除 `toDoubaoLevel` 与重复 `isTaskModel`；`enabledModelIds` 区分「未配置 `undefined`（展示全部）」与「主动全不选 `[]`（选择器清空）」。
3. **`WireCodec` + `UpstreamTransport` + `TurnExecutor`**：拆分 `doubao-upstream.ts`（纯编解码进 `domain`，网络与 `tool_local` 进 `infra`），由 `app` 层的 `TurnExecutor` 统一编排流式与非流式回合，彻底消除两路径分叉。
4. **`src/shared/` + `SettingsStore` + 前端卡片拆瘦**：零 Node 依赖共享层统一路由、视图类型与默认值（`toolEmulation` 前后端统一默认 `true`）；删除 `doubao-shim.ts` 中过时的重复 `/quota` 路由；将 `DoubaoQuotaCard.tsx` 拆分为数据控制器与轻量视图。
