# Security Architecture — ThreadVault

## Threat Model & Controls

1. **Zero Remote Code Execution**
   - Extension CSP in `wxt.config.ts`: `script-src 'self' 'wasm-unsafe-eval'; object-src 'self';`.
   - Typst WASM (`typst_ts_web_compiler_bg.wasm`), `pdf.worker.min.mjs`, and all 16 TTF/OTF fonts are bundled locally inside the extension package.
   - Typst remote font fetching is explicitly disabled (`loadFonts(fonts, { assets: false })`).

2. **Untrusted Conversation Input & XSS Prevention**
   - Imported HTML and live-DOM extracted HTML are sanitized through `DOMPurify` (`FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', ...]`, `FORBID_ATTR: ['onerror', 'onload', 'onclick', ...]`).
   - All URLs in links and images are validated via `isSafeHttpOrRelativeUrl()` (`http:`, `https:`, `mailto:`, `#`, or relative paths only — blocking `javascript:`, `vbscript:`, etc.).
   - HTML export escapes all text nodes and attributes (`escapeHtml`) and never inserts conversation strings via unescaped innerHTML or executable script blocks.
   - Typst PDF generation wraps plain text inside Typst string literals (`#("...")`) and `#raw(block: true, "...")` so malicious markup cannot inject Typst code or break compilation.

3. **ZIP Path Traversal Protection**
   - `sanitizeFilename` and `sanitizeZipRelativePath` strip `..`, drive letters, absolute roots, backslashes, and control characters before adding entries to ZIP archives.
   - Duplicate filenames are deduplicated deterministically (`_2`, `_3`, ...).

4. **Schema Validation**
   - Imported ThreadVault JSON payloads pass through Zod v4 schema validation (`validateConversation` / `migrateConversation`) before storage or rendering.

5. **Minimal Chrome Permissions**
   - Permissions requested: `storage`, `unlimitedStorage`, `downloads`, `offscreen`, `activeTab`.
   - Host permissions restricted solely to `https://chatgpt.com/*` and `https://chat.openai.com/*`.
   - External image fetches (when enabled by user) use `credentials: 'omit'` to avoid sending authentication cookies.
