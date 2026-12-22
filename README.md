<div align="center">

<img src="docs/assets/threadvault-logo.png" alt="ThreadVault Logo" width="420" />

# ThreadVault

**Local-First ChatGPT Conversation Archiver & Multi-Format Exporter**

[![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/)
[![Firefox MV2](https://img.shields.io/badge/Firefox-Add--on-FF7139?logo=firefoxbrowser&logoColor=white)](https://extensionworkshop.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Typst WASM](https://img.shields.io/badge/PDF-Typst%20WASM-239DAD)](https://typst.app/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Archive complete ChatGPT conversations locally into **typeset PDF (Typst WASM)**, **Markdown**, **offline HTML**, **lossless JSON**, and **deduplicated ZIP packages** — no servers, no telemetry, no cookie scraping.

</div>

---

## Install Release Build (No Coding Required)

Download the pre-built `.zip` for your browser from [`releases/`](releases/) — **no Node.js, build tools, or unzipping needed**.

### Chrome (also try on Edge / Brave)

1. Download [`releases/threadvault-1.0.0-chrome.zip`](releases/threadvault-1.0.0-chrome.zip) — **leave it zipped**.
2. Open `chrome://extensions` (`edge://extensions` on Edge, `brave://extensions` on Brave).
3. Turn on **Developer mode** (top-right toggle).
4. **Drag and drop** `threadvault-1.0.0-chrome.zip` straight onto the extensions page (**Drop to install**).
5. Pin **ThreadVault** from the puzzle-piece toolbar icon.

> **Good to know:** When you drop a `.zip`, Chrome unpacks it into a **temporary OS folder** behind the scenes. If your computer clears temp files later (common on macOS) and the extension stops opening — or if Edge/Brave rejects the drop — simply **unzip** the file into a permanent folder containing `manifest.json`, click **Load unpacked**, and select that folder instead. Keep that folder; deleting/moving it removes the extension.

### Firefox

1. Download [`releases/threadvault-1.0.0-firefox.zip`](releases/threadvault-1.0.0-firefox.zip) — **leave it zipped**.
2. Open `about:debugging#/runtime/this-firefox` in the address bar.
3. Click **Load Temporary Add-on…** and select `threadvault-1.0.0-firefox.zip` directly (if the picker hides `.zip` files, switch the filter to **All Files** — or unzip and pick `manifest.json` as a fallback).
4. Pin **ThreadVault** from the toolbar Extensions menu.

> **Firefox note:** Standard Firefox removes temporary add-ons when you close the browser. To use ThreadVault again, repeat steps 2–3 with the same `.zip` file. Permanent unsigned installs require **Firefox Developer Edition** or **Nightly** with `xpinstall.signatures.required` set to `false` in `about:config`.

---

## How to Use

- **Live ChatGPT tab:** Open a chat on `chatgpt.com` or `chat.openai.com`, click **ThreadVault**, keep **Auto-scroll upward** checked if needed, click **Capture ChatGPT Tab**, verify the completeness badge (`COMPLETE`, `PARTIAL`, or `UNVERIFIED`), pick formats, and click **Export Conversation**.
- **Official archive (best for 100+ message or multi-branch chats):** Export your data from ChatGPT (**Settings → Data controls → Export data**), click **Import Archive** in ThreadVault, select the `.zip` or `conversations.json` (`.html` and `.md` exports also work), choose formats, and export.

---

## Key Features

### Capture & Parsing

- **Live ChatGPT API + DOM fallback:** Attempts lossless live conversation API capture first (including Team account headers), falling back seamlessly to DOM scraping with `MutationObserver` + gap-backtracking auto-scroll sweep for virtualized/lazy-loaded turns.
- **Full prose & clean text:** Preserves multi-section prose around nested cards, separates/strips glued file badges (e.g. `.pdfPDF` → `.pdf`), removes standalone `+1`/`+2` citation pills, enforces word-boundary spacing around link/source pills, uses image alt text for ToC snippets, and validates extensionless/CDN images via magic bytes (`PNG`, `JPEG`, `GIF`, `WebP`, `SVG`).
- **Official archive import:** Reconstructs full `mapping` trees, edited/regenerated branches, citations, and bundled assets offline; re-imports ThreadVault `.json`, `.html`, and `.md` exports losslessly.
- **Safeguards & crash recovery:** Persists conversations, adaptive chunk checkpoints, and artifacts in IndexedDB (`Dexie.js`). Warns on large exports (`>= 100` messages or `>= 25` images), blocks accidental 0-message exports, and verifies counts, HTML safety, and PDF readability (`pdfjs-dist`) before download.

### Multi-Format Exporters

| Format | Highlights |
|---|---|
| **PDF (`.pdf`)** | 4 Typst templates (`Classic`, `Academic`, `Compact`, `Developer`); bundled multi-script fonts (Latin, Bengali, Devanagari, Arabic RTL, CJK, Emoji, STIX Two Math); LaTeX-to-Typst math; repeating table headers with zebra striping; orphan prevention for compact tables & short citation blocks; aspect-ratio-aware tall screenshot scaling (up to `44em` / `78%` width); clean cover dates & word-boundary running headers; deduplicated citations; clickable `/Outlines` bookmarks & TOC links; chunked compilation + `pdf-lib` assembly. |
| **Markdown (`.md`)** | YAML frontmatter, GFM tables, dynamic-length code fences, LaTeX math, single message timestamp, auto Table of Contents for `>= 8` messages, cleaned/deduplicated citations, and relative `./images/` & `./attachments/` paths. |
| **HTML (`.html`)** | Self-contained offline reader (or relative-asset ZIP page) with KaTeX MathML, Shiki highlighting, sidebar TOC, live search, **All / User / Assistant** role filters, light/dark toggle, collapsible cards, >10 MB standalone image notice, cleaned/deduplicated citations, print CSS, and strict escaping. |
| **JSON (`.json`)** | Versioned Universal Conversation Model (`schemaVersion: "1.0.0"`) validated with Zod v4, preserving branch metadata, citations, and asset manifests. |
| **ZIP (`.zip`)** | Streaming `@zip.js/zip.js` bundle with traversal-safe filenames, checksum-deduplicated `images/` & `attachments/`, `level: 0` store mode for pre-compressed media/archives, `README.txt`, `checksums.sha256`, and cleaned `export-report.json`. |

---

## Build From Source

Requires **Node.js `20+`** and **npm `10+`**. Built with [WXT](https://wxt.dev/) + Vite + TypeScript.

```bash
git clone <repository-url>
cd ThreadVault
npm install

npm run build          # Chrome MV3 -> .output/chrome-mv3
npm run build:firefox  # Firefox MV2 -> .output/firefox-mv2
npm run zip:all        # Build both distributable .zip packages in .output/
```

Load `.output/chrome-mv3` via `chrome://extensions` (**Load unpacked**), or load `.output/threadvault-1.0.0-firefox.zip` via `about:debugging#/runtime/this-firefox` (**Load Temporary Add-on…**).

---

## Architecture & Docs

ThreadVault separates acquisition (`src/adapters/`, `src/acquisition/`), normalization (`src/core/normalization/`), Zod-validated models (`src/core/models/`), IndexedDB job checkpoints (`src/storage/`, `src/services/export-runner.ts`), exporters (`src/exporters/` — recyclable Typst WASM Web Worker in Chrome, background runner in Firefox), and post-export verification (`src/services/verification.ts`).

- [Architecture](docs/ARCHITECTURE.md) · [Data Model](docs/DATA_MODEL.md) · [Decisions (ADRs)](docs/DECISIONS.md) · [Security](docs/SECURITY.md) · [Privacy](docs/PRIVACY.md) · [Testing & Benchmarks](docs/TESTING.md)

---

## Tests & Benchmarks

```bash
npm run typecheck                  # 0 errors
npm run lint                       # 0 errors, 0 warnings
npm test                           # 8 test files, 59 tests passing
node tests/e2e/extension.spec.mjs  # Playwright Chromium MV3 E2E test
```

Stress benchmarks (`scripts/benchmark.ts`, Node `v24.22.2`, worker recycled every 8 compiles — full details in [docs/TESTING.md](docs/TESTING.md)):

| Case | Messages | PDF Pages | Size | Time | Peak RSS | Peak Heap |
|---|---:|---:|---:|---:|---:|---:|
| `100_msgs` | 100 | 13 | 0.48 MB | 2.05 s | 543 MB | 71 MB |
| `1000_msgs_chunked` | 1,000 | 165 | 1.46 MB | 9.10 s | 843 MB | 123 MB |
| `5000_msgs_chunked` | 5,000 | 822 | 6.95 MB | 39.65 s | 1,683 MB | 273 MB |
| `10000_msgs_chunked` | 10,000 | 1,744 | 23.31 MB | 79.97 s | 2,540 MB | 454 MB |
| `5000plus_pages_ultra` | 10,000 | 5,244 | 37.60 MB | 138.99 s | 2,647 MB | 487 MB |
| `10000_pages_target` | 10,000 | 10,269 | 52.43 MB | 123.73 s | 3,227 MB | 572 MB |

---

## Limitations & Roadmap

- **DOM virtualization & hidden branches:** Live capture warns `PARTIAL` if ChatGPT unmounts older turns or hides alternate branches; use Official Archive import for 100% history.
- **Firefox MV2 note:** The Chrome-only `offscreen` entrypoint is skipped in Firefox builds.
- **Multi-thousand-page PDF RAM:** Peak RSS reached 2.6–3.2 GB in Node at 5k–10k pages; use lightweight formats (`MD`/`HTML`/`JSON`) or disable images on low-memory machines.
- **Font & link polish:** Replace variable `NotoSansBengali.ttf` with static weights for improved conjunct shaping, add incremental/OPFS PDF merging, and support cross-chunk inline message links.
- **More platforms:** Planned adapters for Claude, Gemini, Perplexity, Grok, and DeepSeek.

---

## Contributing & License

Run `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` before opening a PR.

Licensed under the [MIT License](LICENSE).
