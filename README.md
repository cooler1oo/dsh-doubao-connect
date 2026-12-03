# DSH Doubao Connect

> 把**豆包（Doubao Connect）账号**接入 DeepSeek Harness（DSH）：主打 **「工作任务模式（`TaskMode`）」辅助编码**，内置 **Fail-Closed 网页指纹与三通道防风控隔离**、**全模型识图**（64 MiB 网关 / 单轮 20 张图 / 32 KiB SVG 文本直读）、**Seedream 生图**，以及一块**只读额度看板**（可用额度汇总 / 套餐积分 / 活动赠送额度，含重置与到期倒计时）。
> 登录方式只有一种：**浏览器扫码登录一次**。仅 Windows x64 —— 会话用 Windows DPAPI 密封在本机。

[![npm version](https://img.shields.io/npm/v/dsh-doubao-connect.svg)](https://www.npmjs.com/package/dsh-doubao-connect)
[![license](https://img.shields.io/npm/l/dsh-doubao-connect.svg)](./LICENSE)
[![dshfind](https://img.shields.io/badge/dshmarket-dshfind-blueviolet)](https://dshfind.dev)

![豆包卡片：额度面板与模型清单](docs/assets/dsh-connect-doubao-quota-card.png)

---

## 三大核心能力

### 1. `TaskMode`（工作任务模式）辅助编码

- **主力编码模式（`mode_id: 3`）**：接入豆包「工作任务」模型（2.1 Lite `seed-lite-7b`、2.1 Pro `5`、自动 `9` 及线上菜单动态发现的 DeepSeek / Kimi / GLM 等工作任务模型，走会员付费额度），选中即自动切到工作任务请求形态。
- **DSH 工作区工具桥接**：豆包工作任务模式通过 `tool_local` 下发本地文件操作，插件自动将其映射为当前会话已声明的 DSH 工具调用，由 **DSH 宿主**在当前工作区与权限边界内执行；插件自身不直接改动工作区文件，无法安全映射的操作明确报错而非伪报成功。
- **逐模型思考档位映射**：`ModelRegistry` 按豆包客户端菜单原序生成每个模型的思考阶梯，经 `resolveReasoningLevel()` 单点映射（完整兼容低 / 中 / 高、极高 / 最高与「自动」模型的原始序号 `'8'`），杜绝档位虚多或静默偏移。

### 2. Fail-Closed 网页指纹与三通道防风控隔离

- **Fail-Closed `WebFingerprint`**：扫码登录同一持久化 Chromium 配置目录（`LoginProfile`，启动时强制 `--disable-extensions`）必选捕获真实网页身份（`User-Agent` / `Referer` / `sec-ch-ua` / 非易失 query 参数）；风险端点缺少有效网页指纹时一律 **Fail-Closed** 抛出 `fingerprint_missing`，杜绝「网页 cookie + 桌面端伪装」错配触发 `710022004`。
- **三通道并发隔离（`AccountSession`）**：
  - **Lane A（对话回合租约）**：`/chat/completion` 独占单账号回合租约，尝试间自动施加节流微抖动，避免并发撞车；
  - **Lane B（回合内 `tool_local`）**：免排队响应工具轮询，与当前回合及 `epoch` 版本守卫联动取消，命中 `710022004` 立即触发 60 分钟持久化风控熔断（`RiskCircuit`），命中 `710012001` 立即吊销旧会话；
  - **Lane C（控制面只读）**：额度、目录与账号探测不阻塞活动对话；进入风控冷却期后对话入口先于额度查询与图片上传直接拦断，确保冷却期零上游流量。
- **三套出站请求头隔离**：豆包 API、ImageX（`/top/v1` AWS SigV4）与 TOS 对象存储分头构造，**上传至 `tos-*.snssdk.com` 绝不附带 `cookie`**。

### 3. 全模型识图（Vision）与编码视觉增强

- **全模型实测可读图**：全部对话模型、工作任务模型与生图别名均声明 `['text', 'image']`，粘贴截图或项目图片后通过 `prepare_upload → ApplyImageUpload / TOS PUT / CommitImageUpload → pre_handle → 10052` 真实附件块送达模型。
- **编码级视觉预算对齐**：本机回环网关请求体上限提升至 **64 MiB**，与 `PiAiAdapter` 7 项图片预算严格对齐——单轮最多 **20 张图**、单图上限 **10 MiB**、单轮图片总预算 **42 MiB**、像素预算 **16,777,216**。
- **高效且克制的上传策略**：先抽图、后做文本预算裁剪（绝不静默丢弃含图历史消息）；STS `UploadTicket` 跨图复用，`www.doubao.com` 元数据串行微抖动，仅 TOS 对象上传启用 3 路并发并附 `(epoch, md5)` 去重缓存；任意一步触发风控立即中止整轮并发上传。
- **面向前端/UI 编码的细节**：支持纯图无字输入（自动补占位引导语）、**`image/svg+xml` 32 KiB 内 UTF-8 XML 文本直读**（超限明确提示导出 PNG/WebP）；支持 `png` / `jpeg` / `jpg` / `webp` 位图，拒绝远程 `http(s)` 外链以防 SSRF，上传或内容审核失败整轮明确报错。

---

## ⚠️ 前置条件（必读）

**登录方式只有一种：浏览器扫码登录一次。不需要安装或登录豆包桌面客户端。**

点卡片里的「重新登录」，插件会以 `--disable-extensions` 拉起独立的 Chromium 持久化目录（`~/.dsh/dsh-doubao-connect-browser-profile`）打开豆包登录页；你扫码（或手机号验证）后，插件通过 CDP 取回会话 cookie 并用 Windows DPAPI 密封到 `%USERPROFILE%\.dsh\dsh-doubao-connect-credentials-browser.dpapi`，同时捕获同窗口网页指纹写入 `%USERPROFILE%\.dsh\dsh-doubao-connect-browser-fingerprint.json`。整个流程只在登录那一刻需要人，之后全部走直连 HTTP。

| 要求 | 说明 |
| --- | --- |
| **扫码登录一次** | 未登录 → 卡片显示「未登录」，provider 不可用 |
| **Windows x64** | 会话密封依赖 Windows DPAPI（仅调用 `System32` 绝对路径）。macOS / Linux **不支持** |
| 本机有 Chrome 或 Edge | 登录窗口与 `--verify` 过滑块窗口复用它，装在默认路径即可 |
| 有可用订阅额度 | 免费账号也能连，但配额很小；工作任务模型走会员付费额度 |

没有登录态或缺少网页指纹时，插件会明确报错并给出下一步指令，而不是静默失败或冒风险发请求。

---

## 更多特性

- **Seedream 生图** —— 模型选择器里选「豆包 生图」，回复即以 Markdown 图片返回真实生成图（优先取无水印 `image_ori_raw`，自动过滤框架提示文本）。
- **深度思考默认开启** —— 非工作任务模型每轮发 `need_deep_think: 3`，工作任务模型沿用抓包到的 `10001`；设置 `DSH_DOUBAO_CONNECT_DEEP_THINK=0` 可关闭。
- **只读额度面板** —— 顶部汇总「可用额度」，下方展示**套餐积分**（`window_type: 4`）与**活动赠送额度**及重置/到期倒计时；支持手动刷新与 30 秒自动刷新，风控冷却期安全展示缓存额度。
- **模型勾选清单** —— 区分「从未配置（默认全展示）」与「主动全不选（空列表）」，草稿式勾选并原子写入 `~/.dsh/dsh-doubao-connect.settings.json`。
- **独立 loopback shim** —— 仅监听 `127.0.0.1` 且带每进程共享密钥，非本机请求一律拒绝。
- **命令行诊断** —— `dsh-doubao-connect-doctor`（不消耗推理额度）与 `dsh-doubao-connect-probe`。

---

## 兼容性与验证环境

### 受支持的宿主范围

| 项目 | 版本 |
| --- | --- |
| DeepSeek Harness | `>=0.1.7-rc.1 <0.3.0-0`（当前实测：`0.2.2-rc.5`） |
| `@earendil-works/pi-ai` | `>=0.85.0 <0.88.0 \|\| >=1.0.0-0 <2.0.0`（宿主实测：`1.7.0`） |
| Node.js | `^22.19.0 \|\| >=24.0.0` |

官方 `@deepseek-ai/*` 依赖全部声明为 **`peerDependencies`**（不打包，由宿主提供），保证运行期与宿主共享同一份实例。

### 真机截图与验证说明

- ✅ **卡片挂载在设置左侧导航** —— 展示可用额度汇总、套餐积分、活动赠送额度、账号状态行与模型勾选清单。
- ✅ **模型选择器出现「豆包（Doubao Connect）」分组** —— 端到端验证 provider 注册、目录发现与逐模型思考档位映射。
- ✅ **全模型识图实测** —— 在真实账号上逐个验证全部可选条目（对话、工作任务、生图别名），均可通过附件块准确识图。

![模型选择器中的豆包条目](docs/assets/dsh-connect-doubao-settings-section.png)

> 截图展示早期版本的卡片与选择器界面结构，当前版本已升级为「可用额度 + 套餐积分 + 活动赠送额度」面板，并完整开放工作任务模型与全模型识图。

---

## 模型目录与自动发现

**模型清单不是硬编码的，而是动态合并线上菜单与客户端本地缓存。** 插件通过 `ModelRegistry` 统一管理内置兜底清单、客户端缓存（`Default/Preferences` / IndexedDB）与线上接口菜单，豆包上线新模型、调价或变更思考档位时无需等待插件发版即可出现。

常见模型示例（以客户端实际菜单为准）：

| 名称 | `model_item_key` | 模式 | 倍率标签 | 思考档位 | 识图 |
| --- | --- | --- | --- | --- | --- |
| 豆包 快速 | `0` | 对话 | — | 不可推理 | ✅ |
| 豆包 2.1 Turbo | `3` | 对话 | — | 低 / 中 / 高 | ✅ |
| 豆包 2.1 Pro | `5` | 工作任务 | 0.65x | 低 / 中 / 高 | ✅ |
| 自动 | `9` | 工作任务 | 小额免费 | 低 / 中(8) / 高 | ✅ |
| 豆包 2.1 Lite | `seed-lite-7b` | 工作任务 | 限时优惠 0.01x | 低 / 中 / 高 | ✅ |
| DeepSeek / Kimi / GLM 等线上条目 | `person-*` | 工作任务 | 按菜单展示 | 按模型声明阶梯 | ✅ |
| 豆包 生图（Seedream 5.5） | `image-gen` | 技能别名 | — | 低 / 中 / 高 | ✅ |

> 倍率标签原样取自豆包菜单，仅作展示；本插件不参与计费，也无法核对实际扣费。

> **为什么有时看不到思考正文**：开启深度思考后服务端确实会思考（响应带 `10040` 思考容器与 `10091` 计时块），但部分接口不下发推理正文。插件会原样透传上游实际返回的 `reasoning_content`，不伪造也不保证提供隐藏推理。

---

## 架构与工作原理

```
DSH (pi-ai provider)
  └─ src/app/adapter & turn/TurnExecutor ──► 本机 loopback shim (127.0.0.1，每进程共享密钥)
                                               └─ src/infra/upstream + upload + account (AccountSession)
                                                    ├─ www.doubao.com (/chat/completion, tool_local, /top/v1)
                                                    └─ tos-*.snssdk.com (3 路并发直传，绝不附带 cookie)
```

源码采用严格单向四层架构（`src/shared/` ← `src/domain/` ← `src/infra/` ← `src/app/` ← `src/index.ts`/`src/bin.ts`，`src/client/` 仅依赖 `src/shared/`），由 `npm run check:arch` 全量严格门禁守护。

---

## 安装

```bash
# ① 通过 DSH CLI（推荐）
dsh plugin --profile desktop add dsh-doubao-connect

# ② npm 直装
npm install -g dsh-doubao-connect
dsh plugin --profile desktop add dsh-doubao-connect

# ③ 本地开发（不发布，直接挂源码目录）
dsh plugin --profile desktop add "E:\path\to\dsh-doubao-connect"
```

> 方式 ③ 会写成 `link:` 依赖，改完源码执行 `npm run build` 即可，无需重装。

---

## 命令行诊断与风控恢复

```bash
# 体检整条链路（不消耗推理额度，输出 6 项独立结论：凭据/网页身份/账号/provider/额度/模型）
dsh-doubao-connect-doctor
dsh-doubao-connect-doctor --json

# 补录或刷新网页身份指纹（登录时已自动捕获；旧版本升级后可手动补一次，不耗额度）
dsh-doubao-connect-doctor --fingerprint

# 风控滑块恢复（以持久化 LoginProfile 打开豆包官方页，人工过滑块/扫码后再解除本地冷却）
dsh-doubao-connect-doctor --verify
dsh-doubao-connect-doctor --resume

# 冒烟探针（会消耗一次推理额度）
dsh-doubao-connect-probe --prompt "hi"
dsh-doubao-connect-probe --prompt "hi" --model 5 --thinking high --json
```

`probe` 常用参数：

```
--prompt <text>              提示词（默认 "hi"）
--model <key>                模型 id（如 0、3、5、9、seed-lite-7b）
--thinking <low|mid|high>    推理强度
--json                       输出 JSON
--timeout <ms>               超时（默认 120000）
```

> `doctor` 对凭据只报告数量与完整性，绝不输出任何 cookie 原值。

---

## 开发与验证

```bash
npm install
npm run typecheck     # 节点侧 + 浏览器侧两套 tsconfig
npm run check:arch    # 全量严格四层架构门禁（0 环 / 单向依赖 / 零 Node I/O / 根目录白名单 / ≤450 行）
npm run build         # 两个 target：node(ESM) + browser(CJS)
npm run test          # 单元测试与回归套件
npm run check:locale  # 中英文 locale 字面量一致性检查
npm run check         # 以上全部
```

> ⚠️ 浏览器侧产物**必须是 CommonJS**：桌面外壳用 `<script>` 加载它，不加 `type="module"`。`tests/client-bundle-format.test.ts` 钉住了这条规则。

---

## 已知限制（请如实预期）

1. **使用非官方接口。** 豆包没有公开第三方 API，上游任何改动都可能导致功能失效且无预告。
2. **仅支持 Windows x64。** 会话密封依赖 Windows DPAPI（macOS / Linux 不支持）。无需安装豆包桌面客户端；若本机存在客户端数据目录，仅用于读取客户端模型缓存与工作任务本地目录，缺失时自动回退不影响使用。
3. **风控滑块无法自动处理。** 触发 `710022004` 后本地会进入 60 分钟 `RiskCircuit` 冷却锁；请执行 `dsh-doubao-connect-doctor --verify` 在打开的官方页面完成人工滑块/验证，再执行 `dsh-doubao-connect-doctor --resume` 解除冷却（或卡片重新登录）。
4. **识图格式与外链限制。** 位图支持 `png` / `jpeg` / `jpg` / `webp`，`image/svg+xml` 在 32 KiB 内自动转为 UTF-8 XML 文本直读；拒绝远程 `http(s)` 外链；单图 10 MiB / 单轮 20 图 / 网关 64 MiB，超限或审核拦截会整轮明确报错。
5. **无法从响应侧独立验证服务端实际路由的模型。** 实测确认请求体携带了 `model_item_key` 与工作任务模式完整形态，但服务端不校验非法键，最终路由由服务端决定。
6. **单账号。** 当前版本为单账号模式（已预埋 `AccountSessionProvider` 接缝，多账号池与签到规划在阶段二）。
7. **插件设置落盘于独立 JSON 文件。** 保存在 `~/.dsh/dsh-doubao-connect.settings.json`（临时文件写入后原子重命名），绕开宿主当前 fiber 状态导致的 settings 写入受限问题。

---

## 免责声明

本项目仅供**个人学习与研究**使用。

- 使用本插件即表示你同意遵守**豆包（Doubao Connect）的服务条款**；
- 使用风险自负，**本项目作者不对任何账号封禁、额度损失或数据后果承担责任**；
- 本项目与**字节跳动（ByteDance）**、**DeepSeek**、**DeepSeek Harness** 官方**无任何关联或背书**；
- 请勿用于商业用途或任何超出个人学习范围的场景。

---

## 致谢

- **dsh-connect-workbuddy** —— 本插件在**设计思路与插件结构**上借鉴了它的做法（loopback shim、provider 注册链路、设置卡片挂载、构建与打包约定），**所有代码均为独立实现**，未复制其源码。

## 第三方开源依赖

| 依赖 | 用途 |
| --- | --- |
| `@earendil-works/pi-ai` | 模型 provider 运行时（宿主提供） |
| `@deepseek-ai/*` | Harness 插件框架（宿主提供） |
| `@deepseek-ai/schemastery` | 设置 schema（宿主提供） |

运行时**不引入**任何第三方连接器插件。

## 许可证

[MIT](./LICENSE)
