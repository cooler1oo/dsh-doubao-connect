Type: task
Status: unclaimed
Area: 交付环境

## Question

风险地图的"接缝 B"（provider adapter 在真实 DSH 宿主下首轮对话）无法在当前设计沙箱完成——需要用户的 Windows 环境。确认验证前置条件是否齐备，并给出精确的环境准备清单：

- DSH 桌面版 `0.2.2-rc.5` 已安装、宿主 pi-ai 版本确为 `1.3.0`（asar 内可查）。
- 可用的豆包账号 + 浏览器扫码登录能力。
- 原版 `dsh-connect-doubao` 是否已安装（用于共存对比验证）。
- 本地源码链路安装方式（`dsh plugin --profile desktop add <绝对路径>`）与构建工具链（Node 版本、构建命令）。

这是 HITL task 工单：由用户在自己环境执行，结果（版本号、路径、账号状态）记录在 Answer 里供接缝 B 工单依赖。
