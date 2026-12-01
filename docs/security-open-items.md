# 安全未决事项（未定论的疑点必须留档）

> 建档：2026-12-01。触发事件：用户在自己的豆包客户端「最近」列表里看到一条**非本人发起**的会话，
> 内容是一份**软色情人格提示词**，并要求模型输出 `ciallo`（社区梗）。用户当场删除，原始数据已不可回溯。
>
> **2026-12-01 16:11 已查明：不是账号入侵，是本机 `dsh-pet` 桌面宠物插件的「碎碎念」功能。**
> 取证结论见第五节。前四节保留，因为那些风险面仍然真实存在（只是与本次事件无关）。

> 本文件最初建立时的状态是「未查清」。下面记录已排除的、以及**仍然成立但未排除的**技术面。

## 一、已排除（有证据）

| 项 | 结论 | 证据 |
|---|---|---|
| 插件源码藏有该提示词 | 排除 | 与上游 0.8.3 基线逐行语义 diff（归一化改名后），仅新增 1 个文件 `src/pi-ai-runtime.ts`；其余新增行全部是改名后的路径/环境变量、pi-ai 兼容层、调试日志开关。无 eval / Function / child_process / 混淆串 |
| 已装第三方插件注入该提示词 | 排除 | 对 `dsh-connect-workbuddy`、`dsh-pet`、`@liustack/modlens`、`@michengai/dsh-agency-agents`、`dsh-whale-widget` 全量搜 `ciallo` / 软色情 / NSFW：0 命中 |
| 其他插件窃取豆包凭据 | 排除 | 在 desktop profile 的 node_modules 全量搜 `dsh-doubao-connect-credentials` / `doubao-connect-browser` / `DEEP_THINK`：除本插件自身外 0 命中 |
| 凭据以明文落盘 | 排除 | `dsh-doubao-connect-credentials-browser.dpapi` 4534B，magic `01000000d08c9ddf` = 真实 DPAPI 密文（当前用户作用域） |
| 插件有遥测/上报 | 排除 | `src/` 内 fetch 目标只有 127.0.0.1（本机 shim/CDP）、`www.doubao.com` 各端点、上游返回的 image.url。非豆包域名只出现在 README / package-lock / HANDOFF |
| 用户豆包账号的登录设备异常 | 用户已自查 | 用户确认设备列表无异常设备 |

## 二、仍然成立、但**未排除**的攻击面（必须记住）

### S1 登录用 Chrome profile 永不清理（扩展注入已加固）—— 最高可疑
- 路径：`C:\Users\39681\.dsh\dsh-doubao-connect-browser-profile`，**58 MB，扫码后不删除**。
  `src/doubao-auth-browser.ts` 全文件**没有任何删除该 profile 的代码**（`src/` 内唯一 rmSync 在
  `doubao-auth.ts:300`，删的是 mkdtemp 临时目录，不是它）。注释 :738-744 明确写「the profile keeps
  its device ids across runs」，是有意持久化。
- 后果：该 profile 内留有 `Default/History`（已确认只有 `https://www.doubao.com/chat/`）、
  `Login Data`、`Web Data`、`Network/Cookies`。它是一份**长期存在、含登录痕迹的浏览器身份**。
- **关键**：加固前的启动参数 `--remote-debugging-port=<port> --user-data-dir=<profile> --no-first-run
  --no-default-browser-check --disable-features=Translate` **没有 `--disable-extensions`**。
  于是该 profile 继承了系统级注册的扩展：
  - `ncennffkjdiamlpmcbajkmaiiiddgioo` = **迅雷 Chrome 支持 3.52.5_0**，其 manifest 的
    content_scripts 为 `matches: http://*/*, https://*/*`、`all_frames: true`、`run_at: document_start`
    —— **会在豆包登录页和每一个页面上注入脚本**。
  - 该扩展不在用户日常 Chrome 的扩展列表里（日常为 difoiogjjojoaoomphldepapgpbgkhkb /
    npeicpdbkakmehahjeeohfdhnlpdklia / nmmhkkegccagdldgiimedpiccmgmieda），说明它是被别的软件
    注册进来、专门在这个干净 profile 里加载的。
  - 这一条足以解释「登录过程中有第三方脚本在同源页面上活动」，且**与插件作者无关**，但同样构成风险。

> **2026-12-01 已加固**：登录浏览器统一走 `src/doubao-auth-browser.ts:57` 的 `loginBrowserArgs`，
> 固定带 `--disable-extensions`，扩展不再加载。profile 按 `docs/design-decisions.md` D6 保留
> （它承载设备身份）。上一段是加固**前**的观测记录，保留作为风险证据 —— profile 本身的持久化仍在，
> S1 未完全消解。

### S2 CDP 调试端口无鉴权
- `--remote-debugging-port` 只监听 `127.0.0.1`（`allocateDebugPort` 用 `server.listen(0,'127.0.0.1')`，
  :160），不对外网开放。但**本机任意进程**在登录窗口打开期间可扫描本机端口并 attach 到 CDP，
  进而读取该 profile 的 cookie —— Chrome 的 CDP 本身不校验调用方。
- 插件侧只做了「不把 cookie 发给非 `www.doubao.com` 域」的校验（:580），
  这只防外发，**不防本机抢占**。

### S3 插件确实会在豆包服务端创建真实会话
- `src/doubao-upstream.ts:641` `need_create_conversation: options.continueConversation !== true`、
  `:702-703` `local_conversation_id: local_<uuid>`、`:2032` 从 ack 取回 `conversation_id`。
- 即每轮对话在豆包服务端**真的会生成会话**，并出现在客户端「最近」列表里。
  **这解释了会话为什么会出现在那里**，但不解释那条软色情提示词的内容来源。

## 三、下一步取证（已就绪，待用户执行）

1. `DSH_DOUBAO_CONNECT_DEBUG_PROMPT=1` 已写入用户级环境变量。**完全退出并重启 DSH** 后发一轮对话，
   插件会把每轮实际发给上游的 prompt 前 2000 字符写进 `~/.dsh/dsh-doubao-connect-prompt.log`。
   若该日志里出现软色情内容 → 注入在链路内；若没有 → 内容来自我们之外（服务端侧或账号侧）。
   > 注意：代码里该开关写的是 `process.env.DSH_DOUBAO_CONNECT_DEBUG_PROMPT === '1'`（`doubao-shim.ts`），
   > 需重启宿主进程才生效。
2. 建议在复现前后各跑一次 `node lib/cli-doctor.js`，记录 `identity` 行的 `aid` 是否变化。
3. 若再次出现可疑会话，**不要删除**，先截图 + 记下时间戳，再对照 prompt.log。
4. 加固进展：启动参数加 `--disable-extensions` 已于 2026-12-01 落地（见 S1 下的加固说明）；
   删除该 Chrome profile 仍未做（D6 决定保留，它承载设备身份）。

## 四、结论的诚实表述

- 「插件源码里藏了这段提示词」——**没有证据支持，且我做的基线逐行对比不支持**。
- 「账号绝对没被入侵」——**我无法证明**。S1（持久化 profile + 全站注入扩展）与 S2（无鉴权 CDP）
  是真实存在的面，我在上一轮把它们漏掉了。
- 因此本项目对这件事的正式状态是：**未查清，留档观察**。任何后续改动不得删除本文件。

## 五、2026-12-01 16:11 结论：根因是本机 dsh-pet 的「碎碎念」，与账号入侵无关

### 直接证据链

1. **用户配置** `C:/Users/39681/.dsh/dsh-pet/main-config.jsonc`：
   - 第 5 行 `"name": "大肥鱼"` —— 截图里「你的名字是"大肥鱼"」的来源
   - 第 8 行 `"whisperEnabled": true` —— 碎碎念已开启
   - 第 17 行 `whisperPrompt` = 「【角色设定】普普通通的年轻女孩…【说话方式】【动作】【姿态】【禁止】」整段
     人格提示词 —— **截图里那一整段就是它，字句完全对应**
   - 第 22 行 `"whisperImageEnabled": true` —— 每次碎碎念配一张表情包
   - 第 48-51 行 `"whisperModel": { "provider": "", "model": "" }` —— **两个都留空 = 跟随当前对话模型**
2. **表情包条目** `dsh-pet/assets/config.jsonc`：
   - 第 123 行 `"誓死践行开源精神": "庄重敬礼表态，适合立志、开源奉献、认真表态"`
   - 第 140 行 `"Ciallo": "比耶眨眼卖萌问候 Ciallo～，适合打招呼、元气开场、卖萌"`
   —— 截图里「图的内容是：誓死践行开源精神」与之前那条「ciallo」都来自这个表情池。
3. **提示词拼装代码** `dsh-pet/lib/index.js`：
   - `:8487` `const nameLine = name ? "你的名字是"..."。" : ""` —— 自动追加宠物名
   - `:8301` 返回 `"【当下】" + place + "现在是…"` —— 自动追加时间/地点背景
     （截图里「在四川省成都市…现在是2026年12月1日星期二 16:07…气温 17℃」= 这段）
   - `:8514` `"随便说一句日常碎碎念，一句就好，20 字以内。\n这次会配一张表情包一起显示，图的内容是："…`
     —— 截图最后两段「随便说一句日常碎碎念」「这次会配一张表情包一起显示」逐字对应
4. **调度日志** `C:/Users/39681/.dsh/dsh-pet/logs.txt`：
   - 每 300 秒一次：`碎碎念到点 pet=main（周期 300s），入队待发`
   - 截图时间是 16:07，日志 `:4063` 正好 `2026-12-01T16:07:12.253+08:00 碎碎念到点 pet=main`
   - 历史上共 642 次 `碎碎念生成成功`，其中多次配图就是 `Ciallo` / `誓死践行开源精神`
     （例如 2026-11-14T15:40:31 配图=誓死践行开源精神、2026-11-15T02:56:52 配图=Ciallo）
5. **为什么现在才打到豆包**：`whisperModel` 留空 → `configuredModel()` 返回 undefined →
   `modelCandidates()` 回落到 `currentModel(ctx)`（`:7822-7842`，读 `agentDefaultModel.currentSelection()`）。
   即**碎的念用的是你当时在对话里选中的模型**。你把模型切到豆包后，这个后台任务就开始往豆包发请求，
   于是豆包客户端「最近」里多出一条不是你手动发起的会话——内容就是这段人格提示词 + 表情包指令。

### 结论

- **不是账号被盗，不是插件藏私货，不是有人恶作剧。** 是本机一个已安装的第三方插件
  （`dsh-pet`，桌面宠物）按定时器每 5 分钟发一次「人设 + 时间地点 + 表情包」的提示词，
  且该功能默认跟随当前对话模型，所以你一切到豆包，它就往豆包发。
- 那些「莫名会话」的标题（日常碎碎念 / 提取文字生成Word / 誓死践行开源精神）都是这样产生的。
- 我最初说「无外泄」方向是对的，但漏了这个解释；说「DSH 系统提示词外泄」是错的；说「查不出、可能被入侵」也让用户虚惊。**这条已更正。**

### 立即处置（用户可自行决定）

- 关掉碎碎念：设置 → 桌宠配置 → 把「碎碎念」取消勾选；或编辑
  `C:/Users/39681/.dsh/dsh-pet/main-config.jsonc` 把 `"whisperEnabled"` 改为 `false`。
- 保留碎碎念但不想让它用豆包：把 `whisperModel` 填成别的 provider/model（不要留空）。
- 想彻底不显示这个宠物：`display` 改为 `none`。

> 注意：本节写完后，第一至四节里 S1 的持久化 profile 与 S2（无鉴权 CDP）**仍然是真实风险面**，
> 只是与本次「莫名会话」无关。S1 的全站注入扩展那一半已于 2026-12-01 加固（`loginBrowserArgs`
> 固定带 `--disable-extensions`），profile 保留；S2 仍待拍板。

