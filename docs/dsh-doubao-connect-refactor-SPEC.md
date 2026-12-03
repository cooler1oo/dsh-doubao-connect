# dsh-doubao-connect 架构重构、防风控强化与识图重做 — 确定性实施总 Spec（v3 终版）

> 状态：**v3 终版（已通过 `@grill-with-docs` Q1–Q17 与三轮独立红队对抗审查 `APPROVED`）**｜日期：2026-12-03
> 代码基线：`cooler1oo/dsh-doubao-connect` · `main@284082d`
> 配套基准文件：`GLOSSARY.md`、`docs/adr/0001`–`0005.md`、`docs/adversarial-review-log.md`、`docs/architecture-audit-2026-12-03.md`

---

## 1. 背景、定位与总体目标

本插件的核心定位是 **Windows x64 下将豆包以「工作任务模式（`TaskMode`，`mode_id: 3`）」接入 DSH 用于编码开发**。当前 `main@284082d` 虽已跑通 `DSH 0.2.2-rc.5`（宿主实载 `@earendil-works/pi-ai 1.7.0`）单账号功能，但存在 11/31 文件超 450 行、25 处全局可变状态、4 个已核实运行时 Bug 以及多项防风控与识图硬伤。

本轮重构目标：
1. 建立**严格单向四层架构 + 自动化门禁（`scripts/check-arch.mjs`）**；
2. 落地经三轮红队压力测试的 **三通道 `AccountSession` 防风控体系**（同步预埋阶段二多账号池零返工接缝）；
3. 全面重做 **识图（Vision）上行链路**，兼顾防风控与前端/UI 视觉编码体验；
4. 彻底清除无用代码（`doubao-browser-relay.ts`、`--relay`、死代码、`awesome-dsh-plugin-submission/`），不留回滚备份；
5. 根治全部 P0–P3 缺陷，并同步刷新面向开源 Star 用户的 `README.md` / `README.en.md` / `package.json` 插件说明。

---

## 2. 专项一：防风控体系与三通道 `AccountSession` 确定性设计

### 2.1 状态封装与 Epoch 守卫（`src/infra/account/`）

`AccountSession` 封装单个豆包账号的全部运行期状态，彻底消灭 7 个文件中的模块级全局单例：
- `accountId`：账号唯一标识（阶段一为固定单号 ID，阶段二为池内账号 ID）；
- `epoch` + `epochAbortController`：单调递增版本号。**任何写操作**（`absorbSetCookies`、`openRiskCircuit`、`clearRiskCircuit`、`putTosCache`、`rememberConversation`）必须携带 `capturedEpoch`，若 `capturedEpoch !== this.epoch` 则静默忽略；`epoch++`（重登录或 `session_dead`）时立即触发 `epochAbortController.abort()` 并经 `AbortSignal.any` 瞬间终止旧回合的 `tool_local` 轮询与在途上传；
- `credentials`：DPAPI 密封/解封（**仅允许 `System32` 绝对路径，移除裸名 `powershell.exe` 回退**）+ `sid_guard` 过期解析；
- `fingerprint`：`WebFingerprint`，`epoch++` 时热重载；`browserLogin()` 将抓指纹升级为必选阶段（15 秒超时 + 重试 1 次，失败显式返回 `fingerprintMissing`）；风险端点缺指纹时一律 **Fail-Closed** 抛出 `fingerprint_missing`；
- `renewals`：服务端 `Set-Cookie` 轮换覆盖表；
- `riskCircuit`：每账号独立持久化 60 分钟冷却锁；
- `stsTicketCache`：STS `UploadTicket` 缓存（失效于 `expired_time - 60s`）；
- `tosCache`：按 `(epoch, md5)` 索引的有界 LRU+TTL 缓存（上限 64 条、30 分钟 TTL），仅存不可变 TOS 对象元数据 `{ uri, width, height, format, size }`；
- `openOfficialChat()`：从原 `doubao-browser-relay.ts` 抽出的极简纯启动函数（以 `--disable-extensions` 拉起持久化 `LoginProfile` 打开官方页，零 CDP 中继循环），保住 `dsh-doubao-connect-doctor --verify` 人工过滑块逃生通道。

### 2.2 三通道并发执行模型（零死锁、零冷却穿刺）

| 通道 | 覆盖接口 | 并发与风控规则 |
| :--- | :--- | :--- |
| **Lane A（对话回合租约）** | `/chat/completion` | 由 `TurnExecutor` 在外层独占获取单账号租约 `session.withTurnSlot(signal, lease => ...)`；`UpstreamTransport.sendTurn(lease, ...)` 复用租约绝不重入，仅在尝试间施加 `2000ms + 0~400ms` 节流微抖动 |
| **Lane B（回合内 `tool_local`）** | `msg/ack`、`upload_command_result`、`msg/complete` | 免排队，绑定 `AbortSignal.any([turnSignal, epochSignal])`；检出 `710022004` 立即 `openRiskCircuit(capturedEpoch)` 并中止回合，检出 `710012001` 立即 `invalidateEpoch(capturedEpoch)`；区分正常“未就绪”轮询码（如 `710010702`）与异常错误（指数退避 + 连续 5 次硬上限） |
| **Lane C（控制面只读）** | `quota`、`brief_list`、`account/info` | 不阻塞活动对话；对话入口由 `TurnExecutor` 第一步先调 `assertNotInRiskCircuit()`（**早于 `fetchQuota()` 与图片上传**），确保冷却期对话零上游流量；设置卡片与 `doctor` 冷却期返回缓存额度并允许显式 `--force` 探测 |

### 2.3 三套出站请求头构造器（严防 Cookie 泄露）

- `buildApiHeaders()`（`www.doubao.com/alice/*`、`/chat/completion`）：完整网页指纹 + `cookie` + Doubao API 头；
- `buildImageXHeaders()`（`www.doubao.com/top/v1`）：AWS SigV4 头 + 网页指纹 `User-Agent`/`Referer`/`sec-ch-ua*`（不含 `last-event-id`、`agw-js-conv`）；
- `buildTosHeaders()`（`tos-*.snssdk.com`）：`Authorization` + `Content-CRC32` + `Content-Type` + `uploadHeader`（**绝不附带 `cookie`**）。

### 2.4 阶段一 → 阶段二零返工接缝（`AccountSessionProvider`）

锁定 3 方法接口：
- `acquireForTurn(sessionKey?: string, excludeAccountIds?: ReadonlySet<string>): AccountSession`
- `getPrimary(): AccountSession`
- `list(): readonly AccountSession[]`

阶段一实现 `SingleAccountSessionProvider`；阶段二直接替换为 `AccountPoolSessionProvider`，无需改动 `TurnExecutor`、`LoopbackShim` 或 `UpstreamTransport`。

---

## 3. 专项二：识图（Vision）确定性重做设计

1. **先抽图、后裁剪**：在 `fitPromptToByteBudget` **之前**完成图片提取与校验；文本裁剪绝不对 `image_url` 数组做 `JSON.stringify`，也绝不静默丢弃含图历史消息（超预算直接给出可操作报错）。
2. **元数据串行 + TOS 3 路并发 + 共享熔断中止**：
   - STS `UploadTicket` 复用（20 张图仅调 1 次 `prepare_upload`）；
   - `www.doubao.com` 元数据接口（`prepare_upload`、`ApplyImageUpload`、`CommitImageUpload`、`pre_handle`）串行带微抖动执行；
   - **仅 `putObject`（`tos-*.snssdk.com`）使用 3 路并发**；整轮共享 `AbortController`，任意一步命中 `710022004` 立即触发 `RiskCircuit` 并中止全部并发上传；
   - 命中 `tosCache` 时跳过 TOS 上传，但**每轮仍新生成 `identifier = randomUUID()` 并执行 `pre_handle_v2_without_conv`**。
3. **体积上限与 7 项预算严格对齐**：
   - 本机网关 `MAX_BODY_BYTES` 提升至 **`64 MiB`**；
   - `PiAiAdapter` 的 `REQUEST_IMAGE_BUDGETS` 全部 7 项同步对齐：`maxRequestImages: 20`、`requestImageBudgetCount: 20`、`imageOffloadCountQuantum: 20`、`requestImageMaxBytes: 10 MiB`、`maxImageBytes: 10 MiB`、`maxRequestImageBytes: 42 MiB`、`requestImagePixelBudget: 16_777_216`。
4. **编码视觉增强与硬底线**：
   - 允许纯图无字（自动注入极简占位文本「请查看这张图片」）；
   - `image/svg+xml` 解码为 UTF-8 XML 文本拼入提示词，单文件上限 **32 KiB**（超限明确提示导出 PNG/WebP）；
   - 位图保持实测验证的 4 种（`png`/`jpeg`/`jpg`/`webp`），`.gif`/`.bmp` 须先经真机 `smoke-image-upload.mjs` 实测通过再放行；
   - 拒绝远程 `http(s)` 外链（防 SSRF），上传或审核失败整轮明确报错（审核归类 `content_blocked`），绝不静默丢图。

---

## 4. 四层模块化架构、自动门禁与构建约束

### 4.1 目录分层（严格单向依赖）

- **`src/shared/`**（零 Node 依赖，供 `src/client/` 与后端共享）：路由路径、额度/目录/统计视图类型、唯一默认值（`toolEmulation` 默认 `true`、`enabledModelIds: string[] | undefined`）。
- **`src/domain/`**（纯逻辑、零 Node I/O）：
  - `catalog/`：`ModelRegistry` 规则与统一 `resolveReasoningLevel()`（兼容 Doubao ID、OpenAI `minimal`/`medium` 别名与裸数字序号 `'8'`，删除 `toDoubaoLevel`）；
  - `wire/`：请求体打包、SSE 分帧、块组装、错误分类、内容审核判定；
  - `session/`：带 `(accountId, epoch)` 亲和性的 `ConversationStore` 与标题隔离；
  - `tools/`、`tokens/`、`stats/`。
- **`src/infra/`**：`account/`（`AccountSession`、DPAPI、`LoginProfile` 登录状态机与内部 Chrome CDP 遥控器、`openOfficialChat`）、`upstream/`（纯 HTTP 传输 + `tool_local` 应答）、`upload/`、`discovery/`（含 `image-models.json` 读取）、`quota/`（唯一额度视图投影）、`settings/`（`SettingsStore`：`withStoredSettings()` 在 `settings.json` 缺键时返回 `enabledModelIds: undefined`，显式保存 `[]` 才返回 `[]`）。
- **`src/app/` + `src/index.ts`**：
  - `turn/TurnExecutor`：统一编排流式与非流式回合；`710020202` 重试受 `!emittedAnyDelta` 保护并按**全量 `parsed.messages`** 重建 `{ prompt, attachments }`；`session_dead` 双路径统一调 `invalidateEpoch(capturedEpoch)`；
  - `shim/`：`LoopbackShim`（仅安全门禁 + OpenAI SSE/JSON 封装，删除过时 `/quota`）+ 共享 `LoopbackGuard`；
  - `status/`、`adapter/`、`cli/`（移除 `--relay`）；
  - `src/index.ts`：唯一组合根，移除 9 处 `export *`，`webServer` 路由释放改挂 `webCtx.effect`。
- **`src/client/`**：拆分 1,126 行 `DoubaoQuotaCard.tsx` 为 `CardController` + 轻量视图。

### 4.2 自动门禁与工程构建对齐

- **`scripts/check-arch.mjs`**（纳入 `npm run check`）：强制 0 循环依赖、单向层级、`shared`/`domain` 零 Node I/O、`client` 仅依赖 `shared`、`src/` 根目录白名单（`index.ts`、`bin.ts`）、单文件 **≤ 450 原始行**。
- **`tsconfig.json` & `tsconfig.client.json`**：`tsconfig.json` 启用 `"erasableSyntaxOnly": true`（改写构造参数属性为标准字段声明，使 6 个仓库内验证脚本可直接由 Node 22.19+/24 运行 `src/*.ts`，不构建 `lib/internal-testing.js`）；`tsconfig.client.json` 将 `src/shared` 加入 `include` 且 `"types": ["react"]`（移除 `"node"`）。
- **`tsdown.config.ts`**：更新 `cli-probe` / `cli-doctor` 源路径并保持 `lib/cli-*.js` 输出不变。

---

## 5. 缺陷根治、彻底清理与开源门面刷新

- **缺陷清零**：① 「中」档/`'8'` 思考静默变「高」档；② 前后端 `toolEmulation` 默认值相反；③ 重登录指纹/profile 不刷新；④ 非流式缺 `710020202` 重试与 `session_dead` 吊销；⑤ `enabledModelIds: []` 语义冲突；⑥ `webServer` 路由释放绑错 `ctx.effect`；⑦ `shim /quota` 漂移；⑧ `powershell.exe` 裸名回退。
- **彻底清除（不留备份）**：`src/doubao-browser-relay.ts`、`--relay`、`tests/browser-relay.test.ts`、`tierLabel`、`DataBlob`、冗余缓存清理、`awesome-dsh-plugin-submission/`。
- **面向开源 Star 用户的文档刷新**：修复 `README.md` / `README.en.md` 断图、兼容表更新至 `DSH 0.2.2-rc.5` + `pi-ai 1.7.0`、刷新 `package.json` description 突出工作任务编码 / 防风控 / 全模型识图能力、更新 `AGENTS.md` 指向 `GLOSSARY.md` 与 `docs/adr/`、收口 `docs/round2-backlog.md`。

---

## 6. 验收口径（自动 + Windows 真机）

1. **自动全绿**：`npm run check`（`tsc` 0 错 + `check:arch` 0 违规 + `build` + 全量 `vitest` + `check:locale`）全通过；补齐思考档位往返、防风控三通道/epoch 守卫、识图预算/SVG/并发缓存、非流式重试与首装 `enabledModelIds` 回归用例。
2. **Windows 真机必验（红队签字 3 项）**：
   - 多步骤 `TaskMode` 编码回合验证 `tool_local` 正常轮询码（`710010702`）不被 5 次错误上限误杀；
   - `node scripts/smoke-image-upload.mjs --chat` 验证原生 TS 执行、带指纹头的 `/top/v1` 上传、4K 高清截图、3+ 图并发与跨轮 TOS `md5` 缓存命中；
   - 验证 `dsh-doubao-connect-doctor` 全绿、`--verify` 正常拉起 `LoginProfile` 且「中」档思考生效。
