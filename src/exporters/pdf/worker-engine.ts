import { LocalTypstEngine, type TypstCompileOutput } from './typst-compiler';

/**
 * Runs Typst WASM compilation inside a recyclable Web Worker in browser/offscreen contexts,
 * terminating and respawning the worker every `recycleAfterCompiles` jobs so WASM32 linear
 * memory and Rust `comemo` caches are completely reclaimed between chunks.
 */
export class RecyclableTypstEngine extends LocalTypstEngine {
  private worker: Worker | null = null;
  private workerCompiles = 0;
  private nextReqId = 1;
  private readonly recycleAfterCompiles: number;

  constructor(recycleAfterCompiles = 8) {
    super();
    this.recycleAfterCompiles = recycleAfterCompiles;
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../../workers/pdf.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.workerCompiles = 0;
    }
    return this.worker;
  }

  override async resetForMemoryRelief(basePublicDir?: string): Promise<void> {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.workerCompiles = 0;
      return;
    }
    await super.resetForMemoryRelief(basePublicDir);
  }

  override async compilePdf(options: {
    typstSource: string;
    shadowFiles?: Map<string, Uint8Array>;
    queryHeadings?: boolean;
    basePublicDir?: string;
  }): Promise<TypstCompileOutput> {
    if (typeof Worker === 'undefined') {
      return super.compilePdf(options);
    }

    const worker = this.ensureWorker();
    const id = this.nextReqId++;
    const shadowEntries: Array<[string, Uint8Array]> = [];
    if (options.shadowFiles) {
      for (const [k, v] of options.shadowFiles.entries()) {
        shadowEntries.push([k, v]);
      }
    }

    const result = await new Promise<TypstCompileOutput>((resolve, reject) => {
      const onMessage = (event: MessageEvent) => {
        const data = event.data as {
          id: number;
          ok: boolean;
          pdfBytes?: Uint8Array;
          diagnostics?: TypstCompileOutput['diagnostics'];
          error?: string;
        };
        if (!data || data.id !== id) return;
        cleanup();
        if (data.ok && data.pdfBytes) {
          resolve({
            pdfBytes: data.pdfBytes,
            diagnostics: data.diagnostics ?? [],
          });
        } else {
          reject(new Error(data.error || 'Worker Typst compilation failed'));
        }
      };

      const onError = (err: ErrorEvent) => {
        cleanup();
        reject(new Error(`Typst PDF worker error: ${err.message || 'unknown'}`));
      };

      const cleanup = () => {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
      };

      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      worker.postMessage({
        id,
        type: 'compile',
        typstSource: options.typstSource,
        shadowFiles: shadowEntries,
      });
    });

    this.workerCompiles++;
    if (this.workerCompiles >= this.recycleAfterCompiles) {
      this.worker?.terminate();
      this.worker = null;
      this.workerCompiles = 0;
    }

    return result;
  }
}
