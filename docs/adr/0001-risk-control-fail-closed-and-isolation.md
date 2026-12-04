---
status: accepted
date: 2026-12-03
revision: v4 (Rework #38)
---

# ADR-0001: 直连网页指纹 Fail-Closed 门禁与三通道 AccountSession 风控隔离

豆包风控（`710022004`）的核心诱因是身份错配、冷却穿刺与全局单例互锁。经三轮对抗性审查与返工加固定稿如下：
1. **Fail-Closed 网页指纹门禁**：生产直连风险端点（`/chat/completion`、`tool_local`、图片上传、模型发现、额度与探针）缺失有效 `WebFingerprint` 时一律以 4xx `fingerprint_missing` 拒绝发请求并给出可操作提示，彻底废弃桌面常量回落；`browserLogin()` 将指纹抓取升级为必选阶段（15 秒超时 + 重试 1 次，失败显式返回 `fingerprintMissing`），登录探活复用 CDP 页面上下文而非裸 HTTP 探活；测试通过 `tests/setup-env.ts` 注入确定性指纹夹具。
2. **三通道并发模型与统一内部 HTTP 协议层（杜绝死锁与冷却穿刺）**：`AccountSession` 封装单账号状态（`accountId`、单调 `epoch`、`epochAbortController`、DPAPI 凭据、`WebFingerprint`、`renewals`、STS `UploadTicket` 缓存、TOS 对象元数据缓存、额度缓存、`RiskCircuit`），并在背后通过私有内部模块 `doubao-http.ts` 统一承载认证 HTTP 协议（`WebFingerprint` 注入、有界超时、`Set-Cookie` 吸收、非 2xx 业务码提取、`710022004`/`710012001`/HTTP 401/403 分类），同时拆分 3 条互不死锁的执行通道：
   - **Lane A（对话回合租约）**：由 `TurnExecutor` 在外层独占获取单账号回合租约（`withTurnSlot`），`UpstreamTransport` 复用该租约且不重入，仅在重试间施加 `2000ms + 0~400ms` 节流抖动；
   - **Lane B（回合内 `tool_local` 子调用）**：免排队，绑定回合 `AbortSignal` 与 `epochAbortController`；检出 `710022004` 立即触发 `RiskCircuit` 并中止回合，检出 `710012001` 立即递增 `epoch`，区分正常的“未就绪”轮询码（如 `710010702`）与异常错误（指数退避 + 连续 5 次上限）；
   - **Lane C（控制面查询）**：`quota` / `brief_list` / `account` 不阻塞活动对话；对话准入时 `TurnExecutor` 在调用 `fetchQuota()` **之前**先检 `assertNotInRiskCircuit()`（确保冷却期对话零上游请求），而设置卡片、`cli-probe` 与 `doctor` 默认遵守 `RiskCircuit`（冷却期读缓存或跳过，仅显式 `--force` 放行强制探测）。
3. **Epoch 守卫与风控解除隔离（防跨号污染与误解封）**：`AccountSession` 所有写操作（`absorbSetCookies`、`openRiskCircuit`、`clearRiskCircuit`、`setStsTicket`、`putTosCache`、`setQuotaCache`、`setQuotaFailureCache`、`invalidateQuotaCache`）均须携带 `capturedEpoch`，与当前 `epoch` 不一致时静默忽略。额度查询与普通账号探针禁止调用 `clearRiskCircuit()`；`RiskCircuit` 仅在完成重登录（`onRelogin()`）、正常对话回复成功或用户显式执行 `doctor --resume` 时清除。
4. **阶段二多账号池零返工接缝**：锁定 3 方法 `AccountSessionProvider`（`acquireForTurn(sessionKey?, excludeAccountIds?)`、`getPrimary()`、`list()`），阶段一为 `SingleAccountSessionProvider`，阶段二无缝替换为 `AccountPoolSessionProvider`。
