import type { Conversation } from '../core/models/conversation';
import type { ExportSettings } from '../core/models/settings';

export type ExtensionMessage =
  | {
      type: 'CONTENT_EXTRACT_CONVERSATION';
      autoScrollToLoad: boolean;
    }
  | {
      type: 'BG_EXTRACT_ACTIVE_TAB';
      autoScrollToLoad: boolean;
    }
  | {
      type: 'BG_START_EXPORT';
      conversationId: string;
      settings: ExportSettings;
    }
  | {
      type: 'BG_CANCEL_EXPORT';
      jobId: string;
    }
  | {
      type: 'BG_RESUME_EXPORT';
      jobId: string;
    }
  | {
      type: 'BG_DOWNLOAD_JOB';
      jobId: string;
    }
  | {
      type: 'BG_RECOVER_JOBS';
    }
  | {
      type: 'OFFSCREEN_RUN_JOB';
      jobId: string;
    }
  | {
      type: 'OFFSCREEN_CANCEL_JOB';
      jobId: string;
    }
  | {
      type: 'OFFSCREEN_PREPARE_DOWNLOADS';
      jobId: string;
    }
  | {
      type: 'OFFSCREEN_REVOKE_BLOB_URL';
      url: string;
    };

export interface ExtractResponse {
  ok: boolean;
  conversation?: Conversation;
  error?: string;
}

export interface JobControlResponse {
  ok: boolean;
  jobId?: string;
  error?: string;
}

export interface PreparedDownloadItem {
  artifactId: string;
  filename: string;
  blobUrl: string;
}

export interface PrepareDownloadsResponse {
  ok: boolean;
  items?: PreparedDownloadItem[];
  error?: string;
}
