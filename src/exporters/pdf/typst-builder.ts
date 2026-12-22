import type {
  Asset,
  ContentBlock,
  Conversation,
  InlineNode,
  Message,
} from '../../core/models/conversation';
import type { ExportSettings } from '../../core/models/settings';
import { selectMessagesForExport } from '../../core/branches/branch-builder';
import {
  cleanCitationLabel,
  cleanExtractedProseText,
  cleanTitleOrHeadingText,
  deduplicateCitationsAgainstBody,
} from '../../core/normalization/html-parser';
import {
  extractConciseMessageTitleSnippet,
  inlinesToPlainText,
} from '../../core/normalization/markdown-parser';
import type { StoredAssetRecord } from '../../storage/database';
import {
  detectImageDimensions,
  detectImageFormatFromBytes,
  isTypstSupportedImageMime,
  mimeToImageExt,
  normalizeSvgForPdf,
  replaceFilenameExtension,
  type ImageDimensions,
} from '../../utils/image';
import { isSafeHttpOrRelativeUrl, sanitizeFilename } from '../../utils/path';
import { latexToTypstMath } from './latex-to-typst';
import {
  PDF_TEMPLATE_THEMES,
  buildTypstPreamble,
  clipAtWordBoundary,
  escapeTypstString,
  formatReadableDate,
} from './templates';

const RTL_CHAR_RE = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

function containsRtl(text: string): boolean {
  return RTL_CHAR_RE.test(text);
}

/**
 * Emits a safe Typst string expression `#("...")` that cannot be misinterpreted as Typst markup
 * (`//`, `/*`, `#`, `$`, `@`, `[`, `]`, `*`, `_`, `<`, `>`).
 */
function typstLiteral(text: string): string {
  if (!text) return '';
  if (text.includes('\n')) {
    return text
      .split('\n')
      .map((line) => (line ? `#("${escapeTypstString(line)}")` : ''))
      .join('#linebreak()');
  }
  return `#("${escapeTypstString(text)}")`;
}

function wrapRtlIfNeeded(text: string, innerTypst: string): string {
  if (!innerTypst) return '';
  if (containsRtl(text)) {
    return `#text(dir: rtl)[${innerTypst}]`;
  }
  return innerTypst;
}

function softWrapUrlDisplay(urlText: string): string {
  // Allow Typst to wrap long URLs at slash, query, amp, dot, hyphen boundaries without altering the target href
  return urlText.replace(/([/?&=#_-])/g, '$1\u200B');
}

function formatExternalImageLabel(alt: string | undefined, src: string | undefined): string {
  if (alt && alt.trim()) return alt.trim();
  if (!src) return 'External image';
  if (/^data:image\/svg\+xml/i.test(src)) return 'Inline SVG diagram';
  if (/^data:image\//i.test(src)) return 'Inline image';
  try {
    const parsed = new URL(src);
    return `External image (${parsed.hostname.replace(/^www\./i, '')})`;
  } catch {
    return src.length > 100 ? `${src.slice(0, 97)}…` : src;
  }
}

function renderInlinesToTypst(inlines: InlineNode[], shadowAssets: Map<string, string>): string {
  return inlines
    .map((node) => {
      switch (node.type) {
        case 'text': {
          if (node.code) {
            return `#raw("${escapeTypstString(node.text)}")`;
          }
          const cleanText = cleanExtractedProseText(node.text);
          if (!cleanText) return '';
          let expr = `("${escapeTypstString(cleanText)}")`;
          if (node.bold) expr = `strong${expr}`;
          if (node.italic) expr = `emph${expr}`;
          if (node.strikethrough) expr = `strike${expr}`;
          const rendered = cleanText.includes('\n') && !node.bold && !node.italic && !node.strikethrough
            ? typstLiteral(cleanText)
            : `#${expr}`;
          return wrapRtlIfNeeded(cleanText, rendered);
        }
        case 'link': {
          const display = softWrapUrlDisplay(cleanExtractedProseText(node.text || node.href));
          if (isSafeHttpOrRelativeUrl(node.href)) {
            return `#link("${escapeTypstString(node.href)}")[${typstLiteral(display)}]`;
          }
          return typstLiteral(display);
        }
        case 'math':
          return latexToTypstMath(node.latex, false);
        case 'image': {
          const shadowPath = node.assetId ? shadowAssets.get(node.assetId) : undefined;
          if (shadowPath) {
            return `#box(height: 1.4em)[#image("${shadowPath}", height: 1.4em)]`;
          }
          if (node.src && isSafeHttpOrRelativeUrl(node.src)) {
            const label = formatExternalImageLabel(node.alt, node.src);
            return `#link("${escapeTypstString(node.src)}")[${typstLiteral(`[Image: ${label}]`)}]`;
          }
          return typstLiteral(`[Image: ${node.alt ?? node.src ?? 'unavailable'}]`);
        }
        case 'citation':
          return `#super[${typstLiteral(`[${cleanCitationLabel(node.label)}]`)}]`;
        case 'break':
          return '#linebreak()';
      }
    })
    .join('');
}

function computeTypstTableColumns(
  headers: InlineNode[][],
  rows: InlineNode[][][],
  colCount: number,
): string {
  if (colCount === 1) return '1fr';

  const colMaxLen = Array.from({ length: colCount }, () => 0);
  const measureRow = (cells: InlineNode[][]) => {
    for (let i = 0; i < colCount; i++) {
      const cell = cells[i];
      if (!cell) continue;
      const len = inlinesToPlainText(cell).replace(/\s+/g, ' ').trim().length;
      if (len > colMaxLen[i]!) colMaxLen[i] = len;
    }
  };
  measureRow(headers);
  for (const row of rows) measureRow(row);

  if (colCount === 2) {
    if (colMaxLen[0]! > 0 && colMaxLen[0]! <= 26 && colMaxLen[1]! >= colMaxLen[0]! * 1.25) {
      return 'auto, 1fr';
    }
    if (colMaxLen[1]! > 0 && colMaxLen[1]! <= 26 && colMaxLen[0]! >= colMaxLen[1]! * 1.25) {
      return '1fr, auto';
    }
    return '1fr, 1fr';
  }

  if (colCount === 3 && colMaxLen[0]! > 0 && colMaxLen[0]! <= 18 && Math.max(colMaxLen[1]!, colMaxLen[2]!) >= colMaxLen[0]! * 1.4) {
    const w1 = Math.max(1, Math.min(2.2, Math.round((Math.max(colMaxLen[1]!, 12) / 20) * 10) / 10));
    const w2 = Math.max(1, Math.min(2.2, Math.round((Math.max(colMaxLen[2]!, 12) / 20) * 10) / 10));
    return `auto, ${w1}fr, ${w2}fr`;
  }

  return colMaxLen
    .map((len) => {
      const weight = Math.max(1, Math.min(2.4, Math.round((Math.max(len, 10) / 18) * 10) / 10));
      return `${weight}fr`;
    })
    .join(', ');
}

function buildImageCaptionArg(alt: string | undefined): string {
  if (!alt) return '';
  const cleaned = cleanExtractedProseText(alt).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const clipped = cleaned.length > 120 ? `${cleaned.slice(0, 117).trimEnd()}…` : cleaned;
  return `, caption: [${typstLiteral(clipped)}]`;
}

function renderSingleFigureTypst(
  shadowPath: string,
  alt: string | undefined,
  dims: ImageDimensions | undefined,
): string {
  const aspect = dims && dims.width > 0 ? dims.height / dims.width : 0;
  // Tall scrolling screenshots (e.g. full-page browser captures) become unreadable
  // at 16em; allow them up to 44em height so text stays legible.
  const isTallScreenshot = aspect >= 1.85;
  const widthSpec = isTallScreenshot ? '78%' : '68%';
  const heightSpec = isTallScreenshot ? '44em' : '16em';
  return `#figure(image("${shadowPath}", width: ${widthSpec}, height: ${heightSpec}, fit: "contain")${buildImageCaptionArg(alt)})\n`;
}

function renderBlocksToTypst(
  blocks: ContentBlock[],
  shadowAssets: Map<string, string>,
  assetsMeta: Asset[],
  accentHex: string,
  includeImages: boolean,
  shadowDims?: Map<string, ImageDimensions>,
): string {
  const out: string[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    switch (block.type) {
      case 'paragraph': {
        const content = renderInlinesToTypst(block.inlines, shadowAssets);
        if (content) {
          out.push(`${content}\n`);
        }
        break;
      }
      case 'heading': {
        const mappedLevel = Math.min(6, block.level + 2);
        const content = renderInlinesToTypst(block.inlines, shadowAssets);
        if (content) {
          out.push(`#heading(level: ${mappedLevel}, outlined: false, bookmarked: false)[${content}]\n`);
        }
        break;
      }
      case 'code': {
        const langArg = block.language ? `lang: "${escapeTypstString(block.language)}", ` : '';
        const filenameLine = block.filename
          ? `#text(size: 8pt, fill: rgb("#475569"))[${typstLiteral(`File: ${block.filename}`)}]#linebreak()\n`
          : '';
        out.push(
          `${filenameLine}#raw(${langArg}block: true, "${escapeTypstString(block.code)}")\n`,
        );
        break;
      }
      case 'math': {
        const math = latexToTypstMath(block.latex, block.display);
        if (math) {
          out.push(`${math}\n`);
        }
        break;
      }
      case 'list': {
        const fn = block.ordered ? 'enum' : 'list';
        const startOpt = block.ordered && block.start && block.start > 1 ? `start: ${block.start}, ` : '';
        const itemsTyp = block.items
          .map((item) => {
            const checkPrefix =
              typeof item.checked === 'boolean'
                ? item.checked
                  ? '#("[x] ") '
                  : '#("[ ] ") '
                : '';
            const inner = renderBlocksToTypst(
              item.blocks,
              shadowAssets,
              assetsMeta,
              accentHex,
              includeImages,
              shadowDims,
            ).trim();
            return `[${checkPrefix}${inner}]`;
          })
          .join(',\n  ');
        if (itemsTyp) {
          out.push(`#${fn}(${startOpt}\n  ${itemsTyp}\n)\n`);
        }
        break;
      }
      case 'blockquote': {
        const inner = renderBlocksToTypst(
          block.blocks,
          shadowAssets,
          assetsMeta,
          accentHex,
          includeImages,
          shadowDims,
        ).trim();
        if (inner) {
          out.push(
            `#block(inset: (left: 8pt, top: 4pt, bottom: 4pt), stroke: (left: 2.5pt + rgb("${accentHex}")), fill: rgb("#f8fafc"), width: 100%, breakable: true)[${inner}]\n`,
          );
        }
        break;
      }
      case 'table': {
        const colCount = Math.max(
          block.headers.length,
          ...block.rows.map((r) => r.length),
          1,
        );
        const colsSpec = computeTypstTableColumns(block.headers, block.rows, colCount);
        const alignSpec = Array.from({ length: colCount }, (_, i) => {
          const a = block.alignments?.[i];
          if (a === 'center') return 'center';
          if (a === 'right') return 'right';
          return 'left';
        }).join(', ');

        const headerCells = Array.from({ length: colCount }, (_, i) => {
          const cell = block.headers[i];
          const inner = cell ? renderInlinesToTypst(cell, shadowAssets).trim() : '';
          return inner ? `[#strong[${inner}]]` : '[]';
        }).join(', ');

        if (block.headers.length === 0 && block.rows.length === 0) {
          break;
        }

        const rowCells = block.rows
          .map((row) =>
            Array.from({ length: colCount }, (_, i) => {
              const cell = row[i];
              const inner = cell ? renderInlinesToTypst(cell, shadowAssets).trim() : '';
              return inner ? `[${inner}]` : '[]';
            }).join(', '),
          )
          .join(',\n  ');

        const fontSize = colCount > 4 ? '0.84em' : '0.92em';
        const tableMarkup = `table(\n  columns: (${colsSpec}),\n  align: (${alignSpec}),\n  stroke: 0.5pt + rgb("#cbd5e1"),\n  inset: (x: 7pt, y: 5pt),\n  fill: (_, y) => if y == 0 { rgb("#f1f5f9") } else if calc.rem(y, 2) == 0 { rgb("#f8fafc") } else { none },\n  ${block.headers.length > 0 ? `table.header(${headerCells}),` : ''}\n  ${rowCells}\n)`;
        // Keep compact tables intact so preceding headings (e.g. "B. Registration details")
        // are not orphaned from their table across a page break.
        const keepTogether = block.rows.length <= 6 && colCount <= 4;
        out.push(
          `#{\nset text(size: ${fontSize}, hyphenate: false)\nset par(leading: 0.48em, spacing: 0.4em)\n${keepTogether ? `block(width: 100%, breakable: false, above: 0.35em, below: 0.45em)[#${tableMarkup}]` : tableMarkup}\n}\n`,
        );
        break;
      }
      case 'image': {
        if (!includeImages) {
          out.push(`${typstLiteral(`[Image omitted: ${block.alt ?? block.src ?? 'image'}]`)}\n`);
          break;
        }
        const firstShadow = block.assetId ? shadowAssets.get(block.assetId) : undefined;
        if (firstShadow) {
          // Group consecutive embedded images into a compact 2-up photo strip grid
          const strip: Array<{ shadowPath: string; alt?: string; assetId?: string }> = [
            { shadowPath: firstShadow, alt: block.alt, assetId: block.assetId },
          ];
          let j = i + 1;
          while (j < blocks.length) {
            const next = blocks[j]!;
            const nextShadow =
              next.type === 'image' && next.assetId ? shadowAssets.get(next.assetId) : undefined;
            if (!nextShadow) break;
            strip.push({
              shadowPath: nextShadow,
              alt: next.type === 'image' ? next.alt : undefined,
              assetId: next.type === 'image' ? next.assetId : undefined,
            });
            j++;
          }

          if (strip.length >= 2) {
            for (let k = 0; k < strip.length; k += 2) {
              const pair = strip.slice(k, k + 2);
              if (pair.length === 2) {
                const cells = pair
                  .map(
                    (item) =>
                      `[#figure(image("${item.shadowPath}", width: 100%, height: 11.5em, fit: "contain")${buildImageCaptionArg(item.alt)})]`,
                  )
                  .join(',\n  ');
                out.push(`#grid(\n  columns: (1fr, 1fr),\n  gutter: 8pt,\n  ${cells}\n)\n`);
              } else {
                const single = pair[0]!;
                out.push(
                  renderSingleFigureTypst(
                    single.shadowPath,
                    single.alt,
                    single.assetId ? shadowDims?.get(single.assetId) : undefined,
                  ),
                );
              }
            }
            i = j - 1;
          } else {
            out.push(
              renderSingleFigureTypst(
                firstShadow,
                block.alt,
                block.assetId ? shadowDims?.get(block.assetId) : undefined,
              ),
            );
          }
        } else if (block.src && isSafeHttpOrRelativeUrl(block.src)) {
          const label = formatExternalImageLabel(block.alt, block.src);
          out.push(
            `#block(inset: 6pt, stroke: 0.5pt + rgb("#cbd5e1"), fill: rgb("#f8fafc"), radius: 3pt)[Image: #link("${escapeTypstString(block.src)}")[${typstLiteral(label)}]]\n`,
          );
        } else {
          const fallbackLabel =
            block.alt?.trim() ||
            (/^data:image\/svg\+xml/i.test(block.src ?? '')
              ? 'Inline SVG diagram'
              : /^data:image\//i.test(block.src ?? '')
                ? 'Inline image'
                : block.src || block.assetId || 'image');
          const safeLabel =
            fallbackLabel.length > 100 ? `${fallbackLabel.slice(0, 97)}…` : fallbackLabel;
          out.push(
            `#block(inset: 6pt, stroke: 0.5pt + rgb("#cbd5e1"), fill: rgb("#f8fafc"), radius: 3pt)[${typstLiteral(`[Image unavailable locally: ${safeLabel}]`)}]\n`,
          );
        }
        break;
      }
      case 'attachment': {
        const meta = block.assetId ? assetsMeta.find((a) => a.id === block.assetId) : undefined;
        const statusNote = meta?.status === 'available' ? 'bundled in ZIP' : 'external/not bundled';
        out.push(
          `#block(inset: 6pt, stroke: 0.5pt + rgb("#cbd5e1"), fill: rgb("#f8fafc"), radius: 3pt)[${typstLiteral(`Attachment: ${block.filename} (${statusNote})`)}]\n`,
        );
        break;
      }
      case 'callout': {
        const titlePart = block.title
          ? `#strong[${typstLiteral(block.title)}]#linebreak()\n`
          : '';
        const inner = renderBlocksToTypst(
          block.blocks,
          shadowAssets,
          assetsMeta,
          accentHex,
          includeImages,
          shadowDims,
        ).trim();
        out.push(
          `#block(inset: 8pt, stroke: (left: 2.5pt + rgb("#64748b")), fill: rgb("#f8fafc"), width: 100%, radius: 3pt, breakable: true)[${titlePart}${inner}]\n`,
        );
        break;
      }
      case 'thematic_break': {
        out.push(`#line(length: 100%, stroke: 0.5pt + rgb("#cbd5e1"))\n`);
        break;
      }
      case 'unsupported': {
        out.push(
          `#block(inset: 6pt, stroke: 0.5pt + rgb("#f59e0b"), fill: rgb("#fffbeb"), width: 100%, breakable: true)[*${typstLiteral(`[${block.rawType}]`)}*#linebreak()${typstLiteral(block.textFallback)}]\n`,
        );
        break;
      }
    }
  }

  return out.join('\n');
}

export function formatMessageHeadingTitle(msg: Message, displayIndex: number, includeNum: boolean): string {
  const role =
    msg.role === 'user'
      ? 'User'
      : msg.role === 'assistant'
        ? msg.modelSlug
          ? `Assistant (${msg.modelSlug})`
          : 'Assistant'
        : msg.authorRole ?? 'Other';
  const snippet = extractConciseMessageTitleSnippet(msg, 56);
  const numPart = includeNum ? `#${displayIndex} ` : '';
  return snippet ? `${numPart}${role}: ${snippet}` : `${numPart}${role}`;
}

export function renderMessageToTypst(options: {
  msg: Message;
  displayIndex: number;
  settings: ExportSettings['pdf'];
  shadowAssets: Map<string, string>;
  shadowDims?: Map<string, ImageDimensions>;
  assetsMeta: Asset[];
}): string {
  const { msg, displayIndex, settings, shadowAssets, shadowDims, assetsMeta } = options;
  const theme = PDF_TEMPLATE_THEMES[settings.template];

  const bgHex =
    msg.role === 'user'
      ? theme.userBgHex
      : msg.role === 'assistant'
        ? theme.assistantBgHex
        : theme.otherBgHex;
  const borderHex =
    msg.role === 'user'
      ? theme.userBorderHex
      : msg.role === 'assistant'
        ? theme.assistantBorderHex
        : '#94a3b8';

  const roleLabel =
    msg.role === 'user'
      ? 'User'
      : msg.role === 'assistant'
        ? msg.modelSlug
          ? `Assistant (${msg.modelSlug})`
          : 'Assistant'
        : msg.authorRole ?? 'Other';

  const numLabel = settings.includeMessageNumbers ? `#${displayIndex}` : '';
  const tsLabel = settings.includeTimestamps && msg.timestamp ? msg.timestamp : '';
  const tocTitle = formatMessageHeadingTitle(msg, displayIndex, settings.includeMessageNumbers);

  // Invisible-in-layout / compact outlined heading for PDF bookmarks + TOC navigation
  const headingLine = `#place(hide(heading(level: 2, outlined: true, bookmarked: true)[${typstLiteral(tocTitle)}])) <msg-${displayIndex}>\n`;

  const headerLine = `#tv_msg_header("${escapeTypstString(numLabel)}", "${escapeTypstString(roleLabel)}", "${escapeTypstString(tsLabel)}", "${bgHex}", "${borderHex}")\n`;

  const bodyParts: string[] = [];
  const blocksMarkup = renderBlocksToTypst(
    msg.blocks,
    shadowAssets,
    assetsMeta,
    theme.accentHex,
    settings.includeImages,
    shadowDims,
  );
  if (blocksMarkup.trim()) {
    bodyParts.push(blocksMarkup);
  } else if (msg.rawText) {
    bodyParts.push(`${typstLiteral(cleanExtractedProseText(msg.rawText))}\n`);
  } else if (msg.attachments.length > 0) {
    const names = msg.attachments
      .map((id) => assetsMeta.find((a) => a.id === id)?.filename ?? id)
      .join(', ');
    bodyParts.push(`${typstLiteral(`[Attachment: ${names}]`)}\n`);
  } else {
    bodyParts.push(`${typstLiteral('(Empty message)')}\n`);
  }

  const uniqueCitations = settings.includeCitations
    ? deduplicateCitationsAgainstBody(msg.citations, msg.blocks)
    : [];
  if (uniqueCitations.length > 0) {
    const citItems = uniqueCitations
      .map((c) => {
        const label = cleanCitationLabel(c.title || c.url || c.snippet || c.id);
        if (c.url && isSafeHttpOrRelativeUrl(c.url)) {
          return `[#link("${escapeTypstString(c.url)}")[${typstLiteral(softWrapUrlDisplay(label))}]]`;
        }
        return `[${typstLiteral(label)}]`;
      })
      .join(', ');
    const breakableCit = uniqueCitations.length > 6 ? 'true' : 'false';
    bodyParts.push(
      `#block(width: 100%, above: 0.4em, breakable: ${breakableCit})[#line(length: 100%, stroke: (dash: "dashed", thickness: 0.4pt, paint: rgb("#cbd5e1")))\n#v(2pt)\n#text(size: 8.5pt)[*Citations:* #list(${citItems})]]\n`,
    );
  }

  return `${headingLine}${headerLine}#tv_msg_body([\n${bodyParts.join('\n')}\n], "${borderHex}")\n`;
}

function clampCoverTitle(raw: string, maxLen = 90): string {
  const cleaned = cleanTitleOrHeadingText(raw);
  if (!cleaned) return 'Conversation Archive';
  return clipAtWordBoundary(cleaned, maxLen);
}

export function buildCoverAndTocTypst(options: {
  conversation: Conversation;
  messageCount: number;
  settings: ExportSettings['pdf'];
  tocEntries?: Array<{ title: string; page: number; index: number }>;
  totalPagesOverride?: number;
}): string {
  const { conversation, messageCount, settings, tocEntries, totalPagesOverride } = options;
  const theme = PDF_TEMPLATE_THEMES[settings.template];
  const coverTitle = clampCoverTitle(conversation.title, 90);
  const preamble = buildTypstPreamble({
    title: coverTitle,
    platform: conversation.platform,
    createdAt: conversation.createdAt,
    messageCount,
    settings,
    totalPagesOverride,
  });

  const metaParts: string[] = [
    `Platform: ${typstLiteral(conversation.platform)}`,
    `Messages: ${messageCount}`,
    `Template: ${typstLiteral(theme.name)}`,
  ];
  const createdStr = formatReadableDate(conversation.createdAt);
  const updatedStr = formatReadableDate(conversation.updatedAt);
  const dateParts: string[] = [];
  if (createdStr) dateParts.push(`Created: ${typstLiteral(createdStr)}`);
  if (updatedStr && updatedStr !== createdStr) {
    dateParts.push(`Updated: ${typstLiteral(updatedStr)}`);
  } else if (updatedStr && !createdStr) {
    dateParts.push(`Updated: ${typstLiteral(updatedStr)}`);
  }
  const metaLine = metaParts.join(' #h(8pt) · #h(8pt) ');
  const dateLine = dateParts.length > 0 ? `#linebreak()${dateParts.join(' #h(8pt) · #h(8pt) ')}` : '';

  const cover = `
#block(
  width: 100%,
  fill: rgb("${theme.userBgHex}"),
  stroke: (left: 4pt + rgb("${theme.accentHex}"), top: 0.5pt + rgb("${theme.userBorderHex}"), right: 0.5pt + rgb("${theme.userBorderHex}"), bottom: 0.5pt + rgb("${theme.userBorderHex}")),
  inset: 14pt,
  radius: 5pt,
)[
  #text(size: 8.5pt, fill: rgb("${theme.accentHex}"), weight: "bold")[THREADVAULT CONVERSATION ARCHIVE]
  #v(4pt)
  #text(size: 16pt, weight: "bold")[${typstLiteral(coverTitle)}]
  #v(6pt)
  #set text(size: 9pt, fill: rgb("#475569"))
  ${metaLine}
  ${dateLine}
]
#v(10pt)
`;

  if (!settings.generateToc) {
    return `${preamble}\n${cover}`;
  }

  if (tocEntries) {
    // Linear O(N) block-per-row TOC with fixed-width 5-digit page box so draft and final TOC share exact pagination up to 99,999 pages
    const rows = tocEntries
      .map(
        (e) =>
          `#block(width: 100%, above: 2.5pt, below: 2.5pt, inset: (bottom: 2.5pt), stroke: (bottom: 0.3pt + rgb("#e2e8f0")))[#link("https://threadvault.local/jump/${e.index}")[${typstLiteral(e.title)}] #h(1fr) #box(width: 48pt)[#align(right)[#text(font: (${theme.codeFont}))[${e.page}]]]]`,
      )
      .join('\n');

    return `${preamble}
${cover}
#heading(level: 1, outlined: false, bookmarked: true)[Table of Contents]
#v(4pt)
#set text(size: 8.5pt)
${rows}
`;
  }

  return `${preamble}
${cover}
#outline(title: "Table of Contents", depth: 2, indent: auto)
#pagebreak()
`;
}

function collectNeededAssetIdsFromBlocks(blocks: ContentBlock[], out: Set<string>): void {
  for (const b of blocks) {
    switch (b.type) {
      case 'image':
        if (b.assetId) out.add(b.assetId);
        break;
      case 'paragraph':
      case 'heading':
        for (const n of b.inlines) {
          if (n.type === 'image' && n.assetId) out.add(n.assetId);
        }
        break;
      case 'list':
        for (const item of b.items) collectNeededAssetIdsFromBlocks(item.blocks, out);
        break;
      case 'blockquote':
      case 'callout':
        collectNeededAssetIdsFromBlocks(b.blocks, out);
        break;
      case 'table':
        for (const h of b.headers) {
          for (const n of h) if (n.type === 'image' && n.assetId) out.add(n.assetId);
        }
        for (const r of b.rows) {
          for (const c of r) {
            for (const n of c) if (n.type === 'image' && n.assetId) out.add(n.assetId);
          }
        }
        break;
      default:
        break;
    }
  }
}

function registerShadowImageAsset(
  assetId: string,
  metaFilename: string,
  bin: StoredAssetRecord,
  shadowFiles: Map<string, Uint8Array>,
  shadowAssetPaths: Map<string, string>,
  shadowDims?: Map<string, ImageDimensions>,
): void {
  if (bin.bytes.byteLength === 0) return;
  const sig = detectImageFormatFromBytes(bin.bytes);
  const effectiveMime = sig?.mimeType ?? bin.mimeType;
  if (!isTypstSupportedImageMime(effectiveMime)) return;
  const finalBytes = effectiveMime === 'image/svg+xml' ? normalizeSvgForPdf(bin.bytes) : bin.bytes;
  const ext = sig?.ext ?? mimeToImageExt(effectiveMime) ?? 'png';
  const safeName = sanitizeFilename(replaceFilenameExtension(metaFilename || bin.filename, ext));
  const vPath = `/assets/${assetId}_${safeName}`;
  shadowFiles.set(vPath, finalBytes);
  shadowAssetPaths.set(assetId, vPath);
  if (shadowDims) {
    const dims = detectImageDimensions(finalBytes);
    if (dims) shadowDims.set(assetId, dims);
  }
}

export function buildSingleDocumentTypst(options: {
  conversation: Conversation;
  settings: ExportSettings;
  assetBinaries?: Map<string, StoredAssetRecord>;
}): {
  typstSource: string;
  shadowFiles: Map<string, Uint8Array>;
  exportedMessageCount: number;
} {
  const { conversation, settings, assetBinaries } = options;
  const messages = selectMessagesForExport(conversation, settings.advanced);

  const shadowFiles = new Map<string, Uint8Array>();
  const shadowAssetPaths = new Map<string, string>();
  const shadowDims = new Map<string, ImageDimensions>();

  if (settings.pdf.includeImages && assetBinaries) {
    for (const asset of conversation.assets) {
      if (asset.kind !== 'image') continue;
      const bin = assetBinaries.get(asset.id);
      if (bin) {
        registerShadowImageAsset(asset.id, asset.filename, bin, shadowFiles, shadowAssetPaths, shadowDims);
      }
    }
  }

  const headerAndToc = buildCoverAndTocTypst({
    conversation,
    messageCount: messages.length,
    settings: settings.pdf,
  });

  const body = messages
    .map((msg, idx) =>
      renderMessageToTypst({
        msg,
        displayIndex: idx + 1,
        settings: settings.pdf,
        shadowAssets: shadowAssetPaths,
        shadowDims,
        assetsMeta: conversation.assets,
      }),
    )
    .join('\n');

  return {
    typstSource: `${headerAndToc}\n${body}`,
    shadowFiles,
    exportedMessageCount: messages.length,
  };
}

export function buildChunkTypst(options: {
  conversation: Conversation;
  messagesSlice: Message[];
  startMessageIndex: number;
  startPage: number;
  totalMessageCount?: number;
  settings: ExportSettings['pdf'];
  assetBinaries?: Map<string, StoredAssetRecord>;
}): {
  typstSource: string;
  shadowFiles: Map<string, Uint8Array>;
  headings: Array<{ messageId: string; title: string }>;
} {
  const {
    conversation,
    messagesSlice,
    startMessageIndex,
    startPage,
    totalMessageCount,
    settings,
    assetBinaries,
  } = options;

  const shadowFiles = new Map<string, Uint8Array>();
  const shadowAssetPaths = new Map<string, string>();
  const shadowDims = new Map<string, ImageDimensions>();
  const neededAssetIds = new Set<string>();

  for (const msg of messagesSlice) {
    for (const att of msg.attachments) neededAssetIds.add(att);
    collectNeededAssetIdsFromBlocks(msg.blocks, neededAssetIds);
  }

  if (settings.includeImages && assetBinaries) {
    for (const assetId of neededAssetIds) {
      const bin = assetBinaries.get(assetId);
      const meta = conversation.assets.find((a) => a.id === assetId);
      if (bin && meta && meta.kind === 'image') {
        registerShadowImageAsset(assetId, meta.filename, bin, shadowFiles, shadowAssetPaths, shadowDims);
      }
    }
  }

  const preamble = buildTypstPreamble({
    title: conversation.title,
    platform: conversation.platform,
    createdAt: conversation.createdAt,
    messageCount: totalMessageCount ?? conversation.messages.length,
    settings,
    startPage,
  });

  const headings: Array<{ messageId: string; title: string }> = [];
  const body = messagesSlice
    .map((msg, idx) => {
      const displayIndex = startMessageIndex + idx + 1;
      headings.push({
        messageId: msg.id,
        title: formatMessageHeadingTitle(msg, displayIndex, settings.includeMessageNumbers),
      });
      return renderMessageToTypst({
        msg,
        displayIndex,
        settings,
        shadowAssets: shadowAssetPaths,
        shadowDims,
        assetsMeta: conversation.assets,
      });
    })
    .join('\n');

  return {
    typstSource: `${preamble}\n${body}`,
    shadowFiles,
    headings,
  };
}
