export const CONVERSATION_SCHEMA_VERSION = '1.0.0';

export type InlineNode =
  | {
      type: 'text';
      text: string;
      bold?: boolean;
      italic?: boolean;
      strikethrough?: boolean;
      code?: boolean;
    }
  | {
      type: 'link';
      href: string;
      text: string;
      title?: string;
    }
  | {
      type: 'math';
      latex: string;
    }
  | {
      type: 'image';
      assetId?: string;
      src?: string;
      alt?: string;
    }
  | {
      type: 'citation';
      citationId: string;
      label: string;
    }
  | {
      type: 'break';
    };

export interface ListItem {
  checked?: boolean;
  blocks: ContentBlock[];
}

export type ContentBlock =
  | {
      type: 'paragraph';
      inlines: InlineNode[];
    }
  | {
      type: 'heading';
      level: 1 | 2 | 3 | 4 | 5 | 6;
      inlines: InlineNode[];
    }
  | {
      type: 'code';
      language?: string;
      code: string;
      filename?: string;
    }
  | {
      type: 'math';
      latex: string;
      display: boolean;
    }
  | {
      type: 'list';
      ordered: boolean;
      start?: number;
      items: ListItem[];
    }
  | {
      type: 'blockquote';
      blocks: ContentBlock[];
    }
  | {
      type: 'table';
      headers: InlineNode[][];
      rows: InlineNode[][][];
      alignments?: ('left' | 'center' | 'right' | 'none')[];
    }
  | {
      type: 'image';
      assetId?: string;
      src?: string;
      alt?: string;
      title?: string;
      width?: number;
      height?: number;
    }
  | {
      type: 'attachment';
      assetId?: string;
      filename: string;
      mimeType?: string;
      size?: number;
      url?: string;
    }
  | {
      type: 'callout';
      title?: string;
      kind?: string;
      blocks: ContentBlock[];
    }
  | {
      type: 'thematic_break';
    }
  | {
      type: 'unsupported';
      rawType: string;
      textFallback: string;
      rawData?: unknown;
    };

export interface Citation {
  id: string;
  index?: number;
  title?: string;
  url?: string;
  snippet?: string;
  source?: string;
}

export interface Branch {
  id: string;
  name: string;
  rootMessageId?: string;
  leafMessageId: string;
  messageIds: string[];
  isDefault?: boolean;
}

export type MessageRole = 'user' | 'assistant' | 'other';

export interface Message {
  id: string;
  parentId?: string;
  childrenIds?: string[];
  role: MessageRole;
  authorRole?: string;
  authorName?: string;
  modelSlug?: string;
  timestamp?: string;
  blocks: ContentBlock[];
  rawText?: string;
  citations: Citation[];
  attachments: string[];
  branchIds?: string[];
  orderIndex: number;
  metadata: Record<string, unknown>;
}

export interface Asset {
  id: string;
  filename: string;
  originalFilename?: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'attachment' | 'other';
  checksum?: string;
  sourceUrl?: string;
  prefetchedDataUrl?: string;
  localReference?: string;
  status: 'available' | 'missing' | 'external_only' | 'error';
  errorMessage?: string;
}

export type ExtractionRoute =
  | 'official_json'
  | 'threadvault_json'
  | 'html_import'
  | 'markdown_import'
  | 'chatgpt_api'
  | 'chatgpt_dom';

export type ExtractionCompleteness = 'complete' | 'partial' | 'unverified';

export interface ExtractionReport {
  route: ExtractionRoute;
  completeness: ExtractionCompleteness;
  sourceMessageCount?: number;
  extractedMessageCount: number;
  missingMessageCount?: number;
  warnings: string[];
  adapterVersion: string;
}

export interface Conversation {
  schemaVersion: string;
  id: string;
  platform: string;
  title: string;
  createdAt?: string;
  updatedAt?: string;
  sourceMetadata: Record<string, unknown>;
  activeBranchId?: string;
  messages: Message[];
  branches: Branch[];
  assets: Asset[];
  extraction?: ExtractionReport;
}
