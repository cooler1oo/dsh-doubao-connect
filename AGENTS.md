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
