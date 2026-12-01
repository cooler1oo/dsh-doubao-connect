# dsh-doubao-connect 项目 Spec

> 版本 v0.1 ｜ 2026-12-01 ｜ 状态：设计已收敛，待实施
>
> 证据强度标注：`[已核实]` = 多源交叉验证；`[文档声明]` = 来自项目 README/网页，未拿到源码；`[待确认]` = 尚无证据。

---

## 1. 背景与决策依据

### 1.1 原始诉求

复用 `dsh-WorkBuddy-connect` 的插件逻辑，把豆包（Doubao）接入 DeepSeek Harness（DSH），并借鉴"功能池"能力，开发 `dsh-doubao-connect` 插件。

### 1.2 尽调发现

`[已核实]` 市面上的同类开源插件已相当成熟，且高度重合：

| 插件 | 作用 | 维护状态 | 版本 |
|---|---|---|---|
| `dsh-connect-doubao`（Wahwayhale） | 豆包桌面登录态 → DSH provider | 极活跃，11 月 6 次发布 | 0.8.3（11-26） |
| `dsh-connect-doubao-pool`（gwtwly-coder） | 豆包多账号池 | 活跃，11-30 仍在提交 | 0.2.0 |
| `dsh-connect-workbuddy`（dingminhua） | WorkBuddy → DSH provider | 极活跃，几乎日更 | 5.35.0（11-27） |
| `dsh-workbuddy-xdpool`（XDTrees） | 账号池/模型池/路由/网关/签到 | 活跃 | 3.0.7 |

`[已核实]` **决定性事实**：DSH 内核 `0.2.2-rc.5`（当前默认，11-18 发布）自带 **pi-ai 1.3.0**，而 `dsh-connect-doubao` 0.8.3 的 peer 声明为 `@earendil-works/pi-ai: >=0.85.0 <0.88.0`，落在范围外。**issue #37**（11-28 提出）：在该内核下选中任意豆包模型，请求发出前即失败：`PI_AI_ERROR: Cannot read properties of undefined (reading 'length')`，token 消耗为 0。`[已核实]` 该 issue **至今无维护者回复、无修复版本、无关联 PR**。

`[已核实]` 对照：`dsh-connect-workbuddy` 的 peer 为 `>=0.85.0 <0.88.0 || >=1.0.0-0 <2.0.0`，**显式接受 1.x**，在同一内核、同一 profile 下工作正常。其 README 亦声明豆包插件"在设计思路与插件结构上借鉴了它，代码独立实现"。

### 1.3 决策收敛记录

| # | 决策点 | 结论 | 理由 |
|---|---|---|---|
| 1 | 源插件获取 | 公开开源项目 | 已确认 MIT 开源 |
| 2 | 项目定位 | Fork 修兼容，非全新写 | 豆包协议逆向成本高 |
| 3 | 目标环境 | DSH 0.2.2-rc.5 + Windows x64 | 用户确认 |
| 4 | 实现起点 | 以 `dsh-connect-doubao` 0.8.3 为基线 | 其已借鉴 workbuddy 结构 |
| 5 | 功能池诉求 | 分两阶段，阶段一不做池化 | 避免兼容 bug 与池化复杂度叠加 |
| 6 | 隔离策略 | 完全隔离硬分叉 | 可与原版共存对比 |
| 7 | 交付形态 | 本 Spec 文档 | 沙箱无法访问 GitHub / 无法在 Windows 实测 |

---

## 2. 项目定义

**一句话**：把 `dsh-connect-doubao` 硬分叉为 `dsh-doubao-connect`，在完全隔离的标识与数据下，先让它能在 DSH 0.2.2-rc.5（pi-ai 1.3.0）+ Windows x64 上正常对话，再逐步叠加多账号池化。

### 2.1 目标（阶段一）

1. 在目标环境下，豆包模型可正常发起并完成一轮对话（含流式）。
2. 与原版 `dsh-connect-doubao` **可共存**，互不覆盖凭据、配置、路由。
3. 保留基线插件的核心能力：扫码登录、模型发现、思考档位、生图、工具调用映射、额度面板、doctor/probe。

### 2.2 非目标（阶段一）

- 多账号池、容错换号、签到（→ 阶段二）。
- macOS / Linux 支持（DPAPI 是 Windows 专有，基线不支持）。
- 官方 API 化（豆包无公开第三方 API，只能逆向客户端行为）。
- 发布到 npm / 插件市场（阶段一以本地 `link:` 安装验证为主）。

---

## 3. 运行环境与约束

| 项 | 值 |
|---|---|
| DSH 内核 | `0.2.2-rc.5`（桌面版） |
| pi-ai | `1.3.0`（宿主注入，asar 内） |
| Node.js | `^22.19.0 \|\| >=24.0.0`（基线 engines；issue 报告者用 v24.21.0） |
| 操作系统 | Windows x64 |
| 豆包客户端 | 不需要安装；登录态来自浏览器扫码 |
| 凭据保护 | Windows DPAPI（当前用户作用域） |
| 安装方式 | `dsh plugin --profile desktop add "<本地源码绝对路径>"`（`link:` 依赖，改完 `npm run build` 即可，无需重装） |

**沙箱约束**：本次设计环境中 GitHub 直连返回 502，无法拉取源码；也无法在用户 Windows 机器上实测。因此本 Spec 中的源码级描述均标注为 `[文档声明]`，实施时需以实际拿到的源码为准。

---

## 4. 技术基线（继承 `dsh-connect-doubao` 0.8.3）

### 4.1 架构 `[文档声明]`

```
DSH (pi-ai provider)
  └─ doubao-adapter ──► 本机 loopback shim (127.0.0.1，每进程密钥)
                         └─ doubao-upstream ──► 豆包 /chat/completion
                                                （带密封会话里的 cookie）
```

- **凭据**：浏览器扫码 → CDP `Storage.getCookies` → Windows DPAPI 密封到磁盘；值只进请求头，不写日志/argv/环境变量。
- **provider**：把 pi-ai 的 OpenAI 形状请求翻译成豆包方言（`model_item_key` + `reasoning_effort` + `mode_id`）。
- **流式**：上游三行帧解析成 pi-ai 事件流（`reasoning_content` / `text` / `tool_calls`）。
- **只读路由**：`/quota`、`/catalog` 按显式允许清单构造响应，拒绝非 loopback 来源。

### 4.2 关键文件职责 `[文档声明]`

| 文件 | 职责 |
|---|---|
| `src/doubao-auth.ts` / `doubao-auth-browser.ts` | 浏览器扫码登录、cookie 抓取、DPAPI 密封 |
| `src/doubao-upstream.ts` | 豆包方言请求、SSE 帧解析、思考块收集、错误分类 |
| `src/doubao-shim.ts` | loopback shim、OpenAI 兼容响应、工具调用模拟 |
| `src/doubao-adapter.ts` | pi-ai provider 注册（**兼容修复重点**） |
| `src/doubao-discovery.ts` | 从客户端缓存/在线菜单发现模型 |
| `src/doubao-quota.ts` / `doubao-tokens.ts` / `doubao-stats.ts` | 额度、Token 用量、会话统计 |
| `cordis.patch.yml` | bundle / 路由注册 |
| `tests/` | 客户端产物格式、shim 生命周期、额度、存储等回归 |

### 4.3 构建约定 `[文档声明]`

- `npm run check` = typecheck（节点侧 + 浏览器侧两套 tsconfig）+ build（tsdown，node ESM + browser CJS）+ test（vitest）+ locale 检查。
- **浏览器侧产物必须是 CommonJS**：桌面外壳用 `<script>` 加载，ESM 会抛 `Cannot use import statement outside a module`。
- 官方 `@deepseek-ai/*` 依赖全部声明为 `peerDependencies`（由宿主提供，不打包）。

---

## 5. 隔离改造清单（完全隔离硬分叉）

 Fork 后必须逐项替换，否则与原版冲突：

| 项 | 原版值 | 目标值（建议） |
|---|---|---|
| npm 包名 | `dsh-connect-doubao` | `dsh-doubao-connect` |
| provider id | `doubao` | `doubao-connect` |
| 模型分组显示名 | 豆包（Doubao） | 豆包（Doubao·Connect） |
| 凭据文件 | `~/.dsh/doubao-credentials-browser.dpapi` | `~/.dsh/doubao-connect-credentials-browser.dpapi` |
| 网页指纹 | `~/.dsh/doubao-browser-fingerprint.json` | `~/.dsh/doubao-connect-browser-fingerprint.json` |
| 浏览器 profile | `~/.dsh/doubao-browser-profile` | `~/.dsh/doubao-connect-browser-profile` |
| 设置文件 | `~/.dsh/dsh-connect-doubao.settings.json` | `~/.dsh/dsh-doubao-connect.settings.json` |
| 路由前缀 | `/plugins/dsh-connect-doubao/...` | `/plugins/dsh-doubao-connect/...` |
| CLI 二进制 | `dsh-connect-doubao[-doctor\|-probe]` | `dsh-doubao-connect[-doctor\|-probe]` |
| 环境变量 | `DSH_DOUBAO_*` | `DSH_DOUBAO_CONNECT_*` |
| 配置命名空间 | `dsh-connect-doubao` | `dsh-doubao-connect` |
| 日志/调试文件 | `~/.dsh/doubao-*.log` | `~/.dsh/doubao-connect-*.log` |

> 实施要点：全局搜索替换 `doubao` 前缀时要**区分协议字段与插件标识**——豆包上游协议的 `need_deep_think`、`model_item_key`、`reasoning_effort` 等字段绝不能改，只改插件自身命名空间。

---

## 6. 阶段一：pi-ai 1.3.0 兼容修复

### 6.1 问题定义

`[已核实]` 症状：请求发出前抛 `PI_AI_ERROR: Cannot read properties of undefined (reading 'length')`，usage 全 0；事件顺序为 `request/context` → `session/title-llm-request` → 立即失败，说明失败点在 provider/adapter 层，而非上游响应。

`[待确认]` 根因：issue #37 报告者判断"若失败源于 1.3.0 运行时行为差异，光改 peer 声明治不好"。维护者未回应。

### 6.2 排查路径（按顺序执行）

1. **先拿到源码并本地复现**：`git clone` 基线的 tag `v0.8.3`，`npm install && npm run check` 确认基线自测全绿。
2. **加诊断开关**：在 `createDoubaoAdapter` 与流式解析层捕获并记录 `error.stack`（例如 `DSH_DOUBAO_CONNECT_DEBUG=1` 时写入 `~/.dsh/doubao-connect-debug.log`）。当前 `PI_AI_ERROR` 丢失 stack，无法定位是哪一段读 `length`。
3. **定位读取点**：在源码中搜索 `.length` 读取，重点检查 usage / delta / tool_call / reasoning 相关字段。对照 DSH 0.2.2-rc.5 的 pi-ai 1.3.0 类型定义，找出变为 `undefined` 的字段。
4. **对照已适配实现**：`dsh-connect-workbuddy` 在同一内核下正常工作，且其 peer 显式接受 1.x。阅读其 `package.json` 与 adapter 实现，提取版本兼容写法（这是"复用 workbuddy-connect 逻辑"的精准落点）。
5. **形成假设并验证**：逐个假设用最小探针验证，避免一次改多处。

### 6.3 假设树（按可能性排序）

| 假设 | 依据 | 验证方法 |
|---|---|---|
| H1：pi-ai 1.x 的 `StreamChunk`/usage 字段形状变化 | 报错是 `reading 'length'` 且 usage 全 0 | 对照 1.3.0 类型定义 + 加 stack 日志 |
| H2：provider 注册接口签名变化 | 失败在请求发出前 | 对照 workbuddy 的 adapter 注册方式 |
| H3：仅 peer 声明过窄，运行时其实兼容 | 报告者未证实此点 | 先放宽 peer，实测能否通过 |
| H4：宿主 hoisted 的 pi-ai 0.82.1 残留干扰解析 | issue 提到残留（但判断非根因） | 清理 profile 内残留后复测 |

### 6.4 修复策略

- **版本分支适配**：若确认是字段差异，在 adapter/shim 层按 pi-ai 主版本（`0.87` vs `1.3`）分支处理，保留对旧内核的兼容。
- **放宽 peer**：`>=0.85.0 <0.88.0 || >=1.0.0-0 <2.0.0`（对齐 workbuddy 写法）。
- **同步文档**：README 兼容表更新内核代号（0.2.2-rc.5 / pi-ai 1.3.0）。
- **不修改豆包协议字段**：只动插件侧适配层。

### 6.5 验证清单

- [ ] `npm run check` 全绿（typecheck + build + test + locale）。
- [ ] `dsh-doubao-connect-doctor` 各项检查通过（凭据 / 网页身份 / 账号 / provider 装配 / 额度 / 模型发现）。
- [ ] `dsh-doubao-connect-probe --prompt "hi"` 返回真实回答、usage 非 0。
- [ ] 真实对话：DSH 0.2.2-rc.5 中选 `doubao-connect` 分组模型，完成一轮流式对话。
- [ ] 共存验证：原版 `dsh-connect-doubao` 仍安装，两版凭据/配置/路由互不干扰。

---

## 7. 阶段二：功能池（概要，待阶段一完成后细化）

`[文档声明]` 可借鉴对象：

- **`gwtwly-coder/dsh-connect-doubao-pool`**：豆包多账号池，扫码收纳多账号、批量测额度、失败自动换号、一键切换。其 `lib/doubao-core.js` 明确来自 `dsh-connect-doubao`（MIT），并附 `lib/NOTICE.md` 标注第三方来源与许可——这是最直接的代码级参考。
- **`XDTrees/dsh-workbuddy-xdpool`**：账号池 + 模型池 + 渠道聚合 + 路由容错 + 本地网关 + 签到自动化的完整范式。

设计原则：阶段一验证通过后，以独立模块引入池化层，保持 provider/adapter 与池调度解耦；遵守 MIT 署名义务。

---

## 8. 风险与开放问题

| 风险 | 说明 | 缓解 |
|---|---|---|
| **根因未确认** | issue #37 无回复、无修复；修复工作量可能从一行到重写适配器不等 | 先执行 6.2 排查路径，拿到 stack 再定范围 |
| **上游协议易变** | 豆包无公开 API，逆向行为随时可能失效且无预告 | 保持模型清单自动发现、失败降级、诊断命令 |
| **风控 710022004** | 触发后需人工滑块，插件不应自动过验证码 | 沿用基线的 `--verify` / `--resume` / 浏览器 relay |
| **DPAPI 平台锁** | 仅 Windows x64 | 明确非目标，不承诺跨平台 |
| **沙箱无法实测** | 本环境无 Windows / DSH | 本 Spec 只做设计；验证清单由用户在自己环境执行 |
| **共存冲突** | 标识未改干净会导致与原版抢 provider / 覆盖凭据 | 严格按第 5 节清单逐项核对 |

---

## 9. 参考资料

- [Wahwayhale/dsh-connect-doubao](https://github.com/Wahwayhale/dsh-connect-doubao)（基线，MIT）
- [issue #37：0.2.2-rc.5 / pi-ai 1.3.0 下所有模型失败](https://github.com/Wahwayhale/dsh-connect-doubao/issues/37)
- [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（兼容写法参照，MIT）
- [gwtwly-coder/dsh-connect-doubao-pool](https://github.com/gwtwly-coder/dsh-connect-doubao-pool)（阶段二参照，MIT）
- [XDTrees/dsh-workbuddy-xdpool](https://github.com/XDTrees/dsh-workbuddy-xdpool)（池化范式，MIT）
- [npm: dsh-connect-doubao](https://www.npmjs.com/package/dsh-connect-doubao)
