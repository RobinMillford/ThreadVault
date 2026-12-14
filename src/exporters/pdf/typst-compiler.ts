import initTypstWasm, {
  TypstCompilerBuilder,
  type TypstCompiler as RawTypstCompiler,
} from '@myriaddreamin/typst-ts-web-compiler';
import { getExtensionApi } from '../../utils/ext-api';

const CORE_FONTS = [
  'OpenSans-Regular.ttf',
  'OpenSans-Bold.ttf',
  'OpenSans-Italic.ttf',
  'OpenSans-BoldItalic.ttf',
  'STIXTwoText-Regular.otf',
  'STIXTwoText-Bold.otf',
  'STIXTwoText-Italic.otf',
  'STIXTwoMath-Regular.otf',
  'SourceCodePro-Regular.otf',
  'SourceCodePro-Bold.otf',
  'SourceCodePro-It.otf',
] as const;

const OPTIONAL_SCRIPT_FONTS = {
  devanagari: 'DroidSansDevanagari-Regular.ttf',
  arabic: 'DroidKufi-Regular.ttf',
  cjk: 'DroidSansFallbackFull.ttf',
  emoji: 'NotoEmoji-Regular.ttf',
  bengali: 'NotoSansBengali.ttf',
} as const;

const ALL_FONT_FILENAMES: string[] = [
  ...CORE_FONTS,
  ...Object.values(OPTIONAL_SCRIPT_FONTS),
];

export type OptionalScriptKey = keyof typeof OPTIONAL_SCRIPT_FONTS;

export function detectNeededScriptFonts(typstSource: string): OptionalScriptKey[] {
  const needed: OptionalScriptKey[] = [];
  if (/[\u0900-\u097F]/.test(typstSource)) needed.push('devanagari');
  if (/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(typstSource)) needed.push('arabic');
  if (/[\u0980-\u09FF]/.test(typstSource)) needed.push('bengali');
  if (/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/.test(typstSource)) {
    needed.push('cjk');
  }
  // Emoji & miscellaneous symbols
  if (/[\u{1F300}-\u{1FAFF}\u2600-\u27BF\u2300-\u23FF\u2B50\u2705\u274C]/u.test(typstSource)) {
    needed.push('emoji');
  }
  return needed;
}

let wasmInitialized = false;
let wasmInitPromise: Promise<void> | null = null;
const cachedFontMap = new Map<string, Uint8Array>();

export function isExtensionOrigin(): boolean {
  const ext = getExtensionApi();
  const proto = typeof self !== 'undefined' ? self.location?.protocol : '';
  return (
    Boolean(ext?.runtime?.getURL) ||
    proto === 'chrome-extension:' ||
    proto === 'moz-extension:'
  );
}

export function getExtensionAssetUrl(relativePath: string): string {
  const ext = getExtensionApi();
  if (ext?.runtime?.getURL) {
    return ext.runtime.getURL(relativePath);
  }
  return new URL(`/${relativePath}`, self.location.origin).href;
}

async function ensureWasmInitialized(basePublicDir?: string): Promise<void> {
  if (wasmInitialized) return;
  if (!wasmInitPromise) {
    const isExtension = isExtensionOrigin();
    wasmInitPromise = (async () => {
      let wasmBytes: Uint8Array;
      if (isExtension) {
        const wasmResp = await fetch(getExtensionAssetUrl('wasm/typst_ts_web_compiler_bg.wasm'));
        if (!wasmResp.ok) {
          throw new Error(`Failed to load local Typst WASM: ${wasmResp.status}`);
        }
        wasmBytes = new Uint8Array(await wasmResp.arrayBuffer());
      } else {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const rootDir = basePublicDir ?? path.resolve(process.cwd(), 'public');
        wasmBytes = new Uint8Array(
          fs.readFileSync(path.join(rootDir, 'wasm', 'typst_ts_web_compiler_bg.wasm')),
        );
      }
      await initTypstWasm({ module_or_path: wasmBytes });
      wasmInitialized = true;
    })();
  }
  await wasmInitPromise;
}

async function loadFontsByFilenames(
  filenames: string[],
  basePublicDir?: string,
): Promise<Uint8Array[]> {
  const missing = filenames.filter((name) => !cachedFontMap.has(name));
  if (missing.length > 0) {
    if (isExtensionOrigin()) {
      await Promise.all(
        missing.map(async (name) => {
          const resp = await fetch(getExtensionAssetUrl(`fonts/${name}`));
          if (!resp.ok) throw new Error(`Failed to load local font ${name}: ${resp.status}`);
          cachedFontMap.set(name, new Uint8Array(await resp.arrayBuffer()));
        }),
      );
    } else {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const rootDir = basePublicDir ?? path.resolve(process.cwd(), 'public');
      for (const name of missing) {
        cachedFontMap.set(name, new Uint8Array(fs.readFileSync(path.join(rootDir, 'fonts', name))));
      }
    }
  }
  return filenames.map((name) => cachedFontMap.get(name)!);
}

export interface TypstCompileOutput {
  pdfBytes: Uint8Array;
  diagnostics: Array<{ severity: string; message: string; range?: string }>;
  headings?: Array<{ title: string; page: number; yPt?: number }>;
}

const COMPILE_FORMAT_PDF = 1;
const DIAGNOSTICS_FULL = 3;

export class LocalTypstEngine {
  private compiler: RawTypstCompiler | null = null;
  private loadedFontSetKey = '';
  private compileCount = 0;

  async init(basePublicDir?: string, requiredFonts?: string[]): Promise<void> {
    await ensureWasmInitialized(basePublicDir);
    const targetFonts = requiredFonts ?? [...CORE_FONTS];
    const key = targetFonts.join(',');

    // If the existing compiler already has all target fonts loaded, reuse it
    if (this.compiler) {
      const existing = new Set(this.loadedFontSetKey.split(',').filter(Boolean));
      if (targetFonts.every((f) => existing.has(f))) {
        return;
      }
      // Need additional script fonts for this chunk; union them so we don't drop core fonts
      for (const f of existing) {
        if (!targetFonts.includes(f)) targetFonts.push(f);
      }
      try {
        this.compiler.free();
      } catch {
        // Ignore
      }
      this.compiler = null;
    }

    const fontBuffers = await loadFontsByFilenames(targetFonts, basePublicDir);
    const builder = new TypstCompilerBuilder();
    for (const fontData of fontBuffers) {
      await builder.add_raw_font(fontData);
    }
    this.compiler = await builder.build();
    this.loadedFontSetKey = targetFonts.join(',') || key;
    this.compileCount = 0;
  }

  async resetForMemoryRelief(basePublicDir?: string): Promise<void> {
    if (this.compiler) {
      try {
        this.compiler.free();
      } catch {
        // Ignore double-free
      }
      this.compiler = null;
      this.loadedFontSetKey = '';
    }
    if (basePublicDir) {
      await ensureWasmInitialized(basePublicDir);
    }
  }

  async compilePdf(options: {
    typstSource: string;
    shadowFiles?: Map<string, Uint8Array>;
    queryHeadings?: boolean;
    basePublicDir?: string;
    loadAllFonts?: boolean;
  }): Promise<TypstCompileOutput> {
    const scriptKeys = options.loadAllFonts ? [] : detectNeededScriptFonts(options.typstSource);
    const requiredFonts = options.loadAllFonts
      ? [...ALL_FONT_FILENAMES]
      : [...CORE_FONTS, ...scriptKeys.map((k) => OPTIONAL_SCRIPT_FONTS[k])];

    await this.init(options.basePublicDir, requiredFonts);
    const compiler = this.compiler!;

    compiler.reset();
    compiler.reset_shadow();

    if (options.shadowFiles) {
      for (const [vPath, bytes] of options.shadowFiles.entries()) {
        compiler.map_shadow(vPath, bytes);
      }
    }

    compiler.add_source('/main.typ', options.typstSource);
    const world = compiler.snapshot(undefined, '/main.typ', undefined);
    let res: {
      result?: Uint8Array;
      diagnostics?: Array<{ severity: string; message: string; range?: string }>;
    };
    try {
      res = world.get_artifact(COMPILE_FORMAT_PDF, DIAGNOSTICS_FULL) as {
        result?: Uint8Array;
        diagnostics?: Array<{ severity: string; message: string; range?: string }>;
      };
    } finally {
      try {
        world.free();
      } catch {
        // Ignore wasm-bindgen borrow cleanup errors if get_artifact panicked
      }
      compiler.reset_shadow();
      compiler.reset();
    }

    const diagnostics = (res?.diagnostics ?? []).map((d) => ({
      severity: d.severity,
      message: d.message,
      range: d.range,
    }));

    if (!res?.result) {
      const errMsgs = diagnostics
        .filter((d) => d.severity === 'error')
        .map((d) => d.message)
        .join('; ');
      throw new Error(`Typst PDF compilation failed: ${errMsgs || 'Unknown compiler error'}`);
    }

    this.compileCount++;
    if (this.compileCount >= 8) {
      try {
        compiler.free();
      } catch {
        // Ignore
      }
      this.compiler = null;
      this.loadedFontSetKey = '';
      this.compileCount = 0;
    }

    return {
      pdfBytes: res.result,
      diagnostics,
    };
  }
}
