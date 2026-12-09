# AGENTS.md — dsh-doubao-connect

以 `Wahwayhale/dsh-doubao-connect` 0.8.3 为基线的隔离硬分叉（阶段一兼容 `DSH 0.2.2-rc.5` / `@earendil-works/pi-ai 1.7.0`；阶段二多账号池化接缝 `AccountSessionProvider` 已就绪）。脚本与配置见 `package.json`、`tsconfig.json` 与 `.github/workflows/`。

## 项目入口与硬性护栏

- **领域术语**：[`GLOSSARY.md`](./GLOSSARY.md) — 会话前对齐术语；**架构决策**：[`docs/adr/`](./docs/adr/)（ADR-0001 至 ADR-0005）；**重构规格**：[`docs/dsh-doubao-connect-refactor-SPEC.md`](./docs/dsh-doubao-connect-refactor-SPEC.md)。
- **四层架构门禁**：`shared ← domain ← infra ← app ← index.ts/bin.ts`（`client → shared`，单文件 ≤ 450 行），由 `npm run check:arch` 机械锁死。
- **安全与合规红线**：
  - 保留 [`docs/security-open-items.md`](./docs/security-open-items.md) 不得删除，改动登录/凭据/浏览器启动参数前先读它；
  - 严禁泄露 cookie/token/本机路径；严禁绕过或重试风控错误码 `710022004`；保留 `LICENSE` 基线版权声明。
- **Agent 仓库约定**：Issue 追踪见 `docs/agents/issue-tracker.md`，Triage 标签见 `docs/agents/triage-labels.md`，领域文档布局见 `docs/agents/domain.md`。

## 工作流与不可机械化底线（同步自模板仓库）

- **入口与自主边界**：工程任务走 `eng-flow`（S/M/L 自动分档、实证门禁、阶段 `handoff`）；技术方案自主择优，仅在产品意图访谈、阶段 `handoff`/真机验收、不可逆安全闸门或 2 次熔断时停顿。
- **GitHub**：仅远程 Issue/PR/分支操作前检查 `@GitHub` MCP Server（不可用且无本地替代时再暂停）；纯本地或离线任务直接推进。
- **优先级**：**正确性 = 安全 > 简单性 > 可维护性 > 性能**，不为低优先级跳过验证。
- **需求冲突**：逐字引用冲突原文并停顿提问；新增假设显式列出。
- **实证完成**：交付前跑通 `npm run check`（覆盖 `typecheck`、`check:arch`、`build`、`test`、`check:locale`）并核对可观察行为；绝不为绿灯删除、注释或弱化断言。
- **范围纪律**：日常只改目标行为，范围外只报告；显式重构或确认废弃时彻底删除死代码，不留备份或转发垫片。
