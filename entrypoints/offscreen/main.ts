import { RecyclableTypstEngine } from '../../src/exporters/pdf/worker-engine';
import { requestJobCancellation, runExportJob } from '../../src/services/export-runner';
import type {
  ExtensionMessage,
  JobControlResponse,
  PrepareDownloadsResponse,
} from '../../src/services/messages';
import { getJobArtifacts } from '../../src/storage/jobs';
import { getExtensionApi } from '../../src/utils/ext-api';
import { log } from '../../src/utils/logger';

const ext = getExtensionApi();
const sharedTypstEngine = new RecyclableTypstEngine(8);
const runningJobs = new Set<string>();
const activeBlobUrls = new Set<string>();

ext?.runtime.onMessage.addListener(
  (
    msg: ExtensionMessage,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (res: JobControlResponse | PrepareDownloadsResponse) => void,
  ) => {
    if (msg?.type === 'OFFSCREEN_RUN_JOB') {
      if (runningJobs.has(msg.jobId)) {
        sendResponse({ ok: true, jobId: msg.jobId });
        return false;
      }

      runningJobs.add(msg.jobId);
      sendResponse({ ok: true, jobId: msg.jobId });

      runExportJob(msg.jobId, { typstEngine: sharedTypstEngine })
        .then(async () => {
          await ext?.runtime
            .sendMessage({
              type: 'BG_DOWNLOAD_JOB',
              jobId: msg.jobId,
            })
            .catch(() => undefined);
        })
        .catch((err) => {
          log('error', 'offscreen', `Export job ${msg.jobId} failed`, err);
        })
        .finally(() => {
          runningJobs.delete(msg.jobId);
        });

      return false;
    }

    if (msg?.type === 'OFFSCREEN_CANCEL_JOB') {
      requestJobCancellation(msg.jobId);
      sendResponse({ ok: true, jobId: msg.jobId });
      return false;
    }

    if (msg?.type === 'OFFSCREEN_PREPARE_DOWNLOADS') {
      getJobArtifacts(msg.jobId)
        .then((artifacts) => {
          const items = artifacts.map((art) => {
            const blobUrl = URL.createObjectURL(art.blob);
            activeBlobUrls.add(blobUrl);
            return {
              artifactId: art.id,
              filename: art.filename,
              blobUrl,
            };
          });
          sendResponse({ ok: true, items });
        })
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return true;
    }

    if (msg?.type === 'OFFSCREEN_REVOKE_BLOB_URL') {
      if (activeBlobUrls.has(msg.url)) {
        URL.revokeObjectURL(msg.url);
        activeBlobUrls.delete(msg.url);
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  },
);
