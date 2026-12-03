---
status: accepted
date: 2026-12-03
revision: v2 (Amended after B-mode3 real-machine test)
---

# ADR-0002: 以直连工作任务模式为主通道，保留防风控登录配置目录并收紧本机安全边界

本插件的核心用途是在 DSH 中以 `TaskMode`（工作任务模式）完成编码，而非普通网页闲聊；而 `BrowserRelay` 不支持工作任务与本地工具映射。我们决定：（1）以「同指纹 Node 直连 + 严密防风控 + 阶段二多账号池」作为主路线，坚守真正的 `TaskMode` 工作任务通道，通过双通道有界状态机解决卡死问题，而不是靠降级为普通对话模式躲避超时；（2）在个人本机自用前提下，保留持久化 `LoginProfile`（维持设备身份防风控，启动强制 `--disable-extensions`），将 CDP 调试端口暴露窗口严格压缩到操作完成的最小存活期（接受 S2 为已知本机风险），并移除 `powershell.exe` 裸名回退以防 PATH 劫持。

## Considered Options

- **改造 BrowserRelay 接管 TaskMode**：逆向成本高、交互慢、无法复用会话上下文，且极易随网页改版失效，已否决。
- **每次登录完删除 LoginProfile**：虽可消除本地残留文件，但会丢失设备标识并显著提高 `710022004` 滑块触发率，违背防风控优先原则，已否决。
- **放弃 Local_PC 改用 `B-mode3`（`agent_mode: 2` + `mode_id: '3'`，PR #23）**：虽在实测中消除了 `STREAM_TIMEOUT_CONTROL` 5 分钟卡死，但 Windows 真机验证表明豆包服务端会将其降级为普通联网对话（主动触发网页搜索、无法理解 DSH `run_code` 沙盒内的工具检索与子代理能力），直接破坏核心编码体验，已否决并关闭 PR #23。
