Type: task
Status: resolved
Area: 交付环境

## Question

风险地图的"接缝 B"（provider adapter 在真实 DSH 宿主下首轮对话）无法在当前设计沙箱完成——需要用户的 Windows 环境。确认验证前置条件是否齐备，并给出精确的环境准备清单：

- DSH 桌面版 `0.2.2-rc.5` 已安装、宿主 pi-ai 版本确为 `1.3.0`（asar 内可查）。
- 可用的豆包账号 + 浏览器扫码登录能力。
- 原版 `dsh-connect-doubao` 是否已安装（用于共存对比验证）。
- 本地源码链路安装方式（`dsh plugin --profile desktop add <绝对路径>`）与构建工具链（Node 版本、构建命令）。

这是 HITL task 工单：由用户在自己环境执行，结果（版本号、路径、账号状态）记录在 Answer 里供接缝 B 工单依赖。

## Answer

**验证时间**：2026-12-01 11:16 GMT+8，用户本机 Windows x64。

**结论：机器侧前置条件全部齐备；只剩 1 项需用户本人确认（豆包账号 + 扫码）。**

已实测确认：
1. **DSH 桌面版 0.2.2-rc.5 已安装**：dsh --version 输出 0.2.2-rc.5；安装在 D:/deepseek/，DSH_HOME=C:/Users/39681/.dsh。
2. **宿主 pi-ai 确为 1.3.0**：直接读 D:/deepseek/resources/app.asar 内 dsh/node_modules/@earendil-works/pi-ai/package.json，版本 1.3.0；宿主 @deepseek-ai/dsh-llm-pi-ai = 0.2.2-rc.5。接缝 B 的版本前提成立。
3. **Node / 构建工具链**：Node v24.9.0、npm 11.6.0、pnpm 12.23.0（dsh plugin 转发到 pnpm）。分叉仓库已 npm install（262 包），typecheck 与 build 均通过。
4. **本地源码链路安装方式**：dsh plugin --profile desktop add D:/deepseek/project/doubao-connect（CLI 帮助确认 add 转发 pnpm，构建产物 lib/index.js 已生成）。
5. **共存对比**：桌面 profile 已装 dsh-connect-workbuddy@5.34.3（兼容配方参照插件），未装原版 dsh-connect-doubao——与原版共存对比需用户另行安装。注意 dsh plugin ... list 会报 profile desktop is managed exclusively by the Electron application，插件实际由 Electron 管理。
6. **分叉仓库**：github.com/cooler1oo/dsh-doubao-connect 已建，源码由完整基线 clone 还原，本地 HEAD def3ee7 与远程一致。

需用户本人确认（HITL，无法代验）：
- 是否有可用豆包账号、能否浏览器扫码登录。这是接缝 B 真正跑首轮对话的账号前提；不影响 go/no-go 决策本身，但影响何时能做真实对话验证。

给下游工单的事实/注意：
- 分叉仓库本地 node_modules 里 pi-ai 解析到 0.87.1（基线 package.json 写 >=0.85 <0.88），而宿主是 1.3.0——正是代际错配接缝。按 peer 声明与兼容策略决策，实施阶段须用 overrides 把 pi-ai 锁到 1.3.0（对齐 workbuddy），不要沿用 0.87.1。

### 用户补充（2026-12-01 11:23）
- 豆包账号：用户确认已具备且可登录。
- 原版 dsh-connect-doubao 插件：不安装、不做运行时共存对比——rc5 上本就无法用，且已有完整源码可直接查。


