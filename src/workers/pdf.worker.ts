import { LocalTypstEngine } from '../exporters/pdf/typst-compiler';

const engine = new LocalTypstEngine();

interface WorkerCompileRequest {
  id: number;
  type: 'compile';
  typstSource: string;
  shadowFiles: Array<[string, Uint8Array]>;
}

self.onmessage = async (event: MessageEvent<WorkerCompileRequest>) => {
  const req = event.data;
  if (!req || req.type !== 'compile') return;

  try {
    const shadowMap = new Map<string, Uint8Array>(req.shadowFiles);
    const result = await engine.compilePdf({
      typstSource: req.typstSource,
      shadowFiles: shadowMap,
    });
    const copy = new Uint8Array(result.pdfBytes.byteLength);
    copy.set(result.pdfBytes);
    self.postMessage(
      {
        id: req.id,
        ok: true,
        pdfBytes: copy,
        diagnostics: result.diagnostics,
      },
      { transfer: [copy.buffer] },
    );
  } catch (err) {
    self.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
