Type: research
Status: resolved
Area: 凭据安全

## Question

基线插件的 loopback shim 与凭据处理有哪些安全边界必须在新 fork 中完整保留，否则会引入凭据泄露或本地越权？逐项确认：

- 指纹/身份文件的记录与请求身份一致性机制（防 710022004 风控错配）。
- 凭据是否只进请求头、不写日志/argv/环境变量/其它文件。
- 只读路由的 loopback 来源校验（Host 校验、DNS rebinding 防护、cross-site 拒绝、写请求自定义头）。
- DPAPI 密封的当前用户作用域与子进程调用方式（是否经 stdin 传明文、环境变量白名单）。

用 research 技能读本地源码核实，输出"必须保留的安全不变量"清单，作为 fork 的验收基线。

## Answer

基线为 `dsh-connect-doubao` v0.8.3（仓库 `Wahwayhale/dsh-connect-doubao`）。**关键结论：安全边界分属两层，缺一不可**——(A) loopback shim：`src_doubao-shim.ts`（本地材料）；(B) 宿主 webServer 只读路由：`src/doubao-status.ts`（本地材料未收录，已从 `raw.githubusercontent.com/Wahwayhale/dsh-connect-doubao/main` 取回核对）。CHANGELOG 0.4.0 与 0.8.1/0.8.2 记录的历史安全修复**均已落在当前源码**。

### 必须保留的安全不变量（fork 验收基线）

1. **凭据只进请求头，不写日志/argv/env/其它文件**【证据】
   - `doubao-auth.ts:29,341-351`：唯一落盘是 `saveBrowserCredentials()`，写 DPAPI 密封字节（`mode:0o600`）；`loadDoubaoCredentials():478-501` 只读密封文件返回 `{ok,header,pairs}`；失败 `reason` 明示 "Never contains a secret"。
   - `doubao-upstream.ts:153-180 buildHeaders()`：cookie 仅作 `cookie:` 头（`applyRenewals(credentials.header)`）；`doubao-quota.ts:290-293` 同样只经 `buildHeaders`。
   - `doubao-shim.ts:1292-1305,1334-1340`：DEBUG_PROMPT/DEBUG_PLAN 只记截断提示词与元数据，注释 "Never logs content"，无 cookie/secret。`doubao-auth-browser.ts:454-480`：CDP 抓 cookie 后直接返回，注释 "Nothing here logs a value"，`spawn()` 参数无凭据。
   - 本地全部源码无 `process.argv` 携带凭据的写路径。

2. **指纹/身份文件与请求身份一致（防 710022004）**【证据】
   - `doubao-auth-browser.ts:455-463`：同一浏览器窗口扫码成功后 `captureFingerprintFromPort(activePort)`，紧接 `writeBrowserFingerprint()` → `~/.dsh/doubao-browser-fingerprint.json`；字段 UA/Referer/sec-ch-ua/query（`:509-514,568-593`）。
   - `:529-562 sanitizeFingerprintQuery()` 剔除 `msToken/a_bogus/web_tab_id` 等易失签名参数。
   - `doubao-upstream.ts:133-147` 读该文件；`:153-193 buildHeaders()/buildQueryUrl()` 用其 UA/Referer/sec-ch-ua/query，query 整份替换而非与桌面参数合并（"aid/web_id/fp/platform must stay one identity"）。
   - `doubao-upstream.ts:1462-1480`：chat 与 task 模式共用同一 `identity`，缺失仅告警不静默降级。对应 CHANGELOG 0.8.2 的"统一网页身份"修复。

3. **宿主 webServer 只读路由的四重来源校验**【证据，位于 `doubao-status.ts` 而非 shim】
   - `guard():90-108`：`loopbackHostHeader()`(`:73-79`) Host ∈ {127.0.0.1,localhost,[::1]} → 403 `host-not-loopback`（DNS rebinding 防护）；`:97-99` `sec-fetch-site === 'cross-site'` → 403 `origin-not-trusted`；`loopbackOrigin():46-58` 非 loopback Origin → 403，但**无 Origin 返回 true**（同源 GET 放行）；`:105-107` 写请求必须带 `x-dsh-doubao-write`（`WRITE_HEADER`，`:70`）→ 403 `missing-write-header`，靠"自定义头触发 CORS 预检且从不预检应答"阻断跨源写。
   - `:117` `cache-control: no-store`；额度响应为显式白名单构造、不含凭据。对应 CHANGELOG 0.4.0"设置卡片对本机任何网页敞开"修复与 `tests/save-route.test.ts` 的四条例外测试。

4. **shim 自身入站加固**【证据】
   - `doubao-shim.ts:72-115` `LOOPBACK_HOSTS`/`hostIsLoopback`（DNS rebinding）/`originIsLoopback`（无 Origin 放行）/`isJsonContentType`；`:826` `server.listen(0,'127.0.0.1')`；`:1123-1136 handle()` 顺序 Host→Origin→bearer，失败即返回；`:795-814 readBody()` 4 MiB 上限；`:1185-1193` chat 仅 POST + `application/json`。
   - **注意**：shim 本身**没有** `sec-fetch-site` 与写自定义头校验，这两项只在 `doubao-status.ts`。fork 不得把 shim 的 Host/Origin 校验误当作全部来源防护。

5. **DPAPI 当前用户作用域 + 子进程调用方式**【证据】
   - `doubao-auth.ts:192-226 dpapiCallProtectedData()`：`DataProtectionScope.CurrentUser`，`-EncodedCommand`，`input: blob.toString('base64')`（stdin 传明文），`env: dpapiChildEnv()`。
   - `:228-307 dpapiCallNative()`：crypt32.dll P/Invoke 兜底，临时 .ps1 只含脚本源码不含载荷，payload 仍走 stdin，`finally rmSync` 清理。
   - `:107-111 powershellPath()`：`SystemRoot/windir → System32\WindowsPowerShell\v1.0\powershell.exe` 绝对路径；`:120-145 dpapiChildEnv()` 15 项显式白名单、无 `...process.env`（注释：env 对同用户其它进程可见）。
   - CHANGELOG 0.4.0"凭据明文进了子进程环境变量"修复 + `tests/auth-dpapi.test.ts`（源码级守"明文不进 env""不走 PATH"）已落地；0.8.1 的 ProtectedData 优先、crypt32 兜底、白名单补 `APPDATA/LOCALAPPDATA` 同样已在源码。

6. **每进程共享密钥 bearer**【证据】
   - `doubao-shim.ts:776-792`：`SHARED_SECRET = randomBytes(32).toString('base64url')` 进程内存生成；`bearerOk()` 用 `^Bearer\s+(.+)$` + 长度比较 + `timingSafeEqual` 常量时间比对；`:1133-1136` 缺失/不匹配 → 401 `unauthorized`，且对所有路由先行校验。
   - `:1470 token: () => SHARED_SECRET` → `doubao-adapter.ts:304-307 resolveApiKey`，pi-ai 以 `Authorization: Bearer` 回送；shim 从不向上游转发（`:19-22` 注释 + `buildHeaders` 无 authorization）。README:89 doctor 校验错误 bearer 返回 401。

### 推断 / 未知
- 【推断】`powershellPath()` 在绝对路径不存在时回退裸 `powershell.exe`（`doubao-auth.ts:111`），与 CHANGELOG "从 System32 绝对路径启动而不是靠 PATH" 字面略有出入。Windows 正常安装下绝对路径存在，实际不走 PATH；但 fork 若保留该 fallback 应知晓它重新引入 PATH 劫持面。
- 【未知】`tests/auth-dpapi.test.ts`、`tests/save-route.test.ts` 未包含在本地材料（材料仅 6 个 src 文件），其断言仅据 CHANGELOG 描述，未逐行核对。
- 【未知】README/CHANGELOG 提到的 `docs/RISK-CONTROL.md` 等未收录，未核对。
