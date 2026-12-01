Type: research
Status: resolved
Area: 技术兼容 / 凭据安全

## Question

为了"完全隔离硬分叉"，基线插件里到底有哪些**插件自有标识**需要改名？给出一份穷尽的清单，并标出哪些是"必须改否则冲突"、哪些是"改了更好但不改也能共存"。

需覆盖（从真实源码核对，不要只信 README）：包名、provider id、模型分组显示名、凭据/指纹/浏览器 profile 文件路径、设置文件路径、只读路由前缀、CLI 二进制名、环境变量前缀、配置命名空间、调试日志文件。特别注意区分"插件自有标识"与"豆包协议业务字段"（后者绝不能改）。

用 research 技能读本地 artifact 目录里已取的 8 个基线源码文件，逐项定位字符串常量。产出一份可直接用于实施的改名映射表（描述性即可）。

## Answer

### 判定依据

- **插件自有标识**：该字符串被 npm / Cordis Loader / 宿主 webServer / OS 文件系统 / 用户 shell 用来**定位或注册本插件**（包名、入口 id、provider id、bin、路由、配置命名空间、环境变量），或由本插件**自己创建并写入**到 `~/.dsh/` 下。两插件取同名即发生覆盖或互相顶替 → 必须改。
- **豆包协议业务字段**：该字符串出现在发往豆包后端的请求体/查询参数里，或出现在**读取豆包客户端自身数据**的路径中，或属于 OpenAI/pi-ai 线上形状。改了会破坏协议 → 绝不能改。
- **证据等级**：`证据`＝artifact 源码中有字面量及行号；`推断`＝仅 README 记载或由调用点推导；`未知`＝定义模块不在 8 文件 artifact 集内（缺 `doubao-catalog.ts`、`doubao-status.ts`、`doubao-store.ts`、`doubao-auth.ts`、`doubao-auth-browser.ts`、`doubao-config.ts`、`doubao-profile.ts`），只能确认引用点、无法确认定义值。

### 改名映射表（描述性）

| 项 | 原值 | 建议新值 | 冲突等级 | 证据 |
| --- | --- | --- | --- | --- |
| 包名 | `dsh-connect-doubao` | `dsh-doubao-connect` | 必须改 | 证据 `package.json:2` |
| Cordis 入口/插件 id（`PLUGIN_ID`、`name`） | `dsh-connect-doubao` | `dsh-doubao-connect` | 必须改 | 证据 `src_index.ts:45,86`；宿主按 id 精确匹配命名空间，且 `configEditor` 要求 id 唯一（`src_index.ts:418`） |
| patch 注册 id/name | `dsh-connect-doubao` | 同上 | 必须改 | 证据 `cordis.patch.yml:5-6` |
| provider id（`DOUBAO_PROVIDER`） | 定义文件缺失；推断为 `doubao` | `dsh-doubao-connect` | 必须改 | 未知（引用 `src_index.ts:35,280`；`src_doubao-adapter.ts:205,244`）；同名会互相顶替 adapter |
| 模型分组显示名（`DOUBAO_PROVIDER_DISPLAY_NAME`） | 推断 `豆包（Doubao）` | `豆包（Doubao Connect）` | 改了更好 | 未知（定义缺失）；推断自 `README.md:80`，仅 UX 重名 |
| 凭据文件 | 推断 `~/.dsh/doubao-credentials-browser.dpapi` | `~/.dsh/dsh-doubao-connect-credentials-browser.dpapi` | 必须改 | 推断 `README.md:22,236,290`；源码在缺失的 `doubao-auth.ts` |
| 指纹文件 | `~/.dsh/doubao-browser-fingerprint.json` | `.../dsh-doubao-connect-browser-fingerprint.json` | 必须改 | 证据 `src_doubao-upstream.ts:136` |
| 浏览器 profile 目录 | 推断 `~/.dsh/doubao-browser-profile` | `.../dsh-doubao-connect-browser-profile` | 必须改 | 推断 `README.md:286`；源码在缺失的 `doubao-auth-browser.ts` |
| 设置文件 | 推断 `~/.dsh/dsh-connect-doubao.settings.json` | `.../dsh-doubao-connect.settings.json` | 必须改 | 推断 `README.md:388`；源码在缺失的 `doubao-store.ts` |
| 只读路由前缀 | 推断 `/plugins/dsh-connect-doubao/*`（quota/catalog/save/auth/stats） | `/plugins/dsh-doubao-connect/*` | 必须改 | 推断 `README.md:240`；常量重导出于 `src_index.ts:119-123`，定义在缺失的 `doubao-status.ts` |
| CLI 二进制名 | `dsh-connect-doubao`、`-probe`、`-doctor` | `dsh-doubao-connect*` | 必须改 | 证据 `package.json:21-24` |
| CLI 提示文案中的二进制名 | `dsh-connect-doubao-doctor --fingerprint/--verify/--resume` | 同步新名 | 必须改 | 证据 `src_doubao-upstream.ts:1477,1776,2396,2457`（否则提示指向不存在的命令） |
| 环境变量前缀 | `DSH_DOUBAO_*`（11 个：TASK、WORKSPACE、DEEP_THINK、MODE_ID、BROWSER_RELAY、MIN_INTERVAL_MS、RISK_COOLDOWN_MS、RISK_STATE_PATH、DEBUG_FRAMES、DEBUG_PROMPT、DEBUG_PLAN） | `DSH_DOUBAO_CONNECT_*` | 必须改 | 证据：逐项见 `src_doubao-shim.ts:326,1292,1334` 与 `src_doubao-upstream.ts:426,432,551,573,1597,1629,1673,1762,1991` |
| 配置命名空间（弃用常量） | `llm:doubao` | `llm:dsh-doubao-connect` | 改了更好 | 证据 `src_index.ts:136`；实际命名空间由入口 id 解析（`src_index.ts:210-213`），故不改亦可共存 |
| 调试日志 | `~/.dsh/doubao-prompt.log`、`~/.dsh/doubao-task.log` | 加 `dsh-doubao-connect-` 前缀 | 改了更好 | 证据 `src_doubao-shim.ts:1302`、`src_doubao-upstream.ts:1375`；仅追加写，不冲突 |
| 图片输出目录 | `~/.dsh/doubao-images` | `.../dsh-doubao-connect-images` | 改了更好 | 证据 `src_doubao-shim.ts:364` |
| 风控冷却状态 | `~/.dsh/doubao-risk-circuit.json` | `.../dsh-doubao-connect-risk-circuit.json` | 必须改 | 证据 `src_doubao-upstream.ts:1597-1598`；共享冷却会互相阻断 |
| 任务工作区（tmp 兜底） | `dsh-doubao-agent-workspace` | `dsh-doubao-connect-agent-workspace` | 改了更好 | 证据 `src_doubao-upstream.ts:462` |
| 诊断文案前缀 / retryPolicy 标签 | `dsh-connect-doubao: ...`、`dsh-connect-doubao retryPolicy` | 同步新名 | 改了更好 | 证据 `src_index.ts:332,428,501,506`、`src_doubao-adapter.ts:56,271` |
| 仓库 URL / homepage / bugs | `.../dsh-connect-doubao...` | 同步新仓库 | 改了更好 | 证据 `package.json:57,59,61` |

### 绝不可改（豆包协议业务字段 / 外部数据）

`need_deep_think`、`model_item_key`、`reasoning_effort`、`mode_id`、`input_skill`、`bot_id`、`agent_mode`、`runtime_type`、`general_task_param`、`default_mode`、`window_limit_groups`（`src_doubao-upstream.ts:625,649,651,675,694-697`、`src_doubao-shim.ts:285`、`src_doubao-quota.ts:232` 等）；豆包客户端自身数据路径 `Default/Preferences`、`Default/.doubao/agent_mode/workspace`、`~/Doubao/skills`、`~/.agents/skills`（`src_doubao-discovery.ts:381`、`src_doubao-upstream.ts:463,475`）；线上形状 `/v1/chat/completions`（`src_doubao-adapter.ts:235`）、`/chat/completion`（`README.md:231`）。判定依据：这些值由豆包服务端或客户端定义，改任一处即协议失配；它们不参与本插件的注册与落盘。

### 覆盖缺口

8 个 artifact 文件未包含上表 7 个定义模块；provider id、display name、凭据/profile/设置文件路径、路由前缀的确切原值标为「推断/未知」，实施前须回源仓库核对定义行。
