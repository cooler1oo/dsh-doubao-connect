# DSH Doubao Connect

> Connect a **Doubao (Doubao Connect) account** to DeepSeek Harness (DSH): built around **`TaskMode` (工作任务模式) for coding**, with **Fail-Closed web-fingerprint & three-lane anti-risk-control isolation**, **all-model vision** (64 MiB gateway / 20 images per turn / 32 KiB inline SVG text), **Seedream image generation**, and a **read-only quota panel** (available quota summary / plan credits / bonus grants with reset & expiry countdowns).
> There is exactly one way in: **one browser QR sign-in**. Windows x64 only — the session is sealed locally with Windows DPAPI.

[![npm version](https://img.shields.io/npm/v/dsh-doubao-connect.svg)](https://www.npmjs.com/package/dsh-doubao-connect)
[![license](https://img.shields.io/npm/l/dsh-doubao-connect.svg)](./LICENSE)
[![dshfind](https://img.shields.io/badge/dshmarket-dshfind-blueviolet)](https://dshfind.dev)

![Doubao card: quota panel and model checklist](docs/assets/dsh-connect-doubao-quota-card.png)

---

## Three Core Capabilities

### 1. `TaskMode` (工作任务模式) Coding

- **Primary coding mode (`mode_id: 3`)**: Exposes Doubao's task-mode models (`2.1 Lite`, `2.1 Pro`, `Auto`, plus dynamically discovered online menu models such as DeepSeek / Kimi / GLM, billed against paid membership quota) using the full task-mode request shape.
- **DSH workspace tool bridge**: Doubao's task mode dispatches local file commands via `tool_local`; the plugin maps safe operations onto the DSH tools declared by the current request so the **DSH host** executes them inside the active workspace and permission boundary. The plugin never edits workspace files directly, and unmappable operations fail explicitly instead of pretending to succeed.
- **Per-model thinking ladders**: `ModelRegistry` preserves each model's menu-declared `reasoning_effort_config.option_list` order and maps effort levels through a single `resolveReasoningLevel()` entry point (including `low` / `mid` / `high`, higher tiers, and non-monotonic ordinals such as `'8'`).

### 2. Fail-Closed Web Fingerprint & Three-Lane Anti-Risk-Control Isolation

- **Fail-Closed `WebFingerprint`**: Browser sign-in launches a persistent isolated Chromium profile (`LoginProfile`, always with `--disable-extensions`) and requires capturing the real web request identity (`User-Agent`, `Referer`, `sec-ch-ua`, and non-volatile query parameters). Risk-sensitive endpoints fail closed with `fingerprint_missing` whenever a valid web fingerprint is absent, preventing the "web cookie + desktop spoof" mismatch that triggers `710022004`.
- **Three-lane concurrency isolation (`AccountSession`)**:
  - **Lane A (chat turn lease)**: `/chat/completion` acquires an exclusive per-account turn lease with inter-attempt jitter to prevent concurrent collisions.
  - **Lane B (in-turn `tool_local`)**: Unqueued polling bound to `AbortSignal.any([turnSignal, epochSignal])`; detecting `710022004` immediately trips a persisted 60-minute `RiskCircuit` cooldown, while `710012001` invalidates the epoch and aborts in-flight work.
  - **Lane C (read-only control plane)**: Quota, catalog, and account probes never block active turns. During a `RiskCircuit` cooldown, chat turns fail fast before quota checks or image uploads (zero upstream traffic), while the settings card safely displays cached quota.
- **Three outbound header builders**: Separate header construction for Doubao API, ImageX (`/top/v1` AWS SigV4), and TOS object storage — **uploads to `tos-*.snssdk.com` never carry `cookie`**.

### 3. All-Model Vision & Coding Ergonomics

- **Every model reads images**: All chat models, task-mode models, and the image-gen alias declare `['text', 'image']` (verified end-to-end against real accounts). Attached images flow through `prepare_upload → ApplyImageUpload / TOS PUT / CommitImageUpload → pre_handle → 10052` attachment blocks.
- **Aligned 64 MiB coding vision budgets**: Local loopback gateway body limit is raised to **64 MiB**, synchronized across all 7 `PiAiAdapter` budgets — up to **20 images per turn**, **10 MiB per image**, **42 MiB total request image budget**, and **16,777,216 pixel budget**.
- **Risk-aware upload pipeline**: Images are extracted and validated *before* text prompt trimming (image-bearing history is never silently dropped). STS `UploadTicket` is reused across images, `www.doubao.com` metadata calls run serially with jitter, and only TOS object uploads run with 3-way concurrency plus `(epoch, md5)` deduplication caching and shared abort-on-risk-control.
- **Frontend/UI coding ergonomics**: Image-only turns are supported automatically, and **`image/svg+xml` up to 32 KiB** is decoded directly as UTF-8 XML text into the prompt (larger SVGs return a clear hint to export PNG/WebP). Raster formats `png` / `jpeg` / `jpg` / `webp` are supported; remote `http(s)` URLs are rejected to prevent SSRF, and upload or moderation failures abort the turn explicitly.

---

## ⚠️ Prerequisites (Read First)

**There is exactly one way in: one browser QR sign-in. The Doubao desktop app is not required.**

Clicking 「重新登录」 in the settings card opens a dedicated Chromium profile (`~/.dsh/dsh-doubao-connect-browser-profile`, launched with `--disable-extensions`) on `https://www.doubao.com/chat/`. After QR or phone sign-in, the plugin reads session cookies via CDP, seals them with Windows DPAPI to `%USERPROFILE%\.dsh\dsh-doubao-connect-credentials-browser.dpapi`, and captures the matching web fingerprint to `%USERPROFILE%\.dsh\dsh-doubao-connect-browser-fingerprint.json`. Only sign-in needs a human; all subsequent traffic is direct HTTP.

| Requirement | Notes |
| --- | --- |
| **One QR sign-in** | Without a session, the card shows "not signed in" and the provider is unavailable |
| **Windows x64** | Session sealing relies on Windows DPAPI (via absolute `System32` PowerShell path). **macOS / Linux are not supported** |
| Chrome or Edge installed | Used for sign-in and manual `--verify` slider recovery; default install paths work |
| Available quota | Free accounts connect too, with small limits; task-mode models spend paid membership quota |

---

## Additional Features

- **Seedream image generation** — select 「豆包 生图」 in the model picker to receive generated images inline as Markdown (prefers watermark-free `image_ori_raw` when available).
- **Deep thinking on by default** — non-task models send `need_deep_think: 3`, task models send `10001`; set `DSH_DOUBAO_CONNECT_DEEP_THINK=0` to disable.
- **Read-only quota panel** — displays available quota summary, plan credits (`window_type: 4`), and bonus grants with reset/expiry countdowns; manual refresh + 30-second auto-refresh.
- **Model checklist** — cleanly distinguishes unconfigured (`undefined`, show all) from explicitly empty (`[]`, show none), persisted atomically to `~/.dsh/dsh-doubao-connect.settings.json`.
- **Isolated loopback shim** — binds exclusively to `127.0.0.1` with a per-process shared secret; non-loopback requests are rejected.
- **CLI diagnostics** — `dsh-doubao-connect-doctor` (zero inference quota spent) and `dsh-doubao-connect-probe`.

---

## Compatibility & Verification

### Supported Host Range

| Component | Version |
| --- | --- |
| DeepSeek Harness | `>=0.1.7-rc.1 <0.3.0-0` (verified on `0.2.2-rc.5`) |
| `@earendil-works/pi-ai` | `>=0.85.0 <0.88.0 \|\| >=1.0.0-0 <2.0.0` (host runs `1.7.0`) |
| Node.js | `^22.19.0 \|\| >=24.0.0` |

All official `@deepseek-ai/*` packages are declared as **`peerDependencies`** so the plugin always shares the host's runtime instances.

### Screenshots

![Doubao entries in the model picker](docs/assets/dsh-connect-doubao-settings-section.png)

> Screenshots show the settings card and model picker layout; the current release uses the updated plan-credits + bonus-grants quota view and enables task-mode coding and all-model vision.

---

## Architecture & How It Works

```
DSH (pi-ai provider)
  └─ src/app/adapter & turn/TurnExecutor ──► local loopback shim (127.0.0.1, per-process secret)
                                               └─ src/infra/upstream + upload + account (AccountSession)
                                                    ├─ www.doubao.com (/chat/completion, tool_local, /top/v1)
                                                    └─ tos-*.snssdk.com (3-way concurrent upload, never sends cookie)
```

The codebase enforces a strict unidirectional four-layer architecture (`src/shared/` ← `src/domain/` ← `src/infra/` ← `src/app/` ← `src/index.ts`/`src/bin.ts`, with `src/client/` depending only on `src/shared/`), guarded by `npm run check:arch`.

---

## Installation

```bash
# ① via DSH CLI (recommended)
dsh plugin --profile desktop add dsh-doubao-connect

# ② via npm
npm install -g dsh-doubao-connect
dsh plugin --profile desktop add dsh-doubao-connect

# ③ local development (links the source directory)
dsh plugin --profile desktop add "E:\path\to\dsh-doubao-connect"
```

> Option ③ writes a `link:` dependency — after editing source files, run `npm run build` with no reinstall required.

---

## Command Line

```bash
# End-to-end health check without spending inference quota (6 checks: credentials / identity / account / provider / quota / models)
dsh-doubao-connect-doctor
dsh-doubao-connect-doctor --json

# Capture or refresh web fingerprint (captured automatically on sign-in; run once after upgrading from older releases)
dsh-doubao-connect-doctor --fingerprint

# Risk-control slider recovery (opens the official page in LoginProfile for manual verification, then clears local cooldown)
dsh-doubao-connect-doctor --verify
dsh-doubao-connect-doctor --resume

# Smoke probe (spends one inference request)
dsh-doubao-connect-probe --prompt "hi"
dsh-doubao-connect-probe --prompt "hi" --model 5 --thinking high --json
```

`probe` flags:

```
--prompt <text>              prompt text (default "hi")
--model <key>                model id (e.g. 0, 3, 5, 9, seed-lite-7b)
--thinking <low|mid|high>    reasoning effort
--json                       emit JSON
--timeout <ms>               timeout in ms (default 120000)
```

> `doctor` prints cookie counts only — never raw credential values.

---

## Development

```bash
npm install
npm run typecheck     # node-side and browser-side tsconfigs
npm run check:arch    # full strict four-layer architecture gate
npm run build         # two targets: node (ESM) + browser (CJS)
npm run test          # unit & regression test suite
npm run check:locale  # zh/en locale literal consistency check
npm run check         # all of the above
```

> ⚠️ The browser bundle **must remain CommonJS**: the desktop shell loads it via `<script>` without `type="module"`. `tests/client-bundle-format.test.ts` pins this requirement.

---

## Known Limitations

1. **Non-public upstream interface.** Doubao has no public third-party API; any upstream change can break the plugin without notice.
2. **Windows x64 only.** Session sealing relies on Windows DPAPI (macOS / Linux are not supported). The Doubao desktop app does not need to be installed.
3. **Risk-control sliders cannot be automated.** When `710022004` triggers, a 60-minute local `RiskCircuit` cooldown activates. Run `dsh-doubao-connect-doctor --verify` to complete verification manually in the official page, then run `dsh-doubao-connect-doctor --resume` (or re-sign in from the card).
4. **Vision limits & SSRF guard.** Supports `png` / `jpeg` / `jpg` / `webp` bitmaps and `image/svg+xml` inline text up to 32 KiB; rejects remote `http(s)` image URLs; enforces 10 MiB/image, 20 images/turn, and 64 MiB gateway limits with explicit errors.
5. **No response-side proof of server model routing.** The plugin sends `model_item_key` and the full task-mode request shape, but upstream does not validate unknown keys.
6. **Single account.** Multi-account pooling and daily check-in are planned for Phase 2 (the `AccountSessionProvider` seam is already in place).
7. **Standalone settings file.** Settings persist atomically to `~/.dsh/dsh-doubao-connect.settings.json` rather than host settings due to current host fiber lifecycle constraints.

---

## Disclaimer

For **personal study and research only**.

- By using this plugin you agree to comply with the **Doubao terms of service**;
- Use at your own risk; **the author accepts no liability** for account bans, quota loss, or data consequences;
- This project is **not affiliated with or endorsed by ByteDance, DeepSeek, or the DeepSeek Harness maintainers**;
- Not for commercial use or any purpose beyond personal study.

---

## Acknowledgements

- **dsh-connect-workbuddy** — this plugin borrowed its **design ideas and plugin structure** (loopback shim, provider registration path, settings-card mounting, build and packaging conventions). **All code is an independent implementation**; none of its source was copied.

## Third-party dependencies

| Dependency | Purpose |
| --- | --- |
| `@earendil-works/pi-ai` | model provider runtime (host-provided) |
| `@deepseek-ai/*` | Harness plugin framework (host-provided) |
| `@deepseek-ai/schemastery` | settings schema (host-provided) |

No third-party connector plugin is a runtime dependency.

## License

[MIT](./LICENSE)
