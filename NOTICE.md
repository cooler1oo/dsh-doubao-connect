# 第三方来源说明

本项目是以 Wahwayhale/dsh-connect-doubao 0.8.3 为基线的硬分叉，并借鉴了另外两个 MIT 项目。MIT 许可要求版权声明与许可声明随副本保留，因此在此逐项列出来源、许可与改动。

## 版权署名

| 项目 | 许可证 | 版权声明 | 用途 |
| --- | --- | --- | --- |
| `Wahwayhale/dsh-connect-doubao`（基线） | MIT | Copyright (c) 2026 Wahwayhale | 完整源码基线：豆包网页协议、扫码登录、DPAPI 密封、模型发现、生图与工具调用映射 |
| `dingminhua/dsh-connect-workbuddy`（借鉴对象） | MIT | Copyright (c) 2026 LaoDing | 仅借鉴设计思路与插件结构（loopback shim、provider 注册链路、设置卡片挂载、构建打包约定），未复制源码 |
| `gwtwly-coder/dsh-connect-doubao-pool`（池化参照） | MIT | Copyright (c) 2026 dsh-connect-doubao-pool contributors | 多账号池化与签到功能的设计参照；本项目按阶段二规划独立实现 |

## 来源文件与改动

下表沿用池化参照项目 `lib/NOTICE.md` 的逐项说明格式。本项目阶段一（当前版本）**未随附** `lib/doubao-core.js`、`lib/protocol/index.js` 或 `lib/provider/adapter.js`；列出它们是为了在阶段二引入池化模块时保留完整的第三方来源记录。

| 参照文件 | 来源 | 许可 | 改动 |
| --- | --- | --- | --- |
| `lib/doubao-core.js` | `dsh-connect-doubao@0.8.3` 的 `lib/doubao-quota-DLh2lZvL.js` | MIT | 内容逐字节相同，只改了文件名；仅依赖 node 内置模块 |
| `lib/protocol/index.js` | 池化参照项目自有 | — | 把压缩代码里的短导出名（`$`、`Zt`、`G`…）映射为可读名字后重新导出 |
| `lib/provider/adapter.js` | 池化参照项目新写 | — | 其中 `buildPrompt` 等价的 prompt 组装规则与 `doubao-tool` 围栏约定，跟随 `dsh-connect-doubao@0.8.3` 的 `lib/doubao-status-DgvRlHxa.js`（同一套约定，行为保持一致） |

池化参照项目自述改动：凭据由单文件改为账号池；provider 由 `doubao` 改为 `doubao-pool`；adapter 改为直接实现 `LlmAdapter`、不依赖宿主包；新增 401/402/403/408/429/5xx 换号重试。这些改动属于阶段二参照信息，本项目当前阶段一尚未实现。

## 许可证

上游 MIT 许可允许使用、复制、修改、合并、发布、分发、再许可和销售，条件是保留版权声明与许可声明。原始版权归各作者所有。本项目在 MIT 之外没有附加限制，版权与许可全文见 [LICENSE](./LICENSE)。
