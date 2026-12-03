# 上线前架构深化与全仓缺陷清零决策留档（2026-12-03）

- **基线提交**：`main@99101a1`（[cooler1oo/dsh-doubao-connect](https://github.com/cooler1oo/dsh-doubao-connect)）
- **决策来源**：全仓 4 路并行体检（23 个已核实缺陷：8 严重 / 9 高危 / 6 中危 + 5 个架构深化候选）后，经 3 轮逐项复盘（Q1～Q10）全部确认。
- **同步更新的领域文档**：[`GLOSSARY.md`](../GLOSSARY.md)、[`docs/adr/0002-direct-transport-primary-and-login-profile-retention.md`](./adr/0002-direct-transport-primary-and-login-profile-retention.md)。

---

## 一、已敲定的 10 项核心决策（Q1～Q10）

### Q1 · 坚守真正的 `TaskMode`，否决并关闭 PR #23
- **结论**：关闭未合并的 PR #23（`B-mode3` / `agent_mode: 2`），不靠降级成普通对话来躲避超时；坚守真正的 `TaskMode`（工作任务模式）以保住核心编码能力，通过双通道有界状态机解决卡死，并补齐 DSH `run_code` 沙盒工具契约说明。
- **对应候选与缺陷**：候选 2、候选 3；缺陷 `#1, #2, #6, #7`；已同步修订 `ADR-0002`。

### Q2 · 按 3 波路线一次性清零全部 5 个深化候选与 23 个缺陷
- **结论**：全部纳入本次系统重构，不留旧单轨兼容壳子：
  - **第 1 波（止血与唯一真相源）**：候选 1（`AccountSession` 唯一化）+ 候选 4（`HostBridge` 宿主机缝收紧）+ 前端 30 秒强刷/草稿保护止血。
  - **第 2 波（核心编码体验）**：候选 2（`TaskMode` 双通道有界状态机）+ 候选 3（`TurnExecutor` 统一事件契约与 `toolEmulation` 净化）。
  - **第 3 波（上线前打磨）**：候选 5（`ModelRegistry` / `ModelDiscovery` 减负与内联）+ 剩余中高危与 Windows 细节清零。

### Q3 · 全链路统一遵守风控熔断（`RiskCircuit`）+ 前端 5 分钟缓存轮询
- **结论**：
  1. 任意上游接口（对话、传图、工具通道、额度查询）只要收到 `710022004`，一律拉响该账号 `RiskCircuit`；
  2. 冷却期内，前端面板与 `doctor` 默认只读本地缓存、零上游请求（仅手动强刷或 CLI `--force` 放行）；
  3. 前端自动轮询改回与文案一致的 **5 分钟**，且走带缓存的 `GET /quota`（仅用户手动点击“刷新额度”才强刷）。
- **对应缺陷**：`#8, #9, #19`。

### Q4 · 传图纳入回合排班锁（Lane A）+ 严格前置规格与审核校验
- **结论**：把 `uploadImages` 移进 `withTurnSlot` 内部，确保传图与发消息绑定同一账号与同一 `epoch`（杜绝排队重登录导致的跨号串图，遇 `710012001` 同步失效 `epoch`）；发包前超过 20 张 / 单图 10 MiB / 总计 42 MiB，或豆包图床返回 `review_state >= 2` 时，直接明确报错拒绝，不静默丢图。
- **对应缺陷**：`#10, #11, #12, #13`。

### Q5 · 所有辅助用途请求与主会话隔离 + 主对话续聊前文哈希校验
- **结论**：除主对话外，任何非空 `purpose`（起标题、上下文压缩、记忆提取等）一律使用独立临时会话发完即弃，不覆盖主会话 `conversationId` / `messageCount`；主对话续聊增加前文摘要哈希校验，一旦宿主改写或压缩过历史，自动开新会话重发完整上下文。
- **对应缺陷**：`#4`。

### Q6 · `TaskMode` 有界兜底策略（15 秒宽限 + 45 秒静默上限 + 优先保工具调用）
- **结论**：
  1. 只要服务端持续输出思考链、正文或 `tool_local` 有效事件，即持续刷新活跃计时（不误杀慢思考）；
  2. 收到 `STREAM_TIMEOUT_CONTROL` 且后续 **15 秒**内无新正文/待桥接工具，或全程无任何有效帧超过 **45 秒**，主动结束流；
  3. 若已桥接出合法 `taskToolCalls`，**优先将已桥接的工具调用正常返回给 DSH**，不被尾流报错覆盖丢弃；否则返回明确的可重试超时错误。
- **对应缺陷**：`#1, #2, #3, #7`。

### Q7 · `toolEmulation` 仅认专用 `doubao-tool` 围栏 + 对齐 DSH `run_code` 宿主契约
- **结论**：
  1. 解析器只认专用围栏 ```` ```doubao-tool ````，彻底移除对普通 ```` ```json ```` 代码块的兜底抓取，避免误删正常 JSON 示例；
  2. 当宿主提供 `run_code` 时，完全遵循宿主自带的工具描述，移除 `workspace-bridge.ts` 中与 DSH 沙盒冲突的硬编码 `node:fs/promises` 引导，不误导模型缺失子代理或 `tools.tool_search`。
- **对应缺陷**：`#5, #6`。

### Q8 · 前端设置面板草稿保护、热更新安全合并与登录按钮解耦
- **结论**：
  1. `loader/volatile-update` 统一走 `withStoredSettings` 默认值合并，并同步调用 `setProfileOverride()`，绝不清空用户模型列表；
  2. 存在未保存的模型勾选草稿（`dirty=true`）时，后台刷新或切换其他开关一律保留草稿；
  3. 扫码登录/重新登录按钮与插件配置写权限（`canWrite`）解耦，只读态下依然可用。
- **对应缺陷**：`#16, #17, #18, #21`。

### Q9 · 内联生图模型静态配置 + `@earendil-works/pi-ai` 改为必选 `peerDependency`
- **结论**：将 `image-models.json` 内联为 TypeScript 静态常量折叠进 `model-discovery.ts`，删除 `image-overlay.ts` 浅壳与外部 JSON 路径读取；将 `@earendil-works/pi-ai` 在 `package.json` 中改为必选 `peerDependency`。
- **对应缺陷**：`#20, #22, #23`。

### Q10 · 交付与 PR 节奏
- **结论**：先关闭已否决的 PR #23；基于 `main@99101a1` 新开 1 条干净分支，按 3 波顺序拆分为 3 个清晰提交（commit），合为 1 个汇总 PR，全部通过编译与回归测试后再交由 Windows 真机一次验收。

---

## 二、23 项缺陷与 3 波整改映射速查

| 波次 | 归属深化候选 | 关闭缺陷编号 |
| --- | --- | --- |
| **第 1 波** | 候选 1（AccountSession 唯一化）+ 候选 4（HostBridge 收紧）+ 前端止血 | `#8, #9, #10, #11, #12, #16, #17, #18, #19, #23` |
| **第 2 波** | 候选 2（TaskMode 有界状态机）+ 候选 3（TurnExecutor 统一事件流） | `#1, #2, #3, #4, #5, #6, #7` |
| **第 3 波** | 候选 5（ModelRegistry / Discovery 减负）+ 上线前打磨 | `#13, #14, #15, #20, #21, #22` |
