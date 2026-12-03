---
status: accepted
date: 2026-12-03
revision: v3 (Red-Team Approved)
---

# ADR-0005: 识图链路风控化、TOS 对象缓存与编码视觉预算对齐

经三轮对抗性审查修正以下 5 条关键设计细节，定稿如下：
1. **拆分三套出站请求头（严防 Cookie 泄露到图床）**：`AccountSession` 提供 3 个独立头构造器——`buildApiHeaders()`（`www.doubao.com/alice/*` 与 `/chat/completion`）、`buildImageXHeaders()`（`www.doubao.com/top/v1`：仅 SigV4 + 网页指纹 `User-Agent`/`Referer`/`sec-ch-ua*`，不含 `last-event-id`/`agw-js-conv`）、`buildTosHeaders()`（`tos-*.snssdk.com`：`Authorization`/`Content-CRC32`/`Content-Type`/`uploadHeader`，**绝不附带 `cookie`**）。
2. **元数据串行 + STS 票据复用 + 仅 TOS 二进制 3 路并发**：`AccountSession` 内缓存 STS `UploadTicket`（有效至 `expired_time - 60s`）；`www.doubao.com` 元数据接口（`prepare_upload`、`ApplyImageUpload`、`CommitImageUpload`、`pre_handle`）串行带微抖动执行，仅 `putObject`（`tos-*.snssdk.com`）允许 3 路并发；整轮共享 `AbortController`，首个 `710022004` 立即熔断并中止其余上传。
3. **只缓存不可变 TOS 对象元数据，每轮重签 `pre_handle` `identifier`**：按 `(epoch, md5)` 建立有界 LRU+TTL 缓存（上限 64 条、30 分钟过期），仅缓存 `{ uri, width, height, format, size }` 跳过 TOS 重传；每轮仍生成新 `identifier = randomUUID()` 并调用 `pre_handle_v2_without_conv`，避免未验证的跨轮 `identifier` 失效导致静默丢图。
4. **先抽图后裁剪 + 数学对齐全部 7 个图片预算字段**：在 `fitPromptToByteBudget` **之前**提取并校验图片，文本裁剪绝不 `JSON.stringify` `image_url` 块，也绝不静默丢弃含图历史消息；本机网关上限设为 **`64 MiB`**，与 `REQUEST_IMAGE_BUDGETS` 全部 7 项对齐（`maxRequestImages: 20`、`requestImageBudgetCount: 20`、`imageOffloadCountQuantum: 20`、`requestImageMaxBytes: 10 MiB`、`maxImageBytes: 10 MiB`、`maxRequestImageBytes: 42 MiB`、`requestImagePixelBudget: 16_777_216`）。
5. **编码视觉增强与格式底线**：允许纯图无字（自动补极简占位文本）；`image/svg+xml` 解码为 UTF-8 文本源码拼入提示词，单文件上限 **32 KiB**（超限明确提示导出 PNG/WebP，避免撑爆 256 KiB 文本上限）；位图维持实测通过的 4 种（`png`/`jpeg`/`jpg`/`webp`），`.gif`/`.bmp` 须先经真机 `smoke-image-upload.mjs` 实测通过再放行；不代爬远程 `http(s)` 外链，失败绝不静默丢图。
