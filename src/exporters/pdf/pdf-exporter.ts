import { PDFDocument } from 'pdf-lib';
import type { Conversation, Message } from '../../core/models/conversation';
import type { JobChunkRecord } from '../../core/models/job';
import type { ExportSettings } from '../../core/models/settings';
import { selectMessagesForExport } from '../../core/branches/branch-builder';
import type { StoredAssetRecord } from '../../storage/database';
import { db } from '../../storage/database';
import { getJobChunks, saveChunkCheckpoint } from '../../storage/jobs';
import { buildAdaptiveChunks } from '../../services/chunker';
import { assembleChunkedPdf, extractOutlinesFromPdfDoc, type ChunkPdfInput } from './assembler';
import {
  buildChunkTypst,
  buildCoverAndTocTypst,
  buildSingleDocumentTypst,
  formatMessageHeadingTitle,
} from './typst-builder';
import { LocalTypstEngine } from './typst-compiler';

export interface PdfExportCallbacks {
  onTotalChunksKnown?: (totalChunks: number) => Promise<void> | void;
  onChunkProgress?: (completedCount: number, totalChunks: number, messageCountDone: number) => Promise<void> | void;
  onChunkFailed?: (chunkIndex: number, errorMessage: string) => Promise<void> | void;
  onWarning?: (warning: string) => Promise<void> | void;
  isCancelled?: () => Promise<boolean> | boolean;
}

export interface PdfExportResult {
  pdfBytes: Uint8Array;
  pageCount: number;
  outlineCount: number;
  exportedMessageCount: number;
  mode: 'single' | 'chunked';
  warnings: string[];
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  }
  if (typeof raw === 'object') {
    const vals = Object.values(raw as Record<string, number>);
    if (vals.length > 0 && typeof vals[0] === 'number') {
      return new Uint8Array(vals);
    }
  }
  return null;
}

export async function exportToPdf(options: {
  jobId: string;
  conversation: Conversation;
  settings: ExportSettings;
  assetBinaries?: Map<string, StoredAssetRecord>;
  engine?: LocalTypstEngine;
  callbacks?: PdfExportCallbacks;
  forceChunked?: boolean;
  basePublicDir?: string;
}): Promise<PdfExportResult> {
  const {
    jobId,
    conversation,
    settings,
    assetBinaries,
    callbacks,
    forceChunked,
    basePublicDir,
  } = options;
  const engine = options.engine ?? new LocalTypstEngine();
  const warnings: string[] = [];

  const messages = selectMessagesForExport(conversation, settings.advanced);
  const totalBytesEstimate = messages.reduce(
    (acc, m) => acc + (m.rawText?.length ?? 0) + 200,
    0,
  );

  const shouldUseSingle =
    !forceChunked &&
    messages.length <= settings.advanced.singleCompileThresholdMessages &&
    totalBytesEstimate <= 1.2 * 1024 * 1024;

  if (shouldUseSingle) {
    await callbacks?.onTotalChunksKnown?.(1);
    const { typstSource, shadowFiles, exportedMessageCount } = buildSingleDocumentTypst({
      conversation,
      settings,
      assetBinaries,
    });
    const compiled = await engine.compilePdf({
      typstSource,
      shadowFiles,
      basePublicDir,
    });

    for (const d of compiled.diagnostics) {
      if (d.severity === 'warning') {
        warnings.push(`Typst warning: ${d.message}`);
      }
    }

    const doc = await PDFDocument.load(compiled.pdfBytes);
    const outlines = extractOutlinesFromPdfDoc(doc);
    await callbacks?.onChunkProgress?.(1, 1, exportedMessageCount);

    return {
      pdfBytes: compiled.pdfBytes,
      pageCount: doc.getPageCount(),
      outlineCount: outlines.length,
      exportedMessageCount,
      mode: 'single',
      warnings,
    };
  }

  // Chunked compilation + checkpointed recovery + navigation-preserving assembly
  if (await callbacks?.isCancelled?.()) {
    throw new Error('Export cancelled by user.');
  }
  const chunkPlans = buildAdaptiveChunks(messages, {
    targetMessagesPerChunk: settings.advanced.chunkSizeMessages,
  });
  await callbacks?.onTotalChunksKnown?.(chunkPlans.length);

  // Stage 1: Compute draft TOC page count so body chunks start on exact global page numbers
  let tocPageCount: number;
  if (settings.pdf.generateToc) {
    const draftEntries = messages.map((msg, idx) => ({
      index: idx + 1,
      title: formatMessageHeadingTitle(msg, idx + 1, settings.pdf.includeMessageNumbers),
      page: 99999,
    }));
    const draftTocSource = buildCoverAndTocTypst({
      conversation,
      messageCount: messages.length,
      settings: settings.pdf,
      tocEntries: draftEntries,
      totalPagesOverride: 99999,
    });
    const draftTocRes = await engine.compilePdf({
      typstSource: draftTocSource,
      basePublicDir,
    });
    const draftTocDoc = await PDFDocument.load(draftTocRes.pdfBytes);
    tocPageCount = draftTocDoc.getPageCount();
  } else {
    const coverOnlySource = buildCoverAndTocTypst({
      conversation,
      messageCount: messages.length,
      settings: settings.pdf,
      totalPagesOverride: 99999,
    });
    const coverRes = await engine.compilePdf({
      typstSource: coverOnlySource,
      basePublicDir,
    });
    const coverDoc = await PDFDocument.load(coverRes.pdfBytes);
    tocPageCount = coverDoc.getPageCount();
  }

  // Restore only lightweight checkpoint metadata first so we don't load all chunk PDFs into RAM at once
  const existingCheckpoints = new Map<number, Omit<JobChunkRecord, 'pdfBytes'> & { hasBytes: boolean }>();
  try {
    const saved = await getJobChunks(jobId);
    for (const c of saved) {
      const hasBytes = Boolean(toUint8Array(c.pdfBytes));
      existingCheckpoints.set(c.chunkIndex, {
        key: c.key,
        jobId: c.jobId,
        chunkIndex: c.chunkIndex,
        messageStartIndex: c.messageStartIndex,
        messageEndIndex: c.messageEndIndex,
        messageCount: c.messageCount,
        status: c.status,
        pageCount: c.pageCount,
        startPage: c.startPage,
        headings: c.headings,
        error: c.error,
        retries: c.retries,
        updatedAt: c.updatedAt,
        hasBytes,
      });
    }
  } catch {
    // Proceed cleanly if DB isn't initialized in standalone unit context
  }

  let runningPage = tocPageCount + 1;
  let processedMessages = 0;
  const compiledChunkMeta: Array<{
    chunkIndex: number;
    storedInDb: boolean;
    fallbackPdfBytes?: Uint8Array;
    startMessageDisplayIndex: number;
    pageCount: number;
    headings: Array<{ messageId: string; title: string; pageOffset: number }>;
  }> = [];

  for (const plan of chunkPlans) {
    if (await callbacks?.isCancelled?.()) {
      throw new Error('Export cancelled by user.');
    }

    const existing = existingCheckpoints.get(plan.chunkIndex);
    if (
      existing &&
      existing.status === 'completed' &&
      existing.hasBytes &&
      existing.pageCount &&
      existing.startPage === runningPage
    ) {
      compiledChunkMeta.push({
        chunkIndex: plan.chunkIndex,
        storedInDb: true,
        startMessageDisplayIndex: plan.startIndex + 1,
        pageCount: existing.pageCount,
        headings: (existing.headings ?? []).map((h) => ({
          messageId: h.messageId,
          title: h.title,
          pageOffset: h.pageOffset,
        })),
      });
      runningPage += existing.pageCount;
      processedMessages += plan.messages.length;
      await callbacks?.onChunkProgress?.(
        plan.chunkIndex + 1,
        chunkPlans.length,
        processedMessages,
      );
      continue;
    }

    // Compile chunk with bounded retries
    let attempts = 0;
    let lastError: Error | null = null;
    let chunkSuccess = false;

    while (attempts < 3 && !chunkSuccess) {
      attempts++;
      try {
        const { typstSource, shadowFiles } = buildChunkTypst({
          conversation,
          messagesSlice: plan.messages,
          startMessageIndex: plan.startIndex,
          startPage: runningPage,
          totalMessageCount: messages.length,
          settings: settings.pdf,
          assetBinaries,
        });

        const compiled = await engine.compilePdf({
          typstSource,
          shadowFiles,
          basePublicDir,
        });

        const chunkDoc = await PDFDocument.load(compiled.pdfBytes);
        const chunkPages = chunkDoc.getPageCount();
        const chunkOutlines = extractOutlinesFromPdfDoc(chunkDoc);

        if (chunkOutlines.length !== plan.messages.length) {
          const warnMsg = `Chunk ${plan.chunkIndex + 1} outline count (${chunkOutlines.length}) differs from message count (${plan.messages.length}).`;
          warnings.push(warnMsg);
          await callbacks?.onWarning?.(warnMsg);
        }

        const headingsMeta = plan.messages.map((m: Message, idx: number) => ({
          messageId: m.id,
          title: formatMessageHeadingTitle(
            m,
            plan.startIndex + idx + 1,
            settings.pdf.includeMessageNumbers,
          ),
          pageOffset: chunkOutlines[idx]?.pageIndex ?? 0,
          yPt: chunkOutlines[idx]?.top ?? undefined,
        }));

        const checkpoint: JobChunkRecord = {
          key: `${jobId}:${plan.chunkIndex}`,
          jobId,
          chunkIndex: plan.chunkIndex,
          messageStartIndex: plan.startIndex,
          messageEndIndex: plan.endIndex,
          messageCount: plan.messages.length,
          status: 'completed',
          pageCount: chunkPages,
          startPage: runningPage,
          headings: headingsMeta,
          pdfBytes: compiled.pdfBytes,
          retries: attempts - 1,
          updatedAt: new Date().toISOString(),
        };

        let storedInDb = false;
        try {
          await saveChunkCheckpoint(checkpoint);
          storedInDb = true;
        } catch {
          // Non-fatal in pure unit test mode without DB
        }

        compiledChunkMeta.push({
          chunkIndex: plan.chunkIndex,
          storedInDb,
          fallbackPdfBytes: storedInDb ? undefined : compiled.pdfBytes,
          startMessageDisplayIndex: plan.startIndex + 1,
          pageCount: chunkPages,
          headings: headingsMeta,
        });

        runningPage += chunkPages;
        processedMessages += plan.messages.length;
        chunkSuccess = true;

        await callbacks?.onChunkProgress?.(
          plan.chunkIndex + 1,
          chunkPlans.length,
          processedMessages,
        );
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        await engine.resetForMemoryRelief(basePublicDir);
      }
    }

    if (!chunkSuccess) {
      const errMsg = lastError?.message ?? `Failed compiling PDF chunk ${plan.chunkIndex}`;
      try {
        await saveChunkCheckpoint({
          key: `${jobId}:${plan.chunkIndex}`,
          jobId,
          chunkIndex: plan.chunkIndex,
          messageStartIndex: plan.startIndex,
          messageEndIndex: plan.endIndex,
          messageCount: plan.messages.length,
          status: 'failed',
          error: errMsg,
          retries: attempts,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        // Ignore DB error when recording failure
      }
      await callbacks?.onChunkFailed?.(plan.chunkIndex, errMsg);
      throw lastError ?? new Error(errMsg);
    }
  }

  // Stage 2: Recompile final TOC/Cover with exact global page numbers and totalPages
  const totalPages = runningPage - 1;
  const finalTocEntries: Array<{ index: number; title: string; page: number }> = [];
  let pageCursor = tocPageCount + 1;
  let msgDisplayCursor = 1;

  for (const chunk of compiledChunkMeta) {
    for (const h of chunk.headings) {
      finalTocEntries.push({
        index: msgDisplayCursor++,
        title: h.title,
        page: pageCursor + h.pageOffset,
      });
    }
    pageCursor += chunk.pageCount;
  }

  const finalTocSource = buildCoverAndTocTypst({
    conversation,
    messageCount: messages.length,
    settings: settings.pdf,
    tocEntries: settings.pdf.generateToc ? finalTocEntries : undefined,
    totalPagesOverride: totalPages,
  });
  const finalTocRes = await engine.compilePdf({
    typstSource: finalTocSource,
    basePublicDir,
  });
  const finalTocDoc = await PDFDocument.load(finalTocRes.pdfBytes);
  if (finalTocDoc.getPageCount() !== tocPageCount) {
    const msg = `TOC page count shifted (${tocPageCount} -> ${finalTocDoc.getPageCount()}); page numbers in footer may be offset by ${finalTocDoc.getPageCount() - tocPageCount}.`;
    warnings.push(msg);
    await callbacks?.onWarning?.(msg);
  }

  // Stage 3: Stream chunks one at a time into PDF assembler so peak RAM stays bounded
  async function* streamBodyChunks(): AsyncIterable<ChunkPdfInput> {
    for (const meta of compiledChunkMeta) {
      let bytes = meta.fallbackPdfBytes;
      if (!bytes && meta.storedInDb) {
        const rec = await db.chunks.get(`${jobId}:${meta.chunkIndex}`);
        bytes = toUint8Array(rec?.pdfBytes) ?? undefined;
      }
      if (!bytes) {
        throw new Error(`Missing compiled PDF bytes for chunk ${meta.chunkIndex} during assembly.`);
      }
      yield {
        pdfBytes: bytes,
        startMessageDisplayIndex: meta.startMessageDisplayIndex,
      };
      meta.fallbackPdfBytes = undefined;
    }
  }

  const assembled = await assembleChunkedPdf({
    title: conversation.title,
    tocPdfBytes: finalTocRes.pdfBytes,
    bodyChunks: streamBodyChunks(),
  });

  return {
    pdfBytes: assembled.pdfBytes,
    pageCount: assembled.totalPages,
    outlineCount: assembled.outlineCount,
    exportedMessageCount: messages.length,
    mode: 'chunked',
    warnings,
  };
}
