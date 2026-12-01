# 工单 04 用户验收清单（需要你本人操作）

> 这份清单是把豆包接进 DeepSeek Harness 的**最后一步**。前面能由程序自动检查的部分（构建产物、命令行入口、隔离命名、功能回归测试）已经做完并全部通过。
> 剩下**只有你本人能做的事**在下面列出来了：安装插件、扫码登录、发出第一句对话、看用量。程序不能替你扫码，也不能替你登录你的豆包账号——所以这些步骤不标“已完成”，由你按清单做完才算验收完成。

## 开始之前：这份清单怎么用

- 一边做，一边把每一步的结果记下来（成功打勾 ✅，失败记下报错文字）。
- 命令里的 `<本地路径>` 要换成你自己电脑上这个项目的完整路径，例如 `D:/deepseek/project/_wt/t4`。
- 下面说的“命令行终端”，就是你平时运行 `dsh` 的那个黑色或蓝色窗口（PowerShell / 终端都行）。
- Windows 上如果命令前面需要加 `env -u HTTP_PROXY ...`（清除代理设置避免本地请求被代理拦截），按你的实际情况加；普通 PowerShell 里一般不需要。

---

## 第 1 步：把分叉插件从本地源码安装到桌面版宿主

在终端里依次运行（把路径换成你自己的）：

```bash
cd <本地路径>
npm run build                                   # 生成 lib/ 构建产物（已经构建过可跳过）
dsh plugin --profile desktop add <本地路径>      # 从本地源码链路安装
```

**怎么判断成功**：命令结束且没有报错；`dsh` 桌面版重启后，设置里出现“豆包”相关插件项。
> 注意：桌面 profile 由 Electron 管理，`dsh plugin --profile desktop list` 可能提示“profile is managed exclusively by the Electron application”——这是正常的，不代表安装失败；以设置界面里能看到插件为准。

## 第 2 步：扫码登录豆包（HITL，必须你本人做）

1. 打开 DSH 桌面版 → 设置 → 找到“豆包”插件卡片。
2. 点击卡片里的 **「重新登录」**。插件会打开一个独立的浏览器窗口，显示豆包登录页。
3. 用手机豆包 App 扫页面上的二维码（或按页面提示用手机号验证）完成登录。
4. 登录成功后关闭那个浏览器窗口，回到 DSH。

**怎么判断成功**：卡片上的账号状态从“未登录”变成“已登录”；命令行执行体检命令时，`credentials` 一项不再是 `[FAIL]`。
> 登录态会被 Windows DPAPI（系统自带的数据加密）密封到本机文件 `~/.dsh/dsh-doubao-connect-credentials-browser.dpapi`，不会上传到任何地方。扫码时顺带保存的网页身份写到 `~/.dsh/dsh-doubao-connect-browser-fingerprint.json`，新用户扫完码不用再做任何额外设置。

## 第 3 步：跑体检命令，确认链路通

在终端运行：

```bash
dsh-doubao-connect-doctor
```

（如果命令不在 PATH 里，用 `node lib/cli-doctor.js` 代替，效果一样。）

**预期结果**：逐项显示，全部是 `[ ok ]` 才算完全通过：

| 检查项 | 成功时的样子 | 说明 |
| --- | --- | --- |
| credentials | `[ ok ] credentials ...` | 第 2 步登录成功才会 ok |
| account | `[ ok ] account ...` | 上游接受了这个登录态 |
| provider | `[ ok ] provider ... adapter constructed=true` | 插件装配成功（这一步不依赖扫码，装好就能过） |
| quota | `[ ok ] quota ...` | 能读到用量额度 |
| models | `[ ok ] models ...` | 能看到模型清单 |

如果 `credentials` 还是 `[FAIL]`，回到第 2 步重新扫码。体检命令**不会消耗对话额度**，可以多跑几次。

## 第 4 步：真实宿主里的首轮对话（HITL，必须你本人做）

1. 在 DSH 里新建或打开一个对话。
2. 在模型选择器里找到 **「豆包（Doubao Connect）」** 分组，选中其中一个对话模型（例如“豆包 快速”或“豆包 2.1 Turbo”）。
3. 发一句简单的话，比如“你好，请回复 ok”。
4. 等回复。

**怎么判断成功**：收到**非空**的回复文字；并且**不再出现**以前那种“请求发出前就失败 / adapter 未注册 / pi-ai 版本不兼容”的报错（也就是 issue #37 那类错误）。
> 这一步是整张票的核心：它证明插件在真实 DSH 0.2.2-rc.5（宿主 pi-ai 1.3.0）里注册成功，并能发出首轮请求。程序代理无法替你发出这句对话，所以这一项留给你。

## 第 5 步：跑探针命令，确认真实回答 + 用量非零

在终端运行（**这一步会真实消耗一点点对话额度**）：

```bash
dsh-doubao-connect-probe --prompt "你好，请回复 ok" --json
```

（命令不在 PATH 里就用 `node lib/cli-probe.js --prompt "你好，请回复 ok" --json`。）

**怎么判断成功**：JSON 输出里同时满足——

- 有真实的回答文字（`reply` 之类字段非空），不是报错；
- 用量数字**大于 0**（例如 token / 额度字段不是 0）。

> 如果提示风控滑块（类似 `710022004`），按提示运行 `dsh-doubao-connect-doctor --verify` 打开官方页面人工过一下验证，再运行 `dsh-doubao-connect-doctor --resume` 解除本地冷却，然后重试探针一次。风控验证必须人工做，插件不会自动破解滑块。

## 第 6 步（可选）：隔离性确认

本次验收**不安装原版 `dsh-connect-doubao`**，所以不做两版运行时共存对比。只想确认一件事：本分叉写的文件都带新名字，不会碰旧插件的东西。

在 `~/.dsh/`（Windows 上是 `C:/Users/<你的用户名>/.dsh/`）里看：

- 应该出现：`dsh-doubao-connect-credentials-browser.dpapi`、`dsh-doubao-connect-browser-fingerprint.json`、`dsh-doubao-connect.settings.json` 等新命名空间文件；
- 不应出现本分叉写入的旧名字文件（例如不带 `dsh-doubao-connect-` 前缀的 `doubao-credentials-browser.dpapi`）。

---

## 自动验收已经做完的部分（供参考，不需要你重做）

- 构建产物齐全：`lib/index.js`、`lib/bin.js`、`lib/NOTICE.md`、`lib/cli-doctor.js`、`lib/cli-probe.js` 等全部生成。
- `package.json` 的 `bin` / `exports` / `main` / `types` 指向的文件都存在。
- 三个命令行名字 `dsh-doubao-connect`、`dsh-doubao-connect-probe`、`dsh-doubao-connect-doctor` 都能启动，帮助/体检输出正常，没有因为改名找不到模块。
- `cordis.patch.yml` 的 `id` / `name` 都是新命名空间 `dsh-doubao-connect`，`package.json` 的 `dsh.bundle.patch` 指向它。
- 源码里没有残留旧命名空间（`dsh-connect-doubao` / `DSH_DOUBAO_*` 旧前缀）。
- 类型检查、构建、全量测试（300+ 用例）全部通过；新增 5 条“验收准备”不变量测试。

## 明确没有做、必须留给你的事（HITL）

- ❌ 真实豆包扫码登录（第 2 步）
- ❌ 真实宿主里的首轮对话、确认不再报 #37（第 4 步）
- ❌ 探针命令的真实回答与用量非零（第 5 步）
- ❌ 任何需要你账号密码 / 手机验证码 / 风控滑块的动作

这些不能由程序代理代做，也不能在没做的情况下被记为“已验证”。请把你执行的结果反馈给工单 04，由你来宣布验收是否通过。
