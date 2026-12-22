import type { ExportSettings, PdfTemplate } from '../../core/models/settings';
import { cleanTitleOrHeadingText } from '../../core/normalization/html-parser';

export interface TypstTemplateTheme {
  id: PdfTemplate;
  name: string;
  bodyFont: string;
  headingFont: string;
  codeFont: string;
  mathFont: string;
  accentHex: string;
  userBgHex: string;
  userBorderHex: string;
  assistantBgHex: string;
  assistantBorderHex: string;
  otherBgHex: string;
  codeBgHex: string;
  lineSpacingEm: number;
  parSpacingEm: number;
  cardPaddingPt: number;
  cardGapPt: number;
}

export const PDF_TEMPLATE_THEMES: Record<PdfTemplate, TypstTemplateTheme> = {
  classic: {
    id: 'classic',
    name: 'Classic Archive',
    bodyFont: '"Open Sans", "Droid Sans Fallback", "Droid Sans Devanagari", "Droid Arabic Kufi", "Noto Sans Bengali", "Noto Emoji"',
    headingFont: '"Open Sans", "Droid Sans Fallback", "Droid Sans Devanagari", "Droid Arabic Kufi", "Noto Sans Bengali", "Noto Emoji"',
    codeFont: '"Source Code Pro", "Droid Sans Fallback"',
    mathFont: '"STIX Two Math"',
    accentHex: '#1e40af',
    userBgHex: '#eff6ff',
    userBorderHex: '#93c5fd',
    assistantBgHex: '#ffffff',
    assistantBorderHex: '#cbd5e1',
    otherBgHex: '#f8fafc',
    codeBgHex: '#f1f5f9',
    lineSpacingEm: 0.65,
    parSpacingEm: 0.75,
    cardPaddingPt: 10,
    cardGapPt: 10,
  },
  academic: {
    id: 'academic',
    name: 'Academic Paper',
    bodyFont: '"STIX Two Text", "Open Sans", "Droid Sans Fallback", "Droid Sans Devanagari", "Droid Arabic Kufi", "Noto Sans Bengali", "Noto Emoji"',
    headingFont: '"STIX Two Text", "Open Sans", "Droid Sans Fallback", "Noto Emoji"',
    codeFont: '"Source Code Pro", "Droid Sans Fallback"',
    mathFont: '"STIX Two Math"',
    accentHex: '#334155',
    userBgHex: '#f8fafc',
    userBorderHex: '#94a3b8',
    assistantBgHex: '#ffffff',
    assistantBorderHex: '#cbd5e1',
    otherBgHex: '#f1f5f9',
    codeBgHex: '#f8fafc',
    lineSpacingEm: 0.72,
    parSpacingEm: 0.85,
    cardPaddingPt: 10,
    cardGapPt: 12,
  },
  compact: {
    id: 'compact',
    name: 'Compact High-Density',
    bodyFont: '"Open Sans", "Droid Sans Fallback", "Droid Sans Devanagari", "Droid Arabic Kufi", "Noto Sans Bengali", "Noto Emoji"',
    headingFont: '"Open Sans", "Droid Sans Fallback", "Noto Emoji"',
    codeFont: '"Source Code Pro", "Droid Sans Fallback"',
    mathFont: '"STIX Two Math"',
    accentHex: '#0f766e',
    userBgHex: '#f0fdfa',
    userBorderHex: '#99f6e4',
    assistantBgHex: '#ffffff',
    assistantBorderHex: '#e2e8f0',
    otherBgHex: '#f8fafc',
    codeBgHex: '#f1f5f9',
    lineSpacingEm: 0.48,
    parSpacingEm: 0.52,
    cardPaddingPt: 6,
    cardGapPt: 6,
  },
  developer: {
    id: 'developer',
    name: 'Developer Technical',
    bodyFont: '"Open Sans", "Droid Sans Fallback", "Droid Sans Devanagari", "Droid Arabic Kufi", "Noto Sans Bengali", "Noto Emoji"',
    headingFont: '"Open Sans", "Droid Sans Fallback", "Noto Emoji"',
    codeFont: '"Source Code Pro", "Droid Sans Fallback"',
    mathFont: '"STIX Two Math"',
    accentHex: '#4338ca',
    userBgHex: '#eef2ff',
    userBorderHex: '#a5b4fc',
    assistantBgHex: '#ffffff',
    assistantBorderHex: '#cbd5e1',
    otherBgHex: '#f8fafc',
    codeBgHex: '#f1f5f9',
    lineSpacingEm: 0.58,
    parSpacingEm: 0.68,
    cardPaddingPt: 9,
    cardGapPt: 9,
  },
};

export function escapeTypstString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

export function clipAtWordBoundary(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, Math.max(12, maxLen - 1));
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,;\s:\-–—.]+$/u, '')}…`;
}

export function formatReadableDate(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed;
  return d.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function buildTypstPreamble(options: {
  title: string;
  platform: string;
  createdAt?: string;
  messageCount: number;
  settings: ExportSettings['pdf'];
  startPage?: number;
  totalPagesOverride?: number;
}): string {
  const theme = PDF_TEMPLATE_THEMES[options.settings.template];
  const isCompact = options.settings.compactLayout || options.settings.template === 'compact';
  const fontSize = isCompact ? Math.min(options.settings.fontSizePt, 9.5) : options.settings.fontSizePt;
  const margin = isCompact ? Math.min(options.settings.marginMm, 12) : options.settings.marginMm;
  const lineLeading = isCompact ? Math.min(theme.lineSpacingEm, 0.5) : theme.lineSpacingEm;
  const parSpacing = isCompact ? Math.min(theme.parSpacingEm, 0.55) : theme.parSpacingEm;
  const paper = options.settings.pageSize === 'letter' ? 'us-letter' : 'a4';
  const flipped = options.settings.orientation === 'landscape' ? 'true' : 'false';

  const footerExpr = options.totalPagesOverride
    ? `context [Page #counter(page).display() of ${options.totalPagesOverride}]`
    : `context [Page #counter(page).display() of #counter(page).final().first()]`;

  const startPageLine =
    typeof options.startPage === 'number' && options.startPage > 1
      ? `#counter(page).update(${options.startPage})`
      : '';

  const cleanDocTitle = cleanTitleOrHeadingText(options.title) || 'ChatGPT Conversation';
  const headerDocTitle = clipAtWordBoundary(cleanDocTitle, 68);

  return `#set document(title: "${escapeTypstString(cleanDocTitle)}", author: "ThreadVault")
#set page(
  paper: "${paper}",
  flipped: ${flipped},
  margin: (top: ${margin}mm, bottom: ${margin}mm, left: ${margin}mm, right: ${margin}mm),
  header: context {
    if counter(page).get().first() > 1 [
      #set text(size: 8pt, fill: rgb("#64748b"))
      #grid(
        columns: (1fr, auto),
        align: (left, right),
        [#("${escapeTypstString(headerDocTitle)}")],
        [ThreadVault · ${escapeTypstString(options.platform)}]
      )
      #line(length: 100%, stroke: 0.4pt + rgb("#e2e8f0"))
    ]
  },
  footer: [
    #line(length: 100%, stroke: 0.4pt + rgb("#e2e8f0"))
    #v(2pt)
    #set text(size: 8pt, fill: rgb("#64748b"))
    #grid(
      columns: (1fr, auto),
      align: (left, right),
      [Generated by ThreadVault],
      ${footerExpr}
    )
  ]
)
${startPageLine}
#set text(font: (${theme.bodyFont}), size: ${fontSize}pt, fill: rgb("#0f172a"))
#set par(leading: ${lineLeading}em, spacing: ${parSpacing}em, justify: false)
#show math.equation: set text(font: ${theme.mathFont})
#show raw: set text(font: (${theme.codeFont}), size: ${Math.max(fontSize - 1, 7.5)}pt)
#show raw.where(block: true): set block(
  fill: rgb("${theme.codeBgHex}"),
  inset: 8pt,
  radius: 4pt,
  width: 100%,
  stroke: 0.5pt + rgb("#cbd5e1"),
  breakable: true,
)
#show heading: set text(font: (${theme.headingFont}), fill: rgb("#0f172a"))
#show heading: set block(sticky: true, above: 0.9em, below: 0.5em)
#show link: set text(fill: rgb("${theme.accentHex}"))
#show table: set block(above: 0.55em, below: 0.65em)
#show figure: set block(breakable: false, above: 0.6em, below: 0.7em)
#show figure.caption: set text(size: 8pt, fill: rgb("#475569"))

#let tv_msg_header(num_label, role_label, ts_label, bg_hex, border_hex) = {
  block(
    width: 100%,
    fill: rgb(bg_hex),
    stroke: (left: 3pt + rgb(border_hex), top: 0.5pt + rgb("#e2e8f0"), right: 0.5pt + rgb("#e2e8f0"), bottom: 0.5pt + rgb("#e2e8f0")),
    inset: (x: ${theme.cardPaddingPt}pt, y: ${Math.max(theme.cardPaddingPt - 3, 4)}pt),
    radius: (top: 4pt),
    sticky: true,
    breakable: false,
    grid(
      columns: (1fr, auto),
      align: (left, right),
      [*#text(fill: rgb("${theme.accentHex}"))[#num_label] #role_label*],
      [#text(size: 8pt, fill: rgb("#64748b"))[#ts_label]]
    )
  )
}

#let tv_msg_body(body_content, border_hex) = {
  block(
    width: 100%,
    fill: rgb("#ffffff"),
    stroke: (left: 3pt + rgb(border_hex), right: 0.5pt + rgb("#e2e8f0"), bottom: 0.5pt + rgb("#e2e8f0")),
    inset: ${theme.cardPaddingPt}pt,
    radius: (bottom: 4pt),
    breakable: true,
    body_content
  )
  v(${theme.cardGapPt}pt)
}
`;
}
