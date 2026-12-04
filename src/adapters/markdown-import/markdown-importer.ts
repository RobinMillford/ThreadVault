import {
  CONVERSATION_SCHEMA_VERSION,
  type Conversation,
  type Message,
  type MessageRole,
} from '../../core/models/conversation';
import { blocksToPlainText, parseMarkdownToBlocks } from '../../core/normalization/markdown-parser';
import { makeId } from '../../utils/hash';

function parseFrontmatter(md: string): { meta: Record<string, string>; body: string } {
  const match = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { meta: {}, body: md };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      meta[key] = val;
    }
  }
  return { meta, body: match[2]! };
}

function roleFromHeading(text: string): MessageRole | null {
  const lower = text.toLowerCase();
  if (/^(user|you|human|prompt)\b/.test(lower) || /\b(user)\b/.test(lower)) return 'user';
  if (/^(assistant|chatgpt|ai|model|response)\b/.test(lower) || /\b(assistant)\b/.test(lower)) {
    return 'assistant';
  }
  if (/^(system|tool|other)\b/.test(lower)) return 'other';
  return null;
}

export function importMarkdownArchive(mdText: string, filename = 'imported.md'): Conversation {
  const { meta, body } = parseFrontmatter(mdText);
  const titleMatch = body.match(/^#\s+(.+)$/m);
  const title = meta.title || titleMatch?.[1]?.trim() || filename.replace(/\.md$/i, '') || 'Imported Markdown';
  const convId = meta.id || makeId('md');
  const platform = meta.platform || 'markdown-import';

  // Split by ThreadVault message headings `## [1] User` / `## User` / `### Assistant` outside code fences
  const lines = body.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  const sections: Array<{ role: MessageRole; timestamp?: string; lines: string[] }> = [];
  let current: { role: MessageRole; timestamp?: string; lines: string[] } | null = null;

  for (const line of lines) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      if (current) current.lines.push(line);
      continue;
    }

    if (!inFence) {
      const heading = line.match(/^#{2,3}\s+(?:\[\d+\]\s*)?(.+)$/);
      if (heading) {
        const detectedRole = roleFromHeading(heading[1]!.trim());
        if (detectedRole) {
          if (current) sections.push(current);
          const tsMatch = heading[1]!.match(/\(([^)]+)\)\s*$/);
          current = {
            role: detectedRole,
            timestamp: tsMatch?.[1],
            lines: [],
          };
          continue;
        }
      }
    }

    if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);

  const messages: Message[] = [];
  if (sections.length > 0) {
    for (let i = 0; i < sections.length; i++) {
      const sec = sections[i]!;
      // Strip optional timestamp sub-line `*Timestamp: ...*`
      const cleanedLines = sec.lines.filter((l, idx) => {
        if (idx <= 2 && /^\*(?:Timestamp|Model):/.test(l.trim())) {
          if (!sec.timestamp) {
            const m = l.match(/^\*Timestamp:\s*(.+?)\*$/);
            if (m) sec.timestamp = m[1];
          }
          return false;
        }
        return true;
      });
      const blocks = parseMarkdownToBlocks(cleanedLines.join('\n'));
      messages.push({
        id: `msg_${i + 1}`,
        parentId: i > 0 ? `msg_${i}` : undefined,
        role: sec.role,
        timestamp: sec.timestamp,
        blocks,
        rawText: blocksToPlainText(blocks),
        citations: [],
        attachments: [],
        orderIndex: i,
        metadata: { importedFrom: 'markdown' },
      });
    }
  } else {
    const blocks = parseMarkdownToBlocks(body);
    messages.push({
      id: 'msg_1',
      role: 'other',
      blocks,
      rawText: blocksToPlainText(blocks),
      citations: [],
      attachments: [],
      orderIndex: 0,
      metadata: { importedFrom: 'markdown_fallback' },
    });
  }

  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    id: convId,
    platform,
    title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    sourceMetadata: { importedFilename: filename, frontmatter: meta },
    activeBranchId: 'branch_1',
    messages,
    branches: [
      {
        id: 'branch_1',
        name: 'Main Branch',
        rootMessageId: messages[0]?.id,
        leafMessageId: messages[messages.length - 1]?.id ?? 'msg_1',
        messageIds: messages.map((m) => m.id),
        isDefault: true,
      },
    ],
    assets: [],
    extraction: {
      route: 'markdown_import',
      completeness: sections.length > 0 ? 'complete' : 'unverified',
      sourceMessageCount: messages.length,
      extractedMessageCount: messages.length,
      missingMessageCount: 0,
      warnings:
        sections.length === 0
          ? ['No message role headings (## User / ## Assistant) found; imported as single message.']
          : [],
      adapterVersion: '1.0.0',
    },
  };
}
