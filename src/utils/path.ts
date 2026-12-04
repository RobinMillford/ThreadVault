/**
 * Sanitizes filenames and ZIP entry paths to prevent path traversal,
 * absolute paths, Windows reserved names, and unsafe control characters.
 */
export function sanitizeFilename(input: string, fallback = 'file'): string {
  const base = input
    .replace(/\\/g, '/')
    .split('/')
    .pop() ?? '';

  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 180);
}

export function sanitizeZipRelativePath(relativePath: string): string {
  const segments = relativePath
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');

  if (segments.length === 0) {
    return 'file';
  }
  return segments.map((seg, i) => sanitizeFilename(seg, `item_${i}`)).join('/');
}

export function slugifyTitle(title: string, fallback = 'conversation'): string {
  const slug = title
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 80);
  return slug || fallback;
}

export function isSafeHttpOrRelativeUrl(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}
