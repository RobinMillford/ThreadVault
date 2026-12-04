import {
  CONVERSATION_SCHEMA_VERSION,
  type Asset,
  type Citation,
  type ContentBlock,
  type Conversation,
  type ExtractionCompleteness,
  type InlineNode,
  type ListItem,
  type Message,
  type MessageRole,
} from '../../core/models/conversation';
import {
  cleanExtractedProseText,
  cleanTitleOrHeadingText,
  extractImageSrcFromElement,
  parseElementChildrenToBlocks,
  sanitizeHtmlString,
} from '../../core/normalization/html-parser';
import { blocksToPlainText } from '../../core/normalization/markdown-parser';
import { makeId } from '../../utils/hash';
import {
  isFaviconOrTinyUiImage,
  mimeToImageExt,
  pickHighestResFromSrcset,
} from '../../utils/image';
import { isSafeHttpOrRelativeUrl, sanitizeFilename } from '../../utils/path';

export const DOM_ADAPTER_VERSION = '2026-12-04.v3';

export interface DomExtractionOptions {
  autoScrollToLoad?: boolean;
  maxScrollSteps?: number;
  scrollDelayMs?: number;
}

interface AdapterTurnElement {
  element: Element;
  turnIndex?: number;
  messageId?: string;
  role: MessageRole;
  authorRole: string;
  modelSlug?: string;
  timestamp?: string;
}

function normalizeRole(raw?: string | null): MessageRole {
  const val = (raw ?? '').toLowerCase().trim();
  if (val === 'user' || val === 'human') return 'user';
  if (val === 'assistant' || val === 'chatgpt' || val === 'model' || val === 'ai') {
    return 'assistant';
  }
  return 'other';
}

function inferRoleFromElement(el: Element, fallbackRole: MessageRole = 'other'): {
  role: MessageRole;
  authorRole: string;
} {
  const directAttr =
    el.getAttribute('data-message-author-role') ??
    el.getAttribute('data-message-role') ??
    el.getAttribute('data-turn');
  if (directAttr) {
    return { role: normalizeRole(directAttr), authorRole: directAttr };
  }

  const searchKey = el.getAttribute('data-chatgpt-search-unit-key') ?? '';
  if (searchKey.endsWith(':user')) {
    return { role: 'user', authorRole: 'user' };
  }
  if (searchKey.endsWith(':assistant')) {
    return { role: 'assistant', authorRole: 'assistant' };
  }

  const nestedRoleEl = el.querySelector(
    '[data-message-author-role], [data-message-role], [data-turn], [data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]',
  );
  if (nestedRoleEl) {
    return inferRoleFromElement(nestedRoleEl, fallbackRole);
  }

  if (
    el.matches('[data-testid="user-message"]') ||
    el.querySelector('[data-testid="user-message"]')
  ) {
    return { role: 'user', authorRole: 'user' };
  }
  if (
    el.matches('[data-testid="assistant-message"]') ||
    el.querySelector('[data-testid="assistant-message"]')
  ) {
    return { role: 'assistant', authorRole: 'assistant' };
  }

  // Screen-reader turn headings used by ChatGPT ("You said:" / "ChatGPT said:")
  const srHeadings = Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, h6, .sr-only'));
  for (const h of srHeadings) {
    const txt = (h.textContent ?? '').trim().toLowerCase();
    if (txt.startsWith('you said')) return { role: 'user', authorRole: 'user' };
    if (txt.startsWith('chatgpt said') || txt.startsWith('assistant said')) {
      return { role: 'assistant', authorRole: 'assistant' };
    }
  }

  return { role: fallbackRole, authorRole: fallbackRole };
}

function filterOutNestedElements(elements: Element[]): Element[] {
  const set = new Set(elements);
  return elements.filter((el) => {
    let parent = el.parentElement;
    while (parent) {
      if (set.has(parent)) return false;
      parent = parent.parentElement;
    }
    return true;
  });
}

function findMainRoot(doc: Document): Element | null {
  return doc.querySelector('main, [role="main"]');
}

function findConversationScrollContainer(doc: Document): HTMLElement | null {
  const root = findMainRoot(doc) ?? doc.body;
  if (!root) return null;
  const candidates = [
    root.querySelector('[data-scroll-root]'),
    root.querySelector('[class*="overflow-y-auto"]'),
    root.querySelector('[class*="overflow-y-scroll"]'),
    root.parentElement,
    root,
  ];
  for (const c of candidates) {
    if (c instanceof HTMLElement && c.scrollHeight > c.clientHeight + 20) {
      return c;
    }
  }
  return doc.documentElement;
}

function extractTurnsFromDom(doc: Document): {
  turns: AdapterTurnElement[];
  strategy: string;
  isHeuristicFallback: boolean;
  warnings: string[];
} {
  const warnings: string[] = [];

  // Strategy 1 (modern ChatGPT): [data-testid^="conversation-turn-"]
  const turnWrappers = filterOutNestedElements(
    Array.from(
      doc.querySelectorAll(
        'article[data-testid^="conversation-turn-"], [data-testid^="conversation-turn-"]',
      ),
    ),
  );
  if (turnWrappers.length > 0) {
    const turns: AdapterTurnElement[] = [];
    for (const wrapper of turnWrappers) {
      const testId = wrapper.getAttribute('data-testid') ?? '';
      const turnMatch = testId.match(/conversation-turn-(\d+)/);
      const turnIndex = turnMatch ? Number(turnMatch[1]) : undefined;

      const roleNodes = filterOutNestedElements(
        Array.from(
          wrapper.querySelectorAll(
            '[data-message-author-role], li[data-message-role], [data-message-role], [data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]',
          ),
        ),
      );
      if (roleNodes.length === 1) {
        const rn = roleNodes[0]!;
        const { role, authorRole } = inferRoleFromElement(rn, 'other');
        const msgId =
          rn.getAttribute('data-message-id') ??
          wrapper.getAttribute('data-message-id') ??
          undefined;
        const modelSlug = rn.getAttribute('data-message-model-slug') ?? undefined;
        const ts =
          wrapper.querySelector('time[datetime]')?.getAttribute('datetime') ??
          rn.querySelector('time[datetime]')?.getAttribute('datetime') ??
          undefined;
        turns.push({
          element: wrapper,
          turnIndex,
          messageId: msgId,
          role,
          authorRole,
          modelSlug,
          timestamp: ts,
        });
      } else if (roleNodes.length > 1) {
        for (const rn of roleNodes) {
          const { role, authorRole } = inferRoleFromElement(rn, 'other');
          const msgId =
            rn.getAttribute('data-message-id') ??
            wrapper.getAttribute('data-message-id') ??
            undefined;
          const modelSlug = rn.getAttribute('data-message-model-slug') ?? undefined;
          const ts =
            wrapper.querySelector('time[datetime]')?.getAttribute('datetime') ??
            rn.querySelector('time[datetime]')?.getAttribute('datetime') ??
            undefined;
          turns.push({
            element: rn,
            turnIndex,
            messageId: msgId,
            role,
            authorRole,
            modelSlug,
            timestamp: ts,
          });
        }
      } else {
        const { role, authorRole } = inferRoleFromElement(wrapper, 'assistant');
        turns.push({
          element: wrapper,
          turnIndex,
          messageId: wrapper.getAttribute('data-message-id') ?? undefined,
          role,
          authorRole,
          timestamp: wrapper.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
        });
      }
    }
    return { turns, strategy: 'turn-articles-v2', isHeuristicFallback: false, warnings };
  }

  // Strategy 2: Explicit role-marked message elements
  const roleEls = filterOutNestedElements(
    Array.from(
      doc.querySelectorAll(
        'div[data-message-author-role], [data-message-author-role], li[data-message-role], [data-message-role], [data-turn="user"], [data-turn="assistant"]',
      ),
    ),
  );
  if (roleEls.length > 0) {
    const turns: AdapterTurnElement[] = roleEls.map((el) => {
      const { role, authorRole } = inferRoleFromElement(el, 'other');
      return {
        element: el,
        messageId: el.getAttribute('data-message-id') ?? undefined,
        role,
        authorRole,
        modelSlug: el.getAttribute('data-message-model-slug') ?? undefined,
        timestamp: el.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
      };
    });
    return { turns, strategy: 'role-attributes-v2', isHeuristicFallback: false, warnings };
  }

  // Strategy 3: ChatGPT search unit key selectors
  const searchUnitEls = filterOutNestedElements(
    Array.from(
      doc.querySelectorAll(
        '[data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]',
      ),
    ),
  );
  if (searchUnitEls.length > 0) {
    const turns: AdapterTurnElement[] = searchUnitEls.map((el) => {
      const { role, authorRole } = inferRoleFromElement(el, 'other');
      return {
        element: el,
        messageId: el.getAttribute('data-message-id') ?? undefined,
        role,
        authorRole,
        modelSlug: el.getAttribute('data-message-model-slug') ?? undefined,
        timestamp: el.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
      };
    });
    return { turns, strategy: 'search-unit-key-v1', isHeuristicFallback: false, warnings };
  }

  // Strategy 4: [data-message-id] blocks across main / role="main" / document
  const searchScope = findMainRoot(doc) ?? doc;
  const msgIdEls = filterOutNestedElements(
    Array.from(searchScope.querySelectorAll('[data-message-id]')),
  );
  if (msgIdEls.length > 0) {
    warnings.push(
      'Extracted turns using [data-message-id] fallback selector; verify role assignments or use Official Archive Import.',
    );
    const turns: AdapterTurnElement[] = msgIdEls.map((el, idx) => {
      const fallbackRole: MessageRole = idx % 2 === 0 ? 'user' : 'assistant';
      const { role, authorRole } = inferRoleFromElement(el, fallbackRole);
      return {
        element: el,
        messageId: el.getAttribute('data-message-id') ?? undefined,
        role,
        authorRole,
        modelSlug: el.getAttribute('data-message-model-slug') ?? undefined,
        timestamp: el.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
      };
    });
    return { turns, strategy: 'message-id-fallback-v2', isHeuristicFallback: true, warnings };
  }

  // Strategy 5: Generic message containers inside <main> / scroll container (excluding composer/nav)
  const containerScope = findMainRoot(doc) ?? findConversationScrollContainer(doc);
  if (containerScope) {
    const candidateEls = filterOutNestedElements(
      Array.from(
        containerScope.querySelectorAll(
          '[data-testid="user-message"], [data-testid="assistant-message"], [data-testid*="message"], article, .markdown.prose, .whitespace-pre-wrap',
        ),
      ),
    ).filter((el) => {
      if (el.closest('form, nav, header, footer, aside, [role="navigation"]')) return false;
      if (el.querySelector('textarea, [contenteditable="true"]')) return false;
      const text = (el.textContent ?? '').trim();
      return text.length > 0;
    });

    if (candidateEls.length > 0) {
      warnings.push(
        'Extracted turns using generic fallback message container selectors inside main/scroll container; review completeness or use Official Archive Import.',
      );
      const turns: AdapterTurnElement[] = candidateEls.map((el, idx) => {
        const fallbackRole: MessageRole = idx % 2 === 0 ? 'user' : 'assistant';
        const { role, authorRole } = inferRoleFromElement(el, fallbackRole);
        return {
          element: el,
          role,
          authorRole,
          timestamp: el.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
        };
      });
      return { turns, strategy: 'container-fallback-v1', isHeuristicFallback: true, warnings };
    }
  }

  warnings.push(
    'No known ChatGPT message selectors matched the current page DOM. Open an active ChatGPT conversation thread or use Official Archive Import (.json / .zip).',
  );
  return { turns: [], strategy: 'none', isHeuristicFallback: true, warnings };
}

function extractChatGptCodeLanguage(preEl: Element): string | undefined {
  const code = preEl.querySelector('code');
  const cls = code?.className ?? preEl.className ?? '';
  const m = cls.match(/language-([a-zA-Z0-9_+-]+)/);
  if (m) return m[1];
  const headerSpan = preEl.querySelector('div > span, header span');
  const text = headerSpan?.textContent?.trim();
  if (text && text.length <= 24 && /^[a-zA-Z0-9_+#.-]+$/.test(text)) {
    return text.toLowerCase();
  }
  return undefined;
}

const MAP_NOISE_TEXT_PATTERNS = [
  /^use two fingers to move the map$/i,
  /^use (?:ctrl|⌘|cmd)\s*\+\s*scroll to zoom the map$/i,
  /^©\s*(?:mapbox|openstreetmap)/i,
  /^improve this map$/i,
  /^report a map error$/i,
  /^zoom in$/i,
  /^zoom out$/i,
  /^reset bearing to north$/i,
];

function isMapOrUiNoiseText(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  return MAP_NOISE_TEXT_PATTERNS.some((re) => re.test(normalized));
}

function resolveSafeImageUrl(raw: string, baseUrl: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^(?:data:image\/|blob:)/i.test(trimmed)) return trimmed;
  try {
    const resolved = new URL(trimmed, baseUrl).href;
    return resolved.startsWith('http://') || resolved.startsWith('https://') ? resolved : '';
  } catch {
    return isSafeHttpOrRelativeUrl(trimmed) ? trimmed : '';
  }
}

function normalizeCitationPillLabel(rawText: string, href: string): string {
  const cleaned = cleanExtractedProseText(rawText)
    .replace(/\s*\+\s*\d+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) return cleaned;
  try {
    return new URL(href).hostname.replace(/^www\./i, '');
  } catch {
    return href;
  }
}

function syncAndFilterImages(liveRoot: Element, cloneRoot: Element, baseUrl: string): void {
  const liveImgs = Array.from(liveRoot.querySelectorAll('img'));
  const cloneImgs = Array.from(cloneRoot.querySelectorAll('img'));

  for (let i = 0; i < cloneImgs.length; i++) {
    const cloneImg = cloneImgs[i]!;
    const liveImg = liveImgs[i] as HTMLImageElement | undefined;

    const srcsetCandidate = pickHighestResFromSrcset(
      liveImg?.getAttribute('srcset') ?? cloneImg.getAttribute('srcset'),
    );
    const liveCurrent = liveImg?.currentSrc || '';
    const fallbackAttr = extractImageSrcFromElement(liveImg ?? cloneImg);
    const rawCandidate = srcsetCandidate || liveCurrent || fallbackAttr;
    const resolvedUrl = resolveSafeImageUrl(rawCandidate, baseUrl);

    const width =
      liveImg?.width || Number(liveImg?.getAttribute('width') ?? cloneImg.getAttribute('width') ?? 0);
    const height =
      liveImg?.height ||
      Number(liveImg?.getAttribute('height') ?? cloneImg.getAttribute('height') ?? 0);
    const naturalWidth = liveImg?.naturalWidth || 0;
    const naturalHeight = liveImg?.naturalHeight || 0;

    if (
      !resolvedUrl ||
      isFaviconOrTinyUiImage({
        src: resolvedUrl,
        width: Number.isFinite(width) ? width : 0,
        height: Number.isFinite(height) ? height : 0,
        naturalWidth,
        naturalHeight,
        className: cloneImg.getAttribute('class') ?? '',
        alt: cloneImg.getAttribute('alt') ?? '',
      })
    ) {
      cloneImg.setAttribute('data-tv-removed-favicon', '1');
      cloneImg.remove();
      continue;
    }

    cloneImg.setAttribute('src', resolvedUrl);
    cloneImg.removeAttribute('srcset');
  }
}

function stripUiAndMapChrome(clone: Element): void {
  // 1. Remove explicit interactive chrome, tooltips, action controls, canvas, Mapbox UI
  for (const ui of Array.from(
    clone.querySelectorAll(
      [
        'button',
        '[role="toolbar"]',
        '[role="tooltip"]',
        '.sr-only',
        'canvas',
        '[data-testid="turn-action-controls"]',
        '[data-testid*="turn-action"]',
        '[data-testid="copy-turn-action-button"]',
        '[data-testid*="action-button"]',
        '[data-testid*="feedback"]',
        '[data-testid*="branch"]',
        '.mapboxgl-control-container',
        '.mapboxgl-ctrl',
        '.mapboxgl-ctrl-attrib',
        '.mapboxgl-ctrl-logo',
        '.mapboxgl-canvas-container',
        '.mapboxgl-marker',
        '[class*="mapboxgl"]',
      ].join(', '),
    ),
  )) {
    ui.remove();
  }

  // 2. Remove decorative SVG icons (keep KaTeX MathML <annotation> intact)
  for (const svg of Array.from(clone.querySelectorAll('svg'))) {
    if (!svg.closest('.katex, .katex-display, math')) {
      svg.remove();
    }
  }

  // 3. Remove decorative [aria-hidden="true"] elements outside KaTeX math blocks
  for (const hidden of Array.from(clone.querySelectorAll('[aria-hidden="true"]'))) {
    if (
      !hidden.closest('.katex, .katex-display') &&
      !hidden.querySelector('.katex, .katex-display, annotation[encoding="application/x-tex"]')
    ) {
      hidden.remove();
    }
  }

  // 4. Remove known Mapbox overlay instructional messages (leaf elements)
  for (const el of Array.from(clone.querySelectorAll('div, span, p'))) {
    if (el.children.length === 0 && isMapOrUiNoiseText(el.textContent ?? '')) {
      el.remove();
    }
  }
}

function extractStructuredPlaceCards(clone: Element, baseUrl: string): ContentBlock | null {
  const cardEls = filterOutNestedElements(
    Array.from(
      clone.querySelectorAll(
        '[data-testid*="place"], [data-testid*="entity"], [data-testid*="location"], .place-card',
      ),
    ),
  );
  if (cardEls.length === 0) return null;

  const items: ListItem[] = [];
  for (const card of cardEls) {
    const titleEl = card.querySelector('h1, h2, h3, h4, strong, [data-testid*="title"], [data-testid*="name"]');
    const primaryLink = Array.from(card.querySelectorAll('a[href]')).find((a) =>
      isSafeHttpOrRelativeUrl(a.getAttribute('href') ?? ''),
    );
    const title = cleanExtractedProseText(
      (titleEl?.textContent ?? primaryLink?.textContent ?? '').trim(),
    ).replace(/\s+/g, ' ');

    const hrefRaw = primaryLink?.getAttribute('href') ?? '';
    const href = hrefRaw ? resolveSafeImageUrl(hrefRaw, baseUrl) || hrefRaw : '';

    const seenDetails = new Set<string>(title ? [title.toLowerCase()] : []);
    const details: string[] = [];
    for (const node of Array.from(card.querySelectorAll('p, span, div, li'))) {
      if (node.children.length > 0) continue;
      const line = cleanExtractedProseText(node.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!line || isMapOrUiNoiseText(line)) continue;
      const key = line.toLowerCase();
      if (seenDetails.has(key)) continue;
      seenDetails.add(key);
      details.push(line);
    }

    const inlines: InlineNode[] = [];
    if (title && href && isSafeHttpOrRelativeUrl(href)) {
      inlines.push({ type: 'link', href, text: title });
    } else if (title) {
      inlines.push({ type: 'text', text: title, bold: true });
    }

    if (details.length > 0) {
      const prefix = inlines.length > 0 ? ' — ' : '';
      inlines.push({ type: 'text', text: `${prefix}${details.join(' · ')}` });
    }

    if (inlines.length > 0) {
      items.push({ blocks: [{ type: 'paragraph', inlines }] });
    }

    card.remove();
  }

  if (items.length === 0) return null;
  return {
    type: 'callout',
    title: 'Locations & Places',
    kind: 'location',
    blocks: [{ type: 'list', ordered: false, items }],
  };
}

function normalizeSourcePillLinksAndCollectCitations(
  clone: Element,
  citations: Citation[],
  seenUrls: Set<string>,
  hadFaviconByUrl: Set<string>,
): void {
  const doc = clone.ownerDocument;
  for (const a of Array.from(clone.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? '';
    if (!isSafeHttpOrRelativeUrl(href)) continue;

    let rawText = a.textContent ?? '';
    const nextSibling = a.nextElementSibling;
    const siblingIsCountBadge =
      Boolean(nextSibling) && /^\s*\+\s*\d+\s*$/.test(nextSibling!.textContent ?? '');
    if (siblingIsCountBadge) {
      rawText = `${rawText} ${nextSibling!.textContent ?? ''}`;
    }

    const isCitationElement =
      Boolean(a.closest('[data-testid*="citation"], [data-testid*="source"], .citation')) ||
      hadFaviconByUrl.has(href) ||
      /\+\s*\d+\s*$/.test(rawText.trim()) ||
      siblingIsCountBadge ||
      Boolean(a.getAttribute('rel')?.includes('noopener'));

    if (!isCitationElement) continue;

    if (siblingIsCountBadge) {
      nextSibling!.remove();
    }

    const cleanLabel = normalizeCitationPillLabel(rawText, href);
    // Clean noisy nested pill markup (`<span>World Bank</span><span>+1</span>`) inside the anchor
    // without wiping out real content images inside linked cards
    if (
      doc &&
      !a.querySelector('img') &&
      (/\+\s*\d+\s*$/.test(rawText.trim()) || siblingIsCountBadge || hadFaviconByUrl.has(href))
    ) {
      a.replaceChildren(doc.createTextNode(cleanLabel));
    }

    if (!seenUrls.has(href)) {
      seenUrls.add(href);
      citations.push({
        id: `cit_${citations.length + 1}`,
        index: citations.length + 1,
        title: cleanLabel,
        url: href,
      });
    }
  }
}

function attachAssetIdsToInlines(inlines: InlineNode[], assetBySrc: Map<string, Asset>): void {
  for (const node of inlines) {
    if (node.type === 'image' && node.src && !node.assetId) {
      const asset = assetBySrc.get(node.src);
      if (asset) node.assetId = asset.id;
    }
  }
}

function attachAssetIdsToBlocks(blocks: ContentBlock[], assetBySrc: Map<string, Asset>): void {
  for (const block of blocks) {
    switch (block.type) {
      case 'image': {
        if (block.src && !block.assetId) {
          const asset = assetBySrc.get(block.src);
          if (asset) block.assetId = asset.id;
        }
        break;
      }
      case 'paragraph':
      case 'heading': {
        attachAssetIdsToInlines(block.inlines, assetBySrc);
        break;
      }
      case 'list': {
        for (const item of block.items) {
          attachAssetIdsToBlocks(item.blocks, assetBySrc);
        }
        break;
      }
      case 'blockquote':
      case 'callout': {
        attachAssetIdsToBlocks(block.blocks, assetBySrc);
        break;
      }
      case 'table': {
        for (const header of block.headers) {
          attachAssetIdsToInlines(header, assetBySrc);
        }
        for (const row of block.rows) {
          for (const cell of row) {
            attachAssetIdsToInlines(cell, assetBySrc);
          }
        }
        break;
      }
      default:
        break;
    }
  }
}

function extractDomMessageBody(
  turnEl: Element,
  baseUrl: string,
): {
  blocks: ContentBlock[];
  citations: Citation[];
  images: Array<{ src: string; alt?: string }>;
} {
  // Record which links originally hosted a tiny/favicon image before stripping favicons
  const hadFaviconLinks = new Set<string>();
  for (const a of Array.from(turnEl.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? '';
    if (!href) continue;
    for (const img of Array.from(a.querySelectorAll('img'))) {
      const src = extractImageSrcFromElement(img) || (img as HTMLImageElement).currentSrc || '';
      if (
        isFaviconOrTinyUiImage({
          src,
          width: (img as HTMLImageElement).width || Number(img.getAttribute('width') ?? 0),
          height: (img as HTMLImageElement).height || Number(img.getAttribute('height') ?? 0),
          naturalWidth: (img as HTMLImageElement).naturalWidth || 0,
          naturalHeight: (img as HTMLImageElement).naturalHeight || 0,
          className: img.getAttribute('class') ?? '',
          alt: img.getAttribute('alt') ?? '',
        })
      ) {
        hadFaviconLinks.add(href);
        break;
      }
    }
  }

  const clone = turnEl.cloneNode(true) as Element;

  syncAndFilterImages(turnEl, clone, baseUrl);
  stripUiAndMapChrome(clone);

  const citations: Citation[] = [];
  const seenUrls = new Set<string>();
  normalizeSourcePillLinksAndCollectCitations(clone, citations, seenUrls, hadFaviconLinks);

  const placeCallout = extractStructuredPlaceCards(clone, baseUrl);

  // Normalize ChatGPT code headers inside <pre> so language labels don't pollute code text
  for (const pre of Array.from(clone.querySelectorAll('pre'))) {
    const lang = extractChatGptCodeLanguage(pre);
    const code = pre.querySelector('code');
    if (code) {
      if (lang && !code.className.includes(`language-${lang}`)) {
        code.className = `${code.className} language-${lang}`.trim();
      }
      pre.replaceChildren(code);
    }
  }

  const matchedBodies = filterOutNestedElements(
    Array.from(
      clone.querySelectorAll('.markdown, [data-testid="message-text"], .whitespace-pre-wrap'),
    ),
  );

  const blocks: ContentBlock[] = [];
  const bodyRoots: Element[] = matchedBodies.length > 0 ? matchedBodies : [clone];

  const preBodyImageBlocks: ContentBlock[] = [];
  const postBodyImageBlocks: ContentBlock[] = [];

  if (matchedBodies.length > 0) {
    const firstBody = matchedBodies[0]!;
    for (const img of Array.from(clone.querySelectorAll('img[src]'))) {
      if (matchedBodies.some((root) => root.contains(img))) continue;
      const src = img.getAttribute('src') ?? '';
      if (!src) continue;
      const imgBlock: ContentBlock = {
        type: 'image',
        src,
        ...(img.getAttribute('alt') ? { alt: img.getAttribute('alt')! } : {}),
      };
      const pos = img.compareDocumentPosition(firstBody);
      // Node.DOCUMENT_POSITION_FOLLOWING (4) => img comes before firstBody
      if ((pos & 4) !== 0) {
        preBodyImageBlocks.push(imgBlock);
      } else {
        postBodyImageBlocks.push(imgBlock);
      }
    }
  }

  blocks.push(...preBodyImageBlocks);

  for (const root of bodyRoots) {
    const cleanHtml = sanitizeHtmlString(root.innerHTML);
    const parsedDoc = new DOMParser().parseFromString(cleanHtml, 'text/html');
    const parsedBlocks = parseElementChildrenToBlocks(parsedDoc.body);
    if (parsedBlocks.length > 0) {
      blocks.push(...parsedBlocks);
    } else {
      const cleanedText = cleanExtractedProseText(parsedDoc.body.textContent ?? '').trim();
      if (cleanedText && !isMapOrUiNoiseText(cleanedText)) {
        blocks.push({
          type: 'paragraph',
          inlines: [{ type: 'text', text: cleanedText }],
        });
      }
    }
  }

  blocks.push(...postBodyImageBlocks);
  if (placeCallout) {
    blocks.push(placeCallout);
  }

  const images: Array<{ src: string; alt?: string }> = [];
  const seenImgSrcs = new Set<string>();
  for (const img of Array.from(clone.querySelectorAll('img[src]'))) {
    const src = img.getAttribute('src') ?? '';
    if (src && !seenImgSrcs.has(src)) {
      seenImgSrcs.add(src);
      images.push({ src, alt: img.getAttribute('alt') ?? undefined });
    }
  }

  return { blocks, citations, images };
}

function detectDomCompleteness(
  doc: Document,
  turns: AdapterTurnElement[],
  scrollContainer: HTMLElement | null,
  isHeuristicFallback: boolean,
): { completeness: ExtractionCompleteness; warnings: string[]; missingEstimate: number } {
  const warnings: string[] = [];
  let missingEstimate = 0;

  if (turns.length === 0) {
    return {
      completeness: 'unverified',
      warnings: [
        'No conversation turns could be extracted from the page DOM. Ensure a ChatGPT conversation is loaded or import your official ChatGPT archive (.json / .zip).',
      ],
      missingEstimate: 0,
    };
  }

  // Check 1: Non-contiguous turn numbers (sign of virtualized/unmounted older turns)
  const indices = turns
    .map((t) => t.turnIndex)
    .filter((n): n is number => typeof n === 'number')
    .sort((a, b) => a - b);

  if (indices.length > 0) {
    const firstIdx = indices[0]!;
    if (firstIdx > 1) {
      const possibleMissing = Math.max(0, firstIdx - 2);
      if (possibleMissing > 0) {
        missingEstimate += possibleMissing;
        warnings.push(
          `Earliest rendered turn index is ${firstIdx}; older messages may not be loaded in the DOM.`,
        );
      }
    }
    for (let i = 1; i < indices.length; i++) {
      const gap = indices[i]! - indices[i - 1]!;
      if (gap > 1) {
        missingEstimate += gap - 1;
        warnings.push(
          `Detected non-contiguous turn gap between turn ${indices[i - 1]} and ${indices[i]} (possible DOM virtualization).`,
        );
      }
    }
  }

  // Check 2: Scroll container has significant content above viewport or active loading / truncated UI
  if (scrollContainer && scrollContainer.scrollTop > 120) {
    warnings.push(
      'Page scroll position is not at the very top; earlier messages may be lazy-loaded or virtualized.',
    );
  }
  const hasLoadingSpinner = Boolean(
    doc.querySelector('[data-testid="loading-spinner"], .animate-spin'),
  );
  if (hasLoadingSpinner) {
    warnings.push('Page still shows active loading indicators during extraction.');
  }

  const truncatedControls = Array.from(doc.querySelectorAll('main button, [role="main"] button')).filter(
    (btn) => /^(continue generating|show more|load more)/i.test((btn.textContent ?? '').trim()),
  );
  if (truncatedControls.length > 0) {
    warnings.push(
      'Detected collapsed or incomplete response controls ("Continue generating" / "Show more") on the page.',
    );
  }

  // Check 3: Branch switcher indicators ("1 / 2" or "2 / 3") mean alternative branches are NOT in DOM
  const branchIndicators = Array.from(doc.querySelectorAll('button, span')).filter((el) =>
    /^\d+\s*\/\s*\d+$/.test((el.textContent ?? '').trim()),
  );
  if (branchIndicators.length > 0) {
    warnings.push(
      'Conversation contains edited/regenerated message branches; live DOM extraction captures only the currently visible branch. Use Official Archive Import for all branches.',
    );
  }

  const isPartial =
    missingEstimate > 0 ||
    hasLoadingSpinner ||
    truncatedControls.length > 0 ||
    (scrollContainer !== null && scrollContainer.scrollTop > 120);

  if (isPartial || isHeuristicFallback) {
    warnings.push(
      'Recommendation: For guaranteed complete history and all branches, export your official ChatGPT archive (conversations.json / ZIP) and import it into ThreadVault.',
    );
  }

  const completeness: ExtractionCompleteness = isPartial
    ? 'partial'
    : isHeuristicFallback
      ? 'unverified'
      : 'complete';

  return { completeness, warnings, missingEstimate };
}

export async function extractConversationFromDocument(
  doc: Document,
  urlString: string,
  options: DomExtractionOptions = {},
): Promise<Conversation> {
  const scrollContainer = findConversationScrollContainer(doc);

  if (options.autoScrollToLoad && scrollContainer) {
    const maxSteps = options.maxScrollSteps ?? 30;
    const delayMs = options.scrollDelayMs ?? 350;
    let prevCount = extractTurnsFromDom(doc).turns.length;
    let prevScrollHeight = scrollContainer.scrollHeight;
    let stableRounds = 0;

    for (let step = 0; step < maxSteps; step++) {
      scrollContainer.scrollTop = 0;
      await new Promise((r) => setTimeout(r, delayMs));
      const nextCount = extractTurnsFromDom(doc).turns.length;
      const nextScrollHeight = scrollContainer.scrollHeight;
      if (nextCount > prevCount || nextScrollHeight > prevScrollHeight) {
        prevCount = nextCount;
        prevScrollHeight = nextScrollHeight;
        stableRounds = 0;
      } else {
        stableRounds++;
        if (stableRounds >= 3) {
          break;
        }
      }
    }
  }

  const { turns, strategy, isHeuristicFallback, warnings: extractWarnings } = extractTurnsFromDom(doc);
  const { completeness, warnings: compWarnings, missingEstimate } = detectDomCompleteness(
    doc,
    turns,
    scrollContainer,
    isHeuristicFallback,
  );

  const assets: Asset[] = [];
  const assetBySrc = new Map<string, Asset>();
  const messages: Message[] = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const { blocks, citations, images } = extractDomMessageBody(turn.element, urlString);
    const msgAttachments: string[] = [];

    for (const img of images) {
      let asset = assetBySrc.get(img.src);
      if (!asset) {
        const assetId = makeId('dom_img');
        const extMatch = img.src.match(/\.(png|jpg|jpeg|webp|gif|svg)(?:[?#]|$)/i)?.[1]?.toLowerCase();
        const ext = extMatch === 'jpeg' ? 'jpg' : extMatch ?? 'png';
        const mime =
          img.src.match(/^data:(image\/[^;,]+)/i)?.[1]?.toLowerCase() ??
          `image/${ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext}`;
        asset = {
          id: assetId,
          filename: sanitizeFilename(`image_${assets.length + 1}.${mimeToImageExt(mime) ?? ext}`),
          mimeType: mime,
          size: 0,
          kind: 'image',
          sourceUrl: img.src,
          status: img.src.startsWith('data:') ? 'available' : 'external_only',
          ...(img.src.startsWith('data:')
            ? {}
            : { errorMessage: 'Referenced from live DOM URL; binary fetched when images are included.' }),
        };
        assetBySrc.set(img.src, asset);
        assets.push(asset);
      }
      msgAttachments.push(asset.id);
    }

    attachAssetIdsToBlocks(blocks, assetBySrc);

    const msgId = turn.messageId ?? `dom_msg_${i + 1}`;
    messages.push({
      id: msgId,
      parentId: i > 0 ? messages[i - 1]!.id : undefined,
      role: turn.role,
      authorRole: turn.authorRole,
      modelSlug: turn.modelSlug,
      timestamp: turn.timestamp,
      blocks,
      rawText: blocksToPlainText(blocks),
      citations,
      attachments: Array.from(new Set(msgAttachments)),
      orderIndex: i,
      metadata: {
        extractedStrategy: strategy,
        ...(turn.turnIndex !== undefined ? { domTurnIndex: turn.turnIndex } : {}),
      },
    });
  }

  let convId = makeId('dom_conv');
  try {
    const parsedUrl = new URL(urlString);
    const m = parsedUrl.pathname.match(/\/c\/([a-zA-Z0-9-]+)/);
    if (m) convId = m[1]!;
  } catch {
    // Keep generated ID
  }

  const rawTitle = doc.title?.replace(/\s*\|\s*ChatGPT$/i, '').trim();
  const h1Title = doc.querySelector('h1')?.textContent?.trim();
  const cleanedRawTitle = rawTitle && rawTitle !== 'ChatGPT' ? cleanTitleOrHeadingText(rawTitle) : '';
  const cleanedH1Title = h1Title ? cleanTitleOrHeadingText(h1Title) : '';
  const title = cleanedRawTitle || cleanedH1Title || 'ChatGPT Conversation';

  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    id: convId,
    platform: 'chatgpt',
    title,
    updatedAt: new Date().toISOString(),
    sourceMetadata: {
      url: urlString,
      domAdapterStrategy: strategy,
    },
    activeBranchId: messages.length > 0 ? 'branch_1' : undefined,
    messages,
    branches:
      messages.length > 0
        ? [
            {
              id: 'branch_1',
              name: 'Visible Branch',
              rootMessageId: messages[0]?.id,
              leafMessageId: messages[messages.length - 1]?.id ?? 'dom_msg_1',
              messageIds: messages.map((m) => m.id),
              isDefault: true,
            },
          ]
        : [],
    assets,
    extraction: {
      route: 'chatgpt_dom',
      completeness,
      sourceMessageCount: messages.length + missingEstimate,
      extractedMessageCount: messages.length,
      missingMessageCount: missingEstimate,
      warnings: Array.from(new Set([...extractWarnings, ...compWarnings])),
      adapterVersion: DOM_ADAPTER_VERSION,
    },
  };
}
