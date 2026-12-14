/**
 * Returns the active WebExtension runtime API (`browser` on Firefox / polyfilled contexts,
 * falling back to `chrome` on Chromium MV3), or `undefined` in Node/Worker/non-extension tests.
 */
export function getExtensionApi(): typeof chrome | undefined {
  const g = globalThis as unknown as {
    browser?: typeof chrome;
    chrome?: typeof chrome;
  };
  if (g.browser?.runtime?.id) {
    return g.browser;
  }
  if (g.chrome?.runtime) {
    return g.chrome;
  }
  return undefined;
}

export function hasOffscreenSupport(ext = getExtensionApi()): boolean {
  return Boolean(
    ext &&
      typeof (ext as unknown as { offscreen?: { createDocument?: unknown } }).offscreen
        ?.createDocument === 'function',
  );
}
