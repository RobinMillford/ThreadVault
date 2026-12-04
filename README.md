<div align="center">

<img src="docs/assets/threadvault-logo.png" alt="ThreadVault Logo" width="420" />

# ThreadVault

**Local-First ChatGPT Conversation Archiver & Multi-Format Exporter**

[![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Typst WASM](https://img.shields.io/badge/PDF-Typst%20WASM-239DAD)](https://typst.app/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Archive complete ChatGPT conversations locally into **typeset PDF (Typst WebAssembly)**, **Markdown**, **offline HTML**, **lossless JSON**, and **deduplicated ZIP packages** — without backend servers or cookie scraping.

</div>

---

## Overview & Why ThreadVault

Browser "Print to PDF" and naive HTML-to-PDF extensions routinely break on long AI research sessions: code blocks split mid-line, math formulas collapse, tables clip, long threads stall or consume gigabytes of DOM layout memory, and partial captures fail silently.

**ThreadVault** treats conversation export as a reliable, verifiable document pipeline:

- **Completeness first:** Accounts for every accessible message, tree branch, citation, table, math block, code fence, image, and attachment — warning explicitly whenever live DOM capture is partial or unverified, and blocking accidental 0-message exports.
- **Real typesetting:** Compiles PDFs locally inside a dedicated Web Worker using **Typst WebAssembly** with bundled fonts, repeating table headers, PDF outline bookmarks, and clickable Table of Contents links.
- **Crash-resilient exports:** Persists conversations, adaptive chunk checkpoints, and generated blobs in IndexedDB (`Dexie.js`) across popup closures and MV3 service-worker restarts.
- **100% local & privacy-first:** No external backend, no telemetry, and no account cookie/session harvesting.

---

## Key Features

### Dual Acquisition Routes

- **Route A — Live ChatGPT Tab Capture (`chatgpt.com` / `chat.openai.com`)**
  - User-triggered content script supporting multiple selector strategies (`article[data-testid^="conversation-turn-"]`, `[data-message-author-role]`, `[data-turn]`, `[data-message-id]`, search-unit keys, and fallback `<main>` containers).
  - Upward and downward **auto-scroll sweeping** (`autoScrollToLoad`) that incrementally accumulates virtualized/lazy-loaded turns across viewport windows.
  - Cleans Mapbox overlay chrome, turns source pills into structured citations, fetches extensionless/CDN images via magic-byte format validation (`PNG`, `JPEG`, `GIF`, `WebP`, `SVG`), and strips stray UI glyphs (`☑`).
  - Honest completeness badges (`COMPLETE`, `PARTIAL`, `UNVERIFIED`) with archive-import guidance when ChatGPT hides branches or virtualizes turns.
- **Route B — Official Archive & File Importer**
  - Imports official OpenAI `conversations.json` and `.zip` exports — reconstructing full `mapping` trees, edited/regenerated branches, citations, and bundled binary assets offline.
  - Re-imports ThreadVault normalized `.json`, `.html`, and `.md` exports losslessly.

### Multi-Format Exporters

| Format | Key Capabilities |
|---|---|
| **PDF (`.pdf`)** | 4 Typst templates (`Classic`, `Academic`, `Compact`, `Developer`); bundled static & script fonts (Latin, Bengali, Devanagari, Arabic RTL, CJK, Emoji, STIX Two Math); LaTeX-to-Typst math; repeating table headers; breakable code blocks; 2-up carousel photo strips; clickable `/Outlines` bookmarks & TOC jump links; adaptive chunked compilation + `pdf-lib` assembly. |
| **Markdown (`.md`)** | YAML frontmatter metadata, clean GFM tables, dynamic-length code fences, LaTeX math (`$...$` / `$$...$$`), citations, cleaned prose, and `./images/` / `./attachments/` relative paths matching the ZIP layout. |
| **HTML (`.html`)** | Self-contained offline reader (or relative-asset ZIP page) with KaTeX MathML, Shiki syntax highlighting, interactive sidebar TOC, live message search, light/dark theme toggle, collapsible message cards, print CSS, and strict HTML/URL escaping. |
| **JSON (`.json`)** | Versioned Universal Conversation Model (`schemaVersion: "1.0.0"`) validated with Zod v4, preserving tree/branch metadata, citations, and asset manifests for lossless re-import. |
| **ZIP (`.zip`)** | Streaming `@zip.js/zip.js` bundle combining selected formats, traversal-safe filenames, checksum-deduplicated `images/` and `attachments/`, and `export-report.json` with counts and warnings. |

### Safeguards & Verification

- **Large-export safeguard:** Automatically warns in the popup and export report when a conversation has `>= 100` messages or `>= 25` images, offering one-click switching to lightweight formats (`MD / HTML / JSON`), disabling `Include Images`, lowering `Image Quality`, or importing an Official Archive.
- **Post-export verification gate:** Checks message counts across every format, verifies HTML structure/XSS safety, and inspects generated PDFs via `pdfjs-dist` (page count, selectable text characters, outline bookmarks, and link annotations) before marking a job ready.

---

## Architecture Summary

ThreadVault separates acquisition, normalization, persistent orchestration, rendering, and verification across six layers:

```text
+-------------------------------------------------------------------+
|                        Popup UI (React)                           |
|  Conversation selector · Safeguards · Settings · Progress history |
+---------------------------------+---------------------------------+
                                  | chrome.runtime messages + IndexedDB
+---------------------------------v---------------------------------+
|                 Background Service Worker (MV3)                   |
|  Offscreen lifecycle · Job dispatch · Startup recovery · Downloads|
+----------------+----------------------------------+---------------+
                 |                                  |
+----------------v----------------+ +---------------v---------------+
| Content Script (chatgpt.com)    | | Offscreen Document            |
| Route A: Live DOM + Scroll Sweep| | Dedicated PDF Web Worker      |
| & page-accessible image capture | | Typst WASM · PDF Assembler    |
+----------------+----------------+ | MD / HTML / JSON / ZIP · PDFjs|
                 |                  +---------------+---------------+
                 +----------------+-----------------+
                                  |
+---------------------------------v---------------------------------+
|                    IndexedDB (Dexie.js)                           |
|  conversations · jobs · chunks (checkpoints) · assets · artifacts |
+-------------------------------------------------------------------+
```

1. **Acquisition (`src/adapters/`, `src/acquisition/`):** Extracts live ChatGPT DOM turns or imports official `.zip` / `conversations.json` / `.html` / `.md` archives and validates image binaries via magic-byte inspection.
2. **Normalization (`src/core/normalization/`, `src/core/branches/`):** Parses Markdown (`unified` / `remark`) and `DOMPurify`-sanitized HTML into a uniform `ContentBlock[]` AST while preserving unknown blocks safely as `unsupported` nodes.
3. **Universal Conversation Model (`src/core/models/`):** TypeScript types + Zod v4 runtime validation and migrations.
4. **Persistent Job Manager (`src/storage/`, `src/services/export-runner.ts`):** Stores chunk checkpoints, deduplicated asset blobs, and export artifacts in IndexedDB so interrupted exports recover automatically.
5. **Exporters (`src/exporters/`):** Recyclable Typst WASM Web Worker (`RecyclableTypstEngine(8)` with MV3 CSP static stub shim in `csp-shim.ts`), on-demand script font loading, `pdf-lib` chunk assembler, plus Markdown, HTML, JSON, and streaming ZIP generators.
6. **Verification (`src/services/verification.ts`):** Verifies completeness counts, HTML safety, and PDF readability via `pdfjs-dist` before saving final downloads.

### Further Reading

- [Architecture](docs/ARCHITECTURE.md)
- [Data Model](docs/DATA_MODEL.md)
- [Architecture Decisions (ADRs)](docs/DECISIONS.md)
- [Security](docs/SECURITY.md)
- [Privacy Policy](docs/PRIVACY.md)
- [Testing & Benchmarks](docs/TESTING.md)

---

## Quick Install (Pre-Built Chrome Extension Download)

No Node.js or build setup required if you just want to install ThreadVault in Chrome/Chromium:

1. Download [`releases/threadvault-1.0.0-chrome.zip`](releases/threadvault-1.0.0-chrome.zip) from this repository.
2. Unzip/extract `threadvault-1.0.0-chrome.zip` into a permanent folder on your computer (the extracted folder contains `manifest.json`).
3. Open Google Chrome (or Edge / Brave) and go to `chrome://extensions`.
4. Turn on **Developer mode** (top-right switch), click **Load unpacked**, and select the extracted folder.
5. Pin **ThreadVault** to your toolbar, open a conversation on `chatgpt.com` (or click the icon to import an official `.zip` / `.json` export), and export with one click.

---

## Installation (From Source)

ThreadVault is built with [WXT](https://wxt.dev/) + Vite + TypeScript.

### Prerequisites

- **Node.js** `20+` (verified on Node `v24.22.2`)
- **npm** `10+`
- Google Chrome (or Chromium-based browser supporting Manifest V3)

### Build & Load Unpacked Extension

1. Clone the repository and install dependencies:
   ```bash
   git clone <repository-url>
   cd ThreadVault
   npm install
   ```
2. Build the production Manifest V3 extension:
   ```bash
   npm run build
   ```
   (Optional: run `npm run zip` to produce a distributable package under `.output/threadvault-1.0.0-chrome.zip`.)
3. Open Google Chrome and go to `chrome://extensions`.
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the `.output/chrome-mv3` directory inside your cloned repo.
6. Pin **ThreadVault** to your Chrome toolbar.

---

## Usage Guide

### Option A: Capturing a Live ChatGPT Conversation

1. Open an active conversation on `https://chatgpt.com` or `https://chat.openai.com`.
2. Click the **ThreadVault** toolbar icon to open the popup.
3. Keep **Auto-scroll upward to load older visible messages** checked so ThreadVault can sweep across lazy-loaded or virtualized turns.
4. Click **Capture ChatGPT Tab**. Review the extracted message count and completeness badge (`COMPLETE`, `PARTIAL`, or `UNVERIFIED`).
5. Choose your output formats (`PDF`, `Markdown`, `HTML`, `JSON`, `ZIP Package`) and layout options, then click **Export Conversation**.

### Option B: Importing an Official ChatGPT Archive (Recommended for Long Chats)

For **100+ message threads**, edited/regenerated multi-branch chats, or **1,000–10,000+ page exports**, OpenAI's official export is the most reliable source because browser DOM virtualization unmounts far-away messages:

1. Request your data export in ChatGPT (**Settings → Data controls → Export data**).
2. Click **Import Archive** in the ThreadVault popup and select your downloaded `.zip` archive or `conversations.json` (ThreadVault also imports exported `.html` and `.md` archives).
3. Select the imported conversation from the dropdown, adjust PDF/format settings (if memory is constrained on massive image-heavy threads, disable **Include Images** or export **Markdown / HTML / JSON**), and click **Export Conversation**.

---

## Verified Tests & Stress Benchmarks

### Automated Verification

All unit, integration, build, and browser E2E checks in the current workspace pass:

- **`npm run typecheck`** (`tsc --noEmit`): 0 errors
- **`npm run lint`** (`eslint src entrypoints tests scripts`): 0 errors, 0 warnings
- **`npm test`** (`vitest run`): **7 test files, 34 tests passing** (`csp-shim`, `assets`, `normalization`, `dom-adapter`, `exporters`, `pdf`, and `job-recovery` IndexedDB integration tests)
- **`node tests/e2e/extension.spec.mjs`**: Playwright headless Chromium MV3 E2E test loading `.output/chrome-mv3`, importing a `.zip` archive with an image, exporting all 5 formats, inspecting ZIP contents, and verifying popup persistence across close/reopen.

### Large-Conversation Stress Benchmarks (`scripts/benchmark.ts`)

Measured in Node `v24.22.2` using `NodeRecyclableTypstEngine` (recycling the WASM worker every 8 compiles), `fake-indexeddb` streaming chunk checkpoints, dynamic script font loading, and `pdf-lib` + `pdfjs-dist` verification (see [docs/TESTING.md](docs/TESTING.md)):

| Benchmark Case | Messages | Mode | PDF Pages | PDF Size | Outlines | Total Time | Peak RSS | Peak JS Heap | Verified |
|---|---:|---|---:|---:|---:|---:|---:|---:|---|
| `100_msgs` | 100 | `single` | 13 | 0.48 MB | 100 | 2.05 s | 543 MB | 71 MB | PASS |
| `1000_msgs_chunked` | 1,000 | `chunked` | 165 | 1.46 MB | 1,001 | 9.10 s | 843 MB | 123 MB | PASS |
| `5000_msgs_chunked` | 5,000 | `chunked` | 822 | 6.95 MB | 5,001 | 39.65 s | 1,683 MB | 273 MB | PASS |
| `10000_msgs_chunked` | 10,000 | `chunked` | 1,744 | 23.31 MB | 10,001 | 79.97 s | 2,540 MB | 454 MB | PASS |
| `5000plus_pages_ultra` (`--ultra`) | 10,000 | `chunked` | 5,244 | 37.60 MB | 10,001 | 138.99 s | 2,647 MB | 487 MB | PASS |
| `10000_pages_target` (`--10k-pages`) | 10,000 | `chunked` | 10,269 | 52.43 MB | 10,001 | 123.73 s | 3,227 MB | 572 MB | PASS |

---

## Known Limitations

- **Live DOM Virtualization & Hidden Branches:** If ChatGPT unmounts older turns beyond the scroll sweep window or hides alternate branches (`1 / 2`), live DOM extraction reports `partial` completeness with explicit warnings. Use Official ChatGPT Archive Import for guaranteed 100% history.
- **Large PDF Browser Memory Bounds:** While worker recycling and IndexedDB chunk checkpoints keep JS heap bounded (`572 MB` at `10,269` pages in Node), final `pdf-lib` page-tree assembly and `pdfjs-dist` verification reached `2,647 MB` RSS at `5,244` pages and `3,227 MB` RSS at `10,269` pages. Browser tabs/offscreen documents on memory-constrained systems may hit OS or Chromium memory limits on multi-thousand-page PDF exports; Markdown, HTML, JSON, or disabling images provide safe lightweight fallbacks.
- **Bengali Variable Font Shaping:** `public/fonts/NotoSansBengali.ttf` is currently a variable TTF font; static per-weight Bengali font files are recommended in future updates for optimal conjunct glyph shaping in Typst.
- **Cross-Chunk Inline Message Links:** TOC-to-message jump links and external URLs remain clickable across chunked PDF exports, whereas inline links jumping between arbitrary messages across different chunks are not rewritten as internal PDF destinations.

---

## Future Work & Roadmap

ThreadVault's modular adapter and exporter architecture is designed to grow across browsers and AI platforms:

- **Cross-Browser Support:** Add first-class WebExtension builds for **Mozilla Firefox** (adapting background/worker PDF orchestration without Chrome-only `offscreen` APIs), alongside verified packaging for Edge, Brave, and Safari.
- **Additional AI Chatbots & Platforms:** Build live DOM & export-archive adapters for **Claude (`claude.ai`)**, **Google Gemini (`gemini.google.com`)**, **Perplexity (`perplexity.ai`)**, **Grok**, and **DeepSeek**, reusing the same Universal Conversation Model, Typst PDF engine, and multi-format exporters.
- **Static Bengali Font Packaging:** Replace the variable `NotoSansBengali.ttf` file with static per-weight Bengali font files for improved Typst conjunct shaping.
- **Streaming PDF XRef Assembly:** Move chunk assembly toward incremental/OPFS-backed PDF merging to reduce peak RSS memory on 5,000–10,000+ page browser exports.

---

## Contributing

Contributions, bug reports, and adapter extensions (e.g., Claude, Gemini, Perplexity) are welcome.

Before opening a pull request, please ensure all checks pass locally:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

For end-to-end verification in unpacked Chromium MV3:

```bash
node tests/e2e/extension.spec.mjs
```

---

## License

Licensed under the [MIT License](LICENSE).
