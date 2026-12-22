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
import { blocksToPlainText, parseMarkdownToBlocks } from '../../core/normalization/markdown-parser';
import { makeId } from '../../utils/hash';
import {
  isFaviconOrTinyUiImage,
  mimeToImageExt,
  pickHighestResFromSrcset,
} from '../../utils/image';
import { isSafeHttpOrRelativeUrl, sanitizeFilename } from '../../utils/path';

export const DOM_ADAPTER_VERSION = '2026-12-04.v4';

export interface DomExtractionOptions {
  autoScrollToLoad?: boolean;
  maxScrollSteps?: number;
  scrollDelayMs?: number;
  maxScrollDurationMs?: number;
  onImageObserved?: (url: string, liveImg?: HTMLImageElement) => void;
}

interface AdapterTurnElement {
  element: Element;
  turnIndex?: number;
  testId?: string;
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

function isIgnoredChromeContainer(el: Element): boolean {
  if (el.closest('nav, aside, [role="navigation"], [data-testid="composer-background"], #composer-background')) {
    return true;
  }
  if (el.matches('form, header, footer')) return true;
  const enclosingForm = el.closest('form');
  if (
    enclosingForm &&
    enclosingForm.querySelector('#prompt-textarea, [data-testid="composer-text-input"], textarea')
  ) {
    return true;
  }
  if (
    el.matches('#prompt-textarea, [data-testid="composer-text-input"]') ||
    Boolean(el.querySelector('#prompt-textarea, [data-testid="composer-text-input"]'))
  ) {
    return true;
  }
  return false;
}

function getSafeComputedOverflowY(el: Element): string {
  try {
    return el.ownerDocument?.defaultView?.getComputedStyle(el)?.overflowY ?? '';
  } catch {
    return '';
  }
}

function isScrollableElement(el: HTMLElement, doc: Document): boolean {
  if (el.scrollHeight <= el.clientHeight + 20) return false;
  const overflowY = getSafeComputedOverflowY(el).toLowerCase();
  if (overflowY === 'hidden' || overflowY === 'clip') {
    return false;
  }
  if (el === doc.documentElement || el === doc.body || el === doc.scrollingElement) {
    return true;
  }
  const cls = typeof el.className === 'string' ? el.className : '';
  return (
    el.hasAttribute('data-scroll-root') ||
    /overflow-y-(?:auto|scroll)/.test(cls) ||
    /^(?:auto|scroll|overlay)$/i.test(overflowY) ||
    el.tagName.toLowerCase() === 'main'
  );
}

function findConversationScrollContainers(doc: Document, anchorEl?: Element): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const ordered: HTMLElement[] = [];

  const addIfScrollable = (el: Element | null | undefined) => {
    if (!(el instanceof HTMLElement) || seen.has(el)) return;
    if (isScrollableElement(el, doc)) {
      seen.add(el);
      ordered.push(el);
    }
  };

  // 1. Walk UP from an anchor turn element to find its true enclosing scroll container(s)
  let cur: Element | null = anchorEl ?? findMainRoot(doc) ?? doc.body;
  while (cur) {
    addIfScrollable(cur);
    cur = cur.parentElement;
  }

  // 2. Check main / scroll-root containers (avoiding nested scrollers inside individual turns)
  const mainRoot = findMainRoot(doc) ?? doc.body;
  if (mainRoot) {
    for (const candidate of Array.from(
      mainRoot.querySelectorAll('[data-scroll-root], [class*="overflow-y-auto"], [class*="overflow-y-scroll"]'),
    )) {
      if (candidate.closest('[data-testid^="conversation-turn-"], [data-message-author-role], pre, table')) {
        continue;
      }
      addIfScrollable(candidate);
    }
  }

  addIfScrollable(doc.scrollingElement);
  addIfScrollable(doc.documentElement);

  // Prefer the container that wraps turns, is explicitly scrollable / actively scrolled, and has the largest delta
  ordered.sort((a, b) => {
    const aWraps = anchorEl && a.contains(anchorEl) ? 1 : 0;
    const bWraps = anchorEl && b.contains(anchorEl) ? 1 : 0;
    if (aWraps !== bWraps) return bWraps - aWraps;

    const isExplicitScroller = (el: HTMLElement): number => {
      const ov = getSafeComputedOverflowY(el);
      const cls = typeof el.className === 'string' ? el.className : '';
      return el.hasAttribute('data-scroll-root') ||
        /^(?:auto|scroll|overlay)$/i.test(ov) ||
        /overflow-y-(?:auto|scroll)/.test(cls)
        ? 1
        : 0;
    };
    const bExp = isExplicitScroller(b);
    const aExp = isExplicitScroller(a);
    if (aExp !== bExp) return bExp - aExp;

    const aScrolled = a.scrollTop > 0 ? 1 : 0;
    const bScrolled = b.scrollTop > 0 ? 1 : 0;
    if (aScrolled !== bScrolled) return bScrolled - aScrolled;

    return b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight);
  });

  return ordered;
}

function findConversationScrollContainer(doc: Document, anchorEl?: Element): HTMLElement | null {
  return findConversationScrollContainers(doc, anchorEl)[0] ?? doc.documentElement;
}

function isNonTurnWrapperContainer(el: Element): boolean {
  const testId = el.getAttribute('data-testid') ?? '';
  if (
    testId.startsWith('conversation-turn-') &&
    !/conversation-turn-\d+/i.test(testId) &&
    el.querySelector('[data-testid^="conversation-turn-"], [data-message-author-role], article')
  ) {
    return true;
  }
  return false;
}

function sortElementsInDocumentOrder(elements: Element[]): Element[] {
  return [...elements].sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    // DOCUMENT_POSITION_FOLLOWING (4) => a precedes b
    if ((pos & 4) !== 0) return -1;
    // DOCUMENT_POSITION_PRECEDING (2) => b precedes a
    if ((pos & 2) !== 0) return 1;
    return 0;
  });
}

function overlapsExistingElements(el: Element, existing: Element[]): boolean {
  return existing.some((item) => item === el || item.contains(el) || el.contains(item));
}

function deduplicateNestedTurns(turns: AdapterTurnElement[]): AdapterTurnElement[] {
  const uniqueElements = filterOutNestedElements(turns.map((t) => t.element));
  const allowed = new Set<Element>(uniqueElements);
  const seen = new Set<Element>();
  const out: AdapterTurnElement[] = [];
  for (const t of turns) {
    if (!allowed.has(t.element) || seen.has(t.element)) continue;
    seen.add(t.element);
    out.push(t);
  }
  return out;
}

function finalizeTurnExtraction(result: {
  turns: AdapterTurnElement[];
  strategy: string;
  isHeuristicFallback: boolean;
  warnings: string[];
}) {
  return {
    ...result,
    turns: deduplicateNestedTurns(result.turns),
  };
}

const EXPLICIT_ROLE_SELECTOR =
  'div[data-message-author-role], [data-message-author-role], li[data-message-role], [data-message-role], [data-turn="user"], [data-turn="assistant"], [data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]';

function expandTurnWrapperToTurns(
  wrapper: Element,
  defaultRoleFallback: MessageRole,
): AdapterTurnElement[] {
  const testId = wrapper.getAttribute('data-testid') ?? '';
  const turnMatch = testId.match(/conversation-turn-(\d+)/);
  const turnIndex = turnMatch ? Number(turnMatch[1]) : undefined;

  const roleNodes = filterOutNestedElements(
    Array.from(wrapper.querySelectorAll(EXPLICIT_ROLE_SELECTOR)),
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
    return [
      {
        element: wrapper,
        turnIndex,
        testId: testId || undefined,
        messageId: msgId,
        role,
        authorRole,
        modelSlug,
        timestamp: ts,
      },
    ];
  }
  if (roleNodes.length > 1) {
    const nonEmptyRoleNodes = roleNodes.filter((rn) => {
      const txt = (rn.textContent ?? '').replace(/\s+/g, ' ').trim();
      return (
        txt.length > 0 ||
        Boolean(
          rn.querySelector(
            'img, pre, table, math, canvas, svg, [data-testid*="canvas"], [data-testid*="artifact"]',
          ),
        )
      );
    });
    const activeRoleNodes = nonEmptyRoleNodes.length > 0 ? nonEmptyRoleNodes : roleNodes;
    return activeRoleNodes.map((rn, subIdx) => {
      const { role, authorRole } = inferRoleFromElement(rn, 'other');
      const msgId = rn.getAttribute('data-message-id') ?? undefined;
      const modelSlug = rn.getAttribute('data-message-model-slug') ?? undefined;
      const ts =
        wrapper.querySelector('time[datetime]')?.getAttribute('datetime') ??
        rn.querySelector('time[datetime]')?.getAttribute('datetime') ??
        undefined;
      return {
        element: activeRoleNodes.length === 1 ? wrapper : rn,
        turnIndex,
        testId: testId ? (activeRoleNodes.length === 1 ? testId : `${testId}#sub-${subIdx}`) : undefined,
        messageId: msgId,
        role,
        authorRole,
        modelSlug,
        timestamp: ts,
      };
    });
  }
  const { role, authorRole } = inferRoleFromElement(wrapper, defaultRoleFallback);
  return [
    {
      element: wrapper,
      turnIndex,
      testId: testId || undefined,
      messageId: wrapper.getAttribute('data-message-id') ?? undefined,
      role,
      authorRole,
      modelSlug: wrapper.getAttribute('data-message-model-slug') ?? undefined,
      timestamp: wrapper.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
    },
  ];
}

function extractTurnsFromDom(doc: Document): {
  turns: AdapterTurnElement[];
  strategy: string;
  isHeuristicFallback: boolean;
  warnings: string[];
} {
  const warnings: string[] = [];
  const searchScope = findMainRoot(doc) ?? doc;

  // Strategy 1 (modern ChatGPT + hybrid wrapper merge):
  // Collect [data-testid^="conversation-turn-"] wrappers plus any un-wrapped explicit role/turn blocks in <main>
  const rawTurnWrappers = Array.from(
    doc.querySelectorAll(
      'article[data-testid^="conversation-turn-"], [data-testid^="conversation-turn-"]',
    ),
  ).filter((el) => !isNonTurnWrapperContainer(el) && !isIgnoredChromeContainer(el));
  const turnWrappers = filterOutNestedElements(rawTurnWrappers);

  const explicitRoleSelector = EXPLICIT_ROLE_SELECTOR;
  const explicitRoleEls = filterOutNestedElements(
    Array.from(searchScope.querySelectorAll(explicitRoleSelector)).filter(
      (el) => !isIgnoredChromeContainer(el),
    ),
  );

  // Also check bare <article> and [data-message-id] / [data-turn-id] elements inside <main>
  const extraArticleEls = filterOutNestedElements(
    Array.from(searchScope.querySelectorAll('article, [data-message-id], [data-turn-id]')).filter((el) => {
      if (isIgnoredChromeContainer(el)) return false;
      const text = (el.textContent ?? '').trim();
      if (!text && !el.querySelector('img')) return false;
      return Boolean(
        el.hasAttribute('data-message-id') ||
          el.hasAttribute('data-turn-id') ||
          el.querySelector(
            '.markdown, [data-testid="message-text"], .whitespace-pre-wrap, [data-message-id], p, pre, ul, ol, table',
          ),
      );
    }),
  );

  if (turnWrappers.length > 0) {
    const combinedRoots = [...turnWrappers];
    for (const rel of explicitRoleEls) {
      if (!overlapsExistingElements(rel, combinedRoots)) {
        combinedRoots.push(rel);
      }
    }
    for (const art of extraArticleEls) {
      if (!overlapsExistingElements(art, combinedRoots)) {
        combinedRoots.push(art);
      }
    }

    const orderedRoots = sortElementsInDocumentOrder(combinedRoots);
    const turns: AdapterTurnElement[] = [];

    for (const wrapper of orderedRoots) {
      turns.push(
        ...expandTurnWrapperToTurns(wrapper, turns.length % 2 === 0 ? 'user' : 'assistant'),
      );
    }
    return finalizeTurnExtraction({ turns, strategy: 'turn-articles-v3', isHeuristicFallback: false, warnings });
  }

  // Strategy 2: Explicit role-marked / search-unit / main article message elements
  if (explicitRoleEls.length > 0) {
    const combined = [...explicitRoleEls];
    for (const art of extraArticleEls) {
      if (!overlapsExistingElements(art, combined)) {
        combined.push(art);
      }
    }
    const ordered = sortElementsInDocumentOrder(combined);
    const hasSearchUnitOnly =
      ordered.every((el) => el.hasAttribute('data-chatgpt-search-unit-key'));

    const expandToEnclosingSingleRoleTurn = (el: Element): Element => {
      const parent = el.parentElement;
      if (
        !parent ||
        parent === doc.body ||
        parent === doc.documentElement ||
        parent.matches('main, [role="main"], ul, ol, [data-testid="conversation-turn-list"]') ||
        isNonTurnWrapperContainer(parent) ||
        isIgnoredChromeContainer(parent)
      ) {
        return el;
      }
      const roleChildren = filterOutNestedElements(Array.from(parent.querySelectorAll(explicitRoleSelector)));
      if (roleChildren.length !== 1) return el;
      const hasSiblingContent = Array.from(parent.querySelectorAll('img, [data-testid*="canvas"], [data-testid*="attachment"]')).some(
        (node) => !el.contains(node),
      );
      return hasSiblingContent ? parent : el;
    };

    const turns: AdapterTurnElement[] = ordered.map((el, idx) => {
      const { role, authorRole } = inferRoleFromElement(el, idx % 2 === 0 ? 'user' : 'assistant');
      const turnEl = expandToEnclosingSingleRoleTurn(el);
      return {
        element: turnEl,
        testId: el.getAttribute('data-testid') ?? turnEl.getAttribute('data-testid') ?? undefined,
        messageId: el.getAttribute('data-message-id') ?? turnEl.getAttribute('data-message-id') ?? undefined,
        role,
        authorRole,
        modelSlug: el.getAttribute('data-message-model-slug') ?? undefined,
        timestamp:
          turnEl.querySelector('time[datetime]')?.getAttribute('datetime') ??
          el.querySelector('time[datetime]')?.getAttribute('datetime') ??
          undefined,
      };
    });
    return finalizeTurnExtraction({
      turns,
      strategy: hasSearchUnitOnly ? 'search-unit-key-v1' : 'role-attributes-v3',
      isHeuristicFallback: false,
      warnings,
    });
  }

  // Strategy 3: ChatGPT search unit key selectors anywhere in document (outside <main> fallback)
  const searchUnitEls = filterOutNestedElements(
    Array.from(
      doc.querySelectorAll(
        '[data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]',
      ),
    ).filter((el) => !isIgnoredChromeContainer(el)),
  );
  if (searchUnitEls.length > 0) {
    const turns: AdapterTurnElement[] = searchUnitEls.map((el) => {
      const { role, authorRole } = inferRoleFromElement(el, 'other');
      return {
        element: el,
        testId: el.getAttribute('data-testid') ?? undefined,
        messageId: el.getAttribute('data-message-id') ?? undefined,
        role,
        authorRole,
        modelSlug: el.getAttribute('data-message-model-slug') ?? undefined,
        timestamp: el.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
      };
    });
    return finalizeTurnExtraction({
      turns,
      strategy: 'search-unit-key-v1',
      isHeuristicFallback: false,
      warnings,
    });
  }

  // Strategy 4: [data-message-id] blocks across main / role="main" / document
  const msgIdEls = filterOutNestedElements(
    Array.from(searchScope.querySelectorAll('[data-message-id]')).filter(
      (el) => !isIgnoredChromeContainer(el),
    ),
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
        testId: el.getAttribute('data-testid') ?? undefined,
        messageId: el.getAttribute('data-message-id') ?? undefined,
        role,
        authorRole,
        modelSlug: el.getAttribute('data-message-model-slug') ?? undefined,
        timestamp: el.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
      };
    });
    return finalizeTurnExtraction({
      turns,
      strategy: 'message-id-fallback-v2',
      isHeuristicFallback: true,
      warnings,
    });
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
      if (isIgnoredChromeContainer(el)) return false;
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
          testId: el.getAttribute('data-testid') ?? undefined,
          role,
          authorRole,
          timestamp: el.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined,
        };
      });
      return finalizeTurnExtraction({
        turns,
        strategy: 'container-fallback-v1',
        isHeuristicFallback: true,
        warnings,
      });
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

function extractBackgroundImageUrl(el: Element): string {
  const styleAttr = el.getAttribute('style') ?? '';
  let bg = '';
  const inlineMatch = styleAttr.match(/background-image\s*:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/i);
  if (inlineMatch?.[1]) {
    bg = inlineMatch[1];
  } else {
    try {
      const computed = el.ownerDocument?.defaultView?.getComputedStyle(el)?.backgroundImage ?? '';
      const compMatch = computed.match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/i);
      if (compMatch?.[1]) bg = compMatch[1];
    } catch {
      // Ignore computed style errors in mocked DOM
    }
  }
  return bg.trim();
}

function resolvePictureOrImgSource(liveImg: Element | undefined, cloneImg: Element): string {
  const srcsetCandidate = pickHighestResFromSrcset(
    liveImg?.getAttribute('srcset') ??
      cloneImg.getAttribute('srcset') ??
      liveImg?.closest('picture')?.querySelector('source[srcset]')?.getAttribute('srcset') ??
      cloneImg.closest('picture')?.querySelector('source[srcset]')?.getAttribute('srcset'),
  );
  const liveCurrent = (liveImg as HTMLImageElement | undefined)?.currentSrc || '';
  const fallbackAttr = extractImageSrcFromElement(liveImg ?? cloneImg);
  return srcsetCandidate || liveCurrent || fallbackAttr;
}

function syncAndFilterImages(
  liveRoot: Element,
  cloneRoot: Element,
  baseUrl: string,
  onImageObserved?: (url: string, liveImg?: HTMLImageElement) => void,
): void {
  const liveImgs = Array.from(liveRoot.querySelectorAll('img'));
  const cloneImgs = Array.from(cloneRoot.querySelectorAll('img'));

  for (let i = 0; i < cloneImgs.length; i++) {
    const cloneImg = cloneImgs[i]!;
    const liveImg = liveImgs[i] as HTMLImageElement | undefined;

    const rawCandidate = resolvePictureOrImgSource(liveImg, cloneImg);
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
    onImageObserved?.(resolvedUrl, liveImg);
  }

  // Capture CSS background-image thumbnails (used by some ChatGPT attachment previews) when no <img> exists inside
  const liveStyled = Array.from(liveRoot.querySelectorAll('[style*="background-image"]'));
  const cloneStyled = Array.from(cloneRoot.querySelectorAll('[style*="background-image"]'));
  for (let i = 0; i < cloneStyled.length; i++) {
    const cloneBox = cloneStyled[i]!;
    const liveBox = liveStyled[i];
    if (cloneBox.querySelector('img')) continue;
    const bgRaw = extractBackgroundImageUrl(liveBox ?? cloneBox);
    const resolvedBg = resolveSafeImageUrl(bgRaw, baseUrl);
    if (
      !resolvedBg ||
      isFaviconOrTinyUiImage({
        src: resolvedBg,
        className: cloneBox.getAttribute('class') ?? '',
        alt: cloneBox.getAttribute('aria-label') ?? '',
      })
    ) {
      continue;
    }
    const doc = cloneRoot.ownerDocument;
    if (doc) {
      const img = doc.createElement('img');
      img.setAttribute('src', resolvedBg);
      img.setAttribute('alt', cloneBox.getAttribute('aria-label') || 'Attachment image');
      cloneBox.appendChild(img);
      onImageObserved?.(resolvedBg);
    }
  }
}

const FILE_EXT_BADGE_RE = /\.(?:pdf|docx?|xlsx?|pptx?|csv|txt|md|json|zip|tar|gz|png|jpe?g|webp|gif|ipynb|py|ts|js|html)(?:\b|(?=[A-Z]))/i;
const KNOWN_UI_ACTION_BUTTON_RE =
  /^(?:copy|copy code|copy table|edit|edit message|regenerate|try again|read aloud|share|good response|bad response|like|dislike|thumbs up|thumbs down|continue generating|keep generating|show more|load more|more|close|cancel|save|send|stop|scroll to bottom|sources|search|open|view|download|expand|collapse|previous|next|\d+\s*\/\s*\d+)$/i;

function isInsideActionChrome(el: Element): boolean {
  return Boolean(
    el.closest(
      'pre, [role="toolbar"], [role="tooltip"], [data-testid="turn-action-controls"], [data-testid*="turn-action"], [data-testid="copy-turn-action-button"], [data-testid*="action-button"], [data-testid*="feedback"], [data-testid*="branch"], nav',
    ),
  );
}

function isAttachmentOrContentCardButton(btn: Element): boolean {
  if (isInsideActionChrome(btn)) return false;
  if (
    btn.matches('[data-testid*="attachment"], [data-testid*="file"], [data-testid*="canvas"], [data-testid*="artifact"]') ||
    Boolean(btn.querySelector('[data-testid*="attachment"], [data-testid*="file"], [data-testid*="canvas"], [data-testid*="artifact"]'))
  ) {
    return true;
  }
  const text = cleanExtractedProseText(btn.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!text || KNOWN_UI_ACTION_BUTTON_RE.test(text)) return false;
  // Preserve any non-action text inside content/widget/checklist buttons (not just >= 28 chars)
  return true;
}

function separateAdjacentFileBadgeSpans(container: Element): void {
  const doc = container.ownerDocument;
  if (!doc) return;
  const fullText = (container.textContent ?? '').trim();
  if (!FILE_EXT_BADGE_RE.test(fullText)) return;
  const leaves = Array.from(container.querySelectorAll('span, div, p')).filter(
    (n) => n.children.length === 0 && (n.textContent ?? '').trim().length > 0,
  );
  for (let i = 1; i < leaves.length; i++) {
    const prev = leaves[i - 1]!;
    const cur = leaves[i]!;
    const prevTxt = prev.textContent ?? '';
    const curTxt = cur.textContent ?? '';
    if (prevTxt && curTxt && !/\s$/.test(prevTxt) && !/^\s/.test(curTxt)) {
      if (/^(?:pdf|code|ipynb|csv|json|doc|docx|xlsx|txt|zip|html|image)$/i.test(curTxt.trim())) {
        cur.textContent = ` (${curTxt.trim()})`;
      } else {
        prev.after(doc.createTextNode(' '));
      }
    }
  }
}

function stripUiAndMapChrome(clone: Element): void {
  const richContentSelector =
    'img[src], .markdown, [class*="markdown"], .prose, [data-testid="message-text"], p, pre, table, ul, ol, h1, h2, h3, h4, figure, blockquote, [data-testid*="artifact"], [data-testid*="canvas"], .ProseMirror, [contenteditable="true"]';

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
    // Preserve uploaded user screenshots, file attachment chips, assistant chart/image buttons, checklist items, or Canvas cards wrapped in <button>
    if (ui.tagName.toLowerCase() === 'button') {
      if (ui.querySelector('img[src], p, pre, table, ul, ol, h1, h2, h3, h4, figure, blockquote, [data-testid*="artifact"], [data-testid*="canvas"], .ProseMirror, [contenteditable="true"]') || isAttachmentOrContentCardButton(ui)) {
        separateAdjacentFileBadgeSpans(ui);
        const doc = clone.ownerDocument;
        const frag = doc.createDocumentFragment();
        while (ui.firstChild) frag.appendChild(ui.firstChild);
        if (ui.nextSibling && doc) {
          frag.appendChild(doc.createTextNode(' '));
        }
        ui.replaceWith(frag);
        continue;
      }
      ui.remove();
      continue;
    }
    // Never wipe an entire turn/prose/image/canvas block inside decorative/feedback/toolbar/action selectors
    if (
      ui.matches('[role="toolbar"], [role="tooltip"], [data-testid="turn-action-controls"], [data-testid*="turn-action"], [data-testid*="branch"], [data-testid*="feedback"], [data-testid*="action-button"]') &&
      ui.querySelector(richContentSelector + ', [data-message-author-role]')
    ) {
      continue;
    }
    ui.remove();
  }

  // Strip standalone screen-reader speaker labels ("You said:", "ChatGPT said:") even if not marked .sr-only
  for (const labelEl of Array.from(clone.querySelectorAll('h1, h2, h3, h4, h5, h6'))) {
    const txt = (labelEl.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (/^(?:you said|chatgpt said|assistant said):?$/.test(txt)) {
      labelEl.remove();
    }
  }

  // 2. Remove decorative SVG icons (keep KaTeX MathML <annotation> intact)
  for (const svg of Array.from(clone.querySelectorAll('svg'))) {
    if (!svg.closest('.katex, .katex-display, math')) {
      svg.remove();
    }
  }

  // 3. Remove small decorative [aria-hidden="true"] elements outside KaTeX and rich prose blocks
  for (const hidden of Array.from(clone.querySelectorAll('[aria-hidden="true"]'))) {
    if (
      !hidden.closest('.katex, .katex-display') &&
      !hidden.querySelector('.katex, .katex-display, annotation[encoding="application/x-tex"]') &&
      !hidden.querySelector(richContentSelector) &&
      (hidden.textContent?.trim().length ?? 0) <= 120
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
        '[data-testid*="place-card"], [data-testid*="places"], [data-testid="place"], .place-card',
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

    // Ensure word-boundary whitespace between a citation/link pill and adjacent inline text
    // so e.g. `advisory page` + `Institute of Computer Science` never glues together.
    if (doc) {
      const prevNode = a.previousSibling;
      if (prevNode && prevNode.nodeType === 3 && prevNode.textContent && !/\s$/.test(prevNode.textContent)) {
        a.before(doc.createTextNode(' '));
      }
      const nextNode = a.nextSibling;
      if (nextNode && nextNode.nodeType === 3 && nextNode.textContent && !/^\s|^[,.;:!?)}\]]/.test(nextNode.textContent)) {
        a.after(doc.createTextNode(' '));
      } else if (nextNode && nextNode.nodeType === 1) {
        const nextEl = nextNode as Element;
        const nextTxt = nextEl.textContent ?? '';
        if (nextTxt.trim() && !/^\s|^[,.;:!?)}\]]/.test(nextTxt)) {
          a.after(doc.createTextNode(' '));
        }
      }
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

  // Also strip standalone non-anchor `+1`/`+2` citation counter badges inside
  // source-pill containers so prose never ends with `Federal Foreign Office+1`.
  for (const el of Array.from(
    clone.querySelectorAll('[data-testid*="citation"], [data-testid*="source"], .citation, [class*="citation"], [class*="source-pill"]'),
  )) {
    const raw = (el.textContent ?? '').trim();
    if (/^\+\s*\d+$/.test(raw)) {
      el.remove();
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

function replaceKatexWithLatexPlaceholders(root: Element): void {
  const doc = root.ownerDocument;
  // Replace display math blocks first so nested .katex elements are handled once cleanly
  for (const el of Array.from(root.querySelectorAll('.katex-display'))) {
    const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation');
    const latex = ann?.textContent?.trim();
    if (!latex) continue;
    const placeholder = doc.createElement('div');
    placeholder.className = 'tv-katex-display';
    placeholder.setAttribute('data-tv-latex', latex);
    el.replaceWith(placeholder);
  }

  for (const el of Array.from(root.querySelectorAll('.katex'))) {
    if (el.closest('.tv-katex-display, .katex-display')) continue;
    const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation');
    const latex = ann?.textContent?.trim();
    if (!latex) continue;
    const placeholder = doc.createElement('span');
    placeholder.className = 'tv-katex-inline';
    placeholder.setAttribute('data-tv-latex', latex);
    el.replaceWith(placeholder);
  }

  // Strip visual-only KaTeX HTML spans so formula tokens never leak into prose text
  for (const katexHtml of Array.from(root.querySelectorAll('.katex-html'))) {
    katexHtml.remove();
  }
}

function domBodyToUserMarkdownText(body: HTMLElement): string {
  const doc = body.ownerDocument;
  for (const displayMath of Array.from(body.querySelectorAll('.tv-katex-display[data-tv-latex]'))) {
    const latex = displayMath.getAttribute('data-tv-latex')?.trim() ?? '';
    displayMath.replaceWith(doc.createTextNode(latex ? `\n$$\n${latex}\n$$\n` : ''));
  }
  for (const inlineMath of Array.from(body.querySelectorAll('.tv-katex-inline[data-tv-latex]'))) {
    const latex = inlineMath.getAttribute('data-tv-latex')?.trim() ?? '';
    inlineMath.replaceWith(doc.createTextNode(latex ? `$${latex}$` : ''));
  }
  for (const br of Array.from(body.querySelectorAll('br'))) {
    br.replaceWith(doc.createTextNode('\n'));
  }
  for (const blockEl of Array.from(body.querySelectorAll('p, div'))) {
    blockEl.after(doc.createTextNode('\n'));
  }
  return cleanExtractedProseText(body.textContent ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isDiagramSvgElement(svg: Element, liveSvg?: Element): boolean {
  if (
    svg.closest(
      '.katex, .katex-display, math, [role="toolbar"], .mapboxgl-control-container, [data-testid*="turn-action"], [data-testid*="icon"]',
    )
  ) {
    return false;
  }
  const btnAncestor = svg.closest('button');
  if (btnAncestor && !svg.matches('[data-d-component="svg"], [role="img"], .mermaid')) {
    return false;
  }
  if (svg.matches('[data-d-component="svg"], [role="img"], .mermaid')) {
    return true;
  }
  if (svg.closest('a[href]')) return false;

  const shapeCount = svg.querySelectorAll(
    'path, rect, circle, ellipse, polygon, polyline, line, text',
  ).length;
  if (shapeCount < 3) return false;

  const vb = svg.getAttribute('viewBox') ?? '';
  const vbMatch = vb.match(/[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/);
  const vbW = vbMatch ? Number(vbMatch[1]) : 0;
  const attrW = Number(svg.getAttribute('width') ?? 0);
  let rectW: number;
  try {
    rectW = liveSvg ? liveSvg.getBoundingClientRect().width : 0;
  } catch {
    rectW = 0;
  }
  return Math.max(vbW, attrW, rectW) >= 80;
}

function convertInlineDiagramSvgsToImg(liveRoot: Element, cloneRoot: Element): void {
  const liveSvgs = Array.from(liveRoot.querySelectorAll('svg'));
  const cloneSvgs = Array.from(cloneRoot.querySelectorAll('svg'));
  const doc = cloneRoot.ownerDocument;
  if (!doc) return;

  for (let i = 0; i < cloneSvgs.length; i++) {
    const cloneSvg = cloneSvgs[i]!;
    const liveSvg = liveSvgs[i];
    if (!isDiagramSvgElement(cloneSvg, liveSvg)) continue;

    if (!cloneSvg.getAttribute('xmlns')) {
      cloneSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
    try {
      const rect = liveSvg?.getBoundingClientRect();
      if (rect && rect.width >= 60 && rect.height >= 40) {
        if (!cloneSvg.getAttribute('width') || cloneSvg.getAttribute('width')?.endsWith('%')) {
          cloneSvg.setAttribute('width', String(Math.round(rect.width)));
        }
        if (!cloneSvg.getAttribute('height') || cloneSvg.getAttribute('height')?.endsWith('%')) {
          cloneSvg.setAttribute('height', String(Math.round(rect.height)));
        }
      }
    } catch {
      // Ignore layout queries in non-layout environments
    }

    let xml: string;
    try {
      xml = typeof XMLSerializer !== 'undefined' ? new XMLSerializer().serializeToString(cloneSvg) : cloneSvg.outerHTML;
    } catch {
      xml = cloneSvg.outerHTML;
    }
    if (!xml || !xml.includes('<svg')) continue;

    const img = doc.createElement('img');
    img.setAttribute('src', `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`);
    const ariaLabel = cloneSvg.getAttribute('aria-label')?.trim();
    img.setAttribute('alt', ariaLabel || 'Diagram');
    cloneSvg.replaceWith(img);
  }
}

function deduplicateAdjacentIdenticalBlocks(blocks: ContentBlock[]): ContentBlock[] {
  const out: ContentBlock[] = [];
  let prevShortText = '';
  for (const b of blocks) {
    if (b.type === 'paragraph' || b.type === 'heading') {
      const txt = blocksToPlainText([b]).replace(/\s+/g, ' ').trim();
      if (txt && txt.length <= 200 && txt === prevShortText) {
        continue;
      }
      prevShortText = txt;
    } else {
      prevShortText = '';
    }
    out.push(b);
  }
  return out;
}

function extractDomMessageBody(
  turnEl: Element,
  baseUrl: string,
  role?: MessageRole,
  onImageObserved?: (url: string, liveImg?: HTMLImageElement) => void,
  doc?: Document,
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

  syncAndFilterImages(turnEl, clone, baseUrl, onImageObserved);
  convertInlineDiagramSvgsToImg(turnEl, clone);
  replaceKatexWithLatexPlaceholders(clone);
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
      clone.querySelectorAll(
        '.markdown, [class*="markdown"], .prose, [data-testid="message-text"], .whitespace-pre-wrap, [data-testid*="canvas"], [data-testid*="artifact"], .ProseMirror, [contenteditable="true"]',
      ),
    ).filter((el) => !el.closest('pre')),
  ).filter(
    (el) =>
      (el.textContent?.trim().length ?? 0) > 0 ||
      Boolean(
        el.querySelector('img[src], pre, table, ul, ol, math, .tv-katex-display, .tv-katex-inline'),
      ),
  );

  const matchedTextLen = matchedBodies.reduce(
    (sum, el) => sum + (el.textContent?.replace(/\s+/g, ' ').trim().length ?? 0),
    0,
  );
  const cloneTextLen = clone.textContent?.replace(/\s+/g, ' ').trim().length ?? 0;
  // Never drop outer prose/headings/tables/lists/cards when matchedBodies only captures nested sub-cards
  const hasUnmatchedRichBlock =
    matchedBodies.length > 0 &&
    Array.from(
      clone.querySelectorAll('h1, h2, h3, h4, h5, h6, p, table, ul, ol, pre, blockquote'),
    ).some((el) => {
      if (matchedBodies.some((root) => root === el || root.contains(el))) return false;
      return (el.textContent?.trim().length ?? 0) > 0;
    });
  const useWholeClone =
    matchedBodies.length === 0 ||
    hasUnmatchedRichBlock ||
    cloneTextLen >= matchedTextLen + 8;

  const blocks: ContentBlock[] = [];
  const bodyRoots: Element[] = !useWholeClone ? matchedBodies : [clone];

  const preBodyImageBlocks: ContentBlock[] = [];
  const postBodyImageBlocks: ContentBlock[] = [];

  if (!useWholeClone && matchedBodies.length > 0) {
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

  const parseRootsIntoBlocks = (roots: Element[]) => {
    for (const root of roots) {
      const rootCopy = root.cloneNode(true) as Element;
      const hasRichHtml = Boolean(
        rootCopy.querySelector(
          'pre, table, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, strong, b, em, i, code, a',
        ),
      );

      // Protect already-validated img[src] (especially blob: and data:image/ URLs) across DOMPurify
      const imgTokens = new Map<string, { src: string; alt?: string; title?: string; position: 'pre' | 'post' }>();
      let imgTokenCounter = 0;
      const rootDoc = rootCopy.ownerDocument ?? clone.ownerDocument;
      for (const img of Array.from(rootCopy.querySelectorAll('img[src]'))) {
        const src = img.getAttribute('src') ?? '';
        if (!src) continue;
        const token = `tvimg_${++imgTokenCounter}`;
        imgTokens.set(token, {
          src,
          alt: img.getAttribute('alt') ?? undefined,
          title: img.getAttribute('title') ?? undefined,
          position: img.closest('.whitespace-pre-wrap') ? 'post' : 'pre',
        });
        if (rootDoc) {
          const placeholder = rootDoc.createElement('span');
          placeholder.setAttribute('data-tv-img-token', token);
          img.replaceWith(placeholder);
        }
      }

      const cleanHtml = sanitizeHtmlString(rootCopy.innerHTML);
      const parsedDoc = new DOMParser().parseFromString(cleanHtml, 'text/html');

      for (const ph of Array.from(parsedDoc.body.querySelectorAll('span[data-tv-img-token]'))) {
        const token = ph.getAttribute('data-tv-img-token') ?? '';
        const meta = imgTokens.get(token);
        if (!meta) continue;
        const restoredImg = parsedDoc.createElement('img');
        restoredImg.setAttribute('src', meta.src);
        if (meta.alt) restoredImg.setAttribute('alt', meta.alt);
        if (meta.title) restoredImg.setAttribute('title', meta.title);
        ph.replaceWith(restoredImg);
      }

      if (role === 'user' && !hasRichHtml) {
        const inlineImgs = Array.from(imgTokens.values());
        const userMd = domBodyToUserMarkdownText(parsedDoc.body);
        if (userMd && !isMapOrUiNoiseText(userMd)) {
          const mdBlocks = parseMarkdownToBlocks(userMd);
          if (mdBlocks.length > 0) {
            for (const im of inlineImgs) {
              if (im.position === 'pre') {
                blocks.push({
                  type: 'image',
                  src: im.src,
                  ...(im.alt ? { alt: im.alt } : {}),
                });
              }
            }
            blocks.push(...mdBlocks);
            for (const im of inlineImgs) {
              if (im.position === 'post') {
                blocks.push({
                  type: 'image',
                  src: im.src,
                  ...(im.alt ? { alt: im.alt } : {}),
                });
              }
            }
            continue;
          }
        }
      }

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
  };

  parseRootsIntoBlocks(bodyRoots);
  // Fallback to full clone body if matched sub-containers yielded 0 content blocks
  if (blocks.length === 0 && bodyRoots[0] !== clone) {
    parseRootsIntoBlocks([clone]);
  }

  // If this turn only contains a collapsed Canvas card title, try pulling matching open Canvas panel prose if visible
  if (role === 'assistant' && doc && clone.querySelector('[data-testid*="canvas"], [data-testid*="artifact"]')) {
    const bodyText = blocksToPlainText(blocks).replace(/\s+/g, ' ').trim();
    if (bodyText && bodyText.length <= 180) {
      const openCanvas = doc.querySelector(
        '[data-testid="canvas-panel"] .ProseMirror, [data-testid="canvas-editor"] .ProseMirror, aside .ProseMirror[contenteditable="true"]',
      );
      const canvasText = openCanvas?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      if (openCanvas && canvasText.length > bodyText.length + 40) {
        const titleHead = bodyText.slice(0, 48).toLowerCase();
        if (canvasText.toLowerCase().includes(titleHead)) {
          parseRootsIntoBlocks([openCanvas]);
        }
      }
    }
  }

  blocks.push(...postBodyImageBlocks);
  if (placeCallout) {
    blocks.push(placeCallout);
  }

  const dedupedBlocks = deduplicateAdjacentIdenticalBlocks(blocks);

  const images: Array<{ src: string; alt?: string }> = [];
  const seenImgSrcs = new Set<string>();
  for (const img of Array.from(clone.querySelectorAll('img[src]'))) {
    const src = img.getAttribute('src') ?? '';
    if (src && !seenImgSrcs.has(src)) {
      seenImgSrcs.add(src);
      images.push({ src, alt: img.getAttribute('alt') ?? undefined });
    }
  }

  return { blocks: dedupedBlocks, citations, images };
}

function detectDomCompleteness(
  doc: Document,
  turns: Array<{
    turnIndex?: number;
    role?: MessageRole;
    blocks?: ContentBlock[];
    images?: Array<{ src: string }>;
  }>,
  scrollContainer: HTMLElement | null,
  isHeuristicFallback: boolean,
  scrollStats?: {
    didAutoScroll?: boolean;
    hitScrollLimit?: boolean;
  },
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
          `Earliest rendered turn index is ${firstIdx} (${turns.length} DOM turn(s) extracted); older messages may not be loaded in the DOM.`,
        );
      }
    }
    for (let i = 1; i < indices.length; i++) {
      const gap = indices[i]! - indices[i - 1]!;
      if (gap > 1) {
        missingEstimate += gap - 1;
        warnings.push(
          `Detected non-contiguous turn gap between turn ${indices[i - 1]} and ${indices[i]} after extracting ${turns.length} DOM turn(s) (possible DOM virtualization).`,
        );
      }
    }
  }

  // Check 2: Scroll container has significant content above viewport (when auto-scroll did not sweep) or scroll limit reached
  const hasScrolledPastTopWithoutSweep =
    !scrollStats?.didAutoScroll && scrollContainer !== null && scrollContainer.scrollTop > 120;
  if (hasScrolledPastTopWithoutSweep) {
    warnings.push(
      `Page scroll position is not at the very top (${turns.length} DOM turn(s) extracted); earlier messages may be lazy-loaded or virtualized.`,
    );
  }
  if (scrollStats?.hitScrollLimit) {
    warnings.push(
      `Auto-scroll reached the step limit while sweeping a long thread (${turns.length} DOM turn(s) extracted); additional turns may remain unloaded. Use Official Archive Import (.json / .zip) for complete history.`,
    );
  }
  const hasLoadingSpinner = Boolean(
    doc.querySelector('[data-testid="loading-spinner"], .animate-spin'),
  );
  if (hasLoadingSpinner) {
    warnings.push('Page still shows active loading indicators during extraction.');
  }

  const truncatedControls = Array.from(doc.querySelectorAll('main button, [role="main"] button')).filter(
    (btn) => {
      if (
        btn.closest(
          'nav, aside, [role="dialog"], [data-testid*="citation"], [data-testid*="source"], [class*="citation"], [class*="source"], [class*="footnote"], [class*="place"]',
        )
      ) {
        return false;
      }
      const label = (btn.textContent ?? '').trim();
      if (/^(continue generating|keep generating|load earlier messages|load more messages)\b/i.test(label)) {
        return true;
      }
      if (/^(show more|load more)\b/i.test(label)) {
        return Boolean(
          btn.closest(
            '[data-message-author-role="assistant"] .markdown, [data-testid="assistant-message"] .markdown, [data-testid*="truncated"], [class*="truncated"]',
          ),
        );
      }
      return false;
    },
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

  const emptyTurnCount = turns.filter(
    (t) => Array.isArray(t.blocks) && t.blocks.length === 0 && (t.images?.length ?? 0) === 0,
  ).length;
  if (emptyTurnCount > 0) {
    warnings.push(
      `${emptyTurnCount} extracted turn(s) had empty DOM content (collapsed tool/reasoning card or unhydrated DOM).`,
    );
  }

  let consecutiveUserTurns = 0;
  for (let i = 1; i < turns.length; i++) {
    if (turns[i]?.role === 'user' && turns[i - 1]?.role === 'user') {
      consecutiveUserTurns++;
    }
  }
  if (consecutiveUserTurns > 0) {
    warnings.push(
      `Detected ${consecutiveUserTurns} consecutive user turn(s) without an intervening assistant response; verify no assistant reply was still virtualized.`,
    );
  }

  const isPartial =
    missingEstimate > 0 ||
    emptyTurnCount > 0 ||
    hasLoadingSpinner ||
    truncatedControls.length > 0 ||
    Boolean(scrollStats?.hitScrollLimit) ||
    hasScrolledPastTopWithoutSweep;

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

interface AccumulatedTurnRecord {
  key: string;
  element: Element;
  turnIndex?: number;
  testId?: string;
  messageId?: string;
  role: MessageRole;
  authorRole: string;
  modelSlug?: string;
  timestamp?: string;
  strategy: string;
  isHeuristicFallback: boolean;
  textSignature: string;
  plainLength: number;
  sourceLength: number;
  rawImgCount: number;
  blocks: ContentBlock[];
  citations: Citation[];
  images: Array<{ src: string; alt?: string }>;
  discoveryOrder: number;
  lastScrollTop: number;
  approxDocY?: number;
  seenInPhase2: boolean;
}

function measureTurnDocY(turnEl: Element, scrollContainer: HTMLElement | null): number | undefined {
  try {
    const r = turnEl.getBoundingClientRect();
    if (r.width === 0 && r.height === 0 && r.top === 0 && r.bottom === 0) {
      return undefined;
    }
    const cTop = scrollContainer ? scrollContainer.getBoundingClientRect().top : 0;
    const sTop = scrollContainer ? scrollContainer.scrollTop : 0;
    return Math.round(r.top - cTop + sTop);
  } catch {
    return undefined;
  }
}

function buildContentSignature(role: MessageRole, rawText: string, imageCount: number): string {
  const norm = rawText.replace(/\s+/g, ' ').trim();
  const head = norm.slice(0, 300);
  const tail = norm.length > 300 ? norm.slice(-80) : '';
  return `${role}|${norm.length}|${imageCount}|${head}|${tail}`;
}

export function truncateTitleAtWordBoundary(raw: string, maxLen = 80): string {
  const cleaned = cleanTitleOrHeadingText(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  const sliceLen = Math.max(12, maxLen - 1);
  const sliced = cleaned.slice(0, sliceLen);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(sliceLen * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,;\s:\-–—]+$/u, '')}…`;
}

function isGenericConversationTitle(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    !trimmed ||
    /^(chatgpt|new chat|untitled|untitled chat|check out this chat)$/i.test(trimmed)
  );
}

function extractConversationTitle(
  doc: Document,
  convId: string,
  messages: Message[],
): string {
  const rawDocTitle = (doc.title ?? '').replace(/\s*[|\-–—]\s*ChatGPT$/i, '').trim();
  const cleanedDocTitle = cleanTitleOrHeadingText(rawDocTitle);
  if (cleanedDocTitle && !isGenericConversationTitle(cleanedDocTitle)) {
    return truncateTitleAtWordBoundary(cleanedDocTitle, 80);
  }

  // Prefer the active sidebar link when ChatGPT sets a generic document.title
  const sidebarSelectors: string[] = [];
  if (convId && !convId.startsWith('dom_conv')) {
    sidebarSelectors.push(`nav a[href*="/c/${convId}"]`);
  }
  sidebarSelectors.push('nav [aria-current="page"]', 'nav a[data-active="true"]');
  for (const selector of sidebarSelectors) {
    for (const el of Array.from(doc.querySelectorAll(selector))) {
      const candidate = cleanTitleOrHeadingText(el.textContent ?? '');
      if (candidate && !isGenericConversationTitle(candidate)) {
        return truncateTitleAtWordBoundary(candidate, 80);
      }
    }
  }

  // Fallback to a page-level header <h1> outside conversation turns
  for (const h1 of Array.from(doc.querySelectorAll('h1'))) {
    if (
      h1.closest(
        '[data-testid^="conversation-turn-"], [data-message-author-role], [data-message-id], article',
      )
    ) {
      continue;
    }
    const candidate = cleanTitleOrHeadingText(h1.textContent ?? '');
    if (candidate && !isGenericConversationTitle(candidate)) {
      return truncateTitleAtWordBoundary(candidate, 80);
    }
  }

  // Final fallback: concise truncated first user prompt (never dump a 300-word prompt as cover title)
  const firstUser = messages.find((m) => m.role === 'user') ?? messages[0];
  if (firstUser) {
    const firstLine = (firstUser.rawText ?? blocksToPlainText(firstUser.blocks))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (firstLine) {
      const truncated = truncateTitleAtWordBoundary(firstLine, 80);
      if (truncated && !isGenericConversationTitle(truncated)) {
        return truncated;
      }
    }
  }

  return 'ChatGPT Conversation';
}

export async function extractConversationFromDocument(
  doc: Document,
  urlString: string,
  options: DomExtractionOptions = {},
): Promise<Conversation> {
  const initialExtraction = extractTurnsFromDom(doc);
  const anchorEl = initialExtraction.turns[0]?.element;
  const scrollContainers = findConversationScrollContainers(doc, anchorEl);
  const primaryScroll = scrollContainers[0] ?? findConversationScrollContainer(doc, anchorEl);

  const accumulated: AccumulatedTurnRecord[] = [];
  const keyByElement = new WeakMap<Element, string>();
  const recordByKey = new Map<string, AccumulatedTurnRecord>();
  const phase2OrderKeys: string[] = [];
  const allWarnings = new Set<string>(initialExtraction.warnings);
  let latestStrategy = initialExtraction.strategy;
  let latestHeuristic = initialExtraction.isHeuristicFallback;
  let nextSeq = 0;

  const findCachedRecordForTurn = (
    turn: AdapterTurnElement,
    sourceLen: number,
    rawImgCount: number,
  ): AccumulatedTurnRecord | undefined => {
    const byElKey = keyByElement.get(turn.element);
    if (byElKey) {
      const rec = recordByKey.get(byElKey);
      if (rec && rec.sourceLength === sourceLen && rec.rawImgCount === rawImgCount && rec.blocks.length > 0) {
        return rec;
      }
      return undefined;
    }
    if (turn.messageId) {
      const rec = accumulated.find((r) => r.messageId === turn.messageId);
      if (rec && rec.sourceLength === sourceLen && rec.rawImgCount === rawImgCount && rec.blocks.length > 0) {
        return rec;
      }
    }
    if (turn.testId) {
      const rec = accumulated.find(
        (r) =>
          r.testId === turn.testId &&
          r.role === turn.role &&
          (!turn.messageId || !r.messageId || r.messageId === turn.messageId),
      );
      if (rec && rec.sourceLength === sourceLen && rec.rawImgCount === rawImgCount && rec.blocks.length > 0) {
        return rec;
      }
    }
    return undefined;
  };

  const findExistingKeyForTurn = (
    turn: AdapterTurnElement,
    bodyTextSig: string,
    plainLength: number,
    imageCount: number,
  ): string | undefined => {
    const byEl = keyByElement.get(turn.element);
    if (byEl && recordByKey.has(byEl)) return byEl;

    const hasDistinctMessageIdConflict = (rec: AccumulatedTurnRecord): boolean =>
      Boolean(turn.messageId && rec.messageId && rec.messageId !== turn.messageId);

    if (turn.messageId) {
      const existing = accumulated.find((rec) => rec.messageId === turn.messageId);
      if (existing) return existing.key;
    }

    if (turn.testId) {
      const existing = accumulated.find(
        (rec) =>
          rec.testId === turn.testId &&
          rec.role === turn.role &&
          !hasDistinctMessageIdConflict(rec),
      );
      if (existing) return existing.key;
    }

    if (turn.turnIndex !== undefined) {
      const existing = accumulated.find(
        (rec) =>
          rec.turnIndex === turn.turnIndex &&
          rec.role === turn.role &&
          (!turn.testId || !rec.testId || rec.testId === turn.testId) &&
          !hasDistinctMessageIdConflict(rec),
      );
      if (existing) return existing.key;
    }

    if (plainLength === 0 && imageCount === 0) {
      return undefined;
    }

    const sigMatch = accumulated.find((rec) => {
      if (hasDistinctMessageIdConflict(rec)) return false;
      if (rec.textSignature !== bodyTextSig) return false;
      if (!doc.contains(rec.element)) return true;
      // Avoid collapsing two genuinely distinct ultra-short user messages (e.g. "Yes" / "Yes")
      // when both remain mounted as separate turns without IDs, while deduplicating all repeated
      // assistant responses and substantial re-renders.
      return plainLength >= 25 || (turn.role === 'assistant' && plainLength >= 15);
    });
    return sigMatch?.key;
  };

  const recordPhase2Key = (key: string, snapKeys: string[], snapIdx: number) => {
    const rec = recordByKey.get(key);
    if (rec) rec.seenInPhase2 = true;
    if (phase2OrderKeys.includes(key)) return;

    let inserted = false;
    for (let j = snapIdx - 1; j >= 0; j--) {
      const prevKey = snapKeys[j];
      if (!prevKey) continue;
      const pIdx = phase2OrderKeys.indexOf(prevKey);
      if (pIdx >= 0) {
        phase2OrderKeys.splice(pIdx + 1, 0, key);
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      phase2OrderKeys.push(key);
    }
  };

  let currentSweepPhase: 'initial' | 'up' | 'down' | 'gap' | 'restore' = 'initial';

  const insertRecordIntoAccumulated = (
    newRec: AccumulatedTurnRecord,
    phase: 'initial' | 'up' | 'down' | 'gap' | 'restore',
    currentScrollTop: number,
    snapTurns?: AdapterTurnElement[],
    snapKeys?: string[],
    snapIdx?: number,
  ) => {
    let inserted = false;
    if (snapKeys && typeof snapIdx === 'number') {
      for (let afterIdx = snapIdx - 1; afterIdx >= 0; afterIdx--) {
        const prevKey = snapKeys[afterIdx];
        if (!prevKey) continue;
        const accIdx = accumulated.findIndex((r) => r.key === prevKey);
        if (accIdx >= 0) {
          accumulated.splice(accIdx + 1, 0, newRec);
          inserted = true;
          break;
        }
      }
    }
    if (!inserted && snapTurns && typeof snapIdx === 'number') {
      const remainingKeys = snapTurns
        .slice(snapIdx + 1)
        .map((t) => keyByElement.get(t.element))
        .filter((k): k is string => Boolean(k));
      let earliestNextPos = -1;
      for (const rk of remainingKeys) {
        const pos = accumulated.findIndex((r) => r.key === rk);
        if (pos >= 0 && (earliestNextPos === -1 || pos < earliestNextPos)) {
          earliestNextPos = pos;
        }
      }
      if (earliestNextPos >= 0) {
        accumulated.splice(earliestNextPos, 0, newRec);
        inserted = true;
      }
    }
    if (!inserted) {
      if (phase === 'up' || phase === 'gap') {
        const lowerIdx = accumulated.findIndex((r) => {
          if (newRec.turnIndex !== undefined && r.turnIndex !== undefined) {
            return r.turnIndex > newRec.turnIndex;
          }
          if (newRec.approxDocY !== undefined && r.approxDocY !== undefined) {
            return r.approxDocY > newRec.approxDocY + 20;
          }
          return r.lastScrollTop > currentScrollTop + 20;
        });
        if (lowerIdx >= 0) {
          accumulated.splice(lowerIdx, 0, newRec);
        } else {
          accumulated.push(newRec);
        }
      } else {
        accumulated.push(newRec);
      }
    }
  };

  const ingestTurnElement = (
    turn: AdapterTurnElement,
    phase: 'initial' | 'up' | 'down' | 'gap' | 'restore',
    currentScrollTop: number,
    strategy: string,
    isHeuristicFallback: boolean,
    snapTurns?: AdapterTurnElement[],
    snapKeys?: string[],
    snapIdx?: number,
  ): string | undefined => {
    const rawImgCount = turn.element.querySelectorAll('img').length;
    const sourceLen = (turn.element.textContent?.length ?? 0) + rawImgCount * 100;
    const docY = measureTurnDocY(turn.element, primaryScroll);

    const cachedRec = findCachedRecordForTurn(turn, sourceLen, rawImgCount);
    if (cachedRec) {
      cachedRec.element = turn.element;
      cachedRec.lastScrollTop = currentScrollTop;
      if (docY !== undefined) cachedRec.approxDocY = docY;
      keyByElement.set(turn.element, cachedRec.key);
      if (snapKeys && !snapKeys.includes(cachedRec.key)) snapKeys.push(cachedRec.key);
      if (phase === 'down' && snapKeys && typeof snapIdx === 'number') {
        recordPhase2Key(cachedRec.key, snapKeys, snapIdx);
      }
      return cachedRec.key;
    }

    const existingElKey = keyByElement.get(turn.element);
    const { blocks, citations, images } = extractDomMessageBody(
      turn.element,
      urlString,
      turn.role,
      options.onImageObserved,
      doc,
    );
    const plain = blocksToPlainText(blocks);
    const plainLen = plain.replace(/\s+/g, ' ').trim().length;
    const textSig = buildContentSignature(turn.role, plain, images.length);
    const matchedKey = existingElKey ?? findExistingKeyForTurn(turn, textSig, plainLen, images.length);

    if (matchedKey && recordByKey.has(matchedKey)) {
      const rec = recordByKey.get(matchedKey)!;
      const wouldEraseWithEmpty = blocks.length === 0 && rec.blocks.length > 0;
      const stillMountedDuplicate =
        rec.element !== turn.element &&
        doc.contains(rec.element) &&
        (wouldEraseWithEmpty || (rec.blocks.length > 0 && sourceLen <= rec.sourceLength));
      if (!stillMountedDuplicate && !wouldEraseWithEmpty) {
        rec.element = turn.element;
        rec.turnIndex = rec.turnIndex ?? turn.turnIndex;
        rec.testId = rec.testId ?? turn.testId;
        rec.messageId = rec.messageId ?? turn.messageId;
        rec.sourceLength = sourceLen;
        rec.rawImgCount = rawImgCount;
        rec.plainLength = plainLen;
        rec.textSignature = textSig;
        rec.blocks = blocks;
        rec.citations = citations;
        rec.images = images;
        rec.timestamp = rec.timestamp ?? turn.timestamp;
        rec.modelSlug = rec.modelSlug ?? turn.modelSlug;
        rec.lastScrollTop = currentScrollTop;
        if (docY !== undefined) rec.approxDocY = docY;
        keyByElement.set(turn.element, matchedKey);
      }
      if (snapKeys && !snapKeys.includes(matchedKey)) snapKeys.push(matchedKey);
      if (phase === 'down' && snapKeys && typeof snapIdx === 'number') {
        recordPhase2Key(matchedKey, snapKeys, snapIdx);
      }
      return matchedKey;
    }

    // During an active scroll sweep, don't commit an un-anchored empty stub without IDs
    if (
      (phase === 'up' || phase === 'down' || phase === 'gap') &&
      blocks.length === 0 &&
      images.length === 0 &&
      !turn.messageId &&
      !turn.testId &&
      turn.turnIndex === undefined
    ) {
      return undefined;
    }

    const newKey = `dom_snap_${++nextSeq}`;
    const newRec: AccumulatedTurnRecord = {
      key: newKey,
      element: turn.element,
      turnIndex: turn.turnIndex,
      testId: turn.testId,
      messageId: turn.messageId,
      role: turn.role,
      authorRole: turn.authorRole,
      modelSlug: turn.modelSlug,
      timestamp: turn.timestamp,
      strategy,
      isHeuristicFallback,
      textSignature: textSig,
      plainLength: plainLen,
      sourceLength: sourceLen,
      rawImgCount,
      blocks,
      citations,
      images,
      discoveryOrder: nextSeq,
      lastScrollTop: currentScrollTop,
      approxDocY: docY,
      seenInPhase2: phase === 'down',
    };
    keyByElement.set(turn.element, newKey);
    recordByKey.set(newKey, newRec);
    if (snapKeys) snapKeys.push(newKey);

    insertRecordIntoAccumulated(newRec, phase, currentScrollTop, snapTurns, snapKeys, snapIdx);
    if (phase === 'down' && snapKeys && typeof snapIdx === 'number') {
      recordPhase2Key(newKey, snapKeys, snapIdx);
    }
    return newKey;
  };

  const harvestDetachedTurnNodes = (nodes: NodeList | Element[]) => {
    const currentScrollTop = primaryScroll ? primaryScroll.scrollTop : 0;
    const candidateSelector =
      'article[data-testid^="conversation-turn-"], [data-testid^="conversation-turn-"], [data-message-author-role], [data-message-id]';

    const visit = (node: Node) => {
      if (node.nodeType !== 1) return;
      const el = node as Element;
      if (isIgnoredChromeContainer(el)) return;
      const turnCandidates = el.matches(candidateSelector)
        ? [el]
        : Array.from(el.querySelectorAll(candidateSelector));
      const unique = filterOutNestedElements(turnCandidates).filter(
        (c) => !isNonTurnWrapperContainer(c) && !isIgnoredChromeContainer(c),
      );
      for (const turnEl of unique) {
        if ((turnEl.textContent?.trim().length ?? 0) === 0 && turnEl.querySelectorAll('img').length === 0) {
          continue;
        }
        for (const expandedTurn of expandTurnWrapperToTurns(turnEl, 'other')) {
          ingestTurnElement(
            expandedTurn,
            currentSweepPhase,
            currentScrollTop,
            latestStrategy || 'mutation-harvest-v1',
            latestHeuristic,
          );
        }
      }
    };

    for (const n of Array.from(nodes)) {
      visit(n);
    }
  };

  const collectDomSnapshot = (phase: 'initial' | 'up' | 'down' | 'gap' | 'restore' = 'initial'): number => {
    currentSweepPhase = phase;
    const snap = extractTurnsFromDom(doc);
    for (const w of snap.warnings) allWarnings.add(w);
    if (snap.turns.length > 0) {
      latestStrategy = snap.strategy;
      latestHeuristic = snap.isHeuristicFallback;
    }

    const currentScrollTop = primaryScroll ? primaryScroll.scrollTop : 0;
    const snapKeys: string[] = [];

    for (let i = 0; i < snap.turns.length; i++) {
      const turn = snap.turns[i]!;
      ingestTurnElement(
        turn,
        phase,
        currentScrollTop,
        snap.strategy,
        snap.isHeuristicFallback,
        snap.turns,
        snapKeys,
        i,
      );
    }

    return snap.turns.length;
  };

  collectDomSnapshot('initial');

  let didAutoScroll = false;
  let hitScrollLimit = false;

  if (options.autoScrollToLoad && primaryScroll && primaryScroll.scrollHeight > primaryScroll.clientHeight + 20) {
    didAutoScroll = true;
    const maxSteps = Math.max(1, options.maxScrollSteps ?? 160);
    const delayMs = options.scrollDelayMs ?? 150;
    const maxDurationMs = options.maxScrollDurationMs ?? 45_000;
    const startTime = Date.now();
    const originalScrollTop = primaryScroll.scrollTop;
    const prevOverflowAnchor = primaryScroll.style.overflowAnchor;
    const prevScrollBehavior = primaryScroll.style.scrollBehavior;
    const docEl = doc.documentElement;
    const docBody = doc.body;
    const prevDocScrollBehavior = docEl?.style.scrollBehavior ?? '';
    const prevBodyScrollBehavior = docBody?.style.scrollBehavior ?? '';
    let stepsUsed = 0;
    let lastScannedDownTop = -1;

    const hasTimedOut = () => Date.now() - startTime >= maxDurationMs;

    const waitNextFrame = () =>
      new Promise<void>((resolve) => {
        if (delayMs > 0 && typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => resolve());
        } else {
          resolve();
        }
      });

    let continuousObserver: MutationObserver | undefined;
    let lastObservedMutationAt = 0;
    let sawObservedMutation = false;

    const triggerScrollAndSettle = async (
      targetTop: number,
      phase: 'up' | 'down' | 'gap',
      settleMultiplier = 1,
    ) => {
      currentSweepPhase = phase;
      sawObservedMutation = false;
      const beforeTop = primaryScroll.scrollTop;
      let didScrollTo = false;
      try {
        if (typeof primaryScroll.scrollTo === 'function') {
          primaryScroll.scrollTo({ top: targetTop, behavior: 'instant' as ScrollBehavior });
          didScrollTo = Math.abs(primaryScroll.scrollTop - targetTop) <= 2 || primaryScroll.scrollTop !== beforeTop;
        }
      } catch {
        // Ignore if mocked environment omits or rejects scrollTo
      }
      if (!didScrollTo) {
        try {
          primaryScroll.scrollTop = targetTop;
        } catch {
          // Ignore read-only scrollTop mocks
        }
        try {
          primaryScroll.dispatchEvent(new Event('scroll'));
        } catch {
          // Ignore if mocked environment forbids Event
        }
      }

      if (delayMs > 0) {
        await waitNextFrame();
        const effectiveDelay = Math.round(delayMs * settleMultiplier);
        const minWait = Math.min(effectiveDelay, 110);
        await new Promise((r) => setTimeout(r, minWait));
        if (!continuousObserver) {
          if (effectiveDelay > minWait) {
            await new Promise((r) => setTimeout(r, effectiveDelay - minWait));
          }
        } else {
          const waitStartedAt = Date.now();
          const maxSettleWait = Math.max(effectiveDelay * 3, 600);
          while (sawObservedMutation && Date.now() - waitStartedAt < maxSettleWait) {
            const quietElapsed = Date.now() - lastObservedMutationAt;
            if (quietElapsed >= 120) break;
            await new Promise((r) => setTimeout(r, 45));
          }
          const hasEmptyMountedTurn = () => {
            const curTurns = extractTurnsFromDom(doc).turns;
            return curTurns.some((t) => {
              const txt = (t.element.textContent ?? '').trim();
              return txt.length === 0 && t.element.querySelectorAll('img, pre, table').length === 0;
            });
          };
          if (hasEmptyMountedTurn()) {
            const hydrateDeadline = Date.now() + 260;
            while (hasEmptyMountedTurn() && Date.now() < hydrateDeadline) {
              await new Promise((r) => setTimeout(r, 65));
            }
          }
        }
      }

      collectDomSnapshot(phase);
    };

    try {
      // Continuous MutationObserver across the entire sweep harvests detached virtualized turns before GC
      try {
        if (typeof MutationObserver !== 'undefined') {
          continuousObserver = new MutationObserver((mutations) => {
            sawObservedMutation = true;
            lastObservedMutationAt = Date.now();
            for (const m of mutations) {
              if (m.removedNodes.length > 0) {
                harvestDetachedTurnNodes(m.removedNodes);
              }
            }
          });
          continuousObserver.observe(primaryScroll, {
            childList: true,
            subtree: true,
            characterData: true,
          });
        }
      } catch {
        continuousObserver = undefined;
      }
      // Prevent CSS scroll-anchoring or smooth scrolling from fighting programmatic sweep offsets
      try {
        primaryScroll.style.overflowAnchor = 'none';
        primaryScroll.style.scrollBehavior = 'auto';
        if (docEl) docEl.style.scrollBehavior = 'auto';
        if (docBody) docBody.style.scrollBehavior = 'auto';
      } catch {
        // Ignore style errors in restricted/mocked environments
      }

      // Phase 1: Scroll smoothly upward to 0 so older lazy-loaded history renders without jarring virtualizer shocks
      if (originalScrollTop > 0) {
        const phase1MaxSteps = maxSteps < 8 ? maxSteps : Math.max(4, Math.min(36, Math.floor(maxSteps * 0.25)));
        const viewport = primaryScroll.clientHeight > 100 ? primaryScroll.clientHeight : 800;
        const hopUp =
          maxSteps < 8
            ? Math.max(300, Math.floor(viewport * 0.85))
            : Math.max(
                Math.floor(viewport * 0.9),
                Math.ceil(originalScrollTop / Math.max(4, phase1MaxSteps - 2)),
              );

        let cursorTop = originalScrollTop;
        let zeroRounds = 0;
        let noProgressAtNonZero = 0;
        let prevObservedTop = originalScrollTop;
        let prevAccumulatedCount = accumulated.length;
        let prevHeight = primaryScroll.scrollHeight;

        while (stepsUsed < phase1MaxSteps && !hasTimedOut()) {
          cursorTop = cursorTop > hopUp ? cursorTop - hopUp : 0;
          stepsUsed++;
          await triggerScrollAndSettle(cursorTop, 'up');

          const countGrew = accumulated.length > prevAccumulatedCount;
          const heightGrew = primaryScroll.scrollHeight > prevHeight;
          const grew = countGrew || heightGrew;

          if (grew) {
            prevAccumulatedCount = accumulated.length;
            prevHeight = primaryScroll.scrollHeight;
          }

          if (cursorTop <= 0) {
            zeroRounds = countGrew ? 0 : zeroRounds + 1;
            if (zeroRounds >= 2) break;
          } else {
            if (
              !grew &&
              Math.abs(primaryScroll.scrollTop - prevObservedTop) < 5 &&
              primaryScroll.scrollTop > cursorTop + hopUp
            ) {
              noProgressAtNonZero++;
              if (noProgressAtNonZero >= 4) break;
            } else {
              noProgressAtNonZero = 0;
            }
            prevObservedTop = primaryScroll.scrollTop;
          }
        }
      }

      // Phase 2: Sweep overlappingly top-to-bottom across the full height, ALWAYS visiting the true bottom maxTop
      const viewport = primaryScroll.clientHeight > 100 ? primaryScroll.clientHeight : 800;
      const baseStepDown = Math.max(220, Math.floor(viewport * 0.55));

      let pos = 0;
      let stuckZeroCount = 0;
      let prevAccPhase2 = accumulated.length;
      while (stepsUsed < maxSteps && !hasTimedOut()) {
        const maxTop = Math.max(0, primaryScroll.scrollHeight - primaryScroll.clientHeight);
        const targetTop = Math.min(pos, maxTop);
        stepsUsed++;
        await triggerScrollAndSettle(targetTop, 'down');
        lastScannedDownTop = targetTop;

        const updatedMaxTop = Math.max(0, primaryScroll.scrollHeight - primaryScroll.clientHeight);
        if (targetTop >= updatedMaxTop - 2) {
          break;
        }

        if (targetTop > 0 && primaryScroll.scrollTop <= 5 && accumulated.length === prevAccPhase2) {
          stuckZeroCount++;
          if (stuckZeroCount >= 4) break;
        } else {
          stuckZeroCount = 0;
        }
        prevAccPhase2 = accumulated.length;

        const stepsLeft = Math.max(1, maxSteps - stepsUsed - 1);
        const remainingHeight = Math.max(0, updatedMaxTop - targetTop);
        const dynamicStepDown =
          maxSteps >= 16
            ? Math.max(baseStepDown, Math.ceil(remainingHeight / stepsLeft))
            : baseStepDown;
        pos = targetTop + dynamicStepDown;
      }

      const finalMaxTop = Math.max(0, primaryScroll.scrollHeight - primaryScroll.clientHeight);
      if ((stepsUsed >= maxSteps || hasTimedOut()) && lastScannedDownTop < finalMaxTop - 2) {
        hitScrollLimit = true;
      }

      // Phase 3: Gap-Detection & Targeted Backtracking when virtualized turns were skipped mid-sweep
      if (!hitScrollLimit && !hasTimedOut() && stepsUsed < maxSteps && accumulated.length >= 2) {
        const snapshotOrder = [...accumulated].sort((a, b) => {
          if (a.turnIndex !== undefined && b.turnIndex !== undefined) {
            return a.turnIndex - b.turnIndex;
          }
          if (a.approxDocY !== undefined && b.approxDocY !== undefined) {
            return a.approxDocY - b.approxDocY;
          }
          return a.lastScrollTop - b.lastScrollTop || a.discoveryOrder - b.discoveryOrder;
        });

        const gapWindows: Array<{ startTop: number; endTop: number }> = [];
        const halfPad = Math.floor(viewport * 0.45);
        const firstRec = snapshotOrder[0];
        if (firstRec?.turnIndex !== undefined && firstRec.turnIndex > 2) {
          gapWindows.push({ startTop: 0, endTop: Math.min(finalMaxTop, firstRec.lastScrollTop + halfPad) });
        }
        for (let idx = 1; idx < snapshotOrder.length; idx++) {
          const prev = snapshotOrder[idx - 1]!;
          const next = snapshotOrder[idx]!;
          const hasIndexGap =
            prev.turnIndex !== undefined &&
            next.turnIndex !== undefined &&
            next.turnIndex - prev.turnIndex > 1;
          const hasConsecutiveUser = prev.role === 'user' && next.role === 'user';
          if (hasIndexGap || hasConsecutiveUser) {
            const rawMin = Math.min(prev.lastScrollTop, next.lastScrollTop);
            const rawMax = Math.max(prev.lastScrollTop, next.lastScrollTop);
            gapWindows.push({
              startTop: Math.max(0, rawMin - halfPad),
              endTop: Math.min(finalMaxTop, rawMax + halfPad),
            });
          }
        }

        const fineStep = Math.max(140, Math.floor(viewport * 0.25));
        let gapBudget = Math.min(24, maxSteps - stepsUsed);
        for (const win of gapWindows.slice(0, 3)) {
          if (gapBudget <= 0 || hasTimedOut()) break;
          for (let gTop = win.startTop; gTop <= win.endTop && gapBudget > 0 && !hasTimedOut(); gTop += fineStep) {
            stepsUsed++;
            gapBudget--;
            await triggerScrollAndSettle(gTop, 'gap', 1.35);
          }
        }
      }
    } finally {
      continuousObserver?.disconnect();
      // Restore inline scroll styling and original scroll position silently
      try {
        primaryScroll.style.overflowAnchor = prevOverflowAnchor;
        primaryScroll.style.scrollBehavior = prevScrollBehavior;
        if (docEl) docEl.style.scrollBehavior = prevDocScrollBehavior;
        if (docBody) docBody.style.scrollBehavior = prevBodyScrollBehavior;
      } catch {
        // Ignore style restore errors
      }
      try {
        primaryScroll.scrollTop = originalScrollTop;
      } catch {
        // Ignore read-only scrollTop mocks
      }
      // Capture one last snapshot back at original scroll position
      collectDomSnapshot('restore');
    }
  }

  // Canonicalize chronological turn order:
  // 1) If every turn has a numeric data-testid="conversation-turn-N", sort strictly by turnIndex.
  // 2) Otherwise, order by the Phase 2 monotonic top-to-bottom sweep (placing any unvisited turns by turnIndex / approxDocY / scrollTop).
  const allHaveTurnIndex =
    accumulated.length > 0 && accumulated.every((rec) => typeof rec.turnIndex === 'number');
  if (allHaveTurnIndex) {
    accumulated.sort(
      (a, b) => a.turnIndex! - b.turnIndex! || a.discoveryOrder - b.discoveryOrder,
    );
  } else if (phase2OrderKeys.length > 0) {
    const scoreByKey = new Map<string, number>();
    phase2OrderKeys.forEach((k, idx) => {
      scoreByKey.set(k, (idx + 1) * 1000);
    });
    const phase2Recs = phase2OrderKeys
      .map((k) => recordByKey.get(k))
      .filter((r): r is AccumulatedTurnRecord => Boolean(r));

    for (const rec of accumulated) {
      if (scoreByKey.has(rec.key)) continue;
      let anchorIdx = -1;
      for (let idx = 0; idx < phase2Recs.length; idx++) {
        const pRec = phase2Recs[idx]!;
        if (rec.turnIndex !== undefined && pRec.turnIndex !== undefined) {
          if (pRec.turnIndex < rec.turnIndex) anchorIdx = idx;
          continue;
        }
        if (rec.approxDocY !== undefined && pRec.approxDocY !== undefined) {
          if (pRec.approxDocY <= rec.approxDocY) anchorIdx = idx;
          continue;
        }
        if (pRec.lastScrollTop <= rec.lastScrollTop) {
          anchorIdx = idx;
        }
      }
      const baseScore = anchorIdx >= 0 ? (anchorIdx + 1) * 1000 + 500 : 500;
      scoreByKey.set(rec.key, baseScore);
    }

    accumulated.sort(
      (a, b) =>
        (scoreByKey.get(a.key) ?? 0) - (scoreByKey.get(b.key) ?? 0) ||
        (a.turnIndex !== undefined && b.turnIndex !== undefined ? a.turnIndex - b.turnIndex : 0) ||
        a.discoveryOrder - b.discoveryOrder,
    );
  }

  const { completeness, warnings: compWarnings, missingEstimate } = detectDomCompleteness(
    doc,
    accumulated,
    primaryScroll,
    latestHeuristic,
    { didAutoScroll, hitScrollLimit },
  );

  const assets: Asset[] = [];
  const assetBySrc = new Map<string, Asset>();
  const messages: Message[] = [];

  for (let i = 0; i < accumulated.length; i++) {
    const turn = accumulated[i]!;
    const msgAttachments: string[] = [];

    for (const img of turn.images) {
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

    attachAssetIdsToBlocks(turn.blocks, assetBySrc);

    const msgId = turn.messageId ?? `dom_msg_${i + 1}`;
    messages.push({
      id: msgId,
      parentId: i > 0 ? messages[i - 1]!.id : undefined,
      role: turn.role,
      authorRole: turn.authorRole,
      modelSlug: turn.modelSlug,
      timestamp: turn.timestamp,
      blocks: turn.blocks,
      rawText: blocksToPlainText(turn.blocks),
      citations: turn.citations,
      attachments: Array.from(new Set(msgAttachments)),
      orderIndex: i,
      metadata: {
        extractedStrategy: turn.strategy || latestStrategy,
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

  const title = extractConversationTitle(doc, convId, messages);

  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    id: convId,
    platform: 'chatgpt',
    title,
    updatedAt: new Date().toISOString(),
    sourceMetadata: {
      url: urlString,
      domAdapterStrategy: latestStrategy,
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
      warnings: Array.from(new Set([...allWarnings, ...compWarnings])),
      adapterVersion: DOM_ADAPTER_VERSION,
    },
  };
}
