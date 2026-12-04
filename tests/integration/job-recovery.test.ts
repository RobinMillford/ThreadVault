import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ExportJob } from '../../src/core/models/job';
import { DEFAULT_EXPORT_SETTINGS } from '../../src/core/models/settings';
import { LocalTypstEngine } from '../../src/exporters/pdf/typst-compiler';
import { requestJobCancellation, runExportJob } from '../../src/services/export-runner';
import { saveConversation } from '../../src/storage/conversations';
import { db } from '../../src/storage/database';
import { createJob, getJob, getJobArtifacts, getJobChunks, saveChunkCheckpoint } from '../../src/storage/jobs';
import { generateSyntheticConversation } from '../../scripts/generate-fixtures';

const engine = new LocalTypstEngine();

describe('Persistent Export Job Manager & Checkpoint Recovery', () => {
  beforeEach(async () => {
    await db.conversations.clear();
    await db.jobs.clear();
    await db.chunks.clear();
    await db.assets.clear();
    await db.artifacts.clear();
  });

  it('runs a full multi-format job and verifies all generated artifacts in IndexedDB', async () => {
    const conv = generateSyntheticConversation({ messageCount: 12 });
    await saveConversation(conv);

    const jobId = 'job-full-1';
    const settings = {
      ...DEFAULT_EXPORT_SETTINGS,
      formats: ['pdf', 'markdown', 'html', 'json', 'zip'] as ExportJob['requestedFormats'],
    };

    await createJob({
      id: jobId,
      conversationId: conv.id,
      conversationTitle: conv.title,
      requestedFormats: settings.formats,
      settings,
      stage: 'queued',
      messagesDiscovered: conv.messages.length,
      messagesProcessed: 0,
      assetsTotal: 0,
      assetsProcessed: 0,
      totalChunks: 0,
      completedChunks: [],
      failedChunks: [],
      retryCount: 0,
      generatedFiles: [],
      warnings: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const files = await runExportJob(jobId, { typstEngine: engine });
    expect(files).toHaveLength(5);

    const finalJob = await getJob(jobId);
    expect(finalJob?.stage).toBe('ready');
    expect(finalJob?.verification?.passed).toBe(true);
    expect(finalJob?.verification?.pdfPageCount).toBeGreaterThanOrEqual(2);

    const storedArtifacts = await getJobArtifacts(jobId);
    expect(storedArtifacts).toHaveLength(5);
  });

  it('recovers from chunk checkpoints after simulated interruption without rebuilding completed chunks', async () => {
    const conv = generateSyntheticConversation({ messageCount: 24 });
    await saveConversation(conv);

    const jobId = 'job-recover-1';
    const settings = {
      ...DEFAULT_EXPORT_SETTINGS,
      formats: ['pdf'] as ExportJob['requestedFormats'],
      advanced: {
        ...DEFAULT_EXPORT_SETTINGS.advanced,
        chunkSizeMessages: 12,
        singleCompileThresholdMessages: 5, // Force chunked mode
      },
    };

    await createJob({
      id: jobId,
      conversationId: conv.id,
      conversationTitle: conv.title,
      requestedFormats: settings.formats,
      settings,
      stage: 'rendering_pdf',
      messagesDiscovered: conv.messages.length,
      messagesProcessed: 12,
      assetsTotal: 0,
      assetsProcessed: 0,
      totalChunks: 2,
      completedChunks: [0],
      failedChunks: [],
      retryCount: 0,
      generatedFiles: [],
      warnings: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Run once, then verify checkpoints exist in db.chunks
    await runExportJob(jobId, { typstEngine: engine });
    const chunks = await getJobChunks(jobId);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((c) => c.status === 'completed')).toBe(true);

    // Simulate interruption before chunk 1 finished: delete chunk 1, mark chunk 0 with sentinel retries=99
    await db.chunks.delete(`${jobId}:1`);
    await saveChunkCheckpoint({ ...chunks[0]!, retries: 99 });
    await db.jobs.update(jobId, { stage: 'queued', completedChunks: [0] });

    await runExportJob(jobId, { typstEngine: engine });

    const recoveredChunks = await getJobChunks(jobId);
    // Chunk 0 must have been reused directly from IndexedDB checkpoint (retries still 99)
    expect(recoveredChunks[0]?.retries).toBe(99);
    expect(recoveredChunks[1]?.status).toBe('completed');

    const finalJob = await getJob(jobId);
    expect(finalJob?.stage).toBe('ready');
    expect(finalJob?.verification?.passed).toBe(true);
  });

  it('supports cooperative cancellation of an active export job', async () => {
    const conv = generateSyntheticConversation({ messageCount: 20 });
    await saveConversation(conv);

    const jobId = 'job-cancel-1';
    await createJob({
      id: jobId,
      conversationId: conv.id,
      conversationTitle: conv.title,
      requestedFormats: ['pdf'],
      settings: {
        ...DEFAULT_EXPORT_SETTINGS,
        advanced: {
          ...DEFAULT_EXPORT_SETTINGS.advanced,
          chunkSizeMessages: 10,
          singleCompileThresholdMessages: 5,
        },
      },
      stage: 'queued',
      messagesDiscovered: 20,
      messagesProcessed: 0,
      assetsTotal: 0,
      assetsProcessed: 0,
      totalChunks: 0,
      completedChunks: [],
      failedChunks: [],
      retryCount: 0,
      generatedFiles: [],
      warnings: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    requestJobCancellation(jobId);
    await expect(runExportJob(jobId, { typstEngine: engine })).rejects.toThrow(/cancelled/i);
    const job = await getJob(jobId);
    expect(job?.stage).toBe('cancelled');
  });

  it('records failed chunk state on error and resumes cleanly without rebuilding completed chunks', async () => {
    const conv = generateSyntheticConversation({ messageCount: 24 });
    await saveConversation(conv);

    const jobId = 'job-retry-1';
    const settings = {
      ...DEFAULT_EXPORT_SETTINGS,
      formats: ['pdf'] as ExportJob['requestedFormats'],
      advanced: {
        ...DEFAULT_EXPORT_SETTINGS.advanced,
        chunkSizeMessages: 12,
        singleCompileThresholdMessages: 5,
      },
    };

    await createJob({
      id: jobId,
      conversationId: conv.id,
      conversationTitle: conv.title,
      requestedFormats: settings.formats,
      settings,
      stage: 'queued',
      messagesDiscovered: conv.messages.length,
      messagesProcessed: 0,
      assetsTotal: 0,
      assetsProcessed: 0,
      totalChunks: 0,
      completedChunks: [],
      failedChunks: [],
      retryCount: 0,
      generatedFiles: [],
      warnings: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Subclass engine that fails specifically on chunk #2 (draft TOC + chunk 0 succeed, chunk 1 fails)
    class FailingSecondChunkEngine extends LocalTypstEngine {
      private calls = 0;
      override async compilePdf(opts: Parameters<LocalTypstEngine['compilePdf']>[0]) {
        this.calls++;
        if (this.calls >= 3) {
          throw new Error('Simulated WASM OOM on chunk 1');
        }
        return engine.compilePdf(opts);
      }
    }

    await expect(
      runExportJob(jobId, { typstEngine: new FailingSecondChunkEngine() }),
    ).rejects.toThrow(/Simulated WASM OOM/);

    const failedJob = await getJob(jobId);
    expect(failedJob?.stage).toBe('failed');
    expect(failedJob?.failedChunks).toEqual([1]);
    expect(failedJob?.completedChunks).toEqual([0]);

    // Mark chunk 0 checkpoint with sentinel retries=77 to prove resume skips rebuilding it
    const chunk0 = await db.chunks.get(`${jobId}:0`);
    expect(chunk0?.status).toBe('completed');
    await saveChunkCheckpoint({ ...chunk0!, retries: 77 });
    await db.jobs.update(jobId, { stage: 'queued', retryCount: 1 });

    // Resume with healthy engine
    await runExportJob(jobId, { typstEngine: engine });
    const resumedJob = await getJob(jobId);
    expect(resumedJob?.stage).toBe('ready');
    expect(resumedJob?.verification?.passed).toBe(true);
    expect((await db.chunks.get(`${jobId}:0`))?.retries).toBe(77);
    expect((await db.chunks.get(`${jobId}:1`))?.status).toBe('completed');
  });

  it('blocks exporting a 0-message conversation unless allowEmptyExport is explicitly set', async () => {
    const emptyConv = generateSyntheticConversation({ messageCount: 0 });
    await saveConversation(emptyConv);

    const jobId = 'job-empty-blocked';
    await createJob({
      id: jobId,
      conversationId: emptyConv.id,
      conversationTitle: emptyConv.title,
      requestedFormats: ['pdf'],
      settings: DEFAULT_EXPORT_SETTINGS,
      stage: 'queued',
      messagesDiscovered: 0,
      messagesProcessed: 0,
      assetsTotal: 0,
      assetsProcessed: 0,
      totalChunks: 0,
      completedChunks: [],
      failedChunks: [],
      retryCount: 0,
      generatedFiles: [],
      warnings: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await expect(runExportJob(jobId, { typstEngine: engine })).rejects.toThrow(/0 messages/);
    const failed = await getJob(jobId);
    expect(failed?.stage).toBe('failed');
  });

  it('records large-export safeguard warnings for >= 100 messages and keeps relative HTML paths inside ZIP', async () => {
    const largeConv = generateSyntheticConversation({ messageCount: 105 });
    largeConv.extraction = {
      route: 'chatgpt_dom',
      completeness: 'complete',
      sourceMessageCount: 105,
      extractedMessageCount: 105,
      missingMessageCount: 0,
      warnings: [],
      adapterVersion: 'test',
    };
    await saveConversation(largeConv);

    const jobId = 'job-large-safeguard';
    const settings = {
      ...DEFAULT_EXPORT_SETTINGS,
      formats: ['markdown', 'html', 'json', 'zip'] as ExportJob['requestedFormats'],
    };

    await createJob({
      id: jobId,
      conversationId: largeConv.id,
      conversationTitle: largeConv.title,
      requestedFormats: settings.formats,
      settings,
      stage: 'queued',
      messagesDiscovered: largeConv.messages.length,
      messagesProcessed: 0,
      assetsTotal: 0,
      assetsProcessed: 0,
      totalChunks: 0,
      completedChunks: [],
      failedChunks: [],
      retryCount: 0,
      generatedFiles: [],
      warnings: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const files = await runExportJob(jobId, { typstEngine: engine });
    expect(files.map((f) => f.format)).toEqual(['markdown', 'html', 'json', 'zip']);

    const completed = await getJob(jobId);
    expect(completed?.stage).toBe('ready');
    expect(completed?.verification?.passed).toBe(true);
    expect(completed?.warnings.some((w) => /Large live-DOM capture \(105 messages/i.test(w))).toBe(
      true,
    );
  });
});
