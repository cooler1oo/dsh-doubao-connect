Type: grilling
Status: resolved
Area: 技术兼容
Blocked by: 01-piai-length-root-cause, 02-workbuddy-compat-recipe

## Question

在拿到工单「pi-ai length 根因」与「workbuddy 兼容配方」的结论后，决定 fork 的依赖声明与兼容策略：

1. peer 声明放宽到什么范围？只加 `>=1.0.0-0 <2.0.0`（对齐参照插件），还是一并覆盖 `1.7.0` 等更新版本？
2. 是否保留对旧内核（pi-ai `0.87`）的运行时兼容，还是只针对 1.3.0？
3. 若根因是运行时 API 破坏性变更，适配层是按 pi-ai 主版本分支处理，还是统一到新 API 并放弃旧版？

用 grilling 技能与用户决策；先把 research 结论摆出来作为输入。

## Answer

输入：工单 01（根因是运行时 API 代际错配，仅放宽 peer 无效）与工单 02（workbuddy 靠依赖同线 + 桥接在 1.3.0 下通过）。用户已拍板三项决策：

1. **兼容范围：只针对 pi-ai 1.3.0**。以 DSH `0.2.2-rc.5` 内核（宿主 pi-ai 1.3.0）为唯一目标；依赖同线——devDep/peer 范围对齐，overrides 锁死 DSH `0.2.2-rc.5` + pi-ai `1.3.0`。不为旧内核 0.87 做运行时兼容保证。
2. **peer 声明：对齐 workbuddy** = `>=0.85.0 <0.88.0 || >=1.0.0-0 <2.0.0`（覆盖新旧两段，避免安装期 peer 报错）。
3. **代际判定：照搬 workbuddy 的 `import.meta.resolve` + manifest 版本探测**（解析失败默认 modern），桥接按主版本分支、两分支幂等。

**一致性说明（重要，实施别踩坑）**：第 1 项"只针对 1.3.0"与第 2 项"peer 覆盖旧版"并不矛盾——peer 写宽只为安装兼容、消除 warning，实际运行版本由 overrides 锁死在 1.3.0；代际判定保留 legacy 分支代码（来自 workbuddy 配方）但不承诺在旧内核可用。即"声明宽、实际窄、代码保留双分支"。第 3 项的 modern 分支是阶段一真正要走的路径。

**实施动作**（源自 02 配方）：provider 用单一新类型直接赋值、移除基线的 `as unknown` 强转；用 `withLegacyContext` 桥接把 raw `systemPrompt`/`tools` 折进首条消息并删顶层字段（1.x 只读 `messages`）；TS2345 用单点 `as unknown` 助手，禁 import 0.85 才有的 `normalizeContext`。

**残留未知**：用户机 ESM 实际解析路径未在沙箱确认（需 `import.meta.resolve` 或 error.stack）；工作量大体锁定为"明确工程改造"而非"改一行 peer"，不改 fork 路线。
