Type: research
Status: resolved
Area: 合规

## Question

本项目复用 MIT 开源插件、逆向豆包客户端协议、借鉴另一池化插件代码——合规边界如何守住？确认：

- 三个参照项目的许可证是否均为 MIT、各自署名/ NOTICE 要求（尤其豆包池插件明确声明协议层来自基线并附第三方来源说明）。
- 逆向分析的合法用途边界：学习借鉴、兼容性互操作、自用；哪些用途必须拒绝。
- 需要在 fork 的 README / NOTICE 中保留哪些第三方声明。

用 research 技能核对各项目 LICENSE 与 README。输出一份合规清单与必须保留的署名文本位置。不做法律判断，只列事实与义务。

## Answer

一手来源：`raw.githubusercontent.com`，抓取于 2026-12-01（main 分支，HTTP 200）。仅列事实与义务，不作法律判断。

### 一、许可证事实（证据）

| 项目 | 许可证 | 版权声明 | 附加声明 |
| --- | --- | --- | --- |
| `Wahwayhale/dsh-connect-doubao`（基线） | MIT | `Copyright (c) 2026 Wahwayhale` | README 有「免责声明」「致谢」「第三方开源依赖」「许可证 MIT」段 |
| `dingminhua/dsh-connect-workbuddy`（借鉴对象） | MIT | `Copyright (c) 2026 LaoDing` | 无额外 NOTICE |
| `gwtwly-coder/dsh-connect-doubao-pool`（池化参照） | MIT | `Copyright (c) 2026 dsh-connect-doubao-pool contributors` | LICENSE 末尾追加 vendoring 声明：`This project vendors code from dsh-connect-doubao (MIT). See lib/NOTICE.md for the exact files, their origin, and what was changed.` |

三方 MIT 条款一致：允许使用、复制、修改、合并、发布、分发、再许可、销售；条件均为「上述版权声明与许可声明须包含在所有副本或软件实质部分中」。来源：`.../LICENSE`。

### 二、第三方来源说明（证据）

`gwtwly-coder/dsh-connect-doubao-pool/lib/NOTICE.md`（含 BOM）逐字节声明：

- `lib/doubao-core.js` ← `dsh-connect-doubao@0.8.3` 的 `lib/doubao-quota-DLh2lZvL.js`，MIT，**内容逐字节相同，仅改文件名**。
- `lib/protocol/index.js` 为本项目，把上述压缩代码的短导出名（`$`/`Zt`/`G`…）映射为可读名。
- `lib/provider/adapter.js` 为本项目新写，但 `buildPrompt` 等价的 prompt 组装规则与 `doubao-tool` 围栏约定跟随 `dsh-connect-doubao@0.8.3` 的 `lib/doubao-status-DgvRlHxa.js`。
- 自述改动：凭据由单文件改为账号池；provider 由 `doubao` 改为 `doubao-pool`；adapter 改为直接实现 `LlmAdapter`、不依赖宿主包；新增 401/402/403/408/429/5xx 换号重试。
- 声明上游 MIT「允许使用、复制、修改、合并、发布、分发、再许可和销售，条件是保留版权声明与许可声明。原始版权归其作者所有。本项目在 MIT 之外没有附加限制。」

池化 README 目录结构同样标注 `lib/doubao-core.js`「来自 dsh-connect-doubao，MIT」、`lib/NOTICE.md`「第三方来源与许可」。来源：`.../README.md`。

基线 README「致谢」：`dsh-connect-workbuddy` —— 仅在**设计思路与插件结构**（loopback shim、provider 注册链路、设置卡片挂载、构建打包约定）上借鉴，**所有代码均为独立实现，未复制其源码**。

### 三、fork 中必须保留的署名文本位置（推断，基于上述 MIT 条款）

1. fork 的 `LICENSE` 头部：原样保留三份版权行 `Copyright (c) 2026 Wahwayhale` / `Copyright (c) 2026 LaoDing` / `Copyright (c) 2026 dsh-connect-doubao-pool contributors` 及各自 MIT 许可全文；池化仓库的 vendoring 附段也应保留。
2. 若随附 `lib/doubao-core.js`、`lib/protocol/index.js` 或 `lib/provider/adapter.js`：保留 `lib/NOTICE.md` 全文（或等效逐项说明，含来源版本 `@0.8.3`、原文件名、许可、改动），不可仅写「部分代码来自网络」。
3. fork 的 `README.md`：保留基线的「致谢」段（设计思路借鉴 workbuddy、代码独立实现）与「第三方开源依赖」表（`pi-ai`、`@deepseek-ai/*`、`schemastery` 由宿主提供）；若声明 MIT，链接到含上述版权的 LICENSE。

### 四、用途边界（事实，非法律判断）

- MIT 文本本身允许使用、修改、分发；义务仅为保留版权与许可声明。
- 基线 README「免责声明」自述：仅供**个人学习与研究**；使用即表示同意遵守豆包服务条款；风险自负，作者不对账号封禁/额度损失/数据后果担责；与字节跳动、DeepSeek、DeepSeek Harness 官方无关联或背书；请勿用于商业用途或超出个人学习范围的场景。
- 基线 README「已知限制」自述：豆包无公开第三方 API，插件**逆向其客户端行为**、使用非官方接口；上游改动可能致其失效且无预告；风控滑块需人工验证。
- 池化 README/NOTICE 自述协议层「把已跑通的实现搬过来再改造成账号池 + 多账号 provider」。
- 本报告涉及逆向分析的目的限定为：学习借鉴、兼容性互操作、自用/个人研究；超出上述范围（尤其商用分发）不在所述事实支持范围内。未对合法性/侵权与否作判断。

### 五、未知

- 未获取豆包（Doubao）服务条款原文及字节跳动对逆向/自动化访问的官方表述；亦未核实 npm 包页面与仓库 LICENSE 是否一致。
- 未核实 fork 的实际分发形态（是否商用、是否随附上述 lib 文件），故上述保留义务的适用性需按 fork 实际包含内容确认。
- 未核实 main 以外分支/历史版本的版权声明差异。
