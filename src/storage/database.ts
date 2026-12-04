import Dexie, { type Table } from 'dexie';
import type { Conversation } from '../core/models/conversation';
import type { ExportJob, JobChunkRecord } from '../core/models/job';
import type { ExportSettings } from '../core/models/settings';

export interface StoredAssetRecord {
  id: string;
  conversationId: string;
  filename: string;
  mimeType: string;
  size: number;
  checksum: string;
  bytes: Uint8Array;
  createdAt: string;
}

export interface StoredArtifactRecord {
  id: string;
  jobId: string;
  format: string;
  filename: string;
  mimeType: string;
  size: number;
  checksum?: string;
  blob: Blob;
  createdAt: string;
}

export interface SettingsRecord {
  key: string;
  value: ExportSettings;
  updatedAt: string;
}

export class ThreadVaultDB extends Dexie {
  conversations!: Table<Conversation, string>;
  jobs!: Table<ExportJob, string>;
  chunks!: Table<JobChunkRecord, string>;
  assets!: Table<StoredAssetRecord, string>;
  artifacts!: Table<StoredArtifactRecord, string>;
  settings!: Table<SettingsRecord, string>;

  constructor(name = 'threadvault_db') {
    super(name);
    this.version(1).stores({
      conversations: 'id, platform, title, updatedAt',
      jobs: 'id, conversationId, stage, createdAt, updatedAt',
      chunks: 'key, jobId, chunkIndex, status',
      assets: 'id, conversationId, checksum',
      artifacts: 'id, jobId, format, createdAt',
      settings: 'key',
    });
  }
}

export const db = new ThreadVaultDB();
