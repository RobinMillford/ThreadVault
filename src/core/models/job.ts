import type { ExportFormat, ExportSettings } from './settings';

export type JobStage =
  | 'queued'
  | 'collecting'
  | 'normalizing'
  | 'assets'
  | 'rendering_pdf'
  | 'rendering_markdown'
  | 'rendering_html'
  | 'rendering_json'
  | 'packaging_zip'
  | 'verifying'
  | 'ready'
  | 'downloading'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface GeneratedFileMeta {
  id: string;
  format: ExportFormat;
  filename: string;
  mimeType: string;
  size: number;
  checksum?: string;
  downloadId?: number;
  createdAt: string;
}

export interface VerificationReport {
  passed: boolean;
  sourceMessageCount: number;
  normalizedMessageCount: number;
  exportedMessageCounts: Partial<Record<ExportFormat, number>>;
  pdfPageCount?: number;
  pdfOutlineCount?: number;
  pdfVerifiedTextChars?: number;
  pdfExternalLinkCount?: number;
  missingAssets: string[];
  warnings: string[];
  errors: string[];
  checkedAt: string;
}

export interface ExportJob {
  id: string;
  conversationId: string;
  conversationTitle: string;
  requestedFormats: ExportFormat[];
  settings: ExportSettings;
  stage: JobStage;
  messagesDiscovered: number;
  messagesProcessed: number;
  assetsTotal: number;
  assetsProcessed: number;
  totalChunks: number;
  completedChunks: number[];
  failedChunks: number[];
  retryCount: number;
  generatedFiles: GeneratedFileMeta[];
  verification?: VerificationReport;
  warnings: string[];
  errorDetails?: string;
  peakMemoryMb?: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface JobChunkRecord {
  key: string; // `${jobId}:${chunkIndex}`
  jobId: string;
  chunkIndex: number;
  messageStartIndex: number;
  messageEndIndex: number;
  messageCount: number;
  status: 'pending' | 'completed' | 'failed';
  pageCount?: number;
  startPage?: number;
  headings?: Array<{
    messageId: string;
    title: string;
    pageOffset: number;
    yPt?: number;
  }>;
  pdfBytes?: Uint8Array;
  error?: string;
  retries: number;
  updatedAt: string;
}
