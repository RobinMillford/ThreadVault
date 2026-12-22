import createDOMPurify from 'dompurify';
import type { ContentBlock, InlineNode, ListItem } from '../models/conversation';
import { isFaviconOrTinyUiImage, pickHighestResFromSrcset } from '../../utils/image';
import { isSafeHttpOrRelativeUrl } from '../../utils/path';

function getPurifier() {
  if (typeof window !== 'undefined') {
    return createDOMPurify(window);
  }
  return null;
}

const GLUED_FILE_BADGE_RE =
  /(\.(pdf|docx?|xlsx?|pptx?|csv|txt|md|json|zip|tar|gz|png|jpe?g|webp|gif|ipynb|html))(PDF|DOCX?|XLSX?|PPTX?|CSV|TXT|MD|JSON|ZIP|TAR|GZ|PNG|JPE?G|WEBP|GIF|IPYNB|HTML)(?=$|[^a-z])/g;

/**
 * Strips duplicated uppercase file-type pill suffixes glued to filenames by
 * ChatGPT's DOM (e.g. `report.pdfPDF` -> `report.pdf`, and adjacent
 * `a.pdfPDFb.pdfPDF` -> `a.pdf, b.pdf`).
 */
export function cleanGluedFileBadges(text: string): string {
  if (!text) return '';
  return text
    .replace(GLUED_FILE_BADGE_RE, (match, dotExt: string, _ext: string, badge: string, offset: number, full: string) => {
      if (dotExt.slice(1).toLowerCase() !== badge.toLowerCase()) {
        return match;
      }
      const nextChar = full[offset + match.length] ?? '';
      return nextChar && /[A-Za-z0-9]/.test(nextChar) ? `${dotExt}, ` : dotExt;
    });
}

/**
 * Shared citation pill label normalizer used across PDF, HTML, and Markdown
 * exporters so trailing `+1`/`+2` source counters never leak into output.
 */
export function cleanCitationLabel(raw: string): string {
  if (!raw) return '';
  const cleaned = cleanExtractedProseText(raw)
    .replace(/\s*\+\s*\d+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || raw.trim();
}

/**
 * Collects all normalized http(s)/relative URLs already linked inside a
 * message's content blocks so exporters can avoid duplicating identical URLs
 * inside the trailing Citations list.
 */
export function collectBodyLinkUrls(blocks: ContentBlock[]): Set<string> {
  const urls = new Set<string>();
  const addUrl = (href?: string) => {
    if (!href) return;
    const norm = href.trim().replace(/\/+$/, '').toLowerCase();
    if (norm) urls.add(norm);
  };
  const walkInlines = (inlines: InlineNode[]) => {
    for (const node of inlines) {
      if (node.type === 'link') addUrl(node.href);
    }
  };
  const walkBlocks = (list: ContentBlock[]) => {
    for (const b of list) {
      switch (b.type) {
        case 'paragraph':
        case 'heading':
          walkInlines(b.inlines);
          break;
        case 'list':
          for (const item of b.items) walkBlocks(item.blocks);
          break;
        case 'blockquote':
        case 'callout':
          walkBlocks(b.blocks);
          break;
        case 'table':
          for (const h of b.headers) walkInlines(h);
          for (const row of b.rows) {
            for (const cell of row) walkInlines(cell);
          }
          break;
        default:
          break;
      }
    }
  };
  walkBlocks(blocks);
  return urls;
}

/**
 * Filters a message's citations to exclude URLs already rendered inline in the
 * message body (normalized, case-insensitive, trailing-slash-insensitive).
 */
export function deduplicateCitationsAgainstBody<T extends { url?: string }>(
  citations: T[],
  blocks: ContentBlock[],
): T[] {
  if (citations.length === 0) return citations;
  const bodyUrls = collectBodyLinkUrls(blocks);
  if (bodyUrls.size === 0) return citations;
  return citations.filter((c) => {
    if (!c.url) return true;
    const norm = c.url.trim().replace(/\/+$/, '').toLowerCase();
    return !bodyUrls.has(norm);
  });
}

/**
 * Normalizes extracted prose text from DOM nodes:
 * - removes stray checkbox/action UI glyphs (`☐`, `☑`, `☒`)
 * - unescapes currency `\$` before numbers/currency amounts so Typst does not print `\$456.3`
 * - separates/strips glued uppercase file-type pill badges (`file.pdfPDF` -> `file.pdf`)
 */
export function cleanExtractedProseText(text: string): string {
  if (!text) return '';
  return cleanGluedFileBadges(
    text
      .replace(/[\u2610\u2611\u2612]/g, '')
      .replace(/\\+\$(?=\s*(?:[\d(]|USD|EUR|GBP|AUD|CAD|SGD|NZD|HKD|BDT|INR|JPY|CNY\b))/g, '$'),
  );
}

/**
 * Strips decorative/status icon glyphs (checkboxes, flags, UI symbol badges, variation selectors)
 * from conversation titles, turn headings, and TOC entries while preserving readable text.
 */
export function cleanTitleOrHeadingText(text: string): string {
  if (!text) return '';
  return cleanExtractedProseText(text)
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '')
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, '')
    .replace(/[\u2600-\u27BF]/g, '')
    .replace(/[\uFE0E\uFE0F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeHtmlString(dirtyHtml: string): string {
  const purifier = getPurifier();
  if (purifier && typeof purifier.sanitize === 'function') {
    return purifier.sanitize(dirtyHtml, {
      USE_PROFILES: { html: true, mathMl: true },
      FORBID_TAGS: [
        'script',
        'style',
        'iframe',
        'object',
        'embed',
        'form',
        'input',
        'textarea',
        'select',
      ],
      FORBID_ATTR: [
        'onerror',
        'onload',
        'onclick',
        'onmouseover',
        'onfocus',
        'onblur',
        'style',
      ],
    });
  }
  // Safe fallback if DOMPurify window isn't present in bare worker
  return dirtyHtml
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
    .replace(/\son\w+\s*=\s*(['"]).*?\1/gi, '');
}

export function extractImageSrcFromElement(el: Element): string {
  const srcsetBest = pickHighestResFromSrcset(el.getAttribute('srcset'));
  const srcAttr = el.getAttribute('src') ?? '';
  const dataSrc =
    el.getAttribute('data-src') ??
    el.getAttribute('data-lazy-src') ??
    el.getAttribute('data-original') ??
    '';
  const nonPlaceholderSrc =
    srcAttr && !srcAttr.startsWith('data:image/gif;base64,R0lGOD') ? srcAttr : '';
  return srcsetBest || nonPlaceholderSrc || dataSrc || srcAttr;
}

function shouldIgnoreImageElement(el: Element, src: string): boolean {
  const widthAttr = Number(el.getAttribute('width') ?? 0);
  const heightAttr = Number(el.getAttribute('height') ?? 0);
  return isFaviconOrTinyUiImage({
    src,
    width: Number.isFinite(widthAttr) ? widthAttr : 0,
    height: Number.isFinite(heightAttr) ? heightAttr : 0,
    className: el.getAttribute('class') ?? '',
    alt: el.getAttribute('alt') ?? '',
  });
}

function findDirectTaskCheckbox(li: Element): HTMLInputElement | null {
  for (const child of Array.from(li.children)) {
    const cTag = child.tagName.toLowerCase();
    if (cTag === 'input' && (child as HTMLInputElement).type === 'checkbox') {
      return child as HTMLInputElement;
    }
    if (cTag === 'p' || cTag === 'label') {
      for (const grand of Array.from(child.children)) {
        if (
          grand.tagName.toLowerCase() === 'input' &&
          (grand as HTMLInputElement).type === 'checkbox'
        ) {
          return grand as HTMLInputElement;
        }
      }
    }
  }
  return null;
}

function collectInlinesFromDom(
  node: Node,
  style: { bold?: boolean; italic?: boolean; strikethrough?: boolean } = {},
): InlineNode[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = cleanExtractedProseText(node.textContent ?? '');
    if (!text) return [];
    return [
      {
        type: 'text',
        text,
        ...(style.bold ? { bold: true } : {}),
        ...(style.italic ? { italic: true } : {}),
        ...(style.strikethrough ? { strikethrough: true } : {}),
      },
    ];
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return [];
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (tag === 'br') return [{ type: 'break' }];
  if (tag === 'strong' || tag === 'b') {
    return Array.from(el.childNodes).flatMap((c) =>
      collectInlinesFromDom(c, { ...style, bold: true }),
    );
  }
  if (tag === 'em' || tag === 'i') {
    return Array.from(el.childNodes).flatMap((c) =>
      collectInlinesFromDom(c, { ...style, italic: true }),
    );
  }
  if (tag === 'del' || tag === 's' || tag === 'strike') {
    return Array.from(el.childNodes).flatMap((c) =>
      collectInlinesFromDom(c, { ...style, strikethrough: true }),
    );
  }
  if (tag === 'code') {
    return [{ type: 'text', text: el.textContent ?? '', code: true }];
  }
  if (tag === 'a') {
    const rawHref = el.getAttribute('href') ?? '';
    const href = isSafeHttpOrRelativeUrl(rawHref) ? rawHref : '';
    const imgs: InlineNode[] = Array.from(el.querySelectorAll('img')).flatMap((img) => {
      const src = extractImageSrcFromElement(img);
      if (!src || shouldIgnoreImageElement(img, src)) return [];
      return [
        {
          type: 'image' as const,
          src,
          ...(img.getAttribute('alt') ? { alt: img.getAttribute('alt')! } : {}),
        },
      ];
    });
    const text = cleanExtractedProseText(el.textContent ?? '').trim();
    if (imgs.length > 0) {
      if (text && href) {
        return [...imgs, { type: 'link', href, text, ...(el.title ? { title: el.title } : {}) }];
      }
      if (href && el.title) {
        return [...imgs, { type: 'link', href, text: el.title, title: el.title }];
      }
      return imgs;
    }
    const label = text || href;
    if (!href) return label ? [{ type: 'text', text: label }] : [];
    return [{ type: 'link', href, text: label, ...(el.title ? { title: el.title } : {}) }];
  }
  if (tag === 'img') {
    const src = extractImageSrcFromElement(el);
    if (!src || shouldIgnoreImageElement(el, src)) {
      return [];
    }
    return [{ type: 'image', src, ...(el.getAttribute('alt') ? { alt: el.getAttribute('alt')! } : {}) }];
  }
  if (el.classList.contains('katex-html')) {
    return [];
  }
  if (el.classList.contains('tv-katex-inline') || el.classList.contains('katex') || tag === 'math') {
    const tex =
      el.getAttribute('data-tv-latex')?.trim() ??
      el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ??
      el.querySelector('annotation')?.textContent?.trim();
    if (tex) return [{ type: 'math', latex: tex }];
  }

  return Array.from(el.childNodes).flatMap((c) => collectInlinesFromDom(c, style));
}

function extractCodeLanguage(el: HTMLElement): string | undefined {
  const codeEl = el.tagName.toLowerCase() === 'code' ? el : el.querySelector('code');
  const cls = codeEl?.className ?? el.className ?? '';
  const match = cls.match(/language-([a-zA-Z0-9_+-]+)/);
  if (match) return match[1];
  const dataLang = el.getAttribute('data-language') ?? codeEl?.getAttribute('data-language');
  return dataLang || undefined;
}

export function parseElementChildrenToBlocks(container: Element): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  let pendingInlines: InlineNode[] = [];

  const flushInlines = () => {
    const hasNonWhitespace = pendingInlines.some(
      (n) => n.type !== 'text' || n.text.trim().length > 0,
    );
    if (hasNonWhitespace) {
      blocks.push({ type: 'paragraph', inlines: pendingInlines });
    }
    pendingInlines = [];
  };

  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = cleanExtractedProseText(child.textContent ?? '');
      if (text.trim()) {
        pendingInlines.push({ type: 'text', text });
      }
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    const tag = el.tagName.toLowerCase();

    if (tag === 'script' || tag === 'style' || tag === 'noscript' || el.classList.contains('katex-html')) {
      continue;
    }

    // KaTeX display math block (either normalized placeholder or raw KaTeX)
    if (el.classList.contains('tv-katex-display') || el.classList.contains('katex-display')) {
      flushInlines();
      const tex =
        el.getAttribute('data-tv-latex')?.trim() ??
        el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ??
        el.querySelector('annotation')?.textContent?.trim();
      if (tex) {
        blocks.push({ type: 'math', latex: tex, display: true });
        continue;
      }
    }

    if (/^h[1-6]$/.test(tag)) {
      flushInlines();
      const level = Number(tag[1]) as 1 | 2 | 3 | 4 | 5 | 6;
      const inlines = collectInlinesFromDom(el);
      if (inlines.length > 0) {
        blocks.push({ type: 'heading', level, inlines });
      }
      continue;
    }

    if (tag === 'p') {
      flushInlines();
      const imgs = Array.from(el.querySelectorAll('img')).filter((img) => {
        const s = extractImageSrcFromElement(img);
        return Boolean(s) && !shouldIgnoreImageElement(img, s);
      });
      if (imgs.length >= 1 && (el.textContent ?? '').trim() === '') {
        for (const img of imgs) {
          const src = extractImageSrcFromElement(img);
          blocks.push({
            type: 'image',
            src,
            ...(img.getAttribute('alt') ? { alt: img.getAttribute('alt')! } : {}),
          });
        }
      } else {
        const inlines = collectInlinesFromDom(el);
        if (inlines.length > 0) {
          blocks.push({ type: 'paragraph', inlines });
        }
      }
      continue;
    }

    if (tag === 'pre') {
      flushInlines();
      const codeEl = el.querySelector('code');
      const codeText = (codeEl ?? el).textContent ?? '';
      const language = extractCodeLanguage(el);
      blocks.push({
        type: 'code',
        ...(language ? { language } : {}),
        code: codeText.replace(/\n$/, ''),
      });
      continue;
    }

    if (tag === 'ul' || tag === 'ol') {
      flushInlines();
      const items: ListItem[] = Array.from(el.children)
        .filter((li) => li.tagName.toLowerCase() === 'li')
        .map((li) => {
          const checkbox = findDirectTaskCheckbox(li);
          const itemBlocks = parseElementChildrenToBlocks(li);
          return {
            ...(checkbox ? { checked: checkbox.checked } : {}),
            blocks: itemBlocks,
          };
        })
        .filter((item) => item.blocks.length > 0);
      if (items.length > 0) {
        const startAttr = el.getAttribute('start');
        blocks.push({
          type: 'list',
          ordered: tag === 'ol',
          ...(startAttr ? { start: Number(startAttr) } : {}),
          items,
        });
      }
      continue;
    }

    if (tag === 'blockquote') {
      flushInlines();
      blocks.push({
        type: 'blockquote',
        blocks: parseElementChildrenToBlocks(el),
      });
      continue;
    }

    if (tag === 'table') {
      flushInlines();
      const headerCells = Array.from(el.querySelectorAll('thead tr th, thead tr td')).map((c) =>
        collectInlinesFromDom(c),
      );
      const bodyTrs = Array.from(el.querySelectorAll('tbody tr'));
      const allTrs = bodyTrs.length > 0 ? bodyTrs : Array.from(el.querySelectorAll('tr'));
      let headers = headerCells;
      let dataRows = allTrs;
      if (headers.length === 0 && allTrs.length > 0) {
        const firstRowCells = Array.from(allTrs[0]!.children);
        if (firstRowCells.some((c) => c.tagName.toLowerCase() === 'th')) {
          headers = firstRowCells.map((c) => collectInlinesFromDom(c));
          dataRows = allTrs.slice(1);
        }
      }
      const rows = dataRows.map((tr) =>
        Array.from(tr.children)
          .filter((c) => ['td', 'th'].includes(c.tagName.toLowerCase()))
          .map((c) => collectInlinesFromDom(c)),
      );
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    if (tag === 'img') {
      flushInlines();
      const src = extractImageSrcFromElement(el);
      if (src && !shouldIgnoreImageElement(el, src)) {
        blocks.push({
          type: 'image',
          src,
          ...(el.getAttribute('alt') ? { alt: el.getAttribute('alt')! } : {}),
          ...(el.getAttribute('title') ? { title: el.getAttribute('title')! } : {}),
        });
      }
      continue;
    }

    if (tag === 'hr') {
      flushInlines();
      blocks.push({ type: 'thematic_break' });
      continue;
    }

    // Inline elements
    if (['span', 'strong', 'b', 'em', 'i', 'a', 'code', 'del', 's', 'sup', 'sub'].includes(tag)) {
      pendingInlines.push(...collectInlinesFromDom(el));
      continue;
    }

    // Generic container (div, section, article, etc.)
    flushInlines();
    blocks.push(...parseElementChildrenToBlocks(el));
  }

  flushInlines();
  return blocks;
}

export function parseSanitizedHtmlToBlocks(dirtyHtml: string): ContentBlock[] {
  const clean = sanitizeHtmlString(dirtyHtml);
  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, 'text/html');
  return parseElementChildrenToBlocks(doc.body);
}
