Type: research
Status: resolved
Area: 技术兼容

## Question

在 DSH `0.2.2-rc.5`（宿主 pi-ai `1.3.0`）下，`dsh-connect-doubao` 0.8.3 选中任意豆包模型时请求发出前抛 `PI_AI_ERROR: Cannot read properties of undefined (reading 'length')`——精确定位这个 `length` 读取发生在哪一层、哪个字段，以及它是 pi-ai 1.3.0 相对基线声明的 `0.85–0.88` 之间哪个 API 契约变化导致的。

已知（charting 会话查明，勿重复）：
- 基线 adapter（`src/doubao-adapter.ts`）自身的 `.length` 读取都有 undefined guard（`rungs.length`、`apiKey.length`），不是肇事点。
- adapter 源码明确承认 pi-ai 双版本类型问题（dev pin `^0.85.1`、host `0.87.1`），靠 `as unknown` 强转 `piProvider`；这是版本升级最脆弱的接缝。
- pi-ai 版本在 npm 可达：`0.87.1`、`1.3.0`、`1.7.0` 都能下载比对；基线源码 8 个关键文件已取到本地 artifact 目录。
- issue #37 报告：模型目录读取正常、`enabledModelIds` 过滤正常、非凭据/额度/风控问题、事件顺序 `request/context`→`session/title-llm-request`→立即失败。

用 research 技能：下载 pi-ai `0.87.1` 与 `1.3.0` 的类型定义/源码，对比 `createProvider`、`openAICompletionsApi`、`thinkingLevelMap`/`reasoningEffort` 消费路径、`ProviderStreams`/`Model` 形状，找出变成 undefined 后被读 `.length` 的字段。给出：根因结论 + 证据（版本 diff）+ 是"仅 peer 声明过窄"还是"运行时 API 破坏性变更"的判定。

产出落在 `research/01-piai-length-root-cause/` 分支（context pointer 从本工单链接），不开 PR。

## Answer

**判定：运行时 API 破坏性变更（pi-ai 代际错配），不是仅 peer 声明过窄。** 只把 peer 放宽到 1.x 治不好。

### 观察到的证据（一手源码 / 本地复现）
- pi-ai `0.85.1` 与 hoisted `0.82.1` 的 `dist/utils/estimate.js:42`：`estimateMessageTokens` **没有 `message.role === "system"` 分支**，对 `message.content` 逐字符迭代后读 `block.name.length`；系统提示是字符串时 `block` 为单字符、`block.name` 为 undefined → 精确抛出 `reading 'length'`。该分支在 **0.86.0** 才加入，0.87.1 与 1.3.0 均有。
- 0.87.1→1.3.0：`normalizeContext()` 把 `systemPrompt`/`tools` 折进 `messages[0]` 的 `system` 消息（`toolsAdded`），`TranscriptContext` 移除顶层两字段；宿主 `dsh-llm-pi-ai@0.2.2-rc.5`（依赖 pi-ai `^1.3.0`）的 `Models.streamSimple()` 总是先归一化，再交给 provider。
- `createProvider`、`ProviderStreams`、`Provider`、`Model`、`thinkingLevelMap`/`reasoningEffort`、`auth.resolve` 在 0.87.1→1.3.0 仅新增可选字段，无破坏性变更——不是肇事点。
- issue #37：残留 0.82.1 的裸导入因 exports 只有 `import` 条件而在 CJS 报 `ERR_PACKAGE_PATH_NOT_EXPORTED`，但 ESM 子路径 `@earendil-works/pi-ai/api/openai-completions.lazy` 可解析。对照 workbuddy 同内核可用：其源码用 `piAiRuntimeInfo()` + `withLegacyContext(foldModernContext/adaptLegacyPiAiContext)` 桥接 transcript，并逐字记录同一错误（其 issue #24）。
- 本地复现：宿主 1.3.0 `createModels.streamSimple` + 0.82.1/0.85.1 `openAICompletionsApi()` → 精确错误；栈为 `estimateMessageTokens (legacy estimate.js:42) → estimateContextTokens → clampMaxTokensToContext`，发生在请求构造前、usage 全 0。纯 1.3.0 不复现。

### 推断（最可能假设）
插件 dev pin `>=0.85 <0.88` / hoisted 0.82.1 的 API 实现与宿主 1.3.0 生成的 normalized transcript 代际错配：legacy estimator 把系统提示字符串当 block 数组读 `.name.length`。即「1.3.0 侧新增了对 system 消息的读取，而基线一侧没有对应分支」，不是 adapter 自身字段缺失，也不是凭据/额度问题。

### 未知与验证
- 未取得用户机 ESM 实际解析路径，故不能 100% 断定插件 API 来自本地 legacy 副本；若宿主确实把全部 pi-ai 子路径注入为 1.3.0，本假设需推翻。
- 验证：在插件入口记录 `import.meta.resolve('@earendil-works/pi-ai')` 与子路径的实际文件+版本；或按 issue #37 建议打印 `error.stack`，确认栈顶是否为 `<0.86` 的 `dist/utils/estimate.js`。
- 修复方向：照 workbuddy 做 generation 门控的 context 桥接，或统一所有 pi-ai 导入到宿主版本；仅改 peer 声明无效。
