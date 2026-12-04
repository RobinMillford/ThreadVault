# ThreadVault — Complete ChatGPT Conversation Archiver & Multi-Format Exporter

ThreadVault is a local-first Chrome Manifest V3 extension for archiving and exporting complete AI conversations into **typeset PDF (Typst WebAssembly)**, **Markdown**, **offline HTML**, **lossless JSON**, and **ZIP packages**.

## Key Capabilities

- **Dual Acquisition Routes**
  - **Route A — Live ChatGPT Tab Adapter:** User-initiated content script with versioned DOM extractors, optional user-authorized upward auto-scrolling, XSS sanitization, and explicit completeness reporting (`complete`, `partial`, `unverified`).
  - **Route B — Official Archive & File Importer:** Imports official ChatGPT `conversations.json` and `.zip` archives (reconstructing message trees, branches, citations, and local binary assets), plus ThreadVault `.json`, `.html`, and `.md` archives.
- **Flagship Typst WebAssembly PDF Engine**
  - Four templates: `Classic`, `Academic`, `Compact`, and `Developer`.
  - Local bundled static/fallback fonts supporting English, Bengali, Hindi, Arabic (RTL), CJK, Emoji, and STIX Two Math.
  - Repeating table headers, breakable multi-page code blocks, LaTeX-to-Typst math conversion, clickable external links, PDF bookmarks (`/Outlines`), and clickable Table of Contents navigation.
  - Hybrid single-compile and **adaptive chunked compilation + navigation-preserving PDF assembly** with IndexedDB checkpoints and recyclable workers.
- **Multi-Format Exports**
  - **Markdown:** YAML frontmatter, GFM tables, dynamic code fences, LaTeX math, citations, and relative asset paths.
  - **HTML:** Self-contained offline archive with KaTeX MathML, Shiki syntax highlighting, interactive TOC, live search, light/dark theme toggle, and print CSS.
  - **JSON:** Versioned Universal Conversation Model (`schemaVersion: "1.0.0"`) supporting lossless round-trip re-import.
  - **ZIP:** Streaming `@zip.js/zip.js` bundle with selected formats, `export-report.json`, and checksum-deduplicated `images/` and `attachments/`.
- **Reliability & Privacy**
  - Persistent job state and chunk checkpoints in IndexedDB (`Dexie.js`); survives popup closure and supports job cancellation, retry, and startup recovery.
  - 100% local processing with strict MV3 CSP (`script-src 'self' 'wasm-unsafe-eval'; object-src 'self';`), no backend server, and no credential/cookie access.

## Installation (Chrome Unpacked Extension)

1. Install dependencies and build the extension:
   ```bash
   npm install
   npm run build
   ```
2. Open Google Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select:
   ```text
   /home/itsyamin/Codes/ThreadVault/.output/chrome-mv3
   ```
5. Pin **ThreadVault** to the toolbar. Open a ChatGPT conversation or click the extension icon to import an official export `.json`/`.zip`/`.html`/`.md` file.

## Development & Verification Commands

```bash
npm run typecheck   # Strict TypeScript check
npm run lint        # ESLint check across src, entrypoints, tests, scripts
npm test            # Vitest unit & integration tests
npm run build       # Production WXT Chrome MV3 build (.output/chrome-mv3)
npm run zip         # Zipped Chrome extension package (.output/threadvault-*.zip)
node tests/e2e/extension.spec.mjs  # Playwright Chromium unpacked MV3 E2E test
npx jiti scripts/benchmark.ts      # Synthetic stress benchmark (100 - 10,000 msgs)
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Data Model](docs/DATA_MODEL.md)
- [Architecture Decisions (ADRs)](docs/DECISIONS.md)
- [Security](docs/SECURITY.md)
- [Privacy Policy](docs/PRIVACY.md)
- [Testing & Benchmarks](docs/TESTING.md)

## Known Limitations

- **Live DOM Virtualization & Branches:** If ChatGPT's web UI unmounts older turns or hides alternative edited/regenerated branches, live DOM capture cannot retrieve unrendered turns; ThreadVault reports `partial` completeness with warnings and recommends importing the official ChatGPT data export.
- **Bengali Variable Font Notice:** `NotoSansBengali.ttf` is sourced from a variable font file; static Bengali font packaging is recommended in future releases for optimal conjunct glyph shaping in Typst.
- **Large PDF Assembly Memory Ceiling:** Chunk compilation memory stays bounded via IndexedDB checkpoint streaming and 8-compile worker recycling, keeping JS heap under 575 MB even at 10,269 pages; however, final `pdf-lib` assembly + `pdfjs-dist` verification reached 2,647 MB RSS at 5,244 pages and 3,227 MB RSS at 10,269 pages in Node. On memory-constrained browser environments, exports of 5,000–10,000+ pages may hit browser memory limits.
- **Cross-Chunk Inline Links:** In chunked PDF assembly, TOC-to-message links and external URLs are fully functional; cross-chunk links between arbitrary messages are not rewritten as internal PDF jumps.

## Future Recommendations

- Add adapters for Claude, Gemini, and Perplexity export formats reusing the Universal Conversation Model.
- Bundle static Noto Sans Bengali font files instead of variable weight TTFs.
- Stream PDF incremental xref merging (or Origin Private File System temporary chunk storage) so 5,000–10,000+ page assembly avoids holding all `pdf-lib` copied page dictionaries in memory simultaneously.
