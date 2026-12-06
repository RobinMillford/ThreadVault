import { filterConversationForSelection } from '../core/branches/branch-builder';
import type { GeneratedFileMeta } from '../core/models/job';
import type { ExportFormat } from '../core/models/settings';
import { acquireConversationAssets } from '../acquisition/asset-fetcher';
import { exportToHtml } from '../exporters/html/html-exporter';
import { exportToJsonString } from '../exporters/json/json-exporter';
import { exportToMarkdown } from '../exporters/markdown/markdown-exporter';
import { exportToPdf } from '../exporters/pdf/pdf-exporter';
import type { LocalTypstEngine } from '../exporters/pdf/typst-compiler';
import { packageZipArchive } from '../exporters/zip/zip-exporter';
import { getConversation } from '../storage/conversations';
import { getJob, saveArtifact, updateJob } from '../storage/jobs';
import { sha256Hex } from '../utils/hash';
import { log } from '../utils/logger';
import { slugifyTitle } from '../utils/path';
import { verifyExportOutputs } from './verification';

const activeCancellations = new Set<string>();

export function requestJobCancellation(jobId: string): void {
  activeCancellations.add(jobId);
}

export interface RunExportOptions {
  typstEngine?: LocalTypstEngine;
  basePublicDir?: string;
}

export async function runExportJob(
  jobId: string,
  options: RunExportOptions = {},
): Promise<GeneratedFileMeta[]> {
  const job = await getJob(jobId);
  if (!job) {
    throw new Error(`Export job not found: ${jobId}`);
  }
  if (job.stage === 'cancelled' || activeCancellations.has(jobId)) {
    activeCancellations.delete(jobId);
    await updateJob(jobId, { stage: 'cancelled' });
    throw new Error('Export cancelled by user.');
  }

  const conversation = await getConversation(job.conversationId);
  if (!conversation) {
    await updateJob(jobId, {
      stage: 'failed',
      errorDetails: `Conversation ${job.conversationId} not found in local IndexedDB.`,
    });
    throw new Error(`Conversation ${job.conversationId} not found`);
  }

  const scopedConversation = filterConversationForSelection(conversation, job.settings.advanced);
  const selectedMessages = scopedConversation.messages;
  if (selectedMessages.length === 0 && !job.settings.advanced.allowEmptyExport) {
    const emptyMsg =
      conversation.messages.length === 0
        ? 'Cannot export: conversation contains 0 messages. Capture a loaded ChatGPT conversation or import an official archive (.json / .zip).'
        : 'Cannot export: 0 messages match the current message selection. Select at least one message before exporting.';
    await updateJob(jobId, {
      stage: 'failed',
      errorDetails: emptyMsg,
    });
    throw new Error(emptyMsg);
  }

  const checkCancelled = async (): Promise<boolean> => {
    if (activeCancellations.has(jobId)) return true;
    const latest = await getJob(jobId);
    return latest?.stage === 'cancelled';
  };

  const warnings: string[] = [...job.warnings];
  const imageAssetsCount = scopedConversation.assets.filter((a) => a.kind === 'image').length;
  const requested = new Set<ExportFormat>(job.requestedFormats);
  const needsZip = requested.has('zip');
  // When ZIP is requested alongside specific formats (or alone), build selected formats (defaulting to all 4 if only 'zip' was checked)
  const formatsInsideZip: ExportFormat[] =
    requested.size === 1 && needsZip
      ? ['pdf', 'markdown', 'html', 'json']
      : Array.from(requested).filter((f) => f !== 'zip');

  const needPdf = requested.has('pdf') || formatsInsideZip.includes('pdf');
  const needMarkdown = requested.has('markdown') || formatsInsideZip.includes('markdown');
  const needHtml = requested.has('html') || formatsInsideZip.includes('html');
  const needJson = requested.has('json') || formatsInsideZip.includes('json');

  if (selectedMessages.length >= 100 || imageAssetsCount >= 25) {
    if (conversation.extraction?.route === 'chatgpt_dom') {
      warnings.push(
        `Large live-DOM capture (${selectedMessages.length} messages, ${imageAssetsCount} images): for guaranteed completeness on long threads, prefer Official ChatGPT Archive Import (.zip / conversations.json).`,
      );
    }
    if (needPdf) {
      warnings.push(
        `Large PDF export (${selectedMessages.length} messages, ${imageAssetsCount} images): if browser memory limits occur, disable Include Images, lower Image Quality, or export Markdown/HTML/JSON.`,
      );
    }
  }

  const baseName = slugifyTitle(conversation.title);
  const generatedEntries: Array<{
    format: ExportFormat;
    filename: string;
    mimeType: string;
    blob: Blob;
    bytesForHash: Uint8Array;
  }> = [];

  const exportedCounts: Partial<Record<ExportFormat, number>> = {};
  let pdfBytes: Uint8Array | undefined;
  let markdownText: string | undefined;
  let htmlText: string | undefined;
  let htmlZipBlob: Blob | undefined;
  let jsonText: string | undefined;

  const failedChunksSet = new Set<number>(job.failedChunks);

  try {
    await updateJob(jobId, {
      stage: 'assets',
      messagesDiscovered: selectedMessages.length,
      assetsTotal: scopedConversation.assets.length,
      failedChunks: [],
    });

    const { assetBinaries, warnings: assetWarnings } = await acquireConversationAssets(
      scopedConversation,
      {
        includeImages: job.settings.pdf.includeImages,
        onProgress: async (processed) => {
          await updateJob(jobId, { assetsProcessed: processed });
        },
      },
    );
    warnings.push(...assetWarnings);

    if (await checkCancelled()) {
      await updateJob(jobId, { stage: 'cancelled' });
      return [];
    }

    if (needPdf) {
      await updateJob(jobId, { stage: 'rendering_pdf', messagesProcessed: 0 });
      const pdfResult = await exportToPdf({
        jobId,
        conversation,
        settings: job.settings,
        assetBinaries,
        engine: options.typstEngine,
        basePublicDir: options.basePublicDir,
        callbacks: {
          onTotalChunksKnown: async (totalChunks) => {
            await updateJob(jobId, { totalChunks });
          },
          onChunkProgress: async (completedCount, _totalChunks, msgDone) => {
            const completedArr = Array.from({ length: completedCount }, (_, i) => i);
            await updateJob(jobId, {
              completedChunks: completedArr,
              messagesProcessed: msgDone,
            });
          },
          onChunkFailed: async (chunkIndex, errorMessage) => {
            failedChunksSet.add(chunkIndex);
            warnings.push(`Chunk ${chunkIndex + 1} failed: ${errorMessage}`);
            await updateJob(jobId, {
              failedChunks: Array.from(failedChunksSet).sort((a, b) => a - b),
            });
          },
          onWarning: async (w) => {
            warnings.push(w);
          },
          isCancelled: checkCancelled,
        },
      });
      pdfBytes = pdfResult.pdfBytes;
      exportedCounts.pdf = pdfResult.exportedMessageCount;
      warnings.push(...pdfResult.warnings);

      const copy = new Uint8Array(pdfBytes.byteLength);
      copy.set(pdfBytes);
      generatedEntries.push({
        format: 'pdf',
        filename: `${baseName}.pdf`,
        mimeType: 'application/pdf',
        blob: new Blob([copy.buffer], { type: 'application/pdf' }),
        bytesForHash: copy,
      });
    }

    if (await checkCancelled()) {
      await updateJob(jobId, { stage: 'cancelled' });
      return [];
    }

    if (needMarkdown) {
      await updateJob(jobId, { stage: 'rendering_markdown' });
      const mdRes = exportToMarkdown(conversation, job.settings, assetBinaries);
      markdownText = mdRes.markdown;
      exportedCounts.markdown = mdRes.exportedMessageCount;
      const bytes = new TextEncoder().encode(markdownText);
      generatedEntries.push({
        format: 'markdown',
        filename: `${baseName}.md`,
        mimeType: 'text/markdown;charset=utf-8',
        blob: new Blob([bytes], { type: 'text/markdown;charset=utf-8' }),
        bytesForHash: bytes,
      });
    }

    if (needHtml) {
      await updateJob(jobId, { stage: 'rendering_html' });
      const htmlSettings =
        needsZip && !requested.has('html')
          ? { ...job.settings, html: { ...job.settings.html, standalone: false } }
          : job.settings;
      const htmlRes = exportToHtml(conversation, htmlSettings, assetBinaries);
      htmlText = htmlRes.html;
      exportedCounts.html = htmlRes.exportedMessageCount;
      const bytes = new TextEncoder().encode(htmlText);
      generatedEntries.push({
        format: 'html',
        filename: `${baseName}.html`,
        mimeType: 'text/html;charset=utf-8',
        blob: new Blob([bytes], { type: 'text/html;charset=utf-8' }),
        bytesForHash: bytes,
      });

      if (needsZip && requested.has('html') && job.settings.html.standalone) {
        const relHtml = exportToHtml(
          conversation,
          { ...job.settings, html: { ...job.settings.html, standalone: false } },
          assetBinaries,
        );
        htmlZipBlob = new Blob([new TextEncoder().encode(relHtml.html)], {
          type: 'text/html;charset=utf-8',
        });
      }
    }

    if (needJson) {
      await updateJob(jobId, { stage: 'rendering_json' });
      const jsonRes = exportToJsonString(conversation, job.settings);
      jsonText = jsonRes.json;
      exportedCounts.json = jsonRes.exportedMessageCount;
      const bytes = new TextEncoder().encode(jsonText);
      generatedEntries.push({
        format: 'json',
        filename: `${baseName}.json`,
        mimeType: 'application/json;charset=utf-8',
        blob: new Blob([bytes], { type: 'application/json;charset=utf-8' }),
        bytesForHash: bytes,
      });
    }

    // Verification gate before packaging / completing
    await updateJob(jobId, { stage: 'verifying' });
    const verification = await verifyExportOutputs({
      conversation,
      settings: job.settings,
      exportedCounts,
      pdfBytes,
      markdownText,
      htmlText,
      jsonText,
    });

    if (!verification.passed) {
      throw new Error(`Export verification failed: ${verification.errors.join('; ')}`);
    }
    warnings.push(...verification.warnings);

    // Package ZIP if requested
    const filesToPersist: typeof generatedEntries = [];
    for (const entry of generatedEntries) {
      if (requested.has(entry.format)) {
        filesToPersist.push(entry);
      }
    }

    // Release large verification buffers early before ZIP packaging
    pdfBytes = undefined;
    markdownText = undefined;
    htmlText = undefined;
    jsonText = undefined;

    if (needsZip) {
      await updateJob(jobId, { stage: 'packaging_zip' });
      const zipBlob = await packageZipArchive({
        conversation: scopedConversation,
        files: generatedEntries.map((e) => ({
          format: e.format,
          filename: e.format === 'pdf'
            ? 'conversation.pdf'
            : e.format === 'markdown'
              ? 'conversation.md'
              : e.format === 'html'
                ? 'conversation.html'
                : 'conversation.json',
          blob: e.format === 'html' && htmlZipBlob ? htmlZipBlob : e.blob,
        })),
        assets: assetBinaries,
        verification,
        includeAttachments: job.settings.advanced.includeAttachments,
        includeImages: job.settings.pdf.includeImages,
        warnings,
      });
      htmlZipBlob = undefined;
      const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
      filesToPersist.push({
        format: 'zip',
        filename: `${baseName}_Archive.zip`,
        mimeType: 'application/zip',
        blob: zipBlob,
        bytesForHash: zipBytes,
      });
    }

    const generatedFiles: GeneratedFileMeta[] = [];
    for (const file of filesToPersist) {
      const artifactId = `${jobId}_${file.format}`;
      const checksum = await sha256Hex(file.bytesForHash);
      const createdAt = new Date().toISOString();
      await saveArtifact({
        id: artifactId,
        jobId,
        format: file.format,
        filename: file.filename,
        mimeType: file.mimeType,
        size: file.blob.size,
        checksum,
        blob: file.blob,
        createdAt,
      });
      generatedFiles.push({
        id: artifactId,
        format: file.format,
        filename: file.filename,
        mimeType: file.mimeType,
        size: file.blob.size,
        checksum,
        createdAt,
      });
    }

    const uniqueWarnings = Array.from(new Set(warnings));
    await updateJob(jobId, {
      stage: 'ready',
      messagesProcessed: conversation.messages.length,
      generatedFiles,
      verification,
      warnings: uniqueWarnings,
      completedAt: new Date().toISOString(),
    });

    log('info', 'export-runner', `Completed export job ${jobId}`, {
      formats: filesToPersist.map((f) => f.format),
      pages: verification.pdfPageCount,
    });
    return generatedFiles;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isCancel = message.toLowerCase().includes('cancelled');
    await updateJob(jobId, {
      stage: isCancel ? 'cancelled' : 'failed',
      errorDetails: isCancel ? undefined : message,
      warnings: Array.from(new Set(warnings)),
    });
    log(isCancel ? 'info' : 'error', 'export-runner', `Job ${jobId} ${isCancel ? 'cancelled' : 'failed'}: ${message}`);
    throw err;
  } finally {
    activeCancellations.delete(jobId);
  }
}
