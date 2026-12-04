import type {
  Asset,
  ContentBlock,
  Conversation,
  InlineNode,
  Message,
} from '../../core/models/conversation';
import type { ExportSettings } from '../../core/models/settings';
import { selectMessagesForBranchScope } from '../../core/branches/branch-builder';

function buildAssetPathMap(assets: Asset[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const asset of assets) {
    const folder = asset.kind === 'image' ? 'images' : 'attachments';
    map.set(asset.id, `${folder}/${asset.filename}`);
  }
  return map;
}

function escapeYamlString(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')}"`;
}

function renderInlines(inlines: InlineNode[], assetPaths: Map<string, string>): string {
  return inlines
    .map((node) => {
      switch (node.type) {
        case 'text': {
          let t = node.text;
          if (node.code) {
            const ticks = t.includes('`') ? '``' : '`';
            return `${ticks}${t}${ticks}`;
          }
          if (node.bold) t = `**${t}**`;
          if (node.italic) t = `*${t}*`;
          if (node.strikethrough) t = `~~${t}~~`;
          return t;
        }
        case 'link': {
          const titlePart = node.title ? ` "${node.title.replace(/"/g, '\\"')}"` : '';
          return `[${node.text}](${node.href}${titlePart})`;
        }
        case 'math':
          return `$${node.latex}$`;
        case 'image': {
          const path = (node.assetId && assetPaths.get(node.assetId)) || node.src || '';
          return `![${node.alt ?? ''}](${path})`;
        }
        case 'citation':
          return `[${node.label}]`;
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
  indent = '',
): string {
  switch (block.type) {
    case 'paragraph':
      return `${indent}${renderInlines(block.inlines, assetPaths)}`;
    case 'heading':
      return `${indent}${'#'.repeat(block.level)} ${renderInlines(block.inlines, assetPaths)}`;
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
              ? renderBlock(b, assetPaths, '')
              : renderBlock(b, assetPaths, `${indent}   `),
          )
          .join('\n\n');
        lines.push(`${indent}${marker}${check}${rendered}`);
      }
      return lines.join('\n');
    }
    case 'blockquote': {
      const inner = block.blocks.map((b) => renderBlock(b, assetPaths)).join('\n\n');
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
          cells[i] ? renderInlines(cells[i]!, assetPaths).replace(/\|/g, '\\|').replace(/\n/g, ' ') : '',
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
      const path = (block.assetId && assetPaths.get(block.assetId)) || block.src || '';
      const alt = block.alt ?? 'image';
      const title = block.title ? ` "${block.title.replace(/"/g, '\\"')}"` : '';
      return `![${alt}](${path}${title})`;
    }
    case 'attachment': {
      const path = (block.assetId && assetPaths.get(block.assetId)) || block.url || `attachments/${block.filename}`;
      return `[Attachment: ${block.filename}](${path})`;
    }
    case 'callout': {
      const title = block.title ? `> **${block.title}**\n>\n` : '';
      const body = block.blocks
        .map((b) => renderBlock(b, assetPaths))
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
): { markdown: string; exportedMessageCount: number } {
  const messages = selectMessagesForBranchScope(conversation, settings.advanced.branchScope);
  const assetPaths = buildAssetPathMap(conversation.assets);
  const parts: string[] = [];

  if (settings.markdown.includeFrontmatter) {
    const fm = [
      '---',
      `title: ${escapeYamlString(conversation.title)}`,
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

  parts.push(`# ${conversation.title}`);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const numPrefix = settings.pdf.includeMessageNumbers ? `[${i + 1}] ` : '';
    const tsSuffix =
      settings.markdown.includeTimestamps && msg.timestamp ? ` (${msg.timestamp})` : '';
    const msgLines: string[] = [`## ${numPrefix}${roleLabel(msg)}${tsSuffix}`];

    if (settings.markdown.includeTimestamps && msg.timestamp) {
      msgLines.push(`*Timestamp: ${msg.timestamp}*`);
    }

    for (const block of msg.blocks) {
      const rendered = renderBlock(block, assetPaths);
      if (rendered) msgLines.push(rendered);
    }

    if (settings.markdown.includeCitations && msg.citations.length > 0) {
      const citLines = ['**Citations:**'];
      for (const c of msg.citations) {
        const label = c.title || c.url || c.snippet || c.id;
        citLines.push(c.url ? `- [${label}](${c.url})` : `- ${label}`);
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
