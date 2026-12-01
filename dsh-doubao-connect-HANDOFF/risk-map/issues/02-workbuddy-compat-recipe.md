Type: research
Status: resolved
Area: 技术兼容

## Question

参照插件 `dsh-connect-workbuddy` 在同一 DSH `0.2.2-rc.5` + pi-ai 1.3.0 内核下工作正常，且其 peer 显式接受 1.x（`>=0.85.0 <0.88.0 || >=1.0.0-0 <2.0.0`）。精确提取它适配 pi-ai 1.x 的具体做法：改了哪些 provider 装配/类型处理、为什么这样能通过而基线不行、其中哪些是可直接移植到 fork 的兼容配方。

用 research 技能：从 `raw.githubusercontent.com/dingminhua/dsh-connect-workbuddy` 取其 `package.json`、provider/adapter 装配源码、CHANGELOG 中关于 pi-ai 1.x 适配的条目，与基线 adapter 对照。给出可操作的兼容要点清单（不含具体代码大段粘贴，只列决策与关键机制）。

产出落在 `research/02-workbuddy-compat-recipe/` 分支，不开 PR。

## Answer

### 结论

参照插件不靠更激进的强转，而是**把开发依赖树与宿主对齐到 pi-ai 1.3.0**，使 `Provider` 只有一份类型身份，`profileFor().piProvider` 可直接赋值；同时**包住 `openAICompletionsApi()` 做上下文代际适配**，解决 1.x 只读 `context.messages` 导致的静默丢 prompt/tools。基线的 `as unknown` 是 dev pin 0.85.1 与宿主 1.3.0 双份类型造成的开发期症状，且基线没有这层适配。

### 证据（一手来源，路径前缀 `https://raw.githubusercontent.com/dingminhua/dsh-connect-workbuddy/main/`）

- [S1] `package.json:104,117-119,124-140`：peer `@earendil-works/pi-ai` 为 `>=0.85.0 <0.88.0 || >=1.0.0-0 <2.0.0`；devDeps 写同范围；`peerDependenciesMeta` 标 pi-ai `optional: true`；`dependencies` 不含 pi-ai。
- [S2] `pnpm-workspace.yaml:13-18,33,43`：overrides 整块指 DSH `0.2.2-rc.5`、pi-ai `1.3.0`；注释明确 pi-ai 必须同批升，否则 `dsh-llm-pi-ai@rc.5` 所需的 `providers/all → getAllBuiltinModels` 缺失，加载期 `SyntaxError`（启动失败）。
- [S3] `src/adapter.ts:1738-1766,1782-1817`：`createProvider` 的 `api` 传 `withLegacyContext(openAICompletionsApi(), generation, …)`；`profileFor` 中 `piProvider` 直接赋 `Provider`（含按身份键改写 `id`），**无 `as unknown`**；`provider: Provider = { ...base, getModels: live }`。
- [S4] `src/adapter.ts:701-755,757-805`：`foldModernContext` 把 raw `systemPrompt`/`tools` 折成首条 system 消息的 `toolsAdded` 并删顶层字段，产出与 `normalizeContext` 一致；`transcript<T>()` 用单点 `as unknown` 跨越 1.x `TranscriptContext` brand 引发的 TS2345，注释禁止 import `normalizeContext`（0.85 无此导出）；两分支幂等。
- [S5] `src/pi-ai-runtime.ts:24-45,93-99,176-183`：`import.meta.resolve` + manifest 判代际，不静态 import；`0.87+` 与 major `1` 均判 `modern`；解析失败默认 `modern`。
- [S6] `CHANGELOG.md` 5.23.0（1780-1864）/ `docs/DSH-0.2.2-RC2-FOLLOWUP.md` §4.3/4.5：实测宿主 1.3.0 把异模型思考由「摊平成正文」改为「直接丢弃」；测试按真实 transform 行为而非版本号断言；CI 覆盖 1.1.0 + 1.3.0；0.2.2 起 profile 新增必填 `maxRequestImages`/`imageOffloadCountQuantum`，值刻意取远大于宿主 50 的惰性数。
- [S7] `tsdown.config.ts:64-92`：`neverBundle` 含 pi-ai 与全部宿主包，运行时只用宿主唯一副本，避免嵌套遮蔽。
- [S8] `CHANGELOG.md` 5.25.0（865-879）：rc.5 只换 overrides 整块，peer/devDeps 范围未改，pi-ai 仍 1.3.0。

### 推断（未在 fork 上实测）

- 基线 `src_doubao-adapter.ts:279-295` 的 `as unknown` 是 [S1][S2] 的反向：dev pin `^0.85.1` 与 `dsh-llm-pi-ai@0.2.2-rc.5`（依赖 `^1.3.0`）产生两份 `Provider` 声明；把 devDep/override 升到 1.3.0 后该 cast 可去掉。
- 基线 `:260` 把 `openAICompletionsApi()` 原样 `as ProviderStreams` 交给 `createProvider`，缺 [S4] 的折入；1.x 下 raw envelope 的顶层 `systemPrompt`/`tools` 无人读取，请求会静默丢 prompt 与工具声明——即参照插件 0.2.1-rc.1 实测过的同一回归。

### 未知

- 本环境未跑 tsc / 真实 pi-ai 1.3.0；加载期 `SyntaxError` 与行为差异均引用参照插件的实测记录。
- 基线 shim 是否产生跨模型 thinking 块、是否需要 [S6] 的 thinking 修复，未验证。

### 可移植兼容要点（决策 + 机制）

1. **依赖同线**：devDep/peer 范围逐条相等，overrides 整块指 DSH `0.2.2-rc.5` + pi-ai `1.3.0`；pi-ai 与 dsh 同批升；pi-ai 标 optional peer；构建 `neverBundle` 保持外部。
2. **单一类型身份**：消除双份 pi-ai 后 `piProvider` 直接赋 `Provider`；若保留旧 dev pin，则保留窄 cast 并注明仅开发树，勿扩散。
3. **上下文适配**：包住 `openAICompletionsApi` 的 `stream`/`streamSimple`；modern 分支折 prompt/tools 进首条 system 消息并去顶层字段，legacy 分支反向拆；两分支幂等。
4. **代际判定**：`import.meta.resolve` + manifest 版本，不静态 import；1.x 必须判 modern；解析失败默认 modern 且 doctor 打印版本/路径。
5. **品牌类型边界**：1.x `TranscriptContext` brand 触发 TS2345 时，在已完成归一化的调用点用单点 `as unknown` 泛型助手，不用 0.85 不存在的 `normalizeContext`。
6. **profile 补齐**：0.2.2 新增必填预算字段取大惰性值，不照抄宿主 50；`modelErrors` 空 Map；`getModels` 走 live 读。
7. **行为测试**：按真实 transform 结果断言异模型思考，勿按版本号加开关；修复无条件运行。
