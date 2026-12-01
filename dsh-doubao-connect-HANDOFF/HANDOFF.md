# HANDOFF — dsh-doubao-connect 项目转接本机

> 生成时间：2026-12-01 10:35 GMT+8
> 用途：把沙箱中完成的需求收敛、尽调与风险预判，交接给本机上的新会话继续实施阶段一。
> 本文件按 `handoff` 技能规范生成：只做摘要与路径引用，不重复已有产物正文（spec / 地图 / 工单），已脱敏（本项目全部素材来自 MIT 开源仓库与公开 issue，无凭据、无个人信息）。

---

## 1. 一句话现状

项目已完成**需求收敛 → to-spec 格式重构 → wayfinder 风险预判（7/9 工单 resolved）**；下一步是在用户本机（Windows + DSH `0.2.2-rc.5`）执行工单 08 环境验证，再拍板工单 09 go/no-go，随后进入阶段一实施。**沙箱内不写代码、也不做阶段一实施。**

## 2. 目标与既定路线（摘要）

- **目标**：以 `Wahwayhale/dsh-connect-doubao` 0.8.3 为基线做完全隔离硬分叉，产出 `dsh-doubao-connect`；阶段一修复 pi-ai 1.3.0 兼容让单账号豆包可用，阶段二再做多账号池化。
- **环境**：Windows x64 + DSH `0.2.2-rc.5`（宿主 pi-ai `1.3.0`）+ Node（0.2.3 alpha 要求 24.22.3+/26.13.1+，本机需确认）。
- **最关键发现**：基线插件失效（issue #37）的根因不是 peer 声明过窄，而是 **pi-ai API 代际错配**——1.3.0 的 `normalizeContext` 把 `systemPrompt`/`tools` 折进 `messages[0]`，旧版 API 逐字符读 `block.name.length` 报错。修法是照搬 `dsh-connect-workbuddy` 的兼容配方。
- **用户已拍板的 03 决策**：只针对 1.3.0 / peer 对齐 workbuddy（声明宽，消除安装 warning）/ 照搬 `import.meta.resolve` 代际判定。一致性=**声明宽、实际窄、代码保留双分支但只承诺 modern**。

## 3. 权威产物（按路径引用，勿在新会话里重述正文）

| 产物 | 路径 | 作用 |
|---|---|---|
| 最终 Spec（v0.2，to-spec 模板） | `spec/dsh-doubao-connect-SPEC.md` | 问题陈述、方案、46 条 User Stories、实施/测试决策、Out of Scope |
| Spec 原始稿（v1，仅供追溯） | `spec/dsh-doubao-connect-SPEC.v1.md` | 格式重构前版本，一般不用 |
| 风险地图 | `risk-map/map.md` | 入口：读它即知全局，**每次会话开始先读** |
| 9 张决策工单 | `risk-map/issues/*.md` | 7 张 resolved（含 Answer），08/09 待办 |
| 基线源码快照（8 文件） | `baseline-source/` | 从 `raw.githubusercontent.com` 拉取的 0.8.3 关键文件，供 grep/核对；**不完整仓库** |
| 根因复现脚本与 pi-ai 包 | `research-proof/` | #37 的本地复现证据，含硬编码 `/tmp` 路径，仅作参考 |

**不要重复读 spec 与全部工单正文**——先读 `risk-map/map.md`，需要细节再按名打开对应工单。

## 4. 已完成 / 未完成

**已完成**
- 8 个基础决策分支收敛（定位、路径、环境、起点、功能池分阶段、隔离策略、交付形态）
- Spec 按 `to-spec` 模板审核重构：7 章节齐全、46 条 User Stories、实现决策零路径零代码
- wayfinder 制图 + 6 张 research 子代理全部 resolved：#37 根因、workbuddy 配方、隔离标识清单、shim 六项安全不变量、上游协议风险、合规署名
- 03（peer 与兼容策略）grilling 已由用户拍板并写入工单

**未完成（按序）**
1. **工单 08（task）**：在用户 Windows 环境确认验证前置——DSH `0.2.2-rc.5` 已装、宿主 pi-ai 确为 `1.3.0`（asar 内可查）、可用豆包账号+扫码、原版插件是否已装（共存对比）、本地链路安装方式与 Node 版本。
2. **工单 09（grilling）**：汇总前置结论做阶段一 go/no-go，由用户拍板。
3. **阶段一实施**：不在本交接范围；需在新会话按 spec + 03 决策执行。

## 5. 文件携带清单（回答"是否全部转载"）

**必带**（决策资产，丢失需重做）：`HANDOFF.md`（本文件）、`spec/dsh-doubao-connect-SPEC.md`、`risk-map/` 整个目录（map + 9 工单）。

**建议带**（省去重拉）：`baseline-source/` 8 个文件——GitHub raw 在本机可能可直连，带着更稳妥。

**可选带**：`research-proof/` 里的 pi-ai 版本 tgz（约 9 MB，根因证据，本机可 `npm pack` 重下）。

**不必带**：`SPEC.v1.md`（历史稿）、`/tmp/piai-*/node_modules`（可重装）、复现脚本里硬编码的 `/tmp/...` 绝对路径（本机会失效，只保留为思路参考）。

## 6. 本机环境注意

- `github.com` 的 **git clone 在本沙箱被 502 挡**，但 `raw.githubusercontent.com` 与 npm registry 可达——本机网络可能不同， clone 可行则优先 clone 完整仓库，比快照更全。
- 交接包里的源码快照文件名带 `src_` 前缀（如 `src_doubao-adapter.ts`），是抓取时为避免重名加的；本机 restore 到真实仓库时按 `src/<原名>` 还原。
- 合规：三参照项目均 MIT，fork 须保留版权行 / NOTICE / 致谢段；用途限学习借鉴、兼容性互操作、自用，不商用、无官方背书。

## 7. Suggested Skills

新会话按以下顺序调用 Skill 工具：

1. `wayfinder` — 继续风险地图，读 `map.md` 后先解工单 08（task），再解 09（grilling）。每会话最多解决一张工单。
2. `grilling`（matt-pocock-skills 内置）— 解 09 go/no-go 决策工单。
3. `matt-pocock-skills` — 若需更新 spec（实施决策落地后）用 `to-spec`；术语/ADR 用 `domain-modeling`。
4. `reverse-engineer-anything` — 仅当阶段一需深挖 pi-ai 1.3.0 运行时细节或协议字段时。
5. 处理本地 Office 文档（若后续要出报告）按 `workbuddy-office-routing` 路由。

---

*交接包目录：`/workspace/dsh-doubao-connect-HANDOFF/`；压缩包：`/workspace/dsh-doubao-connect-HANDOFF.zip`。本文件在包中为 `HANDOFF.md` 副本。*
