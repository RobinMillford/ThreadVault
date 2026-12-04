import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resolveStaticNoArgsStub,
  resolveStaticWithArgsStub,
  transformTypstCompilerModuleSource,
} from '../../src/exporters/pdf/csp-shim';
import { detectNeededScriptFonts } from '../../src/exporters/pdf/typst-compiler';

describe('MV3 CSP Shim & Dynamic Script Font Detection', () => {
  it('resolves all 5 static dummy stubs without eval/Function and blocks unexpected bodies', () => {
    expect(resolveStaticNoArgsStub('return 0')()).toBe(0);
    expect(resolveStaticNoArgsStub('return true')()).toBe(true);
    expect(() =>
      resolveStaticNoArgsStub("throw new Error('Dummy AccessModel, please initialize')"),
    ).not.toThrow();
    expect(() =>
      resolveStaticNoArgsStub("throw new Error('Dummy AccessModel, please initialize')")(),
    ).toThrow(/Dummy AccessModel/);
    expect(() =>
      resolveStaticNoArgsStub("throw new Error('Dummy Registry, please initialize')")(),
    ).toThrow(/Dummy Registry/);
    expect(resolveStaticWithArgsStub('path', 'return path')('/main.typ')).toBe('/main.typ');

    expect(() => resolveStaticNoArgsStub('alert(1)')).toThrow(/Blocked dynamic Function/);
    expect(() => resolveStaticWithArgsStub('x', 'return x + 1')).toThrow(
      /Blocked dynamic Function/,
    );
  });

  it('transforms actual @myriaddreamin/typst-ts-web-compiler JS cleanly and fails loudly if signature drifts', () => {
    const compilerJsPath = path.resolve(
      process.cwd(),
      'node_modules/@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler.mjs',
    );
    const raw = fs.readFileSync(compilerJsPath, 'utf8');
    const transformed = transformTypstCompilerModuleSource(raw);
    expect(transformed).toContain('__tvStaticStubNoArgs');
    expect(transformed).toContain('__tvStaticStubWithArgs');
    expect(transformed).not.toContain('new Function(getStringFromWasm0');

    expect(() => transformTypstCompilerModuleSource('export function unrelated() {}')).toThrow(
      /update MV3 CSP shim/,
    );
  });

  it('detects only needed optional script fonts from Typst source', () => {
    expect(detectNeededScriptFonts('Hello world $a + b$')).toEqual([]);
    expect(detectNeededScriptFonts('বাংলা টেক্সট')).toEqual(['bengali']);
    expect(detectNeededScriptFonts('हिन्दी और مرحبا और 日本語 ✅')).toEqual([
      'devanagari',
      'arabic',
      'cjk',
      'emoji',
    ]);
  });
});
