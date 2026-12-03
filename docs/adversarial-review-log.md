# dsh-doubao-connect 三轮对抗性审查记录（2026-12-03）

> 审查方：独立红队首席架构师子代理（直接克隆 `cooler1oo/dsh-doubao-connect` 逐行核对源码、构建配置与测试）
> 最终结论：**`APPROVED`（全部 24 项发现已闭环，零残留 CRITICAL / HIGH 风险）**

## 审查轮次总览

| 轮次 | 重点攻防领域 | 发现数量 | 结果 |
| :--- | :--- | :--- | :--- |
| 第 1 轮 | 防风控死锁、图片上传并发/缓存、跨号会话、构建与测试兼容性 | 6 CRITICAL · 8 HIGH · 2 MEDIUM（共 16 项） | 全部核实并吸收进 v2 |
| 第 2 轮 | 三通道 `epoch` 竞态、`tool_local` 风控风暴、重试自死锁、首装空模型、打包泄露 | 3 CRITICAL · 4 HIGH · 1 MEDIUM（共 8 项） | 全部核实并吸收进 v3 |
| 第 3 轮 | 终版 v3 全量复核 + Windows 真机残余风险清单 | 0 CRITICAL · 0 HIGH（附 3 条真机核验项） | **正式签字 APPROVED** |

## 拦下的最致命 9 个隐藏大坑（若未对抗审查，开工必踩）

1. **`tool_local` 100% 死锁（R1 CRITICAL #1）**：工作模式写代码时，流式对话占着账号串行队列，同时后台轮询 `tool_local` 如果也进同一队列会瞬间互相死锁 → **改为三通道隔离（Lane A 回合租约 / Lane B `tool_local` 子调用 / Lane C 控制面）**。
2. **`710020202` 重试自死锁（R2 CRITICAL #3）**：外层 `TurnExecutor` 持有 Lane A 锁，重试再抢 Lane A 会自我死锁 → **改为外层单一租约 `withTurnSlot(lease)`，底层不重入**。
3. **`tool_local` 遇到风控会每 180ms 无限狂轰豆包（R2 CRITICAL #2）**：原代码只判断 `ack.code === 0`，遇到 `710022004` 会以每秒 5.5 次的速度死循环打服务器 → **检出 `710022004` 立即熔断中止、`710012001` 立即吊销，其余异常指数退避最多 5 次**。
4. **中途重登录导致的跨号污染（R2 CRITICAL #1）**：旧请求晚返回会把旧账号的 cookie/熔断写进新账号 → **所有状态写方法强制校验 `capturedEpoch`，并配 `epochAbortController` 立刻掐断旧轮询**。
5. **3 路并发传图反而触发风控 + 泄露 Cookie 到图床（R1 CRITICAL #2 / HIGH #9）**：20 张图并发会瞬间向 `www.doubao.com` 轰 80 个请求，且复用通用头会把登录 cookie 漏给 `tos-*.snssdk.com` → **复用 STS 票据、元数据串行、仅 TOS 二进制 3 路并发，并拆分 3 套独立请求头构造器**。
6. **缓存 `pre_handle` `identifier` 可能导致静默丢图（R1 CRITICAL #3）**：跨轮复用 `identifier` 未经真机证实 → **只缓存不可变 TOS 对象元数据，每轮新生成 `identifier` 重跑 `pre_handle`**。
7. **删掉 `doubao-browser-relay.ts` 会连带弄挂 `--verify` 过滑块命令（R1 CRITICAL #5）**：`cli-doctor.ts` 依赖它的 `openOfficialChat` → **先抽极简 `openOfficialChat()` 进 `src/infra/account/` 再彻底删掉中继模块**。
8. **新装 0 模型与 50 MB 网关算错账（R1 HIGH #7/#8/#12 · R2 HIGH #7）**：`withStoredSettings` 把缺失值转成 `[]` 会导致新装空选择器；Base64 膨胀 33% 导致 50 MB 装不下 20 张大图，且 7 个 `REQUEST_IMAGE_BUDGETS` 字段有旧 1 MB 残留 → **严格区分 `settings.json` 缺键（`undefined`）与显式 `[]`；网关提至 64 MiB 并对齐全部 7 个预算字段；SVG 文本上限 32 KiB**。
9. **换号或 `710020202` 重试只发增量导致丢失全部前文（R1 CRITICAL #4 · R2 HIGH #5）**：重试前未按完整历史重建提示词与图片 → **会话按 `(accountId, epoch)` 隔离，重试受 `!emittedAnyDelta` 保护并按全量 `parsed.messages` 重建**。

## Windows 真机上线前必测的 3 条残余风险（Round 3 签字附注）

1. **区分 `tool_local` 正常的「未就绪」码（如 `710010702`）与异常错误**：真机跑一轮多步骤工作模式编码，确认 5 次连续错误上限不会误杀正常的 180ms 等待轮询。
2. **Node 22.19+/24 原生 TS 执行与构造参数属性**：在 `tsconfig.json` 启用 `"erasableSyntaxOnly": true` 并将 `ConversationStore`/`DoubaoUpstreamError` 的构造参数属性改为标准字段，真机验证 `node scripts/smoke-image-upload.mjs` 零报错。
3. **ImageX `/top/v1` 实测补头与 4K 高清截图**：真机跑 `smoke-image-upload.mjs --chat` 验证带网页指纹头的 `/top/v1` 上传、4K 截图不被宿主静默压缩、3+ 图并发与跨轮 TOS `md5` 缓存命中。
