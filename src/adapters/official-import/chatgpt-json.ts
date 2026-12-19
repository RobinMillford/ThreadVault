import {
  CONVERSATION_SCHEMA_VERSION,
  type Asset,
  type Citation,
  type ContentBlock,
  type Conversation,
  type Message,
  type MessageRole,
} from '../../core/models/conversation';
import { reconstructBranchesFromMapping, type MappingNodeLike } from '../../core/branches/branch-builder';
import { blocksToPlainText, parseMarkdownToBlocks } from '../../core/normalization/markdown-parser';
import { makeId } from '../../utils/hash';
import { sanitizeFilename } from '../../utils/path';

interface RawChatGptAuthor {
  role?: string;
  name?: string | null;
  metadata?: Record<string, unknown>;
}

interface RawChatGptAttachment {
  id?: string;
  name?: string;
  size?: number;
  mimeType?: string;
  mime_type?: string;
}

interface RawChatGptCitation {
  start_ix?: number;
  end_ix?: number;
  citation_format_type?: string;
  metadata?: {
    title?: string;
    url?: string;
    text?: string;
    pub_date?: string;
    extra?: Record<string, unknown>;
  };
}

interface RawChatGptContent {
  content_type?: string;
  parts?: unknown[];
  text?: string;
  language?: string;
  result?: string;
  thoughts?: Array<{ summary?: string; content?: string; chunks?: string[] }>;
  [key: string]: unknown;
}

interface RawChatGptMessage {
  id?: string;
  author?: RawChatGptAuthor;
  create_time?: number | null;
  update_time?: number | null;
  content?: RawChatGptContent;
  status?: string;
  end_turn?: boolean | null;
  weight?: number;
  metadata?: {
    model_slug?: string;
    is_visually_hidden_from_conversation?: boolean;
    citations?: RawChatGptCitation[];
    attachments?: RawChatGptAttachment[];
    content_references?: Array<{
      matched_text?: string;
      alt?: string;
      title?: string;
      url?: string;
      snippet?: string;
      items?: Array<{ title?: string; url?: string; snippet?: string; attribution?: string }>;
    }>;
    [key: string]: unknown;
  };
}

export interface RawChatGptConversation {
  id?: string;
  conversation_id?: string;
  title?: string;
  create_time?: number | null;
  update_time?: number | null;
  mapping?: Record<string, MappingNodeLike & { message?: RawChatGptMessage | null }>;
  current_node?: string | null;
  default_model_slug?: string | null;
  [key: string]: unknown;
}

function unixToIso(ts?: number | null): string | undefined {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return undefined;
  // Support seconds or milliseconds
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function mapRole(rawRole?: string): MessageRole {
  if (rawRole === 'user') return 'user';
  if (rawRole === 'assistant') return 'assistant';
  return 'other';
}

function extractAssetPointerId(pointer: string): string {
  // Formats like "file-service://file-XYZ" or "sediment://file_000..."
  const stripped = pointer.replace(/^[a-zA-Z0-9_-]+:\/\//, '');
  return sanitizeFilename(stripped, makeId('asset'));
}

function cleanChatGptCitationMarkers(
  text: string,
  contentReferences?: NonNullable<RawChatGptMessage['metadata']>['content_references'],
): string {
  let out = text;
  if (Array.isArray(contentReferences)) {
    for (const ref of contentReferences) {
      if (!ref.matched_text) continue;
      let replacement = ref.alt ?? '';
      if (!replacement && Array.isArray(ref.items) && ref.items.length > 0) {
        const first = ref.items[0]!;
        if (first.title && first.url) {
          replacement = `[${first.title}](${first.url})`;
        } else if (first.title || first.url) {
          replacement = first.title || first.url || '';
        }
      } else if (!replacement && ref.title && ref.url) {
        replacement = `[${ref.title}](${ref.url})`;
      }
      out = out.split(ref.matched_text).join(replacement);
    }
  }
  // Strip any leftover ChatGPT Private Use Area token blocks (`\uE200...\uE201`) or lone PUA glyphs
  return out
    .replace(/\uE200[\s\S]*?\uE201/g, '')
    .replace(/[\uE200-\uE2FF]/g, '');
}

function tryParseCanmoreCanvasBlocks(rawText: string): ContentBlock[] | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      name?: unknown;
      type?: unknown;
      content?: unknown;
      updates?: Array<{ replacement?: unknown }>;
    };
    if (typeof parsed.content === 'string' && parsed.content.trim()) {
      const blocks: ContentBlock[] = [];
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        blocks.push({
          type: 'heading',
          level: 2,
          inlines: [{ type: 'text', text: parsed.name.trim() }],
        });
      }
      const docType = typeof parsed.type === 'string' ? parsed.type : '';
      if (docType.startsWith('code/')) {
        blocks.push({
          type: 'code',
          language: docType.slice('code/'.length) || undefined,
          code: parsed.content,
        });
      } else {
        blocks.push(...parseMarkdownToBlocks(parsed.content));
      }
      return blocks.length > 0 ? blocks : null;
    }
  } catch {
    // Not Canvas JSON
  }
  return null;
}

function parsePartToBlocks(
  part: unknown,
  assetsMap: Map<string, Asset>,
  attachmentIds: string[],
  emittedImageAssetIds: Set<string>,
  contentReferences?: NonNullable<RawChatGptMessage['metadata']>['content_references'],
): ContentBlock[] {
  if (typeof part === 'string') {
    const cleaned = cleanChatGptCitationMarkers(part, contentReferences);
    return parseMarkdownToBlocks(cleaned);
  }
  if (typeof part === 'object' && part !== null) {
    const obj = part as Record<string, unknown>;
    const contentType = typeof obj.content_type === 'string' ? obj.content_type : undefined;

    if (contentType === 'image_asset_pointer' || typeof obj.asset_pointer === 'string') {
      const pointer = String(obj.asset_pointer ?? '');
      const assetId = extractAssetPointerId(pointer);
      const width = typeof obj.width === 'number' ? obj.width : undefined;
      const height = typeof obj.height === 'number' ? obj.height : undefined;
      const existing = assetsMap.get(assetId);
      if (!existing) {
        assetsMap.set(assetId, {
          id: assetId,
          filename: `${assetId}.png`,
          mimeType: 'image/png',
          size: typeof obj.size_bytes === 'number' ? obj.size_bytes : 0,
          kind: 'image',
          sourceUrl: pointer,
          status: 'missing',
          errorMessage: 'Asset binary not included in JSON; import export ZIP or attach local image to embed.',
        });
      } else {
        existing.kind = 'image';
        if (!existing.sourceUrl) existing.sourceUrl = pointer;
      }
      attachmentIds.push(assetId);
      emittedImageAssetIds.add(assetId);
      return [
        {
          type: 'image',
          assetId,
          src: pointer,
          alt: 'Conversation image',
          width,
          height,
        },
      ];
    }

    if (typeof obj.text === 'string') {
      return parseMarkdownToBlocks(cleanChatGptCitationMarkers(obj.text, contentReferences));
    }

    const richMarkdown =
      typeof obj.markdown === 'string'
        ? obj.markdown
        : typeof obj.content === 'string'
          ? obj.content
          : typeof obj.body === 'string'
            ? obj.body
            : typeof obj.summary === 'string'
              ? obj.summary
              : undefined;
    if (richMarkdown && richMarkdown.trim()) {
      return parseMarkdownToBlocks(cleanChatGptCitationMarkers(richMarkdown, contentReferences));
    }

    if (typeof obj.title === 'string' && Array.isArray(obj.items)) {
      const listLines = obj.items
        .map((it) => {
          if (typeof it === 'string') return `- ${it}`;
          if (it && typeof it === 'object') {
            const rec = it as Record<string, unknown>;
            const label = String(rec.title ?? rec.label ?? rec.name ?? rec.text ?? '').trim();
            const sub = String(rec.subtitle ?? rec.description ?? rec.value ?? '').trim();
            if (label && sub) return `- **${label}**: ${sub}`;
            if (label || sub) return `- ${label || sub}`;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
      const md = [obj.title.trim() ? `### ${obj.title.trim()}` : '', listLines]
        .filter(Boolean)
        .join('\n\n');
      if (md) {
        return parseMarkdownToBlocks(cleanChatGptCitationMarkers(md, contentReferences));
      }
    }

    return [
      {
        type: 'unsupported',
        rawType: contentType ?? 'object_part',
        textFallback: JSON.stringify(obj),
        rawData: obj,
      },
    ];
  }
  return [];
}

function parseRawMessageContent(
  content: RawChatGptContent | undefined,
  assetsMap: Map<string, Asset>,
  attachmentIds: string[],
  emittedImageAssetIds: Set<string>,
  rawMsg?: RawChatGptMessage,
): ContentBlock[] {
  if (!content) return [];
  const ct = content.content_type ?? 'text';
  const refs = rawMsg?.metadata?.content_references;

  if (ct === 'text' || ct === 'multimodal_text') {
    const blocks: ContentBlock[] = [];
    for (const part of content.parts ?? []) {
      blocks.push(...parsePartToBlocks(part, assetsMap, attachmentIds, emittedImageAssetIds, refs));
    }
    if (blocks.length === 0 && typeof content.text === 'string') {
      blocks.push(...parseMarkdownToBlocks(cleanChatGptCitationMarkers(content.text, refs)));
    }
    return blocks;
  }

  if (ct === 'code') {
    const rawCode = typeof content.text === 'string' ? content.text : '';
    const canvasBlocks = tryParseCanmoreCanvasBlocks(rawCode);
    if (canvasBlocks) {
      return canvasBlocks;
    }
    if (!rawCode.trim()) return [];
    return [
      {
        type: 'code',
        language: typeof content.language === 'string' ? content.language : 'python',
        code: rawCode,
      },
    ];
  }

  if (ct === 'execution_output') {
    const outText = typeof content.text === 'string' ? content.text : String(content.result ?? '');
    if (!outText.trim()) return [];
    return [
      {
        type: 'callout',
        title: 'Execution Output',
        kind: 'execution_output',
        blocks: [
          {
            type: 'code',
            language: 'text',
            code: outText,
          },
        ],
      },
    ];
  }

  if (ct === 'thoughts') {
    const inner: ContentBlock[] = [];
    for (const t of content.thoughts ?? []) {
      const body = [t.summary, t.content, ...(t.chunks ?? [])].filter(Boolean).join('\n\n');
      if (body) inner.push(...parseMarkdownToBlocks(cleanChatGptCitationMarkers(body, refs)));
    }
    if (inner.length === 0 && typeof content.text === 'string') {
      inner.push(...parseMarkdownToBlocks(cleanChatGptCitationMarkers(content.text, refs)));
    }
    if (inner.length === 0) return [];
    return [
      {
        type: 'callout',
        title: 'Reasoning / Thoughts',
        kind: 'thoughts',
        blocks: inner,
      },
    ];
  }

  if (ct === 'tether_browsing_display' || ct === 'tether_quote' || ct === 'system_error') {
    const text = typeof content.result === 'string'
      ? content.result
      : typeof content.text === 'string'
        ? content.text
        : JSON.stringify(content);
    if (!text.trim()) return [];
    return [
      {
        type: 'callout',
        title: ct.replace(/_/g, ' '),
        kind: ct,
        blocks: parseMarkdownToBlocks(cleanChatGptCitationMarkers(text, refs)),
      },
    ];
  }

  if (ct === 'user_editable_context' || ct === 'model_editable_context') {
    return [];
  }

  if (typeof content.text === 'string') {
    return parseMarkdownToBlocks(cleanChatGptCitationMarkers(content.text, refs));
  }
  if (Array.isArray(content.parts) && content.parts.length > 0) {
    return content.parts.flatMap((p) =>
      parsePartToBlocks(p, assetsMap, attachmentIds, emittedImageAssetIds, refs),
    );
  }

  return [
    {
      type: 'unsupported',
      rawType: ct,
      textFallback: JSON.stringify(content),
      rawData: content,
    },
  ];
}

function extractCitations(rawMsg: RawChatGptMessage): Citation[] {
  const citations: Citation[] = [];
  const seenUrl = new Set<string>();

  for (const c of rawMsg.metadata?.citations ?? []) {
    const url = c.metadata?.url;
    const title = c.metadata?.title;
    const snippet = c.metadata?.text;
    const key = url || title || snippet || '';
    if (!key || seenUrl.has(key)) continue;
    seenUrl.add(key);
    citations.push({
      id: `cit_${citations.length + 1}`,
      index: citations.length + 1,
      title,
      url,
      snippet,
    });
  }

  for (const ref of rawMsg.metadata?.content_references ?? []) {
    const items = ref.items && ref.items.length > 0 ? ref.items : [ref];
    for (const item of items) {
      const url = item.url;
      const title = item.title ?? ref.alt;
      const snippet = item.snippet;
      const key = url || title || '';
      if (!key || seenUrl.has(key)) continue;
      seenUrl.add(key);
      citations.push({
        id: `cit_${citations.length + 1}`,
        index: citations.length + 1,
        title,
        url,
        snippet,
        source: 'attribution' in item ? item.attribution : undefined,
      });
    }
  }

  return citations;
}

export function isOfficialChatGptConversation(obj: unknown): obj is RawChatGptConversation {
  if (typeof obj !== 'object' || obj === null) return false;
  const rec = obj as Record<string, unknown>;
  return typeof rec.mapping === 'object' && rec.mapping !== null && !('schemaVersion' in rec);
}

export function parseOfficialChatGptExport(payload: unknown): Conversation[] {
  const items: unknown[] = Array.isArray(payload) ? payload : [payload];
  const conversations: Conversation[] = [];

  for (const item of items) {
    if (!isOfficialChatGptConversation(item)) continue;
    conversations.push(normalizeOfficialChatGptConversation(item));
  }

  if (conversations.length === 0) {
    throw new Error('No valid ChatGPT conversations found in the provided JSON.');
  }
  return conversations;
}

export function normalizeOfficialChatGptConversation(
  raw: RawChatGptConversation,
): Conversation {
  const mapping = raw.mapping ?? {};
  const { branches, activeBranchId, allOrderedNodeIds } = reconstructBranchesFromMapping(
    mapping,
    raw.current_node,
  );

  const assetsMap = new Map<string, Asset>();
  const messages: Message[] = [];
  const warnings: string[] = [];

  // Map branch membership per node
  const nodeBranches = new Map<string, string[]>();
  for (const br of branches) {
    for (const msgId of br.messageIds) {
      const list = nodeBranches.get(msgId) ?? [];
      list.push(br.id);
      nodeBranches.set(msgId, list);
    }
  }

  let totalRawMessages = 0;
  const includedNodeIds = new Set<string>();

  for (const nodeId of allOrderedNodeIds) {
    const node = mapping[nodeId];
    const rawMsg = node?.message;
    if (!node || !rawMsg) continue;
    totalRawMessages++;

    // Preserve system messages only if non-empty and not hidden boilerplate
    const hidden = rawMsg.metadata?.is_visually_hidden_from_conversation === true;
    const attachmentIds: string[] = [];
    const emittedImageAssetIds = new Set<string>();

    for (const att of rawMsg.metadata?.attachments ?? []) {
      const attId = sanitizeFilename(att.id ?? makeId('att'), makeId('att'));
      const filename = sanitizeFilename(att.name ?? `${attId}.bin`, `${attId}.bin`);
      const mime = att.mimeType ?? att.mime_type ?? 'application/octet-stream';
      const isImageAtt = mime.startsWith('image/');
      if (!assetsMap.has(attId)) {
        assetsMap.set(attId, {
          id: attId,
          filename,
          originalFilename: att.name,
          mimeType: mime,
          size: att.size ?? 0,
          kind: isImageAtt ? 'image' : 'attachment',
          status: 'missing',
          errorMessage: 'Attachment binary not included in JSON; import export ZIP if available.',
        });
      }
      attachmentIds.push(attId);
    }

    const blocks = parseRawMessageContent(
      rawMsg.content,
      assetsMap,
      attachmentIds,
      emittedImageAssetIds,
      rawMsg,
    );
    for (const attId of attachmentIds) {
      if (emittedImageAssetIds.has(attId)) continue;
      const asset = assetsMap.get(attId);
      if (asset) {
        if (asset.kind === 'image') {
          blocks.push({
            type: 'image',
            assetId: asset.id,
            src: asset.sourceUrl ?? `file-service://${asset.id}`,
            alt: asset.originalFilename ?? asset.filename,
          });
        } else if (asset.kind === 'attachment') {
          blocks.push({
            type: 'attachment',
            assetId: asset.id,
            filename: asset.filename,
            mimeType: asset.mimeType,
            size: asset.size,
          });
        }
      }
    }

    // Skip internal/system/visually-hidden turns (unless they contain generated images) and completely empty stubs
    const plain = blocksToPlainText(blocks).trim();
    const ct = rawMsg.content?.content_type ?? '';
    if (ct === 'user_editable_context' || ct === 'model_editable_context') {
      continue;
    }
    if (hidden && emittedImageAssetIds.size === 0) {
      continue;
    }
    if (rawMsg.author?.role === 'system' && !plain && attachmentIds.length === 0) {
      continue;
    }
    if (blocks.length === 0 && !plain && attachmentIds.length === 0) {
      continue;
    }

    const msgId = rawMsg.id ?? nodeId;
    includedNodeIds.add(nodeId);

    const {
      citations: _c,
      attachments: _a,
      ...restMetadata
    } = rawMsg.metadata ?? {};

    messages.push({
      id: msgId,
      parentId: node.parent ?? undefined,
      childrenIds: node.children,
      role: mapRole(rawMsg.author?.role),
      authorRole: rawMsg.author?.role,
      authorName: rawMsg.author?.name ?? undefined,
      modelSlug: rawMsg.metadata?.model_slug,
      timestamp: unixToIso(rawMsg.create_time),
      blocks,
      rawText: plain,
      citations: extractCitations(rawMsg),
      attachments: Array.from(new Set(attachmentIds)),
      branchIds: nodeBranches.get(nodeId),
      orderIndex: messages.length,
      metadata: {
        ...restMetadata,
        ...(hidden ? { isVisuallyHidden: true } : {}),
        ...(rawMsg.status ? { status: rawMsg.status } : {}),
      },
    });
  }

  // Filter branch messageIds to actual included message IDs (mapping node IDs -> message IDs)
  const nodeToMsgId = new Map<string, string>();
  for (const nodeId of allOrderedNodeIds) {
    const m = mapping[nodeId]?.message;
    if (includedNodeIds.has(nodeId) && m) {
      nodeToMsgId.set(nodeId, m.id ?? nodeId);
    }
  }
  const cleanBranches = branches.map((b) => ({
    ...b,
    messageIds: b.messageIds.map((nid) => nodeToMsgId.get(nid)).filter((x): x is string => Boolean(x)),
  }));

  const convId = raw.conversation_id ?? raw.id ?? makeId('conv');
  const { mapping: _m, ...restConvMeta } = raw;

  const missingAssetsCount = Array.from(assetsMap.values()).filter((a) => a.status === 'missing').length;
  if (missingAssetsCount > 0) {
    warnings.push(
      `${missingAssetsCount} referenced image/attachment file(s) do not have inline binary data in JSON alone.`,
    );
  }

  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    id: convId,
    platform: 'chatgpt',
    title: (raw.title && raw.title.trim()) || 'Untitled ChatGPT Conversation',
    createdAt: unixToIso(raw.create_time),
    updatedAt: unixToIso(raw.update_time),
    sourceMetadata: {
      ...restConvMeta,
      totalMappingNodes: Object.keys(mapping).length,
      totalRawMessages,
    },
    activeBranchId,
    messages,
    branches: cleanBranches,
    assets: Array.from(assetsMap.values()),
    extraction: {
      route: 'official_json',
      completeness: 'complete',
      sourceMessageCount: messages.length,
      extractedMessageCount: messages.length,
      missingMessageCount: 0,
      warnings,
      adapterVersion: '1.0.0',
    },
  };
}
