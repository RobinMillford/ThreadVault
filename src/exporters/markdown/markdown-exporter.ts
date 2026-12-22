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

function escapeYamlString(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')}"`;
}

function resolveMarkdownAssetTarget(
  assetId: string | undefined,
  fallbackUrl: string | undefined,
  assetPaths: Map<string, string>,
  fallbackFilename?: string,
): string {
  if (assetId) {
    const rel = assetPaths.get(assetId);
    if (rel) return `./${rel}`;
  }
  if (fallbackUrl && isSafeHttpOrRelativeUrl(fallbackUrl)) {
    return fallbackUrl;
  }
  if (fallbackFilename) {
    return `./attachments/${fallbackFilename}`;
  }
  return '';
}

function renderInlines(
  inlines: InlineNode[],
  assetPaths: Map<string, string>,
  includeImages: boolean,
): string {
  return inlines
    .map((node) => {
      switch (node.type) {
        case 'text': {
          if (node.code) {
            const ticks = node.text.includes('`') ? '``' : '`';
            return `${ticks}${node.text}${ticks}`;
          }
          let t = cleanExtractedProseText(node.text);
          if (!t) return '';
          if (node.bold) t = `**${t}**`;
          if (node.italic) t = `*${t}*`;
          if (node.strikethrough) t = `~~${t}~~`;
          return t;
        }
        case 'link': {
          const text = cleanExtractedProseText(node.text || node.href);
          if (!isSafeHttpOrRelativeUrl(node.href)) {
            return text;
          }
          const titlePart = node.title ? ` "${node.title.replace(/"/g, '\\"')}"` : '';
          return `[${text}](${node.href}${titlePart})`;
        }
        case 'math':
          return `$${node.latex}$`;
        case 'image': {
          const alt = cleanExtractedProseText(node.alt ?? '');
          if (!includeImages) {
            return `[Image omitted: ${alt || 'image'}]`;
          }
          const path = resolveMarkdownAssetTarget(node.assetId, node.src, assetPaths);
          if (!path) {
            return `[Image unavailable: ${alt || 'image'}]`;
          }
          return `![${alt}](${path})`;
        }
        case 'citation':
          return `[${cleanCitationLabel(node.label)}]`;
        case 'break':
          return '  \n';
      }
    })
    .join('');
}

function safeCodeFence(code: string): string {
  let longest = 2;
  const matches = code.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > longest) longest = m.length;
    }
  }
  return '`'.repeat(longest + 1);
}

function renderBlock(
  block: ContentBlock,
  assetPaths: Map<string, string>,
  includeImages: boolean,
  indent = '',
): string {
  switch (block.type) {
    case 'paragraph':
      return `${indent}${renderInlines(block.inlines, assetPaths, includeImages)}`;
    case 'heading':
      return `${indent}${'#'.repeat(block.level)} ${renderInlines(block.inlines, assetPaths, includeImages)}`;
    case 'code': {
      const fence = safeCodeFence(block.code);
      const lang = block.language ?? '';
      const header = block.filename ? `<!-- file: ${block.filename} -->\n` : '';
      return `${header}${fence}${lang}\n${block.code}\n${fence}`;
    }
    case 'math':
      return block.display ? `$$\n${block.latex}\n$$` : `$${block.latex}$`;
    case 'list': {
      const lines: string[] = [];
      let num = block.start ?? 1;
      for (const item of block.items) {
        const marker = block.ordered ? `${num++}. ` : '- ';
        const check =
          typeof item.checked === 'boolean' ? (item.checked ? '[x] ' : '[ ] ') : '';
        const rendered = item.blocks
          .map((b, idx) =>
            idx === 0
              ? renderBlock(b, assetPaths, includeImages, '')
              : renderBlock(b, assetPaths, includeImages, `${indent}   `),
          )
          .join('\n\n');
        lines.push(`${indent}${marker}${check}${rendered}`);
      }
      return lines.join('\n');
    }
    case 'blockquote': {
      const inner = block.blocks
        .map((b) => renderBlock(b, assetPaths, includeImages))
        .join('\n\n');
      return inner
        .split('\n')
        .map((line) => `${indent}> ${line}`)
        .join('\n');
    }
    case 'table': {
      const colCount = Math.max(
        block.headers.length,
        ...block.rows.map((r) => r.length),
        1,
      );
      const padRow = (cells: InlineNode[][]) => {
        const row = Array.from({ length: colCount }, (_, i) =>
          cells[i]
            ? renderInlines(cells[i]!, assetPaths, includeImages)
                .replace(/\|/g, '\\|')
                .replace(/\n/g, ' ')
            : '',
        );
        return `| ${row.join(' | ')} |`;
      };
      const alignRow = Array.from({ length: colCount }, (_, i) => {
        const a = block.alignments?.[i];
        if (a === 'left') return ':---';
        if (a === 'center') return ':---:';
        if (a === 'right') return '---:';
        return '---';
      });
      const out = [padRow(block.headers), `| ${alignRow.join(' | ')} |`];
      for (const r of block.rows) {
        out.push(padRow(r));
      }
      return out.join('\n');
    }
    case 'image': {
      const alt = cleanExtractedProseText(block.alt ?? 'image');
      if (!includeImages) {
        return `[Image omitted: ${alt}]`;
      }
      const path = resolveMarkdownAssetTarget(block.assetId, block.src, assetPaths);
      if (!path) {
        return `[Image unavailable: ${alt}]`;
      }
      const title = block.title ? ` "${cleanExtractedProseText(block.title).replace(/"/g, '\\"')}"` : '';
      return `![${alt}](${path}${title})`;
    }
    case 'attachment': {
      const path = resolveMarkdownAssetTarget(
        block.assetId,
        block.url,
        assetPaths,
        block.filename,
      );
      return path ? `[Attachment: ${block.filename}](${path})` : `Attachment: ${block.filename}`;
    }
    case 'callout': {
      const title = block.title ? `> **${cleanExtractedProseText(block.title)}**\n>\n` : '';
      const body = block.blocks
        .map((b) => renderBlock(b, assetPaths, includeImages))
        .join('\n\n')
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n');
      return `${title}${body}`;
    }
    case 'thematic_break':
      return '---';
    case 'unsupported':
      return `> *[Unsupported block: ${block.rawType}]*\n>\n> ${block.textFallback.replace(/\n/g, '\n> ')}`;
  }
}

function roleLabel(msg: Message): string {
  if (msg.role === 'user') return 'User';
  if (msg.role === 'assistant') return msg.modelSlug ? `Assistant (${msg.modelSlug})` : 'Assistant';
  return msg.authorRole ? `Other (${msg.authorRole})` : 'Other';
}

export function exportToMarkdown(
  conversation: Conversation,
  settings: ExportSettings,
  assetBinaries?: Map<string, StoredAssetRecord>,
): { markdown: string; exportedMessageCount: number } {
  const scoped = filterConversationForSelection(conversation, settings.advanced);
  const messages = scoped.messages;
  const { zipPathByAssetId: assetPaths } = resolveBundleAssetPaths(
    scoped.assets,
    assetBinaries,
    {
      includeAttachments: settings.advanced.includeAttachments,
      includeImages: settings.pdf.includeImages,
    },
  );
  const includeImages = settings.pdf.includeImages;
  const cleanTitle = cleanTitleOrHeadingText(conversation.title) || conversation.title;
  const parts: string[] = [];

  if (settings.markdown.includeFrontmatter) {
    const fm = [
      '---',
      `title: ${escapeYamlString(cleanTitle)}`,
      `id: ${escapeYamlString(conversation.id)}`,
      `platform: ${escapeYamlString(conversation.platform)}`,
      ...(conversation.createdAt ? [`createdAt: ${escapeYamlString(conversation.createdAt)}`] : []),
      ...(conversation.updatedAt ? [`updatedAt: ${escapeYamlString(conversation.updatedAt)}`] : []),
      `messageCount: ${messages.length}`,
      `schemaVersion: ${escapeYamlString(conversation.schemaVersion)}`,
      `exportedBy: "ThreadVault"`,
      '---',
    ];
    parts.push(fm.join('\n'));
  }

  parts.push(`# ${cleanTitle}`);

  // Add a compact linked Table of Contents for longer conversations (>= 8 messages)
  if (messages.length >= 8) {
    const tocLines = ['## Table of Contents'];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      const numPrefix = settings.pdf.includeMessageNumbers ? `[${i + 1}] ` : '';
      const snippet = extractConciseMessageTitleSnippet(msg, 60);
      const label = snippet ? `${numPrefix}${roleLabel(msg)}: ${snippet}` : `${numPrefix}${roleLabel(msg)}`;
      tocLines.push(`- ${label}`);
    }
    parts.push(tocLines.join('\n'));
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const numPrefix = settings.pdf.includeMessageNumbers ? `[${i + 1}] ` : '';
    const msgLines: string[] = [`## ${numPrefix}${roleLabel(msg)}`];

    if (settings.markdown.includeTimestamps && msg.timestamp) {
      msgLines.push(`*Timestamp: ${msg.timestamp}*`);
    }

    let renderedAnyBlock = false;
    for (const block of msg.blocks) {
      const rendered = renderBlock(block, assetPaths, includeImages);
      if (rendered.trim()) {
        msgLines.push(rendered);
        renderedAnyBlock = true;
      }
    }
    if (!renderedAnyBlock && msg.rawText) {
      msgLines.push(cleanExtractedProseText(msg.rawText));
    } else if (!renderedAnyBlock && msg.attachments.length > 0) {
      const names = msg.attachments
        .map((id) => scoped.assets.find((a) => a.id === id)?.filename ?? id)
        .join(', ');
      msgLines.push(`[Attachment: ${names}]`);
    }

    const uniqueCitations = settings.markdown.includeCitations
      ? deduplicateCitationsAgainstBody(msg.citations, msg.blocks)
      : [];
    if (uniqueCitations.length > 0) {
      const citLines = ['**Citations:**'];
      for (const c of uniqueCitations) {
        const label = cleanCitationLabel(c.title || c.url || c.snippet || c.id);
        citLines.push(
          c.url && isSafeHttpOrRelativeUrl(c.url) ? `- [${label}](${c.url})` : `- ${label}`,
        );
      }
      msgLines.push(citLines.join('\n'));
    }

    parts.push(msgLines.join('\n\n'));
  }

  return {
    markdown: parts.join('\n\n---\n\n') + '\n',
    exportedMessageCount: messages.length,
  };
}
