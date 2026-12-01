# AGENTS.md — dsh-doubao-connect

以 `Wahwayhale/dsh-doubao-connect` 0.8.3 为基线的隔离硬分叉。阶段一修复 pi-ai 1.3.0 兼容让单账号豆包可用；阶段二做多账号池化。

## 协作风格

面向新手：用简洁、生活化但客观专业的中文讲解；术语后面紧跟通俗解释。常规技术实现自行择优执行，仅在重大方向/凭证/不可逆操作上询问。

## 项目入口

- 需求与决策资产在 `dsh-doubao-connect-HANDOFF/`；每次会话开始先读 `dsh-doubao-connect-HANDOFF/risk-map/map.md`。
- 源码在 `src/`（由基线完整仓库还原，比交接包里的 8 文件快照更全）。
- 基线版权与 MIT 声明在 `LICENSE`，分叉须保留。
- **安全未决事项必须留档**：`docs/security-open-items.md` 记录了尚未查清的账号异常事件与仍成立的风险面（持久化登录 Chrome profile、无鉴权 CDP、扩展注入）。该文件不得删除，改动涉及登录/凭据/浏览器启动参数时先读它。

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues (GitHub MCP / `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles map to same-named GitHub labels (`needs-triage` 等). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
