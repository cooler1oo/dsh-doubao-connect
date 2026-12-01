# 第二轮问题与任务清单

> 来源：2026-12-01 用户实测反馈（m00925 / m01030 / m01062 / m01101）。本文件只记录，不修代码。
> 阶段一验收状态：`node lib/cli-doctor.js` 六项全绿（credentials/identity/account/provider/quota/models），
> 说明扫码登录与首轮对话已由用户实测通过。阶段一剩余问题均为本轮新发现。

## A. 问题清单

| # | 问题 | 严重度 | 根因（已定位） | 状态 |
|---|---|---|---|---|
| P1 | 豆包客户端出现「人格提示词 + ciallo」可疑会话，怀疑账号被入侵 | 最高 | 非插件私藏。DSH 每轮把自身 system prompt（含技能目录/MCP 列表/记忆页）折成 system 消息后整段发给豆包（`src/doubao-adapter.ts:54-71` + `src/doubao-shim.ts:519-568`），于是豆包侧留下会话记录。全库 grep `ciallo` 0 命中；凭据为 DPAPI 密文、无外发代码 | **待取证定论**（调试日志 + 用户查登录设备） |
| P2 | 模型勾选不生效：设置里只勾 3 个，选择器仍出现未勾选的 person-* 模型 | 高 | `src/doubao-catalog.ts:526-527` 过滤条件写成「勾选的 OR 静态清单里没有的」，导致动态发现的新模型全部绕过勾选 | 已定位，待修 |
| P3 | 思考强度档位虚多：所有模型都显示 8 档（Default/Off/Minimal/Low/Medium/High/Xhigh/Max） | 高 | `src/doubao-adapter.ts:252-266` `ladderOf` 在模型未声明 `reasoningOptions` 时回落固定三档，上层 `:232-242` 又统一映射 pi-ai 六档，数量由代码决定而非模型声明 | 已定位，待修 |
| P4 | 无识图能力：发图片只发出本地路径 | 高 | 根因是两处：`input` 硬编码 `['text']`，且 `src/` 内没有图片上传通道 | **已修**：`src/doubao-upload.ts` 打通四步链路（prepare_upload → ApplyImageUpload/PUT/Commit → pre_handle → 10052 附件块），能力按模型声明（仅 `0` / `3`） |
| P5 | 回答中途被截断 | 中 | 实为上游**内容审核拦截**（`PI_AI_ERROR: 豆包内容审核拦截了这条消息`），非风控未绕过。代码已按 `kind:'content_blocked'` 显式报错（`src/doubao-upstream.ts:2179-2186`），处理正确 | 非缺陷，属上游策略 |
| P6 | 设置卡片文案过期：`tools.note` 称「工作任务模式的本地通道暂不支持此方式」，与 `README.md:136` 及实现不一致 | 低 | `src/locales.ts:77` | 待修 |
| P7 | `dsh-doubao-connect-HANDOFF/` 26 个内部文档已随公开仓库发布 | 中 | 仓库 public，已推 main 与 integration/phase1。内容无凭据，但属内部资料 | **待用户拍板** |

## B. 任务清单

### B1 已拍板、待执行
- T1 开启 `DSH_DOUBAO_CONNECT_DEBUG_PROMPT=1`（已设为用户级环境变量），重启 DSH 后发一轮对话，比对 `~/.dsh/dsh-doubao-connect-prompt.log` 与豆包客户端可疑会话 → 定论 P1
- T2 立调研票：验证豆包是否存在可用的图片上传接口，评估 P4 可行性
- T3 阶段二（多账号池 + 签到 + 双区域）等阶段一收口后启动

### B2 待拍板后拆工单
- T4 修 P2 模型勾选泄漏（`doubao-catalog.ts` enabledModelsOf）
- T5 修 P3 思考档位虚多（`doubao-adapter.ts` ladderOf / thinkingLevelMap）
- T6 修 P6 过期文案（`locales.ts` 中英文两处）

### B3 已完成（阶段一）
- 工单 #1 pi-ai 1.3.0 兼容（`src/pi-ai-runtime.ts` + adapter 桥接）— 已合并 integration/phase1
- 工单 #2 隔离命名空间全量改名（71 文件）— 已合并
- 工单 #3 MIT 署名与 NOTICE（`scripts/copy-notice.mjs` 打进 lib）— 已合并
- 工单 #4 验收准备 + HITL 清单（`docs/acceptance-checklist.md`）— 已合并
- code-review 两路并行 + 修复（`16a03b5`）— 已合并
- 分支状态：`integration/phase1` = 16a03b5（领先 main 10 个 commit），`main` = 9baf6e9，**未合并**

## C. 与本机 workbuddy 5.35.1 的功能差距

| 能力 | workbuddy | 我们 | 可补性 |
|---|---|---|---|
| 逐模型图片输入勾选 | 有（核验表判定，未核实不勾） | 无，写死纯文本 | 需先有上传通道；通道不存在则无解 |
| 多账号池 + 自动换号 | 有 | 无（单账号） | 可补，阶段二既定范围 |
| 每日签到 / 福利领取 | 有 | 无 | 可补，阶段二 |
| 双区域并行 provider（国内/国际） | 有 | 无 | 豆包无国际区划分，不适用 |
| 逐模型默认推理强度选择器 | 有 | 无（只有全局档位） | 可补，依赖先修 P3 |
| 排队位次提示（6020/6021/6022） | 有 | 无 | 可补，小改动 |
| 测速/诊断分栏/侧边栏整页 | 有 | 只有 doctor/probe CLI | 可补，纯 UI |
| 可调刷新频率 pollIntervalMs | 有（5 档） | 固定 | 可补，小改动 |
| 生图工具 | `workbuddy_draw_image`（默认关） | Seedream 生图，默认开 | 已有，策略不同 |
| 只读额度面板 | 有 | 有 | 对等 |
| 模型勾选 | 有（草稿式，保存生效） | 有但泄漏（P2） | 修 P2 即对等 |
