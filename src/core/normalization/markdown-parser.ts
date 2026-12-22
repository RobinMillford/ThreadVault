import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type { ContentBlock, InlineNode, ListItem, Message } from '../models/conversation';
import { cleanExtractedProseText, cleanTitleOrHeadingText } from './html-parser';

function isLikelyCurrencySpan(latex: string): boolean {
  // e.g. "456.3 billion to " or "100 million and " misparsed between two currency `$` signs
  if (/[\\^_{}=<>]/.test(latex)) return false;
  if (/^\d[\d,.\s]*(?:k|m|b|t|bn|mn|billion|million|thousand|trillion|hundred|usd|eur|gbp|cad|aud)?(?:\s+[a-z]{1,12}){1,8}\s*$/i.test(latex)) {
    return true;
  }
  // Also guard shell prompts / CLI commands / env vars accidentally spanned across two `$` signs
  // e.g. `$ollama run ...` or `$PATH and $HOME` (multi-word CLI/prose without TeX/math operators)
  const trimmed = latex.trim();
  if (/^(?:ollama|docker|pip|npm|npx|git|curl|python|bash|sh|sudo|export|cd|ls|cat|mkdir)\b/i.test(trimmed)) {
    return true;
  }
  if (/\s--[a-z0-9-]+/i.test(trimmed) || /(?:https?:\/\/|\/usr\/|~\/)/.test(trimmed)) {
    return true;
  }
  return false;
}

interface MdastNode {
  type: string;
  value?: string;
  depth?: number;
  lang?: string | null;
  meta?: string | null;
  ordered?: boolean;
  start?: number | null;
  checked?: boolean | null;
  url?: string;
  title?: string | null;
  alt?: string | null;
  align?: Array<'left' | 'center' | 'right' | null>;
  children?: MdastNode[];
}

const markdownProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

/**
 * Converts ChatGPT's LaTeX delimiters `\[ ... \]` and `\( ... \)` outside code blocks
 * into `$$ ... $$` and `$ ... $` so remark-math parses them consistently.
 */
export function normalizeLatexDelimiters(input: string): string {
  const lines = input.split('\n');
  let inFence = false;
  let fenceChar = '';
  const out: string[] = [];

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    // Protect inline code spans `...` before replacing \[...\] and \(...\)
    const segments = line.split(/(`[^`]+`)/g);
    const transformed = segments
      .map((seg, idx) => {
        if (idx % 2 === 1) return seg;
        return seg
          .replace(/\\\[([\s\S]*?)\\\]/g, (_m, expr: string) => `\n$$\n${expr.trim()}\n$$\n`)
          .replace(/\\\(([\s\S]*?)\\\)/g, (_m, expr: string) => `$${expr.trim()}$`);
      })
      .join('');
    out.push(transformed);
  }

  // Handle multi-line \[ ... \] blocks outside fences
  return out
    .join('\n')
    .replace(/(^|\n)\\\[\s*\n([\s\S]*?)\n\\\](\n|$)/g, '$1$$\n$2\n$$$3');
}

function extractInlineText(nodes: MdastNode[] | undefined): string {
  if (!nodes) return '';
  return nodes
    .map((n) => {
      if (typeof n.value === 'string') return n.value;
      if (n.children) return extractInlineText(n.children);
      if (n.alt) return n.alt;
      return '';
    })
    .join('');
}

function convertInlines(
  nodes: MdastNode[] | undefined,
  style: { bold?: boolean; italic?: boolean; strikethrough?: boolean } = {},
): InlineNode[] {
  if (!nodes || nodes.length === 0) return [];
  const result: InlineNode[] = [];

  for (const node of nodes) {
    switch (node.type) {
      case 'text': {
        if (node.value) {
          const cleaned = cleanExtractedProseText(node.value);
          if (cleaned) {
            result.push({
              type: 'text',
              text: cleaned,
              ...(style.bold ? { bold: true } : {}),
              ...(style.italic ? { italic: true } : {}),
              ...(style.strikethrough ? { strikethrough: true } : {}),
            });
          }
        }
        break;
      }
      case 'strong': {
        result.push(...convertInlines(node.children, { ...style, bold: true }));
        break;
      }
      case 'emphasis': {
        result.push(...convertInlines(node.children, { ...style, italic: true }));
        break;
      }
      case 'delete': {
        result.push(...convertInlines(node.children, { ...style, strikethrough: true }));
        break;
      }
      case 'inlineCode': {
        result.push({
          type: 'text',
          text: node.value ?? '',
          code: true,
        });
        break;
      }
      case 'inlineMath': {
        const val = node.value ?? '';
        if (isLikelyCurrencySpan(val)) {
          result.push({ type: 'text', text: `$${val}$` });
        } else {
          result.push({
            type: 'math',
            latex: val,
          });
        }
        break;
      }
      case 'link': {
        const label = extractInlineText(node.children) || node.url || '';
        result.push({
          type: 'link',
          href: node.url ?? '',
          text: label,
          ...(node.title ? { title: node.title } : {}),
        });
        break;
      }
      case 'image': {
        result.push({
          type: 'image',
          src: node.url ?? '',
          ...(node.alt ? { alt: node.alt } : {}),
        });
        break;
      }
      case 'break': {
        result.push({ type: 'break' });
        break;
      }
      case 'html': {
        if (node.value) {
          const stripped = node.value.replace(/<br\s*\/?>/gi, '\n');
          if (stripped === '\n') {
            result.push({ type: 'break' });
          } else {
            result.push({ type: 'text', text: node.value });
          }
        }
        break;
      }
      default: {
        if (node.children) {
          result.push(...convertInlines(node.children, style));
        } else if (node.value) {
          result.push({ type: 'text', text: node.value });
        }
      }
    }
  }

  return result;
}

function convertBlock(node: MdastNode): ContentBlock[] {
  switch (node.type) {
    case 'paragraph': {
      // If paragraph has only a single image, promote it to an image block
      if (node.children && node.children.length === 1 && node.children[0]?.type === 'image') {
        const img = node.children[0];
        return [
          {
            type: 'image',
            src: img.url ?? '',
            ...(img.alt ? { alt: img.alt } : {}),
            ...(img.title ? { title: img.title } : {}),
          },
        ];
      }
      const inlines = convertInlines(node.children);
      if (inlines.length === 0) return [];
      return [{ type: 'paragraph', inlines }];
    }
    case 'heading': {
      const level = Math.min(6, Math.max(1, node.depth ?? 1)) as 1 | 2 | 3 | 4 | 5 | 6;
      return [{ type: 'heading', level, inlines: convertInlines(node.children) }];
    }
    case 'code': {
      return [
        {
          type: 'code',
          ...(node.lang ? { language: node.lang } : {}),
          code: node.value ?? '',
          ...(node.meta ? { filename: node.meta } : {}),
        },
      ];
    }
    case 'math': {
      return [
        {
          type: 'math',
          latex: node.value ?? '',
          display: true,
        },
      ];
    }
    case 'list': {
      const items: ListItem[] = (node.children ?? []).map((item) => {
        const blocks: ContentBlock[] = [];
        for (const child of item.children ?? []) {
          blocks.push(...convertBlock(child));
        }
        return {
          ...(typeof item.checked === 'boolean' ? { checked: item.checked } : {}),
          blocks,
        };
      });
      return [
        {
          type: 'list',
          ordered: Boolean(node.ordered),
          ...(typeof node.start === 'number' ? { start: node.start } : {}),
          items,
        },
      ];
    }
    case 'blockquote': {
      const blocks: ContentBlock[] = [];
      for (const child of node.children ?? []) {
        blocks.push(...convertBlock(child));
      }
      return [{ type: 'blockquote', blocks }];
    }
    case 'table': {
      const rows = node.children ?? [];
      const [headerRow, ...bodyRows] = rows;
      const headers: InlineNode[][] = (headerRow?.children ?? []).map((cell) =>
        convertInlines(cell.children),
      );
      const body: InlineNode[][][] = bodyRows.map((row) =>
        (row.children ?? []).map((cell) => convertInlines(cell.children)),
      );
      const alignments = (node.align ?? []).map((a) => a ?? 'none');
      return [
        {
          type: 'table',
          headers,
          rows: body,
          ...(alignments.length > 0 ? { alignments } : {}),
        },
      ];
    }
    case 'thematicBreak': {
      return [{ type: 'thematic_break' }];
    }
    case 'html': {
      if (!node.value?.trim()) return [];
      return [
        {
          type: 'unsupported',
          rawType: 'raw_html',
          textFallback: node.value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || node.value,
          rawData: node.value,
        },
      ];
    }
    default: {
      if (node.children) {
        const blocks: ContentBlock[] = [];
        for (const child of node.children) {
          blocks.push(...convertBlock(child));
        }
        return blocks;
      }
      if (node.value) {
        return [{ type: 'paragraph', inlines: [{ type: 'text', text: node.value }] }];
      }
      return [];
    }
  }
}

export function parseMarkdownToBlocks(markdown: string): ContentBlock[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  const normalized = normalizeLatexDelimiters(trimmed);
  const tree = markdownProcessor.parse(normalized) as MdastNode;
  const blocks: ContentBlock[] = [];
  for (const child of tree.children ?? []) {
    blocks.push(...convertBlock(child));
  }
  return blocks;
}

export function inlinesToPlainText(inlines: InlineNode[]): string {
  return inlines
    .map((n) => {
      switch (n.type) {
        case 'text':
          return n.text;
        case 'link':
          return n.text;
        case 'math':
          return n.latex;
        case 'image':
          return n.alt ?? '';
        case 'citation':
          return n.label;
        case 'break':
          return '\n';
      }
    })
    .join('');
}

function inlinesToHeadingProseText(inlines: InlineNode[]): string {
  return inlines
    .map((n) => {
      switch (n.type) {
        case 'text':
        case 'link':
          return n.text;
        case 'math':
          return n.latex;
        case 'image':
        case 'citation':
          return '';
        case 'break':
          return ' ';
      }
    })
    .join('');
}

/**
 * Extracts a concise single-line title snippet for TOC/outlines from a message's
 * prose or heading blocks without concatenating image captions, alt text, or widget chrome.
 */
export function extractConciseMessageTitleSnippet(msg: Pick<Message, 'blocks' | 'rawText'>, maxLen = 56): string {
  let candidate = '';

  for (const b of msg.blocks) {
    if (b.type === 'heading' || b.type === 'paragraph') {
      const txt = cleanTitleOrHeadingText(inlinesToHeadingProseText(b.inlines));
      if (txt) {
        candidate = txt;
        break;
      }
    } else if (b.type === 'blockquote') {
      const inner = b.blocks.find((child) => child.type === 'paragraph' || child.type === 'heading');
      if (inner && (inner.type === 'paragraph' || inner.type === 'heading')) {
        const txt = cleanTitleOrHeadingText(inlinesToHeadingProseText(inner.inlines));
        if (txt) {
          candidate = txt;
          break;
        }
      }
    } else if (b.type === 'list' && b.items.length > 0) {
      const firstBlock = b.items[0]?.blocks.find(
        (child) => child.type === 'paragraph' || child.type === 'heading',
      );
      if (firstBlock && (firstBlock.type === 'paragraph' || firstBlock.type === 'heading')) {
        const txt = cleanTitleOrHeadingText(inlinesToHeadingProseText(firstBlock.inlines));
        if (txt) {
          candidate = txt;
          break;
        }
      }
    }
  }

  if (!candidate) {
    const firstCode = msg.blocks.find((b) => b.type === 'code');
    if (firstCode?.type === 'code') {
      candidate = firstCode.language ? `Code (${firstCode.language})` : 'Code snippet';
    } else if (msg.blocks.some((b) => b.type === 'table')) {
      candidate = 'Table';
    } else {
      const firstImg = msg.blocks.find((b) => b.type === 'image');
      if (firstImg?.type === 'image') {
        const altClean = cleanTitleOrHeadingText(firstImg.alt ?? '');
        candidate = altClean ? `Image: ${altClean}` : 'Image attachment';
      } else if (msg.rawText) {
        candidate = cleanTitleOrHeadingText(msg.rawText);
      }
    }
  }

  if (candidate.length <= maxLen) return candidate;
  const sliced = candidate.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(' ');
  const clipped = lastSpace >= Math.floor(maxLen * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return `${clipped.trimEnd()}…`;
}

export function blocksToPlainText(blocks: ContentBlock[]): string {
  return blocks
    .map((b) => {
      switch (b.type) {
        case 'paragraph':
        case 'heading':
          return inlinesToPlainText(b.inlines);
        case 'code':
          return b.code;
        case 'math':
          return b.latex;
        case 'list':
          return b.items.map((item) => blocksToPlainText(item.blocks)).join('\n');
        case 'blockquote':
        case 'callout':
          return blocksToPlainText(b.blocks);
        case 'table':
          return [
            b.headers.map(inlinesToPlainText).join(' | '),
            ...b.rows.map((r) => r.map(inlinesToPlainText).join(' | ')),
          ].join('\n');
        case 'image':
          return b.alt ?? b.title ?? '[image]';
        case 'attachment':
          return `[attachment: ${b.filename}]`;
        case 'thematic_break':
          return '---';
        case 'unsupported':
          return b.textFallback;
      }
    })
    .filter(Boolean)
    .join('\n\n');
}
