import 'fake-indexeddb/auto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { DEFAULT_EXPORT_SETTINGS, type ExportSettings } from '../src/core/models/settings';
import { exportToPdf } from '../src/exporters/pdf/pdf-exporter';
import { LocalTypstEngine, type TypstCompileOutput } from '../src/exporters/pdf/typst-compiler';
import { exportToMarkdown } from '../src/exporters/markdown/markdown-exporter';
import { exportToHtml } from '../src/exporters/html/html-exporter';
import { exportToJsonString } from '../src/exporters/json/json-exporter';
import { db } from '../src/storage/database';
import { generateSyntheticConversation } from './generate-fixtures';

const WORKER_FILE = path.resolve(process.cwd(), '.wxt/node-pdf-worker.mjs');

class NodeRecyclableTypstEngine extends LocalTypstEngine {
  private worker: Worker | null = null;
  private compiles = 0;
  private nextId = 1;

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(WORKER_FILE);
      this.compiles = 0;
    }
    return this.worker;
  }

  override async resetForMemoryRelief(): Promise<void> {
    if (this.worker) {
      await this.worker.terminate();
      this.worker = null;
      this.compiles = 0;
    }
  }

  override async compilePdf(options: {
    typstSource: string;
    shadowFiles?: Map<string, Uint8Array>;
    queryHeadings?: boolean;
    basePublicDir?: string;
  }): Promise<TypstCompileOutput> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    const shadowEntries: Array<[string, Uint8Array]> = options.shadowFiles
      ? Array.from(options.shadowFiles.entries())
      : [];

    const out = await new Promise<TypstCompileOutput>((resolve, reject) => {
      const cleanup = () => {
        worker.off('message', onMsg);
        worker.off('error', onErr);
      };
      const onMsg = (msg: {
        id: number;
        ok: boolean;
        pdfBytes?: Uint8Array;
        diagnostics?: TypstCompileOutput['diagnostics'];
        error?: string;
      }) => {
        if (!msg || msg.id !== id) return;
        cleanup();
        if (msg.ok && msg.pdfBytes) {
          resolve({ pdfBytes: msg.pdfBytes, diagnostics: msg.diagnostics ?? [] });
        } else {
          reject(new Error(msg.error || 'Node worker compile failed'));
        }
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      worker.on('message', onMsg);
      worker.on('error', onErr);
      worker.postMessage({
        id,
        typstSource: options.typstSource,
        shadowFiles: shadowEntries,
        basePublicDir: options.basePublicDir,
      });
    });

    this.compiles++;
    if (this.compiles >= 8) {
      await this.resetForMemoryRelief();
    }
    return out;
  }
}

interface BenchmarkRow {
  label: string;
  messageCount: number;
  mode: 'single' | 'chunked';
  pdfPages: number;
  pdfSizeMb: number;
  outlineCount: number;
  timeMs: number;
  peakRssMb: number;
  peakHeapMb: number;
  verifiedTextSampleChars: number;
  passed: boolean;
}

async function runBenchmarkCase(
  engine: LocalTypstEngine,
  label: string,
  messageCount: number,
  longResponseMultiplier: number,
  forceChunked: boolean,
  chunkSizeMessages = 100,
): Promise<BenchmarkRow> {
  const conv = generateSyntheticConversation({
    messageCount,
    includeCodeEvery: 4,
    includeTableEvery: 8,
    includeMathEvery: 5,
    includeMultilingualEvery: 10,
    longResponseMultiplier,
  });

  const settings: ExportSettings = {
    ...DEFAULT_EXPORT_SETTINGS,
    pdf: {
      ...DEFAULT_EXPORT_SETTINGS.pdf,
      template: 'compact',
      generateToc: true,
    },
    advanced: {
      ...DEFAULT_EXPORT_SETTINGS.advanced,
      chunkSizeMessages,
      singleCompileThresholdMessages: 600,
    },
  };

  let peakRss = process.memoryUsage().rss;
  let peakHeap = process.memoryUsage().heapUsed;
  const sampler = setInterval(() => {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
  }, 150);

  const t0 = performance.now();
  try {
    const mdCount = exportToMarkdown(conv, settings).exportedMessageCount;
    const htmlCount = exportToHtml(conv, settings).exportedMessageCount;
    const jsonCount = exportToJsonString(conv, settings).exportedMessageCount;

    const res = await exportToPdf({
      jobId: `bench-${label}`,
      conversation: conv,
      settings,
      engine,
      forceChunked,
      callbacks: {
        onTotalChunksKnown: (total) => {
          console.log(`  [${label}] total chunks: ${total}`);
        },
        onChunkProgress: (done, total) => {
          if (done === total || done % 15 === 0) {
            console.log(
              `  [${label}] chunk ${done}/${total} (${Math.round(performance.now() - t0)}ms, rss=${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB)`,
            );
          }
        },
      },
    });
    const t1 = performance.now();
    console.log(
      `  [${label}] PDF assembled in ${Math.round(t1 - t0)}ms (${res.pageCount} pages, ${(res.pdfBytes.byteLength / 1024 / 1024).toFixed(2)}MB)`,
    );

    const mAfter = process.memoryUsage();
    if (mAfter.rss > peakRss) peakRss = mAfter.rss;
    if (mAfter.heapUsed > peakHeap) peakHeap = mAfter.heapUsed;

    const pdfByteLength = res.pdfBytes.byteLength;
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(res.pdfBytes),
      verbosity: 0,
    });
    const pdf = await loadingTask.promise;
    let textChars = 0;
    for (const pNum of [1, Math.ceil(pdf.numPages / 2), pdf.numPages]) {
      const p = await pdf.getPage(pNum);
      const tc = await p.getTextContent();
      for (const item of tc.items) {
        if ('str' in item) textChars += item.str.length;
      }
    }
    await loadingTask.destroy();

    const passed =
      mdCount === messageCount &&
      htmlCount === messageCount &&
      jsonCount === messageCount &&
      res.exportedMessageCount === messageCount &&
      res.outlineCount >= messageCount &&
      textChars > 0;

    return {
      label,
      messageCount,
      mode: res.mode,
      pdfPages: res.pageCount,
      pdfSizeMb: Number((pdfByteLength / (1024 * 1024)).toFixed(2)),
      outlineCount: res.outlineCount,
      timeMs: Math.round(t1 - t0),
      peakRssMb: Math.round(peakRss / (1024 * 1024)),
      peakHeapMb: Math.round(peakHeap / (1024 * 1024)),
      verifiedTextSampleChars: textChars,
      passed,
    };
  } finally {
    clearInterval(sampler);
    await db.chunks.clear();
    await engine.resetForMemoryRelief();
  }
}

async function main() {
  if (!fs.existsSync(WORKER_FILE)) {
    throw new Error(`Missing bundled worker ${WORKER_FILE}. Run rolldown first.`);
  }
  const engine = new NodeRecyclableTypstEngine();
  const heavyOnly = process.argv.includes('--heavy');
  const ultraOnly = process.argv.includes('--ultra');
  const tenKOnly = process.argv.includes('--10k-pages');
  const cases: Array<[string, number, number, boolean, number]> = tenKOnly
    ? [['10000_pages_target', 10000, 59, true, 80]]
    : ultraOnly
      ? [['5000plus_pages_ultra', 10000, 26, true, 100]]
      : heavyOnly
        ? [['5000plus_pages_target', 10000, 12, true, 120]]
        : [
            ['100_msgs', 100, 1, false, 80],
            ['1000_msgs_chunked', 1000, 2, true, 100],
            ['5000_msgs_chunked', 5000, 2, true, 120],
            ['10000_msgs_chunked', 10000, 3, true, 150],
          ];

  const results: BenchmarkRow[] = [];
  for (const [label, count, mult, chunked, chunkSz] of cases) {
    console.log(`Running benchmark: ${label} (${count} msgs, mult=${mult})...`);
    const row = await runBenchmarkCase(engine, label, count, mult, chunked, chunkSz);
    console.log('Result:', JSON.stringify(row));
    results.push(row);
  }

  const outDir = path.resolve(process.cwd(), 'tests/stress/output');
  fs.mkdirSync(outDir, { recursive: true });
  const outName = tenKOnly
    ? 'benchmark-10k-results.json'
    : ultraOnly
      ? 'benchmark-ultra-results.json'
      : heavyOnly
        ? 'benchmark-heavy-results.json'
        : 'benchmark-results.json';
  fs.writeFileSync(path.join(outDir, outName), JSON.stringify(results, null, 2));
  console.log(`Saved benchmark results to tests/stress/output/${outName}`);
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
