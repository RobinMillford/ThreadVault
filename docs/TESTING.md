# Testing & Benchmark Report — ThreadVault

## 1. Automated Test Suite (`Vitest`)

Executed via `npm test` (`vitest run`, `jsdom` + `fake-indexeddb`) — **6 test files, 20 tests passing**:

- **`tests/unit/csp-shim.test.ts` (3 tests):**
  - Verifies static dummy stub mapping in `src/exporters/pdf/csp-shim.ts` and confirms unexpected dynamic `Function(...)` strings are rejected.
  - Validates `transformTypstCompilerModuleSource` against the actual bundled `@myriaddreamin/typst-ts-web-compiler` module and ensures signature drift throws at build time.
  - Verifies on-demand script font detection (`detectNeededScriptFonts`) for Latin, Bengali, Devanagari, Arabic, CJK, and Emoji.
- **`tests/unit/normalization.test.ts` (4 tests):**
  - Official ChatGPT `mapping` tree parsing, branch reconstruction, active vs all branch selection, timestamps, citations, math/tables/code, unsupported block retention, path-traversal filename sanitization.
  - ThreadVault JSON schema validation & migration.
  - LaTeX delimiter normalization (`\( ... \)` / `\[ ... \]`) preserving fenced code blocks.
  - `DOMPurify` script and inline event-handler stripping.
- **`tests/unit/exporters.test.ts` (4 tests):**
  - Lossless JSON export + re-import round-trip equality.
  - Markdown export (YAML frontmatter, code, math, tables) + Markdown re-import.
  - Offline HTML export (KaTeX MathML, Shiki highlighting, TOC, live search) + HTML re-import.
  - Streaming ZIP packaging with checksum deduplication, `export-report.json`, missing-asset reporting, and ZIP path-traversal sanitization.
- **`tests/unit/pdf.test.ts` (2 tests):**
  - All 4 PDF templates (`classic`, `academic`, `compact`, `developer`) with embedded PNG image (`mapShadow`), math, tables, multilingual text (English, Bengali, Hindi, Arabic RTL, CJK, Emoji), clickable links, and `pdfjs-dist` verification.
  - Chunked PDF compilation + `pdf-lib` `/Outlines` reconstruction and internal TOC `/Dest` jump annotations.
- **`tests/unit/dom-adapter.test.ts` (3 tests):**
  - ChatGPT DOM extraction, code language parsing without UI chrome (`Copy code`), XSS/script & `javascript:` URL sanitization.
  - Partial extraction, non-contiguous turn gap detection, and Official Archive fallback recommendation.
  - Branch switcher (`1 / 2`), collapsed `"Continue generating"` controls, and `[data-message-id]` fallback strategy.
- **`tests/integration/job-recovery.test.ts` (4 tests):**
  - End-to-end `runExportJob` lifecycle across all 5 formats (`pdf`, `markdown`, `html`, `json`, `zip`) persisted in IndexedDB.
  - Interruption recovery using pre-existing IndexedDB `JobChunkRecord` checkpoints without rebuilding completed chunks.
  - Cooperative job cancellation.
  - Failed chunk error/checkpoint recording (`failedChunks`, `status: 'failed'`) and clean resume without rebuilding completed chunks.

## 2. Chrome MV3 Extension Browser E2E (`Playwright` + Chromium 159)

Executed via `node tests/e2e/extension.spec.mjs` loading `.output/chrome-mv3/`:
- Loaded unpacked extension in Chromium with strict CSP (`script-src 'self' 'wasm-unsafe-eval'; object-src 'self';`).
- Imported an official ChatGPT `.zip` archive containing `conversations.json` and an embedded PNG image (`file-e2e-img-1.png`) via popup file picker (`Assets: 1 / 1`).
- Exported PDF, Markdown, HTML, JSON, and ZIP through MV3 Background Service Worker -> Offscreen Document -> Dedicated Web Worker (`pdf.worker`) -> Typst WASM -> `pdfjs-dist` verification -> `chrome.downloads.download()`.
- Inspected the exported ZIP artifact in IndexedDB to confirm presence of `conversation.pdf`, `conversation.md`, `conversation.html`, `conversation.json`, `images/file-e2e-img-1.png`, and `export-report.json`.
- Closed and reopened popup to verify persisted job state (`Verified: PASS`, `Download Files (5)`), zero console/page errors.

## 3. Large-Conversation Stress Benchmarks (`scripts/benchmark.ts`)

Measured in Node v24.22.2 using `NodeRecyclableTypstEngine` (recycling the WASM worker thread every 8 compiles), `fake-indexeddb` streaming chunk checkpoints, dynamic script font loading, and `pdf-lib` + `pdfjs-dist` verification:

| Benchmark Case | Messages | Mode | PDF Pages | PDF Size | Outlines | Total Time | Peak RSS | Peak JS Heap | Verified |
|---|---:|---|---:|---:|---:|---:|---:|---:|---|
| `100_msgs` | 100 | `single` | 13 | 0.48 MB | 100 | 2.05 s | 543 MB | 71 MB | PASS |
| `1000_msgs_chunked` | 1,000 | `chunked` | 165 | 1.46 MB | 1,001 | 9.10 s | 843 MB | 123 MB | PASS |
| `5000_msgs_chunked` | 5,000 | `chunked` | 822 | 6.95 MB | 5,001 | 39.65 s | 1,683 MB | 273 MB | PASS |
| `10000_msgs_chunked` | 10,000 | `chunked` | 1,744 | 23.31 MB | 10,001 | 79.97 s | 2,540 MB | 454 MB | PASS |
| `5000plus_pages_ultra` (`--ultra`) | 10,000 | `chunked` | 5,244 | 37.60 MB | 10,001 | 138.99 s | 2,647 MB | 487 MB | PASS |
| `10000_pages_target` (`--10k-pages`) | 10,000 | `chunked` | 10,269 | 52.43 MB | 10,001 | 123.73 s | 3,227 MB | 572 MB | PASS |

Note: At 10,269 PDF pages (`10000_pages_target`), peak JS heap remained 572 MB, while peak process RSS reached 3,227 MB during final `pdf-lib` page assembly and `pdfjs-dist` verification. On memory-constrained browser tabs/systems, multi-thousand-page PDF exports depend on available OS/browser memory.

Raw JSON outputs are stored in:
- `tests/stress/output/benchmark-results.json`
- `tests/stress/output/benchmark-ultra-results.json`
- `tests/stress/output/benchmark-10k-results.json`
