# ThreadVault Implementation Plan

## Phase 0 — Feasibility & Architecture (Completed)
- Verified Node v24.22.2, npm 11.19.1, Flatpak Google Chrome 158.0.8127.107, system fonts.
- Verified `@myriaddreamin/typst.ts` v0.7.0 WASM offline PDF generation, local static fonts, math rendering, multilingual text, repeating table headers, PDF outlines, and link annotations.
- Benchmarked single-compile memory/time (310 pages in 7.3s / 1.05GB RSS) and verified `pdf-lib` merge constraints (`copyPages` drops `/Outlines` and named `/Dests`).
- Documented ADRs in `docs/DECISIONS.md`.

## Phase 1 — WXT Extension Foundation
- Configure `wxt.config.ts` with MV3 manifest, minimal permissions (`storage`, `unlimitedStorage`, `downloads`, `offscreen`, `activeTab`, `scripting`), and CSP (`script-src 'self' 'wasm-unsafe-eval'; object-src 'self';`).
- Bundle static fonts (`public/fonts/`) and Typst compiler WASM (`public/wasm/`).
- Set up IndexedDB persistence (`Dexie.js`) for conversations, jobs, checkpoints, assets, and generated artifacts.
- Scaffold `background.ts`, `offscreen/`, `content.ts`, and React `popup/`.

## Phase 2 — Universal Conversation Model & Data Engine
- Define versioned TypeScript + Zod schemas (`Conversation`, `Message`, `ContentBlock`, `Branch`, `Asset`, `ExportJob`).
- Implement branch reconstruction & topological ordering from ChatGPT `mapping` trees (`src/core/branches/`).
- Implement official ChatGPT `conversations.json` importer, ThreadVault JSON importer, HTML importer, and Markdown importer (`src/adapters/`).
- Implement normalization, asset manifest deduplication, and completeness checks (`src/core/normalization/`).

## Phase 3 — Core Exporters (Markdown, HTML, JSON, ZIP)
- Markdown renderer with YAML frontmatter, GFM tables, LaTeX math, fenced code blocks, citations, and relative asset paths.
- Offline-first HTML renderer with Shiki syntax highlighting (or deterministic offline code styling), KaTeX math CSS/rendering, interactive TOC, search-in-conversation, light/dark themes, print CSS, and DOMPurify sanitization.
- Lossless JSON serializer with round-trip verification (`Import -> JSON -> Import`).
- Streaming ZIP packager using `@zip.js/zip.js` with `export-report.json`, safe paths, and deduplicated `images/` & `attachments/`.

## Phase 4 — Professional Typst PDF Engine
- Implement 4 Typst templates (`classic`, `academic`, `compact`, `developer`) in `src/exporters/pdf/templates.ts` and `templates/pdf/*.typ`.
- Convert normalized `ContentBlock` AST (headings, paragraphs, nested lists, blockquotes, tables, code blocks, math, images, citations, callouts, unsupported blocks) into safe, escaped Typst markup.
- Support page sizes (A4, Letter), portrait/landscape, margins, font sizes, headers/footers, TOC, PDF bookmarks, clickable links, multilingual fallback fonts, and image embedding via `mapShadow`.

## Phase 5 — Large-Conversation Chunking, Assembly & Recovery
- Adaptive message-boundary chunker (`src/services/chunker.ts`).
- IndexedDB chunk checkpointing & retryable chunk runner.
- PDF assembler (`src/exporters/pdf/assembler.ts`) preserving/rebuilding `/Outlines` bookmarks and clickable TOC `/Link` annotations across merged chunks.
- Service-worker restart recovery and Offscreen Document lifecycle management.
- Verification engine comparing source, normalized, exported, and PDF-extracted message counts.

## Phase 6 — Live ChatGPT DOM Adapter
- Versioned ChatGPT DOM extractor (`src/adapters/chatgpt/`) with resilient selectors, code/math/table/image/citation extraction, lazy-load/virtualization detection, optional user-authorized auto-scroll collector, and honest completeness reporting.

## Phase 7 — Production Popup UI
- Clean, fast React popup showing active conversation metadata & completeness, archive file drop/import (JSON/HTML/MD/ZIP), format checkboxes, PDF & advanced settings, live job progress dashboard, export history, cancel/retry/resume controls, and download triggers.

## Phase 8 — QA, Browser Extension Tests, Benchmarks & Docs
- Unit tests (`vitest`) for normalization, branches, importers, exporters, sanitization, round-trips, chunking, recovery, and PDF verification.
- Chrome extension build verification + Playwright tests for extension UI, offscreen/worker export, and stress tests (100 to 10,000 messages / multi-thousand-page targets).
- Complete documentation (`README.md`, `ARCHITECTURE.md`, `DATA_MODEL.md`, `SECURITY.md`, `PRIVACY.md`, `TESTING.md`) and benchmark report.
