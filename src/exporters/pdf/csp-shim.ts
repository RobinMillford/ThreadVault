export function resolveStaticNoArgsStub(body: string): () => unknown {
  if (body === 'return 0') return () => 0;
  if (body === 'return true') return () => true;
  if (body.startsWith("throw new Error('Dummy AccessModel")) {
    return () => {
      throw new Error('Dummy AccessModel, please initialize compiler with withAccessModel()');
    };
  }
  if (body.startsWith("throw new Error('Dummy Registry")) {
    return () => {
      throw new Error('Dummy Registry, please initialize compiler with withPackageRegistry()');
    };
  }
  throw new Error(`Blocked dynamic Function() call in MV3 CSP: ${body}`);
}

export function resolveStaticWithArgsStub(arg: string, body: string): (x: unknown) => unknown {
  if (arg === 'path' && body === 'return path') return (path: unknown) => path;
  throw new Error(`Blocked dynamic Function(args) call in MV3 CSP: ${arg} => ${body}`);
}

export const TYPST_NO_ARGS_TARGET = 'const ret = new Function(getStringFromWasm0(arg0, arg1));';
export const TYPST_WITH_ARGS_TARGET =
  'const ret = new Function(getStringFromWasm0(arg0, arg1), getStringFromWasm0(arg2, arg3));';

export function transformTypstCompilerModuleSource(code: string): string {
  if (!code.includes(TYPST_NO_ARGS_TARGET) || !code.includes(TYPST_WITH_ARGS_TARGET)) {
    throw new Error(
      'typst_ts_web_compiler.mjs changed its wasm-bindgen Function() signature; update MV3 CSP shim.',
    );
  }

  const staticStubHeader = `
const __tvStaticStubNoArgs = (body) => {
  if (body === 'return 0') return () => 0;
  if (body === 'return true') return () => true;
  if (body.startsWith("throw new Error('Dummy AccessModel")) {
    return () => { throw new Error('Dummy AccessModel, please initialize compiler with withAccessModel()'); };
  }
  if (body.startsWith("throw new Error('Dummy Registry")) {
    return () => { throw new Error('Dummy Registry, please initialize compiler with withPackageRegistry()'); };
  }
  throw new Error('Blocked dynamic Function() call in MV3 CSP: ' + body);
};
const __tvStaticStubWithArgs = (arg, body) => {
  if (arg === 'path' && body === 'return path') return (path) => path;
  throw new Error('Blocked dynamic Function(args) call in MV3 CSP: ' + arg + ' => ' + body);
};
`;

  const replaced = code
    .replace(
      TYPST_NO_ARGS_TARGET,
      'const ret = __tvStaticStubNoArgs(getStringFromWasm0(arg0, arg1));',
    )
    .replace(
      TYPST_WITH_ARGS_TARGET,
      'const ret = __tvStaticStubWithArgs(getStringFromWasm0(arg0, arg1), getStringFromWasm0(arg2, arg3));',
    );

  return `${staticStubHeader}\n${replaced}`;
}
