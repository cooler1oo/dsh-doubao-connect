# 第二轮设计决策（2026-12-01 定稿）

> 经 grilling 逐轮确认。每条都附证据位置。实施时按此执行，不再重新讨论。

## D1 会话合并：用宿主 sessionId，弃用「首条消息哈希」

**决策**：在 `src/doubao-adapter.ts:426` 的 `new PiAiAdapter({...})` 上增加 `prepareHeaders` 回调，把宿主的 `request.sessionId` 与 `request.purpose` 写成自定义 header 送给本机 shim；`src/doubao-shim.ts:1232` 的 `sessionKeyOf(parsed.messages)` 改为优先读该 header，读不到才回退旧的首条消息哈希。

**为什么不用 pi-ai 自带的 session affinity**：pi-ai 只在 `compat.sendSessionAffinityHeaders` 为真时才发（`pi-ai/dist/api/openai-completions.js:544-554`），且只带 sessionId、不带 purpose。走 `prepareHeaders` 一次拿到两个字段。

**证据**：
- 宿主盖章：`dsh-agent-loop/lib/index.js:1103` `sessionId: this.session.id`
- 传到 pi-ai options：`dsh-llm-pi-ai/lib/index.js:2146`
- 传给 prepareHeaders 的上下文：`dsh-llm-pi-ai/lib/types/types.d.ts:4` `PiAiRequestHeaderContext extends Pick<GenerateOptions, 'provider'|'model'|'sessionId'|'purpose'>`
- 钩子定义：`dsh-llm-pi-ai/lib/types/adapter.d.ts:68`
- 调用点：`dsh-llm-pi-ai/lib/index.js:2148`

**硬边界（必须接受）**：子代理拿到的是**子会话 id**（`dsh-subagent/lib/index.js:1513` `sessionId: childId`），父链只有宿主内部知道，provider 侧拿不到。**所以子代理必然自成一个豆包会话，改不动。** 这是用户已认可的兜底。

## D2 标题生成请求：用 purpose 识别并隔离

**事实更正**：用户没有开实验性标题插件。请求来自 **DSH 默认**的首条消息标题提供者（`dsh-session-title-first-prompt-llm`，随 dsh-base 出厂），提示词是 `dsh-session-title-first-prompt-llm/lib/index.js:46` 的「Create a concise title for an AI coding-assistant session...」。

**关键**：它调用时带 `purpose: "session-title"`（`dsh-session-title-llm/lib/index.js:195-196`）。**这是干净的判据。**

**决策**：D1 的 `prepareHeaders` 同时把 purpose 写进 header。shim 见到 `purpose === 'session-title'` 时：走一次性独立豆包会话、**不记忆 conversationId**（否则会把标题提示词续进用户的真实对话，比现状更糟）。

**不做**：不要求用户去关某个插件——默认标题提供者本来就开着，关不掉也不需要关，靠 purpose 隔离即可。

## D3 模型勾选：勾选优先，新模型只提示不自动启用

照搬 workbuddy 的做法（其 README:54 与 issue #214 的「勾选是草稿、保存才生效」语义）。

**改**：`src/doubao-catalog.ts:527` 的
`return models.filter((model) => wanted.has(model.id) || !known.has(model.id))`
改为**只** `wanted.has(model.id)`；「静态清单里没有的」这条不再自动放行。新发现的模型在设置卡片里标「新」（提示用户去勾），不替用户勾。

**实测依据**：勾 3 个当前返回 14 个，多出 11 个 person-* 模型。

## D4 思考档位：只显示模型真实有的档位

照搬 workbuddy 的 `workBuddyThinkingLevelMap()`（`dsh-connect-workbuddy/lib/index.js:2007-2014`）：上游声明过的档位返回字符串，其余一律 `null`（pi-ai 的「不提供」），`off` 单独判定。

**改**：`src/doubao-adapter.ts:232-243` 的 `thinkingLevelMap` 去掉「索引夹到最后一档」的 `pick()` 兜底，只按模型真实 rungs 填；`minimal`/`off` 不再强行映射到最弱档。

**实测依据**：mimo-v2-6-flash 只有 3 个真实档（3/4/5），当前选择器给 6 项、3 个重复；deepseek-v4-1-flash 5 档给 8 项、3 个重复。

## D5 识图：可做。上行链路已完整逆向（2026-12-01 实测抓包）

**上一版「做不了」的结论是错的**，错在方法：当时只读了前端 JS 包，没做真机抓包。改用 CDP 真跑一遍上传后，整条链路全部抓到。

### 四步链路（真实请求，非推测）

**1. 申请上传凭证**
```
POST https://www.doubao.com/alice/resource/prepare_upload
body: {"tenant_id":"5","scene_id":"5","resource_type":2}
resp: {code:0, data:{ service_id:"a9rns2rl98", upload_host:"imagex.bytedanceapi.com",
                        upload_path_prefix:"rc/pc/bot-chat", upload_auth_token:{...STS...} }}
```

**2. ImageX 上传**（火山引擎标准三步：ApplyImageUpload → PUT → CommitImageUpload）
```
POST https://www.doubao.com/top/v1?Action=CommitImageUpload&Version=2018-08-01&ServiceId=a9rns2rl98
→ 得到 uri: tos-cn-i-a9rns2rl98/<hash>.png
```

**3. 消息预处理，拿 identifier**
```
POST https://www.doubao.com/alice/message/pre_handle_v2_without_conv
body: {"uplink_entity":{"entity_type":2,"entity_content":{
         "file":{"file_name":"x.png","key":"tos-cn-i-.../<hash>.png","md5":"...","file_type":2,
                 "image":{"key":"tos-cn-i-.../<hash>.png"},"size":70},
         "image":{"key":"tos-cn-i-.../<hash>.png"}},
       "identifier":"<uuid>"},"bot_id":"...","local_message_id":"<uuid>"}
```

**4. 发消息，content_block 里放 10052 附件块**
```json
{"block_type":10052,"content":{"attachment_block":{"attachments":[{
  "type":1,"identifier":"<uuid>",
  "image":{"name":"x.png","uri":"tos-cn-i-a9rns2rl98/<hash>.png",
           "image_ori":{"url":"","width":1,"height":1,"format":"png","url_formats":{}}},
  "parse_state":0,"review_state":1,"upload_status":1,"progress":100,"src":""}]},
 "pc_event_block":""},"block_id":"<uuid>","parent_id":"","meta_info":[],"extra_info":{},"append_fields":[]}
```

### 实测常数

| 项 | 值 |
|---|---|
| `tenant_id` / `scene_id` / `resource_type` | `"5"` / `"5"` / `2` |
| `service_id` | `a9rns2rl98` |
| `upload_host` | `imagex.bytedanceapi.com` |
| `upload_path_prefix` | `rc/pc/bot-chat` |
| 附件块 `block_type` | `10052` |
| 图片 `type` | `1` |
| 支持格式 | `.png .jpeg .jpg .webp` |

### 实现要点（改 4 处）

1. `src/doubao-adapter.ts:277` 的 `input: ['text']` → 按模型能力给 `['text','image']`。
2. `src/doubao-shim.ts:409` 的 `flattenContent` 现在把图片块丢掉，要改成识别并触发上传。
3. `src/doubao-upstream.ts:600-612` 的 `content_block` 要能追加 10052 块。
4. 新增上传模块：prepare_upload → ImageX 三步 → pre_handle → identifier。

### 待实现时确认

- 本次抓到的 completion 请求体**只有 10052 一块**，没有 10000 文本块。文本与图片同时发时是并存还是图片块内嵌文本，需在实现时补抓一次。
- ApplyImageUpload / PUT 两个子步骤被网络层过滤没抓到，按火山 ImageX 公开协议补齐。

### 复现脚本

`_tmp_tickets/probe-upload-wire.mjs`（抓 prepare_upload + CommitImageUpload + pre_handle）
`_tmp_tickets/probe-attach-block.mjs`（抓 completion 的 10052 块）

> 这两个脚本**不在仓库内**，仅是作者本机的抓包留档（`_tmp_tickets/` 从未入库）。换台机器
> 复现时按上面的四步链路重写即可：每一步的请求形状已在 `src/doubao-upload.ts` 与 D5 里写清。

### D5 更正（2026-12-01 晚，真机逐模型实测）

上一版按「只有对话模式读图、工作任务与生图别名不读」实现，`image` 只标给 `0` 与 `3`。**这是错的，已被实机推翻。**

实测方法：上传一张 64×64 纯色 PNG，对**全部 19 个可选条目**逐个发「这张图是什么颜色？只回答一个颜色词。」；再用绿图与蓝图做对照；最后用同一句话不带附件做阴性对照。

结果：

| 分组 | 条目数 | 读图结果 |
|---|---|---|
| 对话（`0`/`3`） | 2 | 全部答对颜色 |
| 工作任务（`5`/`9`/`seed-lite-7b` + `person-*`） | 16 | **全部答对颜色** |
| 生图别名（`image-gen`） | 1 | **答对颜色** |
| 阴性对照（无附件问同一句） | 1 | 答「你还没有上传图片哦。」 |

结论：**读图不是按模型区分的开关**，19/19 都能读。原实现把 16 个条目误标成纯文本，导致选择器对用户已勾选的模型不显示附件入口——这正是用户 m02818 打回的那条。

改法：删除 `DoubaoModelInfo.image` 字段与静态清单上的标记，`inputModalitiesOf()` 恒返回 `['text','image']`；模型发现不再从静态清单继承该标记。测试改为断言「目录里每个条目都声明 image」。

## D6 登录 Chrome 加固：只加 `--disable-extensions`

用户口径：**防风控优先，安全加固可做可不做**。

**决策**：登录浏览器统一走 `src/doubao-auth-browser.ts:57` 的 `loginBrowserArgs`，固定带 `--disable-extensions`（去掉全站注入的迅雷扩展脚本）。**保留**那个 58 MB 的 profile —— 它跨运行携带稳定设备 id，是防风控的有意设计（`:738-744` 注释写明）。

**不做**：不删 profile（会丢设备 id，对风控不利）。

## D7 pi-ai 版本对齐到 1.7.0

**事实**：我们 `package.json` 的 overrides/devDependency 锁 1.3.0，**宿主 dsh 0.2.2-rc.5 实际自带 1.7.0**（`C:/Users/39681/nodejs24/npm-global/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/package.json:3`）。因为插件把 pi-ai 设为 external（`neverBundle`），运行时加载的是宿主那份。

**决策**：overrides 与 devDependency 都改 1.7.0，让测试环境与运行环境一致。工单 #1 的前提（「宿主是 1.3.0」）本身是错的。

## D8 HANDOFF 内部文档：从版本库移除

`dsh-doubao-connect-HANDOFF/` 26 个文件从 git 索引移除并加 `.gitignore`，文件保留在本机。不改写 git 历史（force push 风险不值当），不转 private。

## D9 阶段一合并 main：等本轮修复做完再合

`integration/phase1`（16a03b5，314 测试全绿）暂不动。D1/D3/D4/D6/D7 都会改 `src/`，修完一起合，避免 main 立刻落后。

## D10 超长提示词：不裁剪，靠会话合并降次数

主代理首轮 75,048 字符、子代理 65,054、续轮 87,049。大头是 DSH 自身的系统提示（技能目录 + MCP 清单 + 记忆页 + 工具 schema），**删除等于阉割模型能力**，用户明确禁止。

**决策**：不做裁剪。收益来自 D1/D2 —— 把「4 个会话各传一次」压到「1 个会话传一次」。
