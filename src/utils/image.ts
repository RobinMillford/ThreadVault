export interface ImageSignatureInfo {
  mimeType: string;
  ext: string;
}

const TYPST_SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

function startsWithBytes(bytes: Uint8Array, prefix: number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  if (bytes.length < end) return '';
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

export function normalizeImageMime(mime: string | undefined | null): string {
  if (!mime) return '';
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base === 'image/jpg' || base === 'image/pjpeg') return 'image/jpeg';
  if (base === 'image/x-png') return 'image/png';
  return base;
}

export function isTypstSupportedImageMime(mime: string | undefined | null): boolean {
  return TYPST_SUPPORTED_IMAGE_MIMES.has(normalizeImageMime(mime));
}

export function mimeToImageExt(mime: string | undefined | null): string | undefined {
  return MIME_TO_EXT[normalizeImageMime(mime)];
}

export function detectImageFormatFromBytes(bytes: Uint8Array): ImageSignatureInfo | null {
  if (bytes.length < 4) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // GIF: GIF87a or GIF89a
  const gifHeader = asciiSlice(bytes, 0, 6);
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
    return { mimeType: 'image/gif', ext: 'gif' };
  }

  // WebP: RIFF....WEBP
  if (asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mimeType: 'image/bmp', ext: 'bmp' };
  }

  // ICO: 00 00 01 00
  if (startsWithBytes(bytes, [0x00, 0x00, 0x01, 0x00])) {
    return { mimeType: 'image/x-icon', ext: 'ico' };
  }

  // ISOBMFF AVIF: ....ftypavif / ....ftypavis
  if (asciiSlice(bytes, 4, 8) === 'ftyp') {
    const brand = asciiSlice(bytes, 8, 12);
    if (brand === 'avif' || brand === 'avis') {
      return { mimeType: 'image/avif', ext: 'avif' };
    }
  }

  // SVG (UTF-8 XML/SVG prefix within first 512 bytes)
  const headLen = Math.min(bytes.length, 512);
  let head = '';
  for (let i = 0; i < headLen; i++) {
    head += String.fromCharCode(bytes[i]!);
  }
  const trimmedHead = head.trimStart().toLowerCase();
  if (
    trimmedHead.startsWith('<svg') ||
    (trimmedHead.startsWith('<?xml') && trimmedHead.includes('<svg'))
  ) {
    return { mimeType: 'image/svg+xml', ext: 'svg' };
  }

  return null;
}

export function replaceFilenameExtension(filename: string, ext: string): string {
  const cleanExt = ext.replace(/^\./, '').toLowerCase() || 'bin';
  const lastSlash = filename.lastIndexOf('/');
  const dir = lastSlash >= 0 ? filename.slice(0, lastSlash + 1) : '';
  const base = lastSlash >= 0 ? filename.slice(lastSlash + 1) : filename;
  const lastDot = base.lastIndexOf('.');
  if (lastDot > 0) {
    return `${dir}${base.slice(0, lastDot)}.${cleanExt}`;
  }
  return `${dir}${base}.${cleanExt}`;
}

export function pickHighestResFromSrcset(srcset: string | null | undefined): string {
  if (!srcset) return '';
  let bestUrl = '';
  let bestScore = -1;

  for (const rawCandidate of srcset.split(',')) {
    const candidate = rawCandidate.trim();
    if (!candidate) continue;
    const parts = candidate.split(/\s+/);
    const url = parts[0] ?? '';
    if (!url) continue;

    let score = 1;
    const descriptor = parts[1] ?? '';
    const wMatch = descriptor.match(/^(\d+)w$/i);
    const xMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
    if (wMatch) {
      score = Number(wMatch[1]);
    } else if (xMatch) {
      score = Number(xMatch[1]) * 1000;
    }

    if (score >= bestScore) {
      bestScore = score;
      bestUrl = url;
    }
  }

  return bestUrl;
}

export interface UiImageCheckInput {
  src: string;
  width?: number;
  height?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  className?: string;
  alt?: string;
}

const FAVICON_URL_PATTERNS = [
  /google\.com\/s2\/favicons/i,
  /gstatic\.com\/faviconv2/i,
  /icons\.duckduckgo\.com\/ip[23]?/i,
  /\/favicon(?:\.[a-z0-9]+)?(?:$|\?)/i,
  /apple-touch-icon/i,
];

export function isFaviconOrTinyUiImage(input: UiImageCheckInput): boolean {
  const src = input.src.trim();
  if (!src) return true;

  for (const pattern of FAVICON_URL_PATTERNS) {
    if (pattern.test(src)) return true;
  }

  const cls = (input.className ?? '').toLowerCase();
  if (
    /\bfavicon\b/.test(cls) ||
    /\bavatar\b/.test(cls) ||
    /\bicon\b/.test(cls)
  ) {
    if ((input.naturalWidth ?? 0) <= 48 && (input.naturalHeight ?? 0) <= 48) {
      return true;
    }
  }

  const nw = input.naturalWidth ?? 0;
  const nh = input.naturalHeight ?? 0;
  if (nw > 0 && nh > 0 && nw <= 32 && nh <= 32) {
    return true;
  }

  const w = input.width ?? 0;
  const h = input.height ?? 0;
  if (w > 0 && h > 0 && w <= 32 && h <= 32) {
    return true;
  }

  return false;
}
