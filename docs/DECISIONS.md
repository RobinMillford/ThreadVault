# Architecture Decision Records — ThreadVault

## ADR-001: PDF Generation Engine — Typst WebAssembly (`@myriaddreamin/typst.ts`)

**Status:** Accepted  
**Date:** 2026-12-04

### Context
ThreadVault requires high-typography, searchable, selectable PDF output with tables, repeating table headers, multi-page code blocks, mathematical formulas, internal/external hyperlinks, table of contents, PDF bookmarks/outlines, and multilingual scripts (English, Bengali, Hindi, Arabic RTL, CJK, Emoji).

### Decision
Use `@myriaddreamin/typst.ts` + `@myriaddreamin/typst-ts-web-compiler` (v0.7.0, Apache-2.0) running locally inside the extension's **Offscreen Document / Web Worker** with `disableDefaultFontAssets()` and locally bundled TTF/OTF fonts in `public/fonts/`.

### Verification Findings (PoC)
- Compiler initializes in ~132ms locally with zero network requests.
- Produces real PDF outlines (`/Outlines`), internal link destinations, external `/URI` annotations, selectable Unicode text, math via STIX Two Math, and repeating table headers.
- Requires `'wasm-unsafe-eval'` in MV3 `content_security_policy.extension_pages`.
- Typst WASM warns on variable fonts (`[wght].ttf`); static TTF/OTF fonts (Open Sans, STIX Two Text, STIX Two Math, Source Code Pro, Droid Sans Devanagari, Droid Arabic Kufi, Droid Sans Fallback, Noto Emoji) are bundled locally for zero-warning compilation, with `NotoSansBengali[wght].ttf` included for Bengali coverage (and tested in verification).

---

## ADR-002: Large-Conversation PDF Assembly — Hybrid Single-Compile & Chunked Outline-Reconstructing Assembly

**Status:** Accepted  
**Date:** 2026-12-04

### Context
PoC benchmarking showed single-document Typst WASM compilation consumes ~438MB RSS for 500 messages (45 pages), ~652MB for 1,500 messages (144 pages), and ~1,056MB for 3,000 messages (310 pages). Because WASM32 has a hard linear memory limit and browser tabs/workers can OOM above ~1.5–2 GB, compiling 5,000–10,000 PDF pages in a single WASM snapshot is unsafe.

Additionally, PoC verification with `pdf-lib` + `pdfjs-dist` proved that naive `PDFDocument.copyPages()` drops PDF Document Outlines (`/Outlines`) and breaks named destinations (`dest: 'b1'`).

### Decision
Implement a **two-mode PDF pipeline**:
1. **Single-document mode** (default up to configurable threshold, e.g., ≤ 600 messages / ≤ 1.2 MB source): compiles the entire document in one Typst pass, preserving native Typst outlines, TOC, and internal links directly.
2. **Chunked assembly mode** (above threshold or when adaptive chunking splits large conversations):
   - Splits at **message boundaries** into adaptive chunks (initial target ~80–150 messages or ~220 KB estimated source) and persists compiled chunk PDFs to IndexedDB checkpoints (`db.chunks`) without retaining chunk binaries in JS arrays.
   - Runs Typst WASM inside a recyclable Web Worker (`RecyclableTypstEngine`, recycling every 8 compiles) and loads heavy script fonts (CJK, Bengali, Devanagari, Arabic, Emoji) on demand per chunk (`detectNeededScriptFonts`).
   - Uses a linear `O(N)` block-per-row TOC with a 5-digit fixed-width page box (`99999` placeholder) so draft and final TOC pagination match up to 99,999 pages.
   - Custom **PDF Assembly Engine** (`src/exporters/pdf/assembler.ts`) built over `pdf-lib` streams chunk PDFs sequentially from IndexedDB, copies pages (disabling `useObjectStreams` above 1,500 pages to minimize JS heap), reconstructs `/Outlines` in the PDF Catalog, rewrites TOC `/Link` annotations to `[targetPageRef, 'XYZ', left, top, null]`, and preserves external `/URI` annotations.

### Consequences
- Verified up to **10,269 PDF pages** (`10,000` messages, 10,001 outlines, 572 MB peak JS heap, 3,227 MB peak RSS) in synthetic Node stress testing.
- Failed chunks record explicit error checkpoints (`failedChunks`) and can be retried/resumed from IndexedDB without rebuilding completed chunks.
- Cross-chunk internal message links (other than TOC → message and external URLs) are not rewritten as internal PDF jumps.

---

## ADR-003: Chrome MV3 Execution Model — Service Worker + Offscreen Document + Web Worker

**Status:** Accepted  
**Date:** 2026-12-04

### Context
Chrome Manifest V3 Service Workers can terminate after ~30 seconds of idle time, lack DOM access, lack `URL.createObjectURL`, and cannot safely host heavy 30MB+ WASM compilation across thousands of pages.

### Decision
- **Popup UI** (`entrypoints/popup/`): Thin React view reading/writing job state in IndexedDB (`Dexie.js`) and sending control messages (`START_EXPORT`, `CANCEL_EXPORT`, `RESUME_EXPORT`, `EXTRACT_ACTIVE_TAB`) to the background service worker. Survives closure completely.
- **Background Service Worker** (`entrypoints/background.ts`): Coordinates job lifecycle, manages `chrome.offscreen`, triggers `chrome.downloads.download()`, and handles job recovery on `chrome.runtime.onStartup` / `onInstalled`.
- **Offscreen Document** (`entrypoints/offscreen/`): Hosts heavy WASM/ZIP/HTML/Markdown export processing (with dedicated Web Workers where needed), writes chunk checkpoints directly to IndexedDB, creates Blob URLs for final downloads, and reports progress back to IndexedDB + runtime messaging.

---

## ADR-004: Conversation Acquisition — Dual-Route Architecture

**Status:** Accepted  
**Date:** 2026-12-04

### Context
Live ChatGPT pages may virtualize/lazy-load messages, change DOM markup over time, or omit non-active branches. Relying on undocumented private APIs or session cookies violates platform terms and security principles.

### Decision
- **Route A (Live Page Adapter)**: User-initiated content script (`entrypoints/content.ts`) with versioned DOM extractors (`src/adapters/chatgpt/`), optional user-authorized scroll-to-load older messages, and explicit completeness reporting (`complete`, `partial`, `unverified`) with clear warnings when virtualization or missing content is detected.
- **Route B (Official Archive & File Importer)**: Supports official ChatGPT `conversations.json` export (including full `mapping` parent-child trees and branches), plus ThreadVault JSON, HTML, and Markdown re-import.
- Both routes feed into a single **Normalization Engine** producing the **Universal Conversation Model** (`schemaVersion: "1.0.0"`).

---

## ADR-005: Security & Privacy Posture

**Status:** Accepted  
**Date:** 2026-12-04

### Decision
- 100% local processing; zero network calls from export/render paths (`connect-src 'none'` / no remote CDN fetches).
- All imported HTML and extracted DOM rich content sanitized via `DOMPurify` with strict allowlists; zero script execution from conversation data.
- ZIP paths sanitized against path traversal (`..`, absolute paths, control characters, duplicate collisions).
- All JSON imports validated with Zod schemas; unknown source fields preserved safely in `metadata` / `sourceMetadata` without executing or rendering raw markup.
