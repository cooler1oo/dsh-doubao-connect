# dsh-doubao-connect 全量质量与内聚耦合度审计留档（2026-12-03）

> 审计基线：`cooler1oo/dsh-doubao-connect` · `main@284082d` · 31 个源码文件 / 15,133 行 / 42 个测试文件。
> 本文件合并了第一轮（路线对照 + 质量诊断）与第二轮（全量定量内聚耦合度重审 + 架构深化设计）的全部发现，供后续排期与重构留档。

---

## 1. 进度与路线对照摘要

- **阶段一 + 第二轮修复（Issues #1–#13）**：全部关闭并合入 `main`。主线未偏离，且阶段一超额收口（`pi-ai` 对齐宿主实载 `1.7.0`、命名空间全量隔离、MIT 署名与 `lib/NOTICE.md`、宿主 `sessionId` 会话合并、`session-title` 标题请求隔离、模型勾选修复、思考档位去夹值、四步图片上传且 19/19 模型可读图、登录 Chrome `--disable-extensions` 加固、`HANDOFF` 移出版本库）。
- **阶段二（多账号池化 + 签到）**：按计划尚未启动，但当前 25 处模块级可变全局状态与扁平结构会直接卡住池化落地，须先做高内聚低耦合模块化重构。

---

## 2. 定量内聚耦合度审计结果

### 2.1 全局健康指标

| 指标 | 现状 | 目标基线（参考四层门禁） |
| :--- | :--- | :--- |
| 循环依赖 | **0（DAG）** | 0 |
| `as any` / `@ts-ignore` | **0 / 0** | 0 |
| 超长文件（> 450 LOC） | **11 / 31**（最大 2,553 行） | 0（全部 ≤ 450 LOC） |
| 模块级可变全局状态 | **25 处（分布于 9 个文件）** | 仅允许组合根或显式注入实例 |
| `src/index.ts` 星号重导出 | **9 处 `export *`** | 0（显式窄接口导出） |
| Host ↔ Client 共享层 | **无**（手工镜像 375 行，已漂移） | 独立 `src/shared/` 零 Node 依赖层 |

### 2.2 高风险文件热点（按 LOC 排序）

| 文件 | LOC | 导出数 | 传入 $C_a$ | 传出 $C_e$ | 不稳定度 $I$ | 可变全局 | 核心内聚/耦合问题 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `src/doubao-upstream.ts` | 2,553 | 54 | 8 | 4 | 0.33 | 5 | 6 种无关职责混杂，3 个外部模块仅为 `buildHeaders/buildQueryUrl` 依赖它 |
| `src/doubao-shim.ts` | 1,570 | 13 | 3 | 11 | 0.79 | 0 | 全库最高扇出；混杂 HTTP 守卫、过期 `/quota`、流/非流两套分叉编排 |
| `src/client/DoubaoQuotaCard.tsx` | 1,126 | 3 | 1 | 4 | 0.80 | 0 | 混杂 8 个 `fetch`、轮询定时器、草稿比对与 6 个 UI 区块 |
| `src/doubao-auth-browser.ts` | 792 | 19 | 3 | 1 | 0.25 | 0 | 混杂 Chromium/CDP 传输与登录状态机，被 `browser-relay` 跨缝透取底层原语 |
| `src/doubao-status.ts` | 689 | 18 | 2 | 7 | 0.78 | 1 | 混杂 5 条路由、回环守卫、`sid_guard` 解析（越权）、配置校验 |
| `src/doubao-catalog.ts` | 599 | 42 | 8 | 0 | 0.00 | 0 | 42 导出；域模型、协议常量、静态目录与 UI 投影耦合 |
| `src/doubao-discovery.ts` | 598 | 13 | 4 | 4 | 0.50 | 4 | 混杂 V8 二进制解析、磁盘读取、HTTP 拉取与 4 处全局缓存 |
| `src/doubao-auth.ts` | 521 | 11 | 9 | 0 | 0.00 | 1 | 全库最高扇入；混杂 DPAPI PowerShell、文件存储、缓存与 profile 重导出 |
| `src/index.ts` | 519 | 10 | 0 | 9 | 1.00 | 0 | 9 处 `export *` 泄露内部实现；含配置字段手写分发与外层 `ctx.effect` 误绑 |
| `src/doubao-tools.ts` | 500 | 8 | 2 | 0 | 0.00 | 0 | 纯域逻辑、内聚度较好，微调拆分即可 ≤ 450 行 |
| `src/doubao-adapter.ts` | 467 | 9 | 2 | 4 | 0.67 | 0 | 混杂 pi-ai 代际桥接与思考档位映射 |

---

## 3. 已核实的运行时 Bug 与质量隐患清单（合并留档）

### P0 / P1 功能与风控缺陷
1. **「中」档思考静默退回「高」档**：`src/doubao-adapter.ts:219-244` 输出 `'mid'` / `'8'`，而 `src/doubao-shim.ts:237-251` `toDoubaoLevel()` 未处理 `'mid'` 与数字序号，返回 `undefined` 后在 `src/doubao-upstream.ts:605` 静默回落 `'high'`（5）。`tests/thinking-levels.test.ts` 绕过了该函数导致漏测。
2. **宿主与前端 `toolEmulation` 默认值相反**：宿主（`src/doubao-config.ts:76-79`）默认 `true`，前端（`src/client/contract.ts:244-247`）默认 `false`。
3. **重登录后网页指纹缓存永不刷新**：`src/doubao-upstream.ts:129-143` `cachedBrowserFingerprint` 无失效钩子，扫码后不重启宿主会继续带旧指纹/桌面伪装，易触发 `710022004` 风控；`src/doubao-status.ts:227` `cachedProfile` 同样未刷新。
4. **非流式请求（`stream: false`）漏掉故障恢复**：`src/doubao-shim.ts:1427-1518` 缺少 `710020202` 续接重试与 `session_dead` 凭据吊销。

### P2 边界、生命周期与性能隐患
5. **`enabledModelIds: []` 契约矛盾**：`src/doubao-adapter.ts:307-308` 注释称 `[]` 不暴露模型，`src/doubao-catalog.ts:542` 实际返回全部模型。
6. **`webServer` 路由释放绑错生命周期**：`src/index.ts:495` 用外层 `ctx.effect` 而非 `webCtx.effect`。
7. **`doubao-shim.ts` `GET /quota` 视图漂移**：`src/doubao-shim.ts:1192-1230` 缺失 `incentive`、`available`、`startsOnUse`、`usedAmount`/`totalAmount`。
8. **图片输入限额与重传**：`src/doubao-adapter.ts:189-201` 仍为纯文本假上限（`1_000_000`）；`src/doubao-shim.ts:1384-1388` 历史图片每轮串行重传，无 `md5` 缓存。
9. **安全未决项**：`docs/security-open-items.md` 中 `S2`（登录期本机无鉴权 CDP 端口）与 `src/doubao-auth.ts:110` 的 `'powershell.exe'` 裸名回退。

### P3 死代码与文档资产漂移
10. 死代码：`src/client/DoubaoQuotaCard.tsx:317-322` `tierLabel`、`src/doubao-auth.ts:95-98` `DataBlob`；冗余调用：`src/doubao-shim.ts:748-751` `revokeSession` 连续调用 `invalidateCredentialCache()` 与 `clearCredentialCache()`。
11. 文档断链与过期：`README.md` / `README.en.md` 截图路径指向不存在的 `docs/assets/dsh-doubao-connect-*.png`、兼容表停留在 `pi-ai 0.87.1` / `DSH 0.2.0-rc.2`；`AGENTS.md` 仍引用已删除的 `dsh-doubao-connect-HANDOFF/`；`awesome-dsh-plugin-submission/Wahwayhale__dsh-doubao-connect.yml` 仍带上游前缀；`docs/round2-backlog.md` 未收口。

---

## 4. 高内聚低耦合目标架构蓝图（四层单向依赖 + 5 个深化候选）

参照单向四层架构约束（`src/shared/` ← `src/domain/` ← `src/infra/` ← `src/app/` + `src/index.ts`，`src/client/` 仅依赖 `src/shared/`，全库 ≤ 450 行/文件，配套 `scripts/check-arch.mjs` 纳入 `npm run check`）：

1. **深化候选 #1（Strong）— `AccountSession` 模块（`src/infra/session/`）**：收敛 DPAPI 凭据、cookie `renewals`、网页指纹、`sid_guard` 过期与统一失效 epoch；阶段一挂单账号适配器，阶段二挂多账号池适配器。
2. **深化候选 #2（Strong）— `ModelRegistry` 模块（`src/domain/catalog/` + `src/infra/discovery/`）**：统一静态目录、在线/本地发现、思考档位阶梯与 `(model, reasoning_effort) → 上游路由` 单点解析，彻底删除 `toDoubaoLevel` 与重复 `isTaskModel`。
3. **深化候选 #3（Strong）— `TurnExecutor` + `WireCodec` / `UpstreamTransport`**：拆分 2,553 行 `doubao-upstream.ts`（纯编解码进 `src/domain/wire/`，网络/风控/降级进 `src/infra/upstream/`）；抽出 `TurnExecutor` 统一流式与非流式编排，让 `LoopbackShim` 只做 HTTP 守卫与 OpenAI 帧封装。
4. **深化候选 #4（Strong）— `src/shared/` + `SettingsStore` + `LoopbackGuard` + `CardController`**：消除宿主/前端契约分裂与重复路由守卫，将 1,126 行 `DoubaoQuotaCard.tsx` 拆为数据控制器与轻量化视图。
5. **深化候选 #5（Worth exploring）— `CdpSession` 模块（`src/infra/cdp/`）**：供 `browser-login` 与 `browser-relay` 共同消费，解耦底层进程/WebSocket 细节，让登录状态机可单测。
