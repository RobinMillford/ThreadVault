import {
  CONVERSATION_SCHEMA_VERSION,
  type Conversation,
  type Message,
  type MessageRole,
} from '../../core/models/conversation';
import { parseElementChildrenToBlocks, sanitizeHtmlString } from '../../core/normalization/html-parser';
import { blocksToPlainText } from '../../core/normalization/markdown-parser';
import { makeId } from '../../utils/hash';

function normalizeImportedRole(raw: string): MessageRole {
  const r = raw.trim().toLowerCase();
  if (r.includes('user') || r === 'you' || r === 'human') return 'user';
  if (r.includes('assistant') || r.includes('chatgpt') || r.includes('model')) return 'assistant';
  return 'other';
}

export function importHtmlArchive(htmlText: string, filename = 'imported.html'): Conversation {
  const cleanHtml = sanitizeHtmlString(htmlText);
  const doc = new DOMParser().parseFromString(cleanHtml, 'text/html');

  const title =
    doc.querySelector('meta[name="threadvault-title"]')?.getAttribute('content') ||
    doc.querySelector('h1')?.textContent?.trim() ||
    doc.title?.trim() ||
    filename.replace(/\.html?$/i, '') ||
    'Imported HTML Conversation';

  const convId =
    doc.querySelector('meta[name="threadvault-id"]')?.getAttribute('content') || makeId('html');
  const platform =
    doc.querySelector('meta[name="threadvault-platform"]')?.getAttribute('content') || 'html-import';

  // Strategy 1: ThreadVault exported HTML (`article.tv-message` or `[data-tv-role]`)
  const tvMessages = Array.from(doc.querySelectorAll('[data-tv-role], article.tv-message'));
  // Strategy 2: ChatGPT official export `chat.html` or saved conversation `.message` / `[data-message-author-role]`
  const chatNodes =
    tvMessages.length > 0
      ? tvMessages
      : Array.from(doc.querySelectorAll('[data-message-author-role], .conversation-turn, .message'));

  const messages: Message[] = [];

  if (chatNodes.length > 0) {
    for (let i = 0; i < chatNodes.length; i++) {
      const node = chatNodes[i]!;
      const roleAttr =
        node.getAttribute('data-tv-role') ||
        node.getAttribute('data-message-author-role') ||
        node.querySelector('.tv-role, .author, .role')?.textContent ||
        (i % 2 === 0 ? 'user' : 'assistant');

      const bodyEl =
        node.querySelector('.tv-message-body, .message-body, .markdown') ?? node;
      const blocks = parseElementChildrenToBlocks(bodyEl);
      const ts =
        node.getAttribute('data-tv-timestamp') ||
        node.querySelector('time')?.getAttribute('datetime') ||
        undefined;

      const msgId = node.getAttribute('data-tv-id') || node.getAttribute('data-message-id') || `msg_${i + 1}`;
      messages.push({
        id: msgId,
        parentId: i > 0 ? messages[i - 1]!.id : undefined,
        role: normalizeImportedRole(roleAttr),
        timestamp: ts,
        blocks,
        rawText: blocksToPlainText(blocks),
        citations: [],
        attachments: [],
        orderIndex: i,
        metadata: { importedFrom: 'html' },
      });
    }
  } else {
    // Fallback: import entire body as a single preserved message so nothing is ever lost
    const blocks = parseElementChildrenToBlocks(doc.body);
    messages.push({
      id: 'msg_1',
      role: 'other',
      blocks,
      rawText: blocksToPlainText(blocks),
      citations: [],
      attachments: [],
      orderIndex: 0,
      metadata: { importedFrom: 'html_fallback' },
    });
  }

  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    id: convId,
    platform,
    title,
    sourceMetadata: { importedFilename: filename },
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
      route: 'html_import',
      completeness: messages.length > 0 ? 'complete' : 'unverified',
      sourceMessageCount: messages.length,
      extractedMessageCount: messages.length,
      missingMessageCount: 0,
      warnings:
        chatNodes.length === 0
          ? ['No structured message containers found; imported document body as a single entry.']
          : [],
      adapterVersion: '1.0.0',
    },
  };
}
