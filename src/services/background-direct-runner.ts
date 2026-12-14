import { RecyclableTypstEngine } from '../exporters/pdf/worker-engine';
import { getJob, getJobArtifacts, updateJob } from '../storage/jobs';
import { log } from '../utils/logger';
import { requestJobCancellation, runExportJob } from './export-runner';

const sharedTypstEngine = new RecyclableTypstEngine(8);
const runningJobs = new Set<string>();

function scheduleBlobRevokeWhenDownloaded(ext: typeof chrome, downloadId: number | undefined, blobUrl: string): void {
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      // Ignore revoke errors
    }
  };

  if (typeof downloadId === 'number' && ext.downloads?.onChanged) {
    const listener = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== downloadId) return;
      const state = delta.state?.current;
      if (state === 'complete' || state === 'interrupted') {
        ext.downloads.onChanged.removeListener(listener);
        setTimeout(revoke, 1000);
      }
    };
    ext.downloads.onChanged.addListener(listener);
  }

  setTimeout(revoke, 60_000);
}

export async function triggerDirectDownloadsForJob(ext: typeof chrome, jobId: string): Promise<void> {
  const job = await getJob(jobId);
  if (!job) return;
  const artifacts = await getJobArtifacts(jobId);

  await updateJob(jobId, { stage: 'downloading' });

  const updatedFiles = [...job.generatedFiles];
  for (const art of artifacts) {
    const blobUrl = URL.createObjectURL(art.blob);
    let downloadId: number | undefined;
    try {
      downloadId = await ext.downloads.download({
        url: blobUrl,
        filename: `ThreadVault/${art.filename}`,
        saveAs: false,
      });
      const meta = updatedFiles.find((f) => f.id === art.id);
      if (meta && typeof downloadId === 'number') {
        meta.downloadId = downloadId;
      }
    } finally {
      scheduleBlobRevokeWhenDownloaded(ext, downloadId, blobUrl);
    }
  }

  await updateJob(jobId, {
    stage: 'completed',
    generatedFiles: updatedFiles,
    completedAt: new Date().toISOString(),
  });
}

export function dispatchDirectJob(ext: typeof chrome, jobId: string): void {
  if (runningJobs.has(jobId)) return;
  runningJobs.add(jobId);

  runExportJob(jobId, { typstEngine: sharedTypstEngine })
    .then(async () => {
      await triggerDirectDownloadsForJob(ext, jobId);
    })
    .catch((err) => {
      log('error', 'background', `Direct export job ${jobId} failed`, err);
    })
    .finally(() => {
      runningJobs.delete(jobId);
    });
}

export function cancelDirectJob(jobId: string): void {
  requestJobCancellation(jobId);
}
