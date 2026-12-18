import { z } from 'zod';
import { CONVERSATION_SCHEMA_VERSION, type ContentBlock, type Conversation } from './conversation';

export const InlineNodeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    strikethrough: z.boolean().optional(),
    code: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('link'),
    href: z.string(),
    text: z.string(),
    title: z.string().optional(),
  }),
  z.object({
    type: z.literal('math'),
    latex: z.string(),
  }),
  z.object({
    type: z.literal('image'),
    assetId: z.string().optional(),
    src: z.string().optional(),
    alt: z.string().optional(),
  }),
  z.object({
    type: z.literal('citation'),
    citationId: z.string(),
    label: z.string(),
  }),
  z.object({
    type: z.literal('break'),
  }),
]);

export const ContentBlockSchema: z.ZodType<ContentBlock> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('paragraph'),
      inlines: z.array(InlineNodeSchema),
    }),
    z.object({
      type: z.literal('heading'),
      level: z.union([
        z.literal(1),
        z.literal(2),
        z.literal(3),
        z.literal(4),
        z.literal(5),
        z.literal(6),
      ]),
      inlines: z.array(InlineNodeSchema),
    }),
    z.object({
      type: z.literal('code'),
      language: z.string().optional(),
      code: z.string(),
      filename: z.string().optional(),
    }),
    z.object({
      type: z.literal('math'),
      latex: z.string(),
      display: z.boolean(),
    }),
    z.object({
      type: z.literal('list'),
      ordered: z.boolean(),
      start: z.number().int().optional(),
      items: z.array(
        z.object({
          checked: z.boolean().optional(),
          blocks: z.array(ContentBlockSchema),
        }),
      ),
    }),
    z.object({
      type: z.literal('blockquote'),
      blocks: z.array(ContentBlockSchema),
    }),
    z.object({
      type: z.literal('table'),
      headers: z.array(z.array(InlineNodeSchema)),
      rows: z.array(z.array(z.array(InlineNodeSchema))),
      alignments: z.array(z.enum(['left', 'center', 'right', 'none'])).optional(),
    }),
    z.object({
      type: z.literal('image'),
      assetId: z.string().optional(),
      src: z.string().optional(),
      alt: z.string().optional(),
      title: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    }),
    z.object({
      type: z.literal('attachment'),
      assetId: z.string().optional(),
      filename: z.string(),
      mimeType: z.string().optional(),
      size: z.number().optional(),
      url: z.string().optional(),
    }),
    z.object({
      type: z.literal('callout'),
      title: z.string().optional(),
      kind: z.string().optional(),
      blocks: z.array(ContentBlockSchema),
    }),
    z.object({
      type: z.literal('thematic_break'),
    }),
    z.object({
      type: z.literal('unsupported'),
      rawType: z.string(),
      textFallback: z.string(),
      rawData: z.unknown().optional(),
    }),
  ]),
);

export const CitationSchema = z.object({
  id: z.string(),
  index: z.number().int().optional(),
  title: z.string().optional(),
  url: z.string().optional(),
  snippet: z.string().optional(),
  source: z.string().optional(),
});

export const BranchSchema = z.object({
  id: z.string(),
  name: z.string(),
  rootMessageId: z.string().optional(),
  leafMessageId: z.string(),
  messageIds: z.array(z.string()),
  isDefault: z.boolean().optional(),
});

export const MessageSchema = z.object({
  id: z.string(),
  parentId: z.string().optional(),
  childrenIds: z.array(z.string()).optional(),
  role: z.enum(['user', 'assistant', 'other']),
  authorRole: z.string().optional(),
  authorName: z.string().optional(),
  modelSlug: z.string().optional(),
  timestamp: z.string().optional(),
  blocks: z.array(ContentBlockSchema),
  rawText: z.string().optional(),
  citations: z.array(CitationSchema),
  attachments: z.array(z.string()),
  branchIds: z.array(z.string()).optional(),
  orderIndex: z.number().int(),
  metadata: z.record(z.string(), z.unknown()),
});

export const AssetSchema = z.object({
  id: z.string(),
  filename: z.string(),
  originalFilename: z.string().optional(),
  mimeType: z.string(),
  size: z.number().nonnegative(),
  kind: z.enum(['image', 'attachment', 'other']),
  checksum: z.string().optional(),
  sourceUrl: z.string().optional(),
  localReference: z.string().optional(),
  status: z.enum(['available', 'missing', 'external_only', 'error']),
  errorMessage: z.string().optional(),
});

export const ExtractionReportSchema = z.object({
  route: z.enum([
    'official_json',
    'threadvault_json',
    'html_import',
    'markdown_import',
    'chatgpt_api',
    'chatgpt_dom',
  ]),
  completeness: z.enum(['complete', 'partial', 'unverified']),
  sourceMessageCount: z.number().int().optional(),
  extractedMessageCount: z.number().int(),
  missingMessageCount: z.number().int().optional(),
  warnings: z.array(z.string()),
  adapterVersion: z.string(),
});

export const ConversationSchema = z.object({
  schemaVersion: z.string(),
  id: z.string(),
  platform: z.string(),
  title: z.string(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  sourceMetadata: z.record(z.string(), z.unknown()),
  activeBranchId: z.string().optional(),
  messages: z.array(MessageSchema),
  branches: z.array(BranchSchema),
  assets: z.array(AssetSchema),
  extraction: ExtractionReportSchema.optional(),
});

export function validateConversation(input: unknown): Conversation {
  return ConversationSchema.parse(input);
}

export function migrateConversation(input: unknown): Conversation {
  if (typeof input !== 'object' || input === null) {
    throw new Error('Invalid conversation payload: expected JSON object');
  }
  const raw = { ...(input as Record<string, unknown>) };
  if (!raw.schemaVersion) {
    raw.schemaVersion = CONVERSATION_SCHEMA_VERSION;
  }
  if (!raw.sourceMetadata || typeof raw.sourceMetadata !== 'object') {
    raw.sourceMetadata = {};
  }
  if (!Array.isArray(raw.branches)) {
    raw.branches = [];
  }
  if (!Array.isArray(raw.assets)) {
    raw.assets = [];
  }
  return validateConversation(raw);
}
