# AGENTS.md — dsh-doubao-connect

以 `Wahwayhale/dsh-doubao-connect` 0.8.3 为基线的隔离硬分叉。阶段一兼容 `DSH 0.2.2-rc.5` / `@earendil-works/pi-ai 1.7.0` 并已完成 v3 严格单向四层架构重构、防风控三通道隔离与全模型识图重做；阶段二多账号池化接缝（`AccountSessionProvider`）已就绪。

## 协作风格

面向新手：用简洁、生活化但客观专业的中文讲解；术语后面紧跟通俗解释。常规技术实现自行择优执行，仅在重大方向/凭证/不可逆操作上询问。

## 项目入口

- **领域术语与命名约定**：[`GLOSSARY.md`](./GLOSSARY.md) — 会话开始前先对齐术语（`AccountSession`、`WebFingerprint`、`RiskCircuit`、`LoginProfile`、`TaskMode`、`ModelRegistry`、`EnabledModels`、`InlineImage`、`SvgInlineText`）。
- **架构决策记录**：[`docs/adr/`](./docs/adr/)（ADR-0001 至 ADR-0005）— 记录防风控 Fail-Closed 与三通道隔离、直连为主与 `LoginProfile` 留存、四层架构与废弃浏览器中继、深模块边界与共享契约、识图预算与编码人体工学等不可逆决策。
- **权威重构规格**：[`docs/dsh-doubao-connect-refactor-SPEC.md`](./docs/dsh-doubao-connect-refactor-SPEC.md) — v3 四层架构、防风控与识图链路的确定性设计规范与验收口径。
- **源码与架构门禁**：`src/` 采用严格单向四层架构（`shared` ← `domain` ← `infra` ← `app` ← `index.ts`/`bin.ts`，`client` 仅依赖 `shared`），由 `npm run check:arch`（默认全量严格模式：0 环、单向分层、`shared`/`domain`/`client` 零 Node I/O、`src/` 根目录白名单、每文件 ≤ 450 原始行）持续锁死。
- 基线版权与 MIT 声明在 `LICENSE`，分叉须保留。
- **安全未决事项必须留档**：`docs/security-open-items.md` 记录了尚未查清的账号异常事件与仍成立的风险面（持久化登录 Chrome profile、无鉴权 CDP、扩展注入）。该文件不得删除，改动涉及登录/凭据/浏览器启动参数时先读它。

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues (GitHub MCP / `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles map to same-named GitHub labels (`needs-triage` 等). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

---

## 一、代码规范（同步自模板仓库，强制遵守）

### 1. 架构与优先级裁决

- 代码架构以**高内聚、低耦合**为底层原则设计。
- 优先级排序：**正确性 = 安全 > 简单性 > 可维护性 > 性能**。
- 出现冲突时严格按此优先级裁决，绝不为满足低优先级而静默跳过验证。

### 2. 门禁与提示词分工

- 可机械拦截的问题一律固化为门禁（lint、类型检查、SAST、secret scanning、架构测试、CI）；提示词只保留无法机械化的判断。
- 本仓库已具备三段式检查基线（`.husky/pre-commit`、`.github/workflows/pr-fast.yml`、`.github/workflows/main-full.yml`，以及 `npm run check` 覆盖 `typecheck`、`check:arch`、`build`、`test`、`check:locale`）；后续新增 ESLint、SAST、secret scanning 等规则，也应优先固化进钩子与 CI。

### 3. 真实性校验

- 所有 `import`、函数、SDK 方法、CLI 参数、配置键必须在当前仓库真实存在；写入前先查源码或构建验证，绝不凭记忆编造。
- 新增依赖须确认来源与用途，并同步维护 `package.json` 与 `package-lock.json` 中的依赖声明。

### 4. 范围控制与死代码清理边界

- **日常开发/修复任务**：只修改被要求的文件与行为，不重构、格式化或清理无关代码；范围外发现的问题（含疑似死代码）只报告、不擅自修改。
- 未理解原因的代码不删除或替换；不因 `TODO` 重写所在文件。
- **显式重构/清理或确认废弃**：当明确执行重构/仓库清理任务，或当前受控变更直接导致旧代码/文档确认废弃且已理解其原用途时，应彻底删除死代码、废弃分支/文档与无用文件，不留备份文件或转发垫片。

### 5. 需求与冲突处理

- 实现必须对应工单（Issue/Ticket）或规格（Spec）的明确验收标准，不以猜测替代明确要求。
- 需求冲突或不明确时，**逐字引用冲突原文并停下提问**；任何新增假设须显式列出。

### 6. 验证与测试铁律

- 以可运行的验收命令定义“完成”并在交付前跑通（如 `npm run check`、`npm run typecheck`、`npm run check:arch`、`npm run test`、`npm run check:locale`）；交付须附实际运行过的验证结果并核对用户可见行为，“看起来正确”不算完成。
- 不强制红→绿（TDD）顺序，但必须有验证行为的测试；绝不为让流水线通过而删除、注释或弱化测试与断言（若测试本身可疑，按需求冲突上报）。
- 测试应验证外部行为而非镜像实现结构，并覆盖空输入、`null`/`undefined`、边界条件与异常路径。

### 7. 安全与错误处理

- 每个新端点与数据访问须包含授权检查。
- 错误路径必须显式处理：不允许空 `catch`、不允许静默吞异常、不允许忽略返回值。
- 密钥、token、个人数据与注入防控交给 SAST / secret scanning 门禁，提示词仅作兜底。

### 8. 克制与演进规范

- **YAGNI**：只实现当前需求，不添加面向未来需求的抽象、配置项或功能，不写炫技或压缩表达式。
- 重构前先用 characterization test 锁定现有行为；稳定输出场景使用 golden fixture 快照。
- 改动 API 行为前，评估所有可观察行为的既有依赖。
- 变更控制在可评审大小，一个 PR / 提交只做一件事。
- 架构决策与取舍以 ADR（`docs/adr/`）记录，文档与代码同步更新。

---

## 二、工作流规范（同步自模板仓库，强制遵守）

执行项目级研发任务时，默认按以下标准顺序推进，无需询问是否开启下一步；接缝、工单拆分粒度、架构深化候选、决策地图绘制等技术性选择请择优自主决策、不许从简，然后按流程继续推进即可，无需反问用户是否合适。

### 会话前置与交接红线

- **【最高优先】会话初检查 GitHub 连接**：在每次会话开始时，立刻调用 `@GitHub MCP Server` 检查工具是否可用、目标仓库是否可达、权限是否完备。正常则继续推进指令；若异常，**立即暂停**并提醒用户重新配置 GitHub 连接。
- **【高优先】谨慎编写 `handoff` 交接提示词**：交接提示词须用词严谨，明确要求新会话严格按照本工作流执行、只在自身负责的边界内推进，并提醒其在正确的节点再次 `handoff` 切换新会话。

### 标准六步流程

1. **设计阶段**
   `grill-with-docs` →（视情况可选）`wayfinder` → `to-spec` → `to-tickets`
2. **开发阶段（切换全新会话）**
   `handoff` 切换会话 → `implement-spec`
   - *大工程分批提醒*：若工程本身量大、Spec 长、Tickets 多，单个开发会话不足以让模型以完全能力完成任务，**必须主动提醒用户分批次新开开发会话**，中间通过 `handoff` 及实时更新 GitHub 仓库交接开发进度。注意，“工作量大”须结合具体项目情景仔细评估，切勿一看到 Spec 或 Tickets 分了阶段/步骤就盲目分批，以免拖慢工程效率并浪费开发会话本身的能力与缓存。
3. **首次验收（切换全新会话）**
   `handoff` 切换会话 → 全仓范围 `improve-codebase-architecture` + **至少三轮对抗性子代理审查**（主代理与子代理立场对立，互相抨击对抗观点，不可附和、不可迁就、不可顺从，以客观独立立场找出真正问题）→ 将 Bug、偏离计划、架构深化候选等问题合并成清单。
4. **返工阶段（切换全新会话）**
   `handoff` 切换会话 → `grill-with-docs` → `to-spec` → `to-tickets` → `implement-spec`
5. **再验收（切换全新会话）**
   `handoff` 切换会话 → 全仓范围 `improve-codebase-architecture` + 三轮对抗性子代理审查（对抗要求同上）。
6. **收尾决策**
   若仍需返工，重复第 4–5 步；若无需返工，执行 `pr`。
