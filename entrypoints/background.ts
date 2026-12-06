import { selectMessagesForExport } from '../src/core/branches/branch-builder';
import type { ExportJob } from '../src/core/models/job';
import type {
  ExtensionMessage,
  ExtractResponse,
  JobControlResponse,
  PrepareDownloadsResponse,
} from '../src/services/messages';
import { getConversation, saveConversation } from '../src/storage/conversations';
import { createJob, getJob, getRecoverableJobs, updateJob } from '../src/storage/jobs';
import { makeId } from '../src/utils/hash';
import { log } from '../src/utils/logger';

let creatingOffscreen: Promise<void> | null = null;

async function ensureOffscreenDocument(): Promise<void> {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');

  // Check if already open via chrome.runtime.getContexts when available
  if (typeof chrome.runtime.getContexts === 'function') {
    const existing = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl],
    });
    if (existing.length > 0) return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
      justification:
        'Compile Typst WebAssembly PDFs, process large conversations, and create download Blobs locally.',
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('Only a single offscreen document')) {
        throw err;
      }
    })
    .finally(() => {
      creatingOffscreen = null;
    });

  await creatingOffscreen;
}

async function triggerDownloadsForJob(jobId: string): Promise<void> {
  await ensureOffscreenDocument();
  const prep = (await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_PREPARE_DOWNLOADS',
    jobId,
  } satisfies ExtensionMessage)) as PrepareDownloadsResponse;

  if (!prep?.ok || !prep.items) {
    throw new Error(prep?.error ?? 'Failed preparing downloads.');
  }

  const job = await getJob(jobId);
  if (!job) return;

  await updateJob(jobId, { stage: 'downloading' });

  const updatedFiles = [...job.generatedFiles];
  for (const item of prep.items) {
    try {
      const downloadId = await chrome.downloads.download({
        url: item.blobUrl,
        filename: `ThreadVault/${item.filename}`,
        saveAs: false,
      });
      const meta = updatedFiles.find((f) => f.id === item.artifactId);
      if (meta) meta.downloadId = downloadId;
    } finally {
      // Allow Chrome Downloads manager a moment to read the Blob URL before revoking
      setTimeout(() => {
        chrome.runtime
          .sendMessage({
            type: 'OFFSCREEN_REVOKE_BLOB_URL',
            url: item.blobUrl,
          } satisfies ExtensionMessage)
          .catch(() => undefined);
      }, 15000);
    }
  }

  await updateJob(jobId, {
    stage: 'completed',
    generatedFiles: updatedFiles,
    completedAt: new Date().toISOString(),
  });
}

async function dispatchJobToOffscreen(jobId: string): Promise<void> {
  await ensureOffscreenDocument();
  await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_RUN_JOB',
    jobId,
  } satisfies ExtensionMessage);
}

async function recoverInterruptedJobs(): Promise<void> {
  try {
    const recoverable = await getRecoverableJobs();
    for (const job of recoverable) {
      log('info', 'background', `Recovering interrupted export job ${job.id} from stage ${job.stage}`);
      await dispatchJobToOffscreen(job.id);
    }
  } catch (err) {
    log('error', 'background', 'Failed recovering interrupted jobs', err);
  }
}

export default defineBackground(() => {
  chrome.runtime.onStartup.addListener(() => {
    void recoverInterruptedJobs();
  });

  chrome.runtime.onInstalled.addListener(() => {
    void recoverInterruptedJobs();
  });

  chrome.runtime.onMessage.addListener(
    (
      msg: ExtensionMessage,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (res: ExtractResponse | JobControlResponse) => void,
    ) => {
      if (msg?.type === 'BG_EXTRACT_ACTIVE_TAB') {
        chrome.tabs
          .query({ active: true, currentWindow: true })
          .then(async (tabs) => {
            const tab = tabs[0];
            if (!tab?.id || !tab.url) {
              throw new Error('No active browser tab found.');
            }
            if (!tab.url.startsWith('https://chatgpt.com') && !tab.url.startsWith('https://chat.openai.com')) {
              throw new Error(
                'Active tab is not a ChatGPT conversation page. Open a ChatGPT tab or import an archive file below.',
              );
            }
            const res = (await chrome.tabs.sendMessage(tab.id, {
              type: 'CONTENT_EXTRACT_CONVERSATION',
              autoScrollToLoad: msg.autoScrollToLoad,
            } satisfies ExtensionMessage)) as ExtractResponse;

            if (!res?.ok || !res.conversation) {
              throw new Error(res?.error ?? 'Failed extracting conversation from active tab.');
            }
            await saveConversation(res.conversation);
            sendResponse({ ok: true, conversation: res.conversation });
          })
          .catch((err) => {
            const rawMsg = err instanceof Error ? err.message : String(err);
            const friendly = rawMsg.includes('Receiving end does not exist')
              ? 'ThreadVault content script is not active on this tab yet. Refresh the ChatGPT tab and click Capture again.'
              : rawMsg;
            sendResponse({
              ok: false,
              error: friendly,
            });
          });
        return true;
      }

      if (msg?.type === 'BG_START_EXPORT') {
        (async () => {
          const conv = await getConversation(msg.conversationId);
          if (!conv) {
            throw new Error('Conversation not found in storage.');
          }
          const selectedCount = selectMessagesForExport(conv, msg.settings.advanced).length;
          if (selectedCount === 0 && !msg.settings.advanced.allowEmptyExport) {
            throw new Error(
              conv.messages.length === 0
                ? 'Cannot export an empty conversation (0 messages). Capture a loaded ChatGPT thread or import an official archive first.'
                : 'Cannot export: 0 messages are selected. Select at least one message in Message Selection.',
            );
          }
          const jobId = makeId('job');
          const now = new Date().toISOString();
          const job: ExportJob = {
            id: jobId,
            conversationId: conv.id,
            conversationTitle: conv.title,
            requestedFormats: msg.settings.formats,
            settings: msg.settings,
            stage: 'queued',
            messagesDiscovered: conv.messages.length,
            messagesProcessed: 0,
            assetsTotal: conv.assets.length,
            assetsProcessed: 0,
            totalChunks: 0,
            completedChunks: [],
            failedChunks: [],
            retryCount: 0,
            generatedFiles: [],
            warnings: [],
            createdAt: now,
            updatedAt: now,
          };
          await createJob(job);
          await dispatchJobToOffscreen(jobId);
          sendResponse({ ok: true, jobId });
        })().catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return true;
      }

      if (msg?.type === 'BG_CANCEL_EXPORT') {
        updateJob(msg.jobId, { stage: 'cancelled' })
          .then(async () => {
            await ensureOffscreenDocument().catch(() => undefined);
            await chrome.runtime
              .sendMessage({
                type: 'OFFSCREEN_CANCEL_JOB',
                jobId: msg.jobId,
              } satisfies ExtensionMessage)
              .catch(() => undefined);
            sendResponse({ ok: true, jobId: msg.jobId });
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return true;
      }

      if (msg?.type === 'BG_RESUME_EXPORT') {
        getJob(msg.jobId)
          .then(async (job) => {
            if (!job) throw new Error('Job not found.');
            await updateJob(msg.jobId, {
              stage: 'queued',
              retryCount: job.retryCount + 1,
              errorDetails: undefined,
            });
            await dispatchJobToOffscreen(msg.jobId);
            sendResponse({ ok: true, jobId: msg.jobId });
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return true;
      }

      if (msg?.type === 'BG_DOWNLOAD_JOB') {
        triggerDownloadsForJob(msg.jobId)
          .then(() => sendResponse({ ok: true, jobId: msg.jobId }))
          .catch((err) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return true;
      }

      if (msg?.type === 'BG_RECOVER_JOBS') {
        recoverInterruptedJobs()
          .then(() => sendResponse({ ok: true }))
          .catch((err) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return true;
      }

      return false;
    },
  );
});
