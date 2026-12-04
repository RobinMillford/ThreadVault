# ThreadVault Architecture

ThreadVault is organized into six independent layers that decouple conversation acquisition from normalization, persistent job orchestration, rendering, verification, and download delivery.

## 1. Layered Architecture

```text
+-------------------------------------------------------------------+
|                        Popup UI (React)                           |
|  Conversation selector · Settings · Progress · Export history     |
+---------------------------------+---------------------------------+
                                  | chrome.runtime messages + IndexedDB
+---------------------------------v---------------------------------+
|                 Background Service Worker (MV3)                   |
|  Offscreen lifecycle · Job dispatch · Startup recovery · Downloads|
+----------------+----------------------------------+---------------+
                 |                                  |
+----------------v----------------+ +---------------v---------------+
| Content Script (chatgpt.com)    | | Offscreen Document            |
| Route A: Authorized DOM adapter | | Typst WASM · PDF Assembler    |
+----------------+----------------+ | MD / HTML / JSON / ZIP · PDFjs|
                 |                  +---------------+---------------+
                 +----------------+-----------------+
                                  |
+---------------------------------v---------------------------------+
|                    IndexedDB (Dexie.js)                           |
|  conversations · jobs · chunks (checkpoints) · assets · artifacts |
+-------------------------------------------------------------------+
```

## 2. Core Layers

### Layer 1: Acquisition Engine (`src/adapters/`, `src/acquisition/`)
- **Route A — Live ChatGPT DOM Adapter (`src/adapters/chatgpt/dom-adapter.ts`)**: User-initiated content script with versioned selector strategies (`article[data-testid^="conversation-turn-"]`, `[data-message-author-role]`), optional user-authorized upward scroll loading, XSS sanitization, and explicit completeness detection (`complete`, `partial`, `unverified`). Never accesses undocumented APIs or session cookies.
- **Route B — Official Archive & File Importers (`src/adapters/official-import/`, `html-import/`, `markdown-import/`)**:
  - Official OpenAI `conversations.json` tree parser and `.zip` archive importer (binding local images/attachments).
  - ThreadVault normalized `.json` re-importer.
  - Sanitized `.html` and `.md` archive importers.

### Layer 2: Normalization Engine (`src/core/normalization/`, `src/core/branches/`)
- Parses Markdown (`unified` / `remark-parse` / `remark-gfm` / `remark-math`) and sanitized HTML (`DOMPurify` + DOM traversal) into a uniform `ContentBlock[]` AST.
- Reconstructs full conversation trees and root-to-leaf branches from ChatGPT `mapping` objects (`reconstructBranchesFromMapping`).
- Preserves unknown block types as `unsupported` nodes with `textFallback` and `rawData` rather than dropping content.

### Layer 3: Universal Conversation Model (`src/core/models/`)
- Strongly typed TypeScript interfaces + Zod v4 runtime validation (`schemas.ts`) with schema versioning (`1.0.0`).

### Layer 4: Persistent Job Manager & Storage (`src/storage/`, `src/services/export-runner.ts`)
- Stores conversations, jobs, adaptive chunk checkpoints (`db.chunks`), deduplicated binary assets (`db.assets`), and final export Blobs (`db.artifacts`) in IndexedDB via Dexie.js.
- Background service worker recovers interrupted active jobs on browser/extension startup.

### Layer 5: Export Engines (`src/exporters/`)
- **PDF (`src/exporters/pdf/`)**: Local Typst WASM compiler (`@myriaddreamin/typst-ts-web-compiler` with MV3 CSP static stub shim in `csp-shim.ts`) running inside a recyclable Web Worker (`RecyclableTypstEngine(8)`), on-demand script font loading (`detectNeededScriptFonts`), LaTeX-to-Typst math translator, four templates (`classic`, `academic`, `compact`, `developer`), adaptive message-boundary chunking, streaming IndexedDB chunk assembly, and a `pdf-lib` PDF assembler that reconstructs `/Outlines` bookmarks and clickable TOC `/Link` destinations across chunks.
- **Markdown (`src/exporters/markdown/`)**: Clean GFM Markdown with optional YAML frontmatter, math, citations, and relative asset paths.
- **HTML (`src/exporters/html/`)**: Offline-first HTML5 with KaTeX MathML, Shiki syntax highlighting, interactive TOC, live search, dark/light theme toggle, and print stylesheet.
- **JSON (`src/exporters/json/`)**: Lossless normalized conversation archive supporting full round-trip re-import.
- **ZIP (`src/exporters/zip/`)**: Streaming `@zip.js/zip.js` packager producing selected formats, `export-report.json`, and checksum-deduplicated `images/` and `attachments/`.

### Layer 6: Verification Engine (`src/services/verification.ts`)
- Compares source, normalized, and exported message counts across every selected format.
- Validates generated PDFs via `pdfjs-dist` (page count, selectable text characters, outline bookmark count, external link annotations).
- Blocks job completion if verification fails.
