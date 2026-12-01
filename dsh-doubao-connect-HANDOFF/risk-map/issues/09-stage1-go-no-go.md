Type: grilling
Status: unclaimed
Area: 交付 / 决策收口
Blocked by: 03-peer-declaration-scope, 04-isolation-namespace-audit, 05-loopback-shim-security, 06-upstream-protocol-stability, 07-compliance-boundary, 08-verification-environment

## Question

汇总所有前置工单结论，做出阶段一的 go/no-go 与最终实施决策：

1. 风险是否全部钉死？（每张前置工单的 Answer 是否都已给出可执行结论）
2. 兼容修复的工作量判定（仅 peer 声明 vs 适配器改动）——是否仍在可接受范围、不改 fork 路线？
3. 隔离改名清单、安全不变量、上游残留风险、合规署名、验证环境是否都已明确？
4. 若仍有未解决风险，它是降级为"已知限制"接受，还是必须再开工单？

用 grilling 技能与用户决策。这是通往目的地的最后一张工单：它 resolved 且无新工单产生时，路径无雾，地图完成。

## 决策材料（会话准备，待用户拍板）

前置 8 张工单已全部 resolved，风险面已收口。汇总如下，供 grilling 使用：

**1. 风险是否钉死**：8/8 前置工单均有可执行 Answer。核心结论——根因是 pi-ai 代际错配（非仅 peer 过窄），修法有 workbuddy 可照搬的四招配方；隔离改名清单、六项 shim 安全不变量、上游三项必须同步迁移项、MIT 署名义务、本机验证环境均已明确。

**2. 兼容修复工作量**：只放宽 peer 已被判定无效；需做有界适配器改动——overrides 锁 pi-ai 1.3.0 + withLegacyContext 双分支桥接 + import.meta.resolve 代际判定 + TS2345 单点助手。范围可控，不改 fork 路线。

**3. 残留风险**：powershellPath 裸名 fallback 的理论 PATH 劫持面、relay 内部状态机未知、上游变更时点未知、豆包服务条款原文未知、fork 是否商用未定。均属已知限制或需用户决定的边界，可用文档声明承接，不必新开工单。

**4. 验证环境**：机器侧齐备（DSH 0.2.2-rc.5 / 宿主 pi-ai 1.3.0 / Node 24 / pnpm 12 / 本地链路安装方式）。唯一 HITL 项是豆包账号 + 扫码，不阻塞 go/no-go，只阻塞真实首轮对话这一步。

**5. 实施须注意**：分叉本地 pi-ai 解析到 0.87.1，实施时须 overrides 锁到 1.3.0，否则重蹈覆辙。

**决策点**：总体 go/no-go；修复范围取有界适配器改动还是更小范围；残留风险接受为已知限制还是新开工单；是否严守不改 fork 路线、阶段一只到单账号可用的边界；豆包账号与共存对比的安排。

