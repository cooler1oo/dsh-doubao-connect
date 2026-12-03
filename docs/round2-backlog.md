# 第二轮问题与任务清单（已收口）

> 来源：2026-12-01 用户实测反馈（m00925 / m01030 / m01062 / m01101）。
> **收口状态（2026-12-03）**：第二轮全部 P1–P7 事项与 **v3 四层架构重构**（`refactor/v3-four-layer`，工单 #13–#20）均已闭环收口；阶段二多账号池化接缝（`AccountSessionProvider`）已预埋就绪，留待阶段二启动。

## A. 问题清单（全部收口）

| # | 问题 | 严重度 | 根因与处置 | 最终状态 |
|---|---|---|---|---|
| P1 | 豆包客户端出现「人格提示词 + ciallo」可疑会话，怀疑账号被入侵 | 最高 | 已查明非插件私藏：DSH 每轮将 system prompt（含技能目录/MCP 列表/记忆页）折成 system 消息发给豆包，故豆包侧留下会话记录；全库 grep `ciallo` 0 命中，凭据经 DPAPI 密封无外发。未决风险面持续留档于 `docs/security-open-items.md` | **已定论 & 留档**（见 `docs/security-open-items.md`） |
| P2 | 模型勾选不生效：设置里只勾 3 个，选择器仍出现未勾选的 person-* 模型 | 高 | `SettingsStore` 语义对齐：`enabledModelIds: undefined` 表示未配置（默认全展示），显式保存 `[]` 表示主动全不选；`ModelRegistry` 严格按勾选集合过滤 | **已修复收口**（v3 重构） |
| P3 | 思考强度档位虚多：所有模型都显示 8 档 | 高 | `ModelRegistry` 统一按模型菜单声明的 `reasoning_effort_config.option_list` 生成档位阶梯，并由 `resolveReasoningLevel()` 单点映射（修复「中」档 / `'8'` 静默漂移为「高」档，删除旧 `toDoubaoLevel`） | **已修复收口**（v3 重构） |
| P4 | 无识图能力：发图片只发出本地路径 | 高 | 全模型实测可读图并统一声明 `['text', 'image']`；#18 全面重做识图上行链路（先抽图后裁剪、64 MiB 网关 / 20 图预算 / 32 KiB SVG 文本直读 / STS 复用 + 元数据串行 + TOS 3 路并发 + `(epoch, md5)` 缓存） | **已修复收口**（v3 重构 #18） |
| P5 | 回答中途被截断 | 中 | 实为上游内容审核拦截，代码已归类为 `content_blocked` 并显式报错（含识图审核拦截） | **非缺陷（上游策略）** |
| P6 | 设置卡片文案过期：`tools.note` 与实现不一致 | 低 | 已同步刷新 `src/shared/locales.ts` 中英文文案，与 `TaskMode` 工作区工具桥接和最新额度面板一致，并由 `npm run check:locale` 守护 | **已修复收口**（v3 重构） |
| P7 | `dsh-doubao-connect-HANDOFF/` 26 个内部文档已随公开仓库发布 | 中 | 已彻底清除 `dsh-doubao-connect-HANDOFF/` 与 `awesome-dsh-plugin-submission/`；项目入口文档收敛至 `GLOSSARY.md`、`docs/adr/` 与 `docs/dsh-doubao-connect-refactor-SPEC.md` | **已清理收口**（v3 重构 #19/#20） |

## B. 任务清单与收口记录

### B1 第二轮任务收口
- [x] **T1**（P1 取证与安全留档）— 已确认 DSH system prompt 透传机制，风险面与操作守则留档于 `docs/security-open-items.md`（永不删除）。
- [x] **T2**（P4 识图调研与重做）— 已验证全模型识图能力并在 #18 完成高防风控、64 MiB / 20 图 / SVG 直读上行链路。
- [ ] **T3**（阶段二：多账号池 + 签到）— 仍属阶段二排期；v3 重构已在 `src/infra/account/` 预埋 `AccountSessionProvider` 三方法接缝，阶段二零返工切换。
- [x] **T4**（P2 模型勾选泄漏）— 已在 `SettingsStore` 与 `ModelRegistry` 彻底修复并补齐单测。
- [x] **T5**（P3 思考档位虚多与「中」档错映）— 已由 `resolveReasoningLevel()` 单点收口并补齐回归测试。
- [x] **T6**（P6 过期文案）— 已同步修正中英文 locale 文本。

### B2 阶段一已完成基线
- 工单 #1 pi-ai 1.3.0 兼容（现已推进至 `DSH 0.2.2-rc.5` + `@earendil-works/pi-ai 1.7.0`）
- 工单 #2 隔离命名空间全量改名
- 工单 #3 MIT 署名与 NOTICE（`scripts/copy-notice.mjs` 打进 `lib/`）
- 工单 #4 验收准备 + HITL 清单（`docs/acceptance-checklist.md`）

### B3 v3 四层架构重构收口（`refactor/v3-four-layer`）
- [x] **四层单向架构与硬门禁锁死**：建立 `shared` ← `domain` ← `infra` ← `app` ← `index.ts`/`bin.ts`（`client` 仅依赖 `shared`），`scripts/check-arch.mjs` 默认切换为全量严格模式（0 环、单向分层、`shared`/`domain`/`client` 零 Node I/O、`src/` 根目录白名单、全库单文件 ≤ 450 原始行），并纳入 `npm run check`。
- [x] **防风控三通道 `AccountSession` 体系**：Fail-Closed 网页指纹、`epoch` + `AbortController` 版本守卫、每账号持久化 60 分钟 `RiskCircuit`、三套出站请求头（TOS 绝不带 cookie）、Lane A/B/C 并发隔离；彻底删除 `doubao-browser-relay.ts` 与 `--relay`，保留 `openOfficialChat()` 支撑 `dsh-doubao-connect-doctor --verify`。
- [x] **识图上行重做（#18）**：先抽图后裁剪、64 MiB 本机网关上限、7 项 `REQUEST_IMAGE_BUDGETS` 对齐（20 图 / 单图 10 MiB / 总预算 42 MiB / 16M 像素）、32 KiB SVG 文本直读、STS 复用 + TOS 3 路并发 + `(epoch, md5)` 去重缓存。
- [x] **前端拆瘦与无用代码大扫除（#19）**：拆分 `DoubaoQuotaCard` 为控制器与轻量视图，收口 `src/index.ts` 唯一组合根，清除全部历史遗留文件与死代码。
- [x] **开源门面与项目文档刷新（#20）**：修复 `README.md`、`README.en.md`、`screenshots.json` 失效截图路径，更新兼容表与三大核心能力说明，刷新 `package.json` 描述、`AGENTS.md` 与本收口文档。

## C. 与本机 workbuddy 5.35.1 的功能对比（收口后）

| 能力 | workbuddy | 当前状态（v3 收口后） | 后续规划 |
|---|---|---|---|
| 图片输入（识图） | 逐模型核验勾选 | **全模型支持**（64 MiB / 20 图 / 32 KiB SVG 直读 / STS 复用 + TOS 并发） | 已超越基线 |
| 多账号池 + 自动换号 | 有 | 单账号（已预埋 `AccountSessionProvider` 接缝） | 阶段二 |
| 每日签到 / 福利领取 | 有 | 无 | 阶段二 |
| 双区域并行 provider（国内/国际） | 有 | 无（豆包无国际区划分） | 不适用 |
| 逐模型思考强度阶梯 | 有 | **已对齐**（按菜单原序渲染 + `resolveReasoningLevel()` 单点映射） | 已完成 |
| 排队位次提示（6020/6021/6022） | 有 | 无 | 后续可选 |
| 测速/诊断分栏/侧边栏整页 | 有 | `doctor` / `probe` CLI（含 `--verify` / `--fingerprint` / `--resume`） | 后续可选 |
| 可调刷新频率 pollIntervalMs | 有（5 档） | 固定 30 秒 + 手动刷新 | 后续可选 |
| 生图工具 | `workbuddy_draw_image`（默认关） | Seedream 生图别名（默认可用） | 策略不同 |
| 只读额度面板 | 有 | 有（可用额度 + 套餐积分 + 活动赠送额度，冷却期安全降级缓存） | 对等 |
| 模型勾选 | 有（草稿式，保存生效） | **已修复**（草稿式保存，`undefined` 与 `[]` 语义严格区分） | 对等 |
