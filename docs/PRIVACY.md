# Privacy Policy — ThreadVault

**Effective Date:** 2026-12-04

ThreadVault is designed as a **local-first, privacy-preserving browser extension**.

## What Data ThreadVault Processes
- Conversation text, metadata, branches, citations, and media references that you explicitly choose to capture from an open ChatGPT tab or import from your local archive files (`.json`, `.zip`, `.html`, `.md`).
- Export preferences and job progress stored locally in your browser's IndexedDB (`threadvault_db`).

## How Data Is Processed
- **100% Local Processing:** Normalization, Markdown/HTML/JSON rendering, ZIP packaging, and Typst WebAssembly PDF compilation execute entirely inside your browser (popup, offscreen document, and local workers).
- **No Backend Servers:** ThreadVault has no server, no telemetry, no analytics, and no external AI APIs. Your conversations are never uploaded or transmitted to third parties by ThreadVault.
- **No Credential Collection:** ThreadVault never reads, extracts, or transmits ChatGPT session tokens, authentication cookies, or account credentials.

## Optional Network Requests
- When capturing a live ChatGPT tab with **Include Images** enabled, ThreadVault may fetch referenced image URLs locally using `credentials: 'omit'` solely so those images can be embedded into your local PDF/HTML/ZIP export. Disabling **Include Images** avoids even these image fetches.
- Official ChatGPT `.zip` or `.json` imports with local assets operate 100% offline.

## Data Retention & Control
- Imported conversations, chunk checkpoints, and generated export files remain only in your local browser IndexedDB until cleared or uninstalled.
