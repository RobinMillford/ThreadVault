import { parentPort } from 'node:worker_threads';
import { LocalTypstEngine } from '../src/exporters/pdf/typst-compiler';

const engine = new LocalTypstEngine();

parentPort?.on('message', async (req: {
  id: number;
  typstSource: string;
  shadowFiles: Array<[string, Uint8Array]>;
  basePublicDir?: string;
}) => {
  try {
    const res = await engine.compilePdf({
      typstSource: req.typstSource,
      shadowFiles: new Map(req.shadowFiles),
      basePublicDir: req.basePublicDir,
    });
    const copy = new Uint8Array(res.pdfBytes.byteLength);
    copy.set(res.pdfBytes);
    parentPort?.postMessage(
      { id: req.id, ok: true, pdfBytes: copy, diagnostics: res.diagnostics },
      [copy.buffer],
    );
  } catch (err) {
    parentPort?.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
