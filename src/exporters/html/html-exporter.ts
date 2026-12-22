import katex from 'katex';
import { createHighlighterCoreSync, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import githubLight from '@shikijs/themes/github-light';
import githubDark from '@shikijs/themes/github-dark';
import langTs from '@shikijs/langs/typescript';
import langJs from '@shikijs/langs/javascript';
import langPy from '@shikijs/langs/python';
import langBash from '@shikijs/langs/bash';
import langJson from '@shikijs/langs/json';
import langHtml from '@shikijs/langs/html';
import langCss from '@shikijs/langs/css';
import langSql from '@shikijs/langs/sql';
import langRust from '@shikijs/langs/rust';
import langGo from '@shikijs/langs/go';
import langYaml from '@shikijs/langs/yaml';
import langMd from '@shikijs/langs/markdown';
import langCpp from '@shikijs/langs/cpp';
import langJava from '@shikijs/langs/java';

import type {
  ContentBlock,
  Conversation,
  InlineNode,
  Message,
} from '../../core/models/conversation';
import type { ExportSettings } from '../../core/models/settings';
import { filterConversationForSelection } from '../../core/branches/branch-builder';
import {
  cleanCitationLabel,
  cleanExtractedProseText,
  cleanTitleOrHeadingText,
  deduplicateCitationsAgainstBody,
} from '../../core/normalization/html-parser';
import { extractConciseMessageTitleSnippet } from '../../core/normalization/markdown-parser';
import type { StoredAssetRecord } from '../../storage/database';
import { isSafeHttpOrRelativeUrl } from '../../utils/path';
import { resolveBundleAssetPaths } from '../zip/asset-paths';

let cachedHighlighter: HighlighterCore | null = null;

function getHighlighter(): HighlighterCore {
  if (!cachedHighlighter) {
    cachedHighlighter = createHighlighterCoreSync({
      themes: [githubLight, githubDark],
      langs: [
        langTs,
        langJs,
        langPy,
        langBash,
        langJson,
        langHtml,
        langCss,
        langSql,
        langRust,
        langGo,
        langYaml,
        langMd,
        langCpp,
        langJava,
      ],
      engine: createJavaScriptRegexEngine(),
    });
  }
  return cachedHighlighter;
}

const SUPPORTED_LANG_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  typescript: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  javascript: 'javascript',
  py: 'python',
  python: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  bash: 'bash',
  json: 'json',
  html: 'html',
  xml: 'html',
  css: 'css',
  sql: 'sql',
  rs: 'rust',
  rust: 'rust',
  go: 'go',
  golang: 'go',
  yml: 'yaml',
  yaml: 'yaml',
  md: 'markdown',
  markdown: 'markdown',
  c: 'cpp',
  cpp: 'cpp',
  'c++': 'cpp',
  java: 'java',
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function resolveAssetHref(
  assetId: string | undefined,
  fallbackSrc: string | undefined,
  bundlePaths: Map<string, string>,
  assetBinaries: Map<string, StoredAssetRecord> | undefined,
  standalone: boolean,
): string {
  if (assetId) {
    if (standalone && assetBinaries) {
      const bin = assetBinaries.get(assetId);
      if (bin && bin.bytes.byteLength > 0 && bin.bytes.byteLength <= 10 * 1024 * 1024) {
        return `data:${bin.mimeType};base64,${uint8ToBase64(bin.bytes)}`;
      }
    }
    const rel = bundlePaths.get(assetId);
    if (rel) {
      return `./${rel}`;
    }
  }
  if (fallbackSrc && isSafeHttpOrRelativeUrl(fallbackSrc)) {
    return fallbackSrc;
  }
  return '';
}

function renderMathHtml(latex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(latex, {
      displayMode,
      output: 'mathml',
      throwOnError: false,
      strict: false,
    });
  } catch {
    return `<code class="tv-math-fallback">${escapeHtml(latex)}</code>`;
  }
}

function renderInlinesHtml(
  inlines: InlineNode[],
  bundlePaths: Map<string, string>,
  assetBinaries: Map<string, StoredAssetRecord> | undefined,
  standalone: boolean,
  includeImages: boolean,
): string {
  return inlines
    .map((node) => {
      switch (node.type) {
        case 'text': {
          if (node.code) return `<code>${escapeHtml(node.text)}</code>`;
          let html = escapeHtml(cleanExtractedProseText(node.text));
          if (!html) return '';
          if (node.bold) html = `<strong>${html}</strong>`;
          if (node.italic) html = `<em>${html}</em>`;
          if (node.strikethrough) html = `<del>${html}</del>`;
          return html;
        }
        case 'link': {
          const href = isSafeHttpOrRelativeUrl(node.href) ? escapeHtml(node.href) : '#';
          const title = node.title ? ` title="${escapeHtml(cleanExtractedProseText(node.title))}"` : '';
          return `<a href="${href}" target="_blank" rel="noopener noreferrer"${title}>${escapeHtml(
            cleanExtractedProseText(node.text),
          )}</a>`;
        }
        case 'math':
          return renderMathHtml(node.latex, false);
        case 'image': {
          const alt = cleanExtractedProseText(node.alt ?? '');
          if (!includeImages) return `<span>[Image omitted: ${escapeHtml(alt || 'image')}]</span>`;
          const src = resolveAssetHref(node.assetId, node.src, bundlePaths, assetBinaries, standalone);
          if (!src) return `<span>[Image: ${escapeHtml(alt || 'unavailable')}]</span>`;
          return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy" />`;
        }
        case 'citation':
          return `<sup class="tv-citation-ref">[${escapeHtml(cleanCitationLabel(node.label))}]</sup>`;
        case 'break':
          return '<br />';
      }
    })
    .join('');
}

function renderCodeHtml(code: string, language?: string): string {
  const normLang = language ? SUPPORTED_LANG_MAP[language.toLowerCase()] : undefined;
  if (normLang && code.length <= 40000) {
    try {
      const hl = getHighlighter();
      const light = hl.codeToHtml(code, { lang: normLang, theme: 'github-light' });
      return `<div class="tv-code-wrap"><div class="tv-code-lang">${escapeHtml(language ?? normLang)}</div>${light}</div>`;
    } catch {
      // Fallback below
    }
  }
  const langLabel = language ? `<div class="tv-code-lang">${escapeHtml(language)}</div>` : '';
  return `<div class="tv-code-wrap">${langLabel}<pre><code>${escapeHtml(code)}</code></pre></div>`;
}

function renderBlockHtml(
  block: ContentBlock,
  bundlePaths: Map<string, string>,
  assetBinaries: Map<string, StoredAssetRecord> | undefined,
  standalone: boolean,
  includeImages: boolean,
): string {
  switch (block.type) {
    case 'paragraph':
      return `<p>${renderInlinesHtml(block.inlines, bundlePaths, assetBinaries, standalone, includeImages)}</p>`;
    case 'heading':
      return `<h${block.level}>${renderInlinesHtml(block.inlines, bundlePaths, assetBinaries, standalone, includeImages)}</h${block.level}>`;
    case 'code':
      return renderCodeHtml(block.code, block.language);
    case 'math':
      return `<div class="tv-math-block">${renderMathHtml(block.latex, block.display)}</div>`;
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      const startAttr = block.ordered && block.start && block.start !== 1 ? ` start="${block.start}"` : '';
      const items = block.items
        .map((item) => {
          const check =
            typeof item.checked === 'boolean'
              ? `<input type="checkbox" disabled ${item.checked ? 'checked' : ''} /> `
              : '';
          const inner = item.blocks
            .map((b) => renderBlockHtml(b, bundlePaths, assetBinaries, standalone, includeImages))
            .join('');
          return `<li>${check}${inner}</li>`;
        })
        .join('');
      return `<${tag}${startAttr}>${items}</${tag}>`;
    }
    case 'blockquote':
      return `<blockquote>${block.blocks
        .map((b) => renderBlockHtml(b, bundlePaths, assetBinaries, standalone, includeImages))
        .join('')}</blockquote>`;
    case 'table': {
      const thead =
        block.headers.length > 0
          ? `<thead><tr>${block.headers
              .map(
                (cell, i) =>
                  `<th style="text-align:${block.alignments?.[i] ?? 'left'}">${renderInlinesHtml(
                    cell,
                    bundlePaths,
                    assetBinaries,
                    standalone,
                    includeImages,
                  )}</th>`,
              )
              .join('')}</tr></thead>`
          : '';
      const tbody = `<tbody>${block.rows
        .map(
          (row) =>
            `<tr>${row
              .map(
                (cell, i) =>
                  `<td style="text-align:${block.alignments?.[i] ?? 'left'}">${renderInlinesHtml(
                    cell,
                    bundlePaths,
                    assetBinaries,
                    standalone,
                    includeImages,
                  )}</td>`,
              )
              .join('')}</tr>`,
        )
        .join('')}</tbody>`;
      return `<div class="tv-table-scroll"><table>${thead}${tbody}</table></div>`;
    }
    case 'image': {
      const alt = cleanExtractedProseText(block.alt ?? '');
      if (!includeImages) {
        return `<figure class="tv-image-missing"><figcaption>Image omitted: ${escapeHtml(
          alt || 'image',
        )}</figcaption></figure>`;
      }
      const src = resolveAssetHref(block.assetId, block.src, bundlePaths, assetBinaries, standalone);
      if (!src) {
        return `<figure class="tv-image-missing"><figcaption>Image unavailable: ${escapeHtml(
          alt || block.src || block.assetId || 'unknown',
        )}</figcaption></figure>`;
      }
      const oversizedBin = standalone && block.assetId ? assetBinaries?.get(block.assetId) : undefined;
      const oversizedNote =
        oversizedBin && oversizedBin.bytes.byteLength > 10 * 1024 * 1024 && !src.startsWith('data:')
          ? ' (exceeds 10 MB standalone embed limit; kept as external/relative reference)'
          : '';
      const cap = alt || oversizedNote ? `<figcaption>${escapeHtml(alt + oversizedNote)}</figcaption>` : '';
      return `<figure><img src="${escapeHtml(src)}" alt="${escapeHtml(
        alt,
      )}" loading="lazy" />${cap}</figure>`;
    }
    case 'attachment': {
      const href = resolveAssetHref(
        block.assetId,
        block.url,
        bundlePaths,
        assetBinaries,
        standalone,
      );
      if (href) {
        return `<div class="tv-attachment"><a href="${escapeHtml(href)}" download="${escapeHtml(
          block.filename,
        )}">📎 ${escapeHtml(block.filename)}</a></div>`;
      }
      return `<div class="tv-attachment">📎 ${escapeHtml(block.filename)} (not bundled)</div>`;
    }
    case 'callout': {
      const title = block.title
        ? `<div class="tv-callout-title">${escapeHtml(cleanExtractedProseText(block.title))}</div>`
        : '';
      return `<aside class="tv-callout">${title}${block.blocks
        .map((b) => renderBlockHtml(b, bundlePaths, assetBinaries, standalone, includeImages))
        .join('')}</aside>`;
    }
    case 'thematic_break':
      return '<hr />';
    case 'unsupported':
      return `<aside class="tv-unsupported"><strong>[${escapeHtml(block.rawType)}]</strong> <pre>${escapeHtml(
        block.textFallback,
      )}</pre></aside>`;
  }
}

function summarizeMessageTitle(msg: Message, index: number): string {
  const role = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : 'Other';
  const snippet = extractConciseMessageTitleSnippet(msg, 48);
  return `#${index + 1} ${role}${snippet ? `: ${snippet}` : ''}`;
}

export function exportToHtml(
  conversation: Conversation,
  settings: ExportSettings,
  assetBinaries?: Map<string, StoredAssetRecord>,
): { html: string; exportedMessageCount: number } {
  const scoped = filterConversationForSelection(conversation, settings.advanced);
  const messages = scoped.messages;
  const standalone = settings.html.standalone;
  const includeImages = settings.pdf.includeImages;
  const { zipPathByAssetId: bundlePaths } = resolveBundleAssetPaths(
    scoped.assets,
    assetBinaries,
    {
      includeAttachments: settings.advanced.includeAttachments,
      includeImages,
    },
  );
  const cleanTitle = cleanTitleOrHeadingText(conversation.title) || conversation.title;

  const tocItems: string[] = [];
  const messageCards: string[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const anchor = `msg-${i + 1}`;
    const summary = summarizeMessageTitle(msg, i);
    tocItems.push(`<li><a href="#${anchor}">${escapeHtml(summary)}</a></li>`);

    const roleLabel =
      msg.role === 'user'
        ? 'User'
        : msg.role === 'assistant'
          ? msg.modelSlug
            ? `Assistant · ${msg.modelSlug}`
            : 'Assistant'
          : msg.authorRole ?? 'Other';

    const numStr = settings.pdf.includeMessageNumbers ? `<span class="tv-msg-num">#${i + 1}</span>` : '';
    const tsStr =
      settings.pdf.includeTimestamps && msg.timestamp
        ? `<time class="tv-timestamp" datetime="${escapeHtml(msg.timestamp)}">${escapeHtml(
            msg.timestamp,
          )}</time>`
        : '';

    const renderedBlocks = msg.blocks
      .map((b) => renderBlockHtml(b, bundlePaths, assetBinaries, standalone, includeImages))
      .filter((chunk) => chunk.trim().length > 0 && chunk !== '<p></p>');
    const bodyHtml =
      renderedBlocks.length > 0
        ? renderedBlocks.join('\n')
        : msg.rawText
          ? `<p>${escapeHtml(cleanExtractedProseText(msg.rawText))}</p>`
          : msg.attachments.length > 0
            ? `<p>${escapeHtml(
                `[Attachment: ${msg.attachments
                  .map((id) => scoped.assets.find((a) => a.id === id)?.filename ?? id)
                  .join(', ')}]`,
              )}</p>`
            : '';

    const uniqueCitations = settings.pdf.includeCitations
      ? deduplicateCitationsAgainstBody(msg.citations, msg.blocks)
      : [];
    const citationsHtml =
      uniqueCitations.length > 0
        ? `<div class="tv-citations"><strong>Citations</strong><ul>${uniqueCitations
            .map((c) => {
              const label = escapeHtml(cleanCitationLabel(c.title || c.url || c.snippet || c.id));
              if (c.url && isSafeHttpOrRelativeUrl(c.url)) {
                return `<li><a href="${escapeHtml(c.url)}" target="_blank" rel="noopener noreferrer">${label}</a></li>`;
              }
              return `<li>${label}</li>`;
            })
            .join('')}</ul></div>`
        : '';

    messageCards.push(
      `<article id="${anchor}" class="tv-message tv-role-${escapeHtml(msg.role)}" data-tv-id="${escapeHtml(
        msg.id,
      )}" data-tv-role="${escapeHtml(msg.role)}"${
        msg.timestamp ? ` data-tv-timestamp="${escapeHtml(msg.timestamp)}"` : ''
      }>
        <header class="tv-message-header">
          <div class="tv-role-wrap">${numStr}<span class="tv-role">${escapeHtml(roleLabel)}</span></div>
          <div class="tv-header-actions">${tsStr}<button type="button" class="tv-collapse-btn" aria-expanded="true">Collapse</button></div>
        </header>
        <div class="tv-message-body">${bodyHtml}</div>
        ${citationsHtml}
      </article>`,
    );
  }

  const tocSidebar = settings.html.includeToc
    ? `<aside class="tv-sidebar" aria-label="Table of Contents">
        <div class="tv-sidebar-title">Contents (${messages.length})</div>
        <ol class="tv-toc">${tocItems.join('')}</ol>
      </aside>`
    : '';

  const roleFilters = `<div class="tv-role-filters" role="group" aria-label="Filter by role">
        <button type="button" class="tv-role-filter is-active" data-role-filter="all">All</button>
        <button type="button" class="tv-role-filter" data-role-filter="user">User</button>
        <button type="button" class="tv-role-filter" data-role-filter="assistant">Assistant</button>
      </div>`;

  const searchBar = settings.html.includeSearch
    ? `<div class="tv-controls">
        <input id="tv-search" type="search" placeholder="Search messages..." aria-label="Search conversation" />
        ${roleFilters}
        <span id="tv-search-count" class="tv-search-count"></span>
        <button id="tv-collapse-all" type="button">Collapse All</button>
        <button id="tv-theme-toggle" type="button">Toggle Theme</button>
      </div>`
    : `<div class="tv-controls">${roleFilters}<button id="tv-collapse-all" type="button">Collapse All</button><button id="tv-theme-toggle" type="button">Toggle Theme</button></div>`;

  const html = `<!DOCTYPE html>
<html lang="en" data-theme="${settings.html.defaultTheme}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="threadvault-title" content="${escapeHtml(cleanTitle)}" />
  <meta name="threadvault-id" content="${escapeHtml(conversation.id)}" />
  <meta name="threadvault-platform" content="${escapeHtml(conversation.platform)}" />
  <title>${escapeHtml(cleanTitle)} — ThreadVault Archive</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --surface-user: #eff6ff;
      --surface-assistant: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #1d4ed8;
      --code-bg: #f1f5f9;
    }
    html[data-theme="dark"] {
      --bg: #0f172a;
      --surface: #1e293b;
      --surface-user: #172554;
      --surface-assistant: #1e293b;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #60a5fa;
      --code-bg: #0b1120;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
    }
    .tv-topbar {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
    }
    .tv-title-block h1 { margin: 0; font-size: 1.15rem; }
    .tv-meta { font-size: 0.82rem; color: var(--muted); }
    .tv-controls { display: flex; gap: 8px; align-items: center; }
    #tv-search {
      padding: 6px 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg);
      color: var(--text);
      min-width: 220px;
    }
    #tv-theme-toggle, #tv-collapse-all {
      padding: 6px 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--surface);
      color: var(--text);
      cursor: pointer;
    }
    .tv-header-actions { display: flex; align-items: center; gap: 8px; }
    .tv-collapse-btn {
      padding: 2px 8px;
      font-size: 0.75rem;
      border: 1px solid var(--border);
      border-radius: 4px;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
    }
    .tv-message.tv-collapsed .tv-message-body,
    .tv-message.tv-collapsed .tv-citations { display: none; }
    .tv-search-count { font-size: 0.8rem; color: var(--muted); }
    .tv-layout {
      display: flex;
      max-width: 1280px;
      margin: 0 auto;
      gap: 24px;
      padding: 20px;
    }
    .tv-sidebar {
      width: 280px;
      flex-shrink: 0;
      position: sticky;
      top: 76px;
      max-height: calc(100vh - 96px);
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
    }
    .tv-sidebar-title { font-weight: 700; margin-bottom: 8px; font-size: 0.9rem; }
    .tv-toc { margin: 0; padding-left: 18px; font-size: 0.84rem; }
    .tv-toc li { margin-bottom: 4px; }
    .tv-toc a { color: var(--accent); text-decoration: none; }
    .tv-toc a:hover { text-decoration: underline; }
    .tv-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 16px; }
    .tv-message {
      background: var(--surface-assistant);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px 20px;
    }
    .tv-message.tv-role-user { background: var(--surface-user); }
    .tv-message.tv-hidden { display: none; }
    .tv-message-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 10px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
      font-size: 0.86rem;
    }
    .tv-msg-num { font-weight: 700; margin-right: 8px; color: var(--accent); }
    .tv-role { font-weight: 700; }
    .tv-timestamp { color: var(--muted); font-size: 0.8rem; }
    .tv-message-body p:first-child { margin-top: 0; }
    .tv-message-body p:last-child { margin-bottom: 0; }
    .tv-message-body pre, .tv-code-wrap pre {
      background: var(--code-bg);
      padding: 12px;
      border-radius: 6px;
      overflow-x: auto;
      font-size: 0.88rem;
      margin: 0;
    }
    .tv-code-wrap { border: 1px solid var(--border); border-radius: 6px; margin: 10px 0; overflow: hidden; }
    .tv-code-lang {
      background: var(--border);
      color: var(--text);
      font-size: 0.72rem;
      padding: 2px 10px;
      text-transform: uppercase;
      font-family: monospace;
    }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
    .tv-table-scroll { overflow-x: auto; margin: 10px 0; }
    table { border-collapse: collapse; width: 100%; font-size: 0.92rem; }
    th, td { border: 1px solid var(--border); padding: 6px 10px; }
    th { background: var(--code-bg); }
    blockquote, .tv-callout {
      border-left: 3px solid var(--accent);
      margin: 10px 0;
      padding: 6px 12px;
      background: var(--code-bg);
      border-radius: 0 6px 6px 0;
    }
    .tv-callout-title { font-weight: 700; margin-bottom: 4px; font-size: 0.85rem; }
    img { max-width: 100%; height: auto; border-radius: 6px; }
    .tv-role-filters { display: inline-flex; gap: 4px; }
    .tv-role-filter.is-active { background: var(--accent); color: #ffffff; border-color: var(--accent); }
    .tv-citations { margin-top: 12px; padding-top: 8px; border-top: 1px dashed var(--border); font-size: 0.85rem; }
    @media (max-width: 900px) {
      .tv-layout { flex-direction: column; }
      .tv-sidebar { width: 100%; position: static; max-height: 240px; }
    }
    @media print {
      .tv-topbar .tv-controls, .tv-sidebar, .tv-collapse-btn { display: none !important; }
      .tv-message.tv-collapsed .tv-message-body,
      .tv-message.tv-collapsed .tv-citations { display: block !important; }
      body { background: #fff; color: #000; }
      .tv-message { break-inside: avoid-page; border-color: #ccc; }
    }
  </style>
</head>
<body>
  <header class="tv-topbar">
    <div class="tv-title-block">
      <h1>${escapeHtml(cleanTitle)}</h1>
      <div class="tv-meta">Platform: ${escapeHtml(conversation.platform)} · Messages: ${messages.length}${
        conversation.createdAt ? ` · Created: ${escapeHtml(conversation.createdAt)}` : ''
      }</div>
    </div>
    ${searchBar}
  </header>
  <div class="tv-layout">
    ${tocSidebar}
    <main class="tv-main">
      ${messageCards.join('\n')}
    </main>
  </div>
  <script>
    (function() {
      var toggle = document.getElementById('tv-theme-toggle');
      if (toggle) {
        toggle.addEventListener('click', function() {
          var cur = document.documentElement.getAttribute('data-theme');
          document.documentElement.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
        });
      }
      var collapseButtons = document.querySelectorAll('.tv-collapse-btn');
      for (var c = 0; c < collapseButtons.length; c++) {
        collapseButtons[c].addEventListener('click', function(ev) {
          var card = ev.currentTarget.closest('.tv-message');
          if (!card) return;
          var collapsed = card.classList.toggle('tv-collapsed');
          ev.currentTarget.setAttribute('aria-expanded', String(!collapsed));
          ev.currentTarget.textContent = collapsed ? 'Expand' : 'Collapse';
        });
      }
      var collapseAllBtn = document.getElementById('tv-collapse-all');
      if (collapseAllBtn) {
        var allCollapsed = false;
        collapseAllBtn.addEventListener('click', function() {
          allCollapsed = !allCollapsed;
          var cards = document.querySelectorAll('.tv-message');
          for (var i = 0; i < cards.length; i++) {
            cards[i].classList.toggle('tv-collapsed', allCollapsed);
            var btn = cards[i].querySelector('.tv-collapse-btn');
            if (btn) {
              btn.setAttribute('aria-expanded', String(!allCollapsed));
              btn.textContent = allCollapsed ? 'Expand' : 'Collapse';
            }
          }
          collapseAllBtn.textContent = allCollapsed ? 'Expand All' : 'Collapse All';
        });
      }
      var input = document.getElementById('tv-search');
      var countEl = document.getElementById('tv-search-count');
      var activeRole = 'all';
      function applyFilters() {
        var q = input ? input.value.trim().toLowerCase() : '';
        var cards = document.querySelectorAll('.tv-message');
        var matched = 0;
        for (var i = 0; i < cards.length; i++) {
          var card = cards[i];
          var role = card.getAttribute('data-tv-role') || '';
          var roleOk = activeRole === 'all' || role === activeRole;
          var text = (card.textContent || '').toLowerCase();
          var textOk = !q || text.indexOf(q) !== -1;
          if (roleOk && textOk) {
            card.classList.remove('tv-hidden');
            matched++;
          } else {
            card.classList.add('tv-hidden');
          }
        }
        if (countEl) {
          countEl.textContent = (q || activeRole !== 'all') ? (matched + ' / ' + cards.length + ' shown') : '';
        }
      }
      if (input) {
        input.addEventListener('input', applyFilters);
      }
      var roleBtns = document.querySelectorAll('.tv-role-filter');
      for (var r = 0; r < roleBtns.length; r++) {
        roleBtns[r].addEventListener('click', function(ev) {
          activeRole = ev.currentTarget.getAttribute('data-role-filter') || 'all';
          for (var j = 0; j < roleBtns.length; j++) {
            roleBtns[j].classList.toggle('is-active', roleBtns[j] === ev.currentTarget);
          }
          applyFilters();
        });
      }
    })();
  </script>
</body>
</html>`;

  return {
    html,
    exportedMessageCount: messages.length,
  };
}
