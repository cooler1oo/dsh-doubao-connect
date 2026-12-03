# DSH Doubao Connect

将豆包（Doubao）账号通过本机回环适配器接入 DeepSeek Harness（DSH），以「工作任务模式」为主提供代码辅助、识图与额度监控能力。

## Language

### 防风控与账号会话（Risk Control & Account Session）

**AccountSession（账号会话）**:
单个豆包账号在运行期的唯一状态真相源，封装加密登录态（cookie）、网页身份指纹、服务端轮换凭据（`renewals`）、带代际（`epoch`）守卫的额度与图片上传缓存、回合排班锁与独立风控熔断状态。
_Avoid_: 全局凭据缓存、单账号单例、双轨会话

**WebFingerprint（网页身份指纹）**:
扫码登录同一浏览器窗口捕获的真实网页请求特征（`User-Agent`、`Referer`、`sec-ch-ua` 与非易失 query 参数），用于让直连请求与登录态身份完全一致，避免触发 `710022004` 风控。
_Avoid_: 桌面端伪装常量、`CLIENT_PARAMS`

**RiskCircuit（风控熔断）**:
某个 `AccountSession` 在任意上游接口（对话、传图、工具通道或额度查询）收到滑块人机验证（`710022004`）后触发的本机冷却锁（默认 60 分钟），期间默认拒绝向该账号发出一切上游请求（包括自动额度轮询与默认诊断探针），仅允许读取本地缓存或用户显式强制探测。
_Avoid_: 全局限流锁、服务端限流

**LoginProfile（登录浏览器配置目录）**:
插件在 `.dsh` 下持久保留的独立 Chrome 用户目录，用于跨次登录维持稳定 `device_id` 以降低风控概率；启动时强制禁用第三方扩展。
_Avoid_: 临时浏览器目录、一次性 profile

### 编码模式、模型与配置（Modes, Catalog & Settings）

**TaskMode（工作任务模式）**:
面向编码与工作区操作的豆包主力模式（`mode_id: 3`），通过直连双通道配合 DSH 工作区工具调用运行，是本插件的核心使用场景。
_Avoid_: 普通聊天模式、`B-mode3` 降级模式

**ModelRegistry（模型注册表）**:
合并静态内置清单、客户端本地缓存与线上菜单后的唯一模型与思考档位真源，负责向 DSH 暴露描述符并将入站请求单点翻译为上游参数。
_Avoid_: 分散的模型表、`toDoubaoLevel`

**EnabledModels（已启用模型清单）**:
用户在设置卡片中勾选的模型 ID 集合；`undefined` 表示从未配置（默认展示全部模型），`[]` 表示用户主动全不选（选择器不展示任何豆包模型）。
_Avoid_: 空列表自动全选

### 识图与附件（Vision & Attachments）

**InlineImage（内联图片）**:
由 DSH 宿主将本地截图、项目图片或工具截图编码后传入的 `data:image/...;base64,...` 数据，插件在回合排班锁内校验规格后上传至豆包图床并组装为 `10052` 附件块；不代爬远程 `http(s)` 外链，超限或审核未通过时显式报错拒绝。
_Avoid_: 外部图片链接、远程 URL、静默丢图

**SvgInlineText（SVG 文本直读）**:
当入站附件为 `image/svg+xml` 时，直接解码为 UTF-8 XML 源码拼入文本提示词交由模型阅读，避免无意义的图床上传或格式报错。
_Avoid_: 拒绝 SVG
