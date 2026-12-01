Label: wayfinder:map
Effort: dsh-doubao-connect-risk
Charted: 2026-12-01

## Destination

一张风险地图：把会让 `dsh-doubao-connect` 阶段一在目标环境（DSH `0.2.2-rc.5` + Windows x64，pi-ai 1.3.0）跑不通的风险，全部钉死为"已决策或已成工单"，使实施路径无雾。研究型工单由子代理并行查清；决策型工单留给后续会话逐个解决。

## Notes

- 域：DSH 插件生态、pi-ai provider 适配、豆包逆向协议、Windows DPAPI。
- 每次会话开始先读本文件（低分辨率视图），不要读所有工单正文。
- 按名字引用工单，不用裸编号。
- 前置技能：`grilling`（决策型工单）、`domain-modeling`（术语/ADR）、`research`（研究型工单）、`prototype`（需要具体化产物时）。
- 术语表（domain-modeling 已收敛）："功能池"= 阶段二的多账号池化与签到；本地图只覆盖阶段一，池化属雾区。
- 事实探查结论（charting 会话已查，勿重复）：
  - `github.com` 的 git clone 被 502 挡；`raw.githubusercontent.com` 与 npm registry 可达。基线源码 8 个关键文件已取到本地 artifact 目录。
  - 基线 adapter 自身 `.length` 读取均有 undefined guard；`reading 'length'` 更可能发生在 pi-ai 1.3.0 消费 provider 的路径（源码承认 pi-ai 双版本类型、`as unknown` 强转是脆弱接缝）。
  - pi-ai 版本在 npm 上从 `0.87.1` 到 `1.7.0` 齐全，`1.3.0` 与 `1.7.0` 均可下载比对。
- 已定路线：fork 基线不改（即使需改适配器）；阶段二池化留雾区。

## Decisions so far

> 以下为 research 工单的**观察与推断**，不是已定决策；真正钉死风险要靠 03、09 两张 grilling 由用户拍板。

- [pi-ai length 根因](issues/01-piai-length-root-cause.md) — **判定：运行时 API 代际错配，非仅 peer 过窄**。0.82/0.85 的 `estimateMessageTokens` 对提示字符串逐字符读 `block.name.length` 精确报错；1.3.0 的 `normalizeContext` 把 `systemPrompt`/`tools` 折进 `messages[0]`。本地已复现：1.3.0 Models + 0.82.1 API → 同一错误、栈落 legacy `estimate.js:42`、请求前、usage 0；纯 1.3.0 不复现。`createProvider`/`ProviderStreams`/`Model`/`auth.resolve` 无破坏变更。修法：generation 门控桥接/统一导入；**仅放宽 peer 无效**。未知：用户机 ESM 解析路径（需 `import.meta.resolve` 或 `error.stack` 确认）。
- [workbuddy 兼容配方](issues/02-workbuddy-compat-recipe.md) — 参照插件靠四招在 1.3.0 下通过：①依赖同线（devDep/peer 范围相等、overrides 锁死 DSH 0.2.2-rc.5 + pi-ai 1.3.0、optional peer + neverBundle），provider 直接赋值、`as unknown` 强转消失；②`withLegacyContext` 桥接（modern 把 raw systemPrompt/tools 折进首条消息并删顶层字段，legacy 反向拆，两分支幂等）；③`import.meta.resolve` + manifest 代际判定（解析失败默认 modern）；④TS2345 用单点 `as unknown` 助手、禁 import 0.85 不存在的 `normalizeContext`。**这就是可移植到 fork 的核心修复方案**。
- [隔离标识审计](issues/04-isolation-namespace-audit.md) — 必须改：包名、Cordis 入口 id（连带配置命名空间+路由匹配）、patch id、provider id、三个 CLI bin 名及 doctor 命令文案、凭据/指纹/profile/设置路径、只读路由前缀、11 个 `DSH_DOUBAO_*` 环境变量、风控冷却状态文件。改了更好：分组显示名、弃用常量、调试日志、图片/tmp 目录、文案、仓库 URL。**绝不可改**：`need_deep_think`/`model_item_key`/`reasoning_effort`/`mode_id` 等协议字段、豆包客户端数据路径、`/v1/chat/completions`。缺口：artifact 缺 7 个定义模块，provider id 等原值需回源核对。
- [shim 安全不变量](issues/05-loopback-shim-security.md) — 六项属实，fork 必须全保留：①凭据只进 `cookie:` 头、唯一落盘为 DPAPI 密封(0o600)、无 argv/env 写路径；②指纹同窗口抓 UA/Referer/sec-ch-ua/query 并剔除易失参数；③status.ts 路由 Host loopback 挡 rebinding + cross-site 拒绝 + 写请求须带 `x-dsh-doubao-write` + 无 Origin GET 放行；④shim 仅绑 127.0.0.1 + Host/Origin 校验 + 4MiB 上限 + POST/JSON；⑤DPAPI CurrentUser + stdin 明文 + 15 项 env 白名单 + System32 绝对路径；⑥bearer randomBytes(32)+timingSafeEqual。注意安全校验分 status.ts 与 shim 两层，勿混淆。残留风险：`powershellPath()` 裸名 fallback 理论重开 PATH 劫持面。
- [上游协议稳定性](issues/06-upstream-protocol-stability.md) — **阶段一照搬基线缓解即可，无需额外加固**。三级发现回落、严格条件+emittedText 防重放的 relay rescue、节流+熔断、`content_blocked` 隔离均已就位。三项必须同步迁移：环境变量/CLI/冷却路径换前缀（否则与基线共享冷却互阻）、验收降为"请求形态+200+非空回复"（服务端不校验 `model_item_key`）、文档注明 relay 仅覆盖普通对话。未知：relay 内部状态机、上游变更时点。
- [合规边界](issues/07-compliance-boundary.md) — 三参照项目均 MIT。fork 必须保留：LICENSE 头部三份版权行 + MIT 全文 + 池化 vendoring 段；随附 lib 文件时附 `lib/NOTICE.md` 全文；README 保留基线致谢段与第三方依赖表。用途边界（事实）：MIT 允许使用/修改/分发需保留版权声明；基线自述仅个人学习研究、不商用、无官方背书。未知：豆包服务条款原文、fork 是否商用分发。

**已决策（grilling，用户拍板）**：

- [peer 声明与兼容策略](issues/03-peer-declaration-scope.md) — ①只针对 pi-ai 1.3.0，依赖同线（overrides 锁死 DSH 0.2.2-rc.5 + pi-ai 1.3.0），不保证旧内核 0.87；②peer 对齐 workbuddy `>=0.85.0 <0.88.0 || >=1.0.0-0 <2.0.0`（只为消除安装 warning）；③照搬 `import.meta.resolve` 代际判定 + 双分支幂等桥接。一致性：**声明宽、实际窄、代码保留双分支但只承诺 modern**。实施动作：provider 单类型直接赋值移除 `as unknown`、用 `withLegacyContext` 折字段、TS2345 单点助手。不改 fork 路线。
- [08 环境验证](issues/08-verification-environment.md) — 本机实测：DSH 0.2.2-rc.5、宿主 pi-ai 1.3.0、Node 24/pnpm 12 工具链齐备，本地源码链路可用；原版未装（workbuddy 5.34.3 已装可作对照）；唯一 HITL 项是豆包账号+扫码（不阻塞决策）。注意：分叉本地 pi-ai 解析到 0.87.1，实施须 overrides 锁到 1.3.0。
- [09 阶段一 go/no-go](issues/09-stage1-go-no-go.md) — **GO**（用户拍板）。有界适配器改动（锁 pi-ai 1.3.0 + 双分支桥接 + 代际判定 + 类型助手）；严守不改 fork 路线、阶段一只到单账号可用；残留风险在个人自用前提下全部接受为已知限制；不装原版做对比，豆包账号已具备。

Charting 状态（2026-12-01 收口）：9 张工单全部 resolved（6 research + 03 grilling + 08 task + 09 grilling）。[09-stage1-go-no-go](issues/09-stage1-go-no-go.md) 已由用户拍板 GO，五项残留风险接受为已知限制（用户补充：不商用、不传播、仅个人使用），地图完成、路径无雾。下一步进入实施：先用 to-tickets 把主线任务拆成工单。

## Not yet specified

- 阶段二池化的具体形态：账号池数据结构、容错换号策略、签到自动化如何与 provider/adapter 解耦——阶段一路径未清，无法精确表述，不预切工单。
- pi-ai 未来 2.x 的兼容策略——尚未发生，超出本地图视野。
- fork 发布到包市场/仓库的运维决策——阶段一为本地验证，暂不需要。

## Out of scope

- macOS / Linux 支持：凭据密封依赖 Windows DPAPI，已排除。
- 官方 API 化：豆包无公开第三方 API，只能逆向客户端行为。
- 从零重写豆包协议栈：逆向成本高、风险大，已定 fork 路线。
- 在本地图内做实现/交付：wayfinder 只产出决策，不产出代码。
