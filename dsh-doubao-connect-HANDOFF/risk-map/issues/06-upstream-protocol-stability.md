Type: research
Status: resolved
Area: 上游协议 / 风控

## Question

豆包上游协议的非官方性带来哪些可预见的不稳定风险，以及基线已内置哪些缓解机制？确认：

- 模型清单自动发现（客户端缓存 + 在线菜单）的降级路径：缓存解析失败时是否绝不清空选择器。
- 风控 710022004 的自动降级（改走官方浏览器 relay）与 `--verify`/`--resume` 的边界，以及"自动降级只对未输出文字的回合生效"的防重复回答约束。
- 内容审核误判为服务端错误的分类隔离。
- 服务端不校验 `model_item_key` 意味着"选哪个模型"无法从响应侧验证——这对验收口径的影响。

用 research 技能读本地源码与 README 核实。输出"上游风险 → 已有缓解 → 残留风险"三栏清单，供决定 fork 阶段一是否需要额外加固。

## Answer

### 三栏清单

| 上游风险 | 已有缓解（证据） | 残留风险 |
| --- | --- | --- |
| **模型清单自动发现**：依赖客户端私有缓存（Preferences `frontend-request-cache`、`IndexedDB` 的 V8 structured clone）与私有端点 `brief_list`；上游改字段/编码即失效（README:103-107,199-205,360-361；discovery.ts:7-18,68）。 | 三级来源合并：在线 `brief_list` → Preferences → IndexedDB（discovery.ts:441-473）；`discoverModels()` 无可用条目返回 `undefined`，`liveModels()` 回落 `staticModels()`（467-473,537-542），并补齐静态任务模型与 `image-gen` 别名（507-515）；刷新失败静默降级、不抛错、不清空 `httpEntries`（563-583）；勾选 id 来自用户设置 `effectiveIds(current)` 而非发现结果（index.ts:319-328,432-438），README:205 明确"绝不清空选择器"；10 分钟 memo + 统一 `liveModels` 保证 picker/adapter/card 一致（531-535）。【证据+推断】 | 内置清单是 2026-11-12 快照（README:129），缓存失败期间新模型/改档位不可见；`0x63` 长度按字节数解析，上游改语义会静默读错模型名（README:199-200）；`enabledModelsOf`/`effectiveIds` 源码（doubao-config.ts）未在材料中，"不清空"细粒度仅由 README + 调用点推断；memo 窗口内新模型延迟 10 分钟。 |
| **风控 710022004 滑块**：逆向接口 + 指纹错配会触发账号级人机验证，无法自动绕过（README:25-28,373；upstream.ts:1699-1700）。 | ① 网页身份统一（登录时记录 UA/Referer/aid/device_id 并复用），缺指纹告警（1462-1477）；② 串行队列 + 默认 2s 间隔（1579,1670-1693）；③ 持久化熔断：命中后本地冷却默认 60 分钟，状态写 `~/.dsh/doubao-risk-circuit.json`，`--resume` 经 `clearRiskCircuit()` 人工解除（1596-1649），本地拒绝标 `local:true` 不算上游挑战（2442-2459）；④ **自动降级**：仅当 `!error.local`、code/rateLimited、`!emittedText`、非任务模式、非生图、`process.env.DSH_DOUBAO_BROWSER_RELAY === undefined`、`!browserRelayEnabled()`、`browserRelayAvailable()` 时改走官方页面重发本回合，成功后清冷却并于下回合恢复直连（1734-1771）；⑤ **防重复**：`wrapped.onText` 跟踪 `emittedText`，一旦已输出文字绝不重放（1719-1724,1751-1752,1789）；⑥ `--verify` 只开页面过滑块、`--resume` 只解冷却，均不自动发请求（README:317-318）；⑦ `DSH_DOUBAO_BROWSER_RELAY=0` 显式设置使 `=== undefined` 不成立，自动降级关闭（1762）。【证据；`=0` 解析为推断】 | relay 依赖本机浏览器/CDP 与登录态，不可用时退人工；每回合开新官方会话、不复用 conversation_id（shim:1236-1238），成本/延迟更高；**只覆盖普通对话**，任务模式与生图仍直连、无法自动降级（1486-1489,1759-1761）；`emittedText` 只跟踪 onText 不跟踪 onThinking，若先吐思考块再触发风控可能重复（推断，待实测）；冷却文件明文 JSON 无校验、跨进程共享（推断，见 issue 04）；账号级风控最终仍需人工。 |
| **内容审核误判为服务端错误**：审核拒绝若被当限流/故障，宿主会重试、重复扣额度并误导用户（upstream.ts:2011-2012,2300-2306）。 | 识别 STREAM_ERROR 帧（2011-2019）与普通回复文本（2176-2185）两类审核通知；`isContentModerationNotice()` 要求"涉嫌违反/违反…使用规范"+"反馈与举报"+"长按/本条消息…"三者同时出现且长度 ≤200，刻意收窄以免把"解释这条提示"的正常回复误判（2426-2436）；独立 `content_blocked` 类（2307,2409-2412），shim 映射 400 + `CONTENT_BLOCKED`（137,687），不进宿主重试集（2379-2384）。【证据】 | 文案为中文正则 + 长度阈值，上游改写/多语言会漏判（推断）；收窄规则仍可能误伤正常回复（推断）；宿主对 `CONTENT_BLOCKED` 的展示取决于宿主版本（未知）。 |
| **服务端不校验 `model_item_key`**：把键改成不存在的值仍返回 200 与完整流（README:383-384）；响应侧 `message.ext` 不透明标记"38"不能证明模型（README:363-367）。 | 只承诺"工作任务模式 + 该 key 的整组请求形态"（README:385-386，抓包对照 379-381）；`intention_agent_name` 仅作 agent 级 read-back（upstream.ts:258-264）；思考档位逐模型按菜单阶梯渲染（README:131-134）。【证据】 | **验收口径必须降级**为"请求形态 + 服务端接受 + 非空回复"，不能声称响应侧证明了"服务端确实用了 Pro/Lite/某第三方模型"；倍率只是展示、不计费无法核对（README:127-128）；要更强模型仍需在豆包客户端确认（README:386）。 |
| **生图细节**：`.jpeg` URL 实际返回 PNG 字节、无水印原图字段可能缺失、框架文本被当画面（README:177-187）。 | `toDoubaoImage` 按 `image_ori_raw`→`image_ori`→preview→thumb 回落（upstream.ts:1062-1063）；`withImagePrefix()` 补"生成图片："（README:180-182）；≤600 字符/不以 `<` 开头/无框架标记筛描述（README:183-185）；URL 签名 `x-expires` 2037（252-254）。【证据】 | 落盘"按内容判格式"是 README 对使用者的建议，插件本体只返回 URL（upstream.ts:1067），宿主/用户按扩展名保存会得到错格式文件（推断）；生图走直连、遇 710022004 不能自动降级（1487-1488）；能力绑定私有 `input_skill`/2074 block，上游变更即失效；README:47 称 5.5、:166 称 5.0 Flash，文档内部不一致。 |

### 重点回答：fork 阶段一是否需要额外加固

**结论：照搬基线缓解即可，阶段一不必针对上游协议做额外加固。** 三条理由：

1. 可逆风险基线已全部降级：三级发现回落、严格条件 + 防重放的 relay rescue、节流 + 熔断、`content_blocked` 独立分类且远离宿主重试集。再加一层只会重复实现，或改动已抓包验证的请求形态，反而增大不确定性（README:96-97 明示"不构成兼容性保证"）。
2. 真正不可控的部分（上游无预告变更、账号级风控、模型选择不可从响应侧验证）不是阶段一代码能消除的，只能靠文档口径与监控消化。
3. 有三项不是"加固"而是**必须同步迁移**的前置项：① 命名空间隔离——11 个 `DSH_DOUBAO_*` 环境变量、CLI 名与风控冷却路径 `~/.dsh/doubao-risk-circuit.json` 必须换前缀，否则与基线共享冷却互相阻断（issue 04）；② 验收口径按上表降级，不宣称响应侧证明模型；③ 文档明确 relay 只覆盖普通对话，并把"`emittedText` 不跟踪思考块"列为待实测监控项。

### 证据 / 推断 / 未知

- **证据**：上述行号均来自本地一手材料 README.md、src_doubao-discovery.ts、src_doubao-upstream.ts、src_doubao-shim.ts、src_index.ts；`cordis.patch.yml` 仅注册 provider，未涉及上述机制。
- **推断**：`DSH_DOUBAO_BROWSER_RELAY=0` 的具体解析（定义文件 `doubao-browser-relay.ts` 未在材料中，由 upstream:1762 + README:319 `--relay on` 反推）；"勾选不清空"的细粒度实现（`doubao-config.ts` 未在材料中）；`emittedText` 不跟踪 thinking 的重复风险；审核文案改写/多语言漏判；冷却文件明文共享风险。
- **未知**：`browserRelayEnabled()`/`browserRelayAvailable()` 内部状态机；宿主对 `CONTENT_BLOCKED` 的具体展示；上游协议是否及何时变更（无预告）。
