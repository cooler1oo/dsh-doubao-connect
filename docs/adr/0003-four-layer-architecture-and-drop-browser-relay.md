---
status: accepted
date: 2026-12-03
revision: v3 (Red-Team Approved)
---

# ADR-0003: 严格单向四层架构门禁、收紧入口导出并移除浏览器中继（保留 `--verify`）

我们决定：
1. **单向四层结构与门禁**：重构为 `src/shared/` ← `src/domain/` ← `src/infra/` ← `src/app/` + `src/index.ts`（`src/client/` 仅依赖 `src/shared/`）；`scripts/check-arch.mjs` 纳入 `npm run check`，强制 0 循环依赖、单向层级、`shared`/`domain` 零 Node I/O（将 `image-models.json` 读取迁入 `src/infra/discovery/`）、`src/` 根目录白名单（`index.ts`、`bin.ts`）、单文件 ≤ 450 原始行（长篇抓包考证移入 `docs/`）。
2. **浏览器类型安全门禁**：`tsconfig.client.json` 将 `src/shared` 加入 `include` 并从 `types` 移除 `"node"`（仅保留 `["react"]`），由 `tsc` 在编译期拦截 Node 全局符号渗入前端包。
3. **收紧 `src/index.ts` 且不发布内部测试包**：移除全部 9 处 `export *`；不新增 `lib/internal-testing.js`（避免污染 `npm pack`）；6 个仓库内验证脚本直接通过 Node 22.19+/24 原生 TypeScript 执行 `src/*.ts`，并在 `tsconfig.json` 启用 `"erasableSyntaxOnly": true`（改写构造参数属性为标准字段声明）。
4. **彻底删除浏览器中继，但保留 `--verify` 人工过滑块入口**：删除 `src/doubao-browser-relay.ts`、`--relay` 及自动中继降级分支（不留回滚备份），但先将极简 `openOfficialChat()`（仅用 `--disable-extensions` 拉起 `LoginProfile` 打开官方页，零 CDP 中继循环）抽入 `src/infra/account/` 以保住 `dsh-doubao-connect-doctor --verify`。
