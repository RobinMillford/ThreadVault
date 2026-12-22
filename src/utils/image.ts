export interface ImageSignatureInfo {
  mimeType: string;
  ext: string;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Reads pixel dimensions from PNG, GIF, JPEG (SOF0-SOF3), or WebP (VP8/VP8L/VP8X)
 * binary headers without decoding pixel data or requiring DOM Image APIs.
 */
export function detectImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null;

  // PNG: IHDR width (bytes 16..19), height (bytes 20..23), big-endian uint32
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) && bytes.length >= 24) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // GIF: logical screen width (6..7), height (8..9), little-endian uint16
  const gifHeader = asciiSlice(bytes, 0, 6);
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF....WEBP
  if (asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WEBP' && bytes.length >= 30) {
    const chunk = asciiSlice(bytes, 12, 16);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }

  // JPEG: scan segments for SOF0..SOF3 (0xFFC0..0xFFC3)
  if (startsWithBytes(bytes, [0xff, 0xd8])) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 2;
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1]!;
      if (marker === 0xff) {
        offset++;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker >= 0xd0 && marker <= 0xd8) {
        offset += 2;
        continue;
      }
      const segLen = view.getUint16(offset + 2, false);
      if (segLen < 2) break;
      if ((marker >= 0xc0 && marker <= 0xc3) && offset + 9 < bytes.length) {
        const height = view.getUint16(offset + 5, false);
        const width = view.getUint16(offset + 7, false);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += 2 + segLen;
    }
  }

  return null;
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
  const nw = input.naturalWidth ?? 0;
  const nh = input.naturalHeight ?? 0;
  const w = input.width ?? 0;
  const h = input.height ?? 0;

  if (
    /\bfavicon\b/.test(cls) ||
    /\bavatar\b/.test(cls) ||
    /\bicon\b/.test(cls)
  ) {
    const hasNaturalDims = nw > 0 || nh > 0;
    const hasLayoutDims = w > 0 || h > 0;
    if ((hasNaturalDims && nw <= 48 && nh <= 48) || (!hasNaturalDims && hasLayoutDims && w <= 48 && h <= 48)) {
      return true;
    }
  }

  if (nw > 0 && nh > 0 && nw <= 32 && nh <= 32) {
    return true;
  }

  if (w > 0 && h > 0 && w <= 32 && h <= 32) {
    return true;
  }

  return false;
}

function isLightCssColor(rawColor: string): boolean {
  const c = rawColor.trim().toLowerCase();
  if (!c) return false;
  if (c === 'white') return true;
  const rgbMatch = c.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.65;
  }
  const hexMatch = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    const full =
      hex.length === 3
        ? `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`
        : hex;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.65;
  }
  return false;
}

export function extractSvgDimensions(svgMarkup: string): { width: number; height: number } {
  const openTag = svgMarkup.match(/<svg\b[^>]*>/i)?.[0] ?? '';
  const viewBoxMatch = openTag.match(/\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  const wAttrMatch = openTag.match(/\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
  const hAttrMatch = openTag.match(/\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);

  const vw = viewBoxMatch ? Number(viewBoxMatch[1]) : 0;
  const vh = viewBoxMatch ? Number(viewBoxMatch[2]) : 0;
  const aw = wAttrMatch ? Number(wAttrMatch[1]) : 0;
  const ah = hAttrMatch ? Number(hAttrMatch[1]) : 0;

  const width = aw > 0 ? aw : vw > 0 ? vw : 640;
  const height = ah > 0 ? ah : vh > 0 ? vh : 400;
  return { width, height };
}

/**
 * Normalizes ChatGPT SVG diagrams for reliable embedding onto white PDF pages:
 * - ensures `xmlns="http://www.w3.org/2000/svg"` and explicit numeric width/height when missing
 * - converts dark-mode light `color: rgb(...)` / `currentColor` text to readable dark slate `#0f172a`
 * - ensures cross-platform font fallback alongside Apple/system CSS font stacks
 */
export function normalizeSvgForPdf(bytes: Uint8Array): Uint8Array {
  const raw = new TextDecoder().decode(bytes);
  const openMatch = raw.match(/<svg\b[^>]*>/i);
  if (!openMatch) return bytes;

  let openTag = openMatch[0];
  if (!/\bxmlns\s*=/i.test(openTag)) {
    openTag = openTag.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  const dims = extractSvgDimensions(openTag);
  if (!/\bwidth\s*=\s*["']\s*[\d.]+(?:px)?\s*["']/i.test(openTag)) {
    if (/\bwidth\s*=/i.test(openTag)) {
      openTag = openTag.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${dims.width}"`);
    } else {
      openTag = openTag.replace(/^<svg\b/i, `<svg width="${dims.width}"`);
    }
  }
  if (!/\bheight\s*=\s*["']\s*[\d.]+(?:px)?\s*["']/i.test(openTag)) {
    if (/\bheight\s*=/i.test(openTag)) {
      openTag = openTag.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${dims.height}"`);
    } else {
      openTag = openTag.replace(/^<svg\b/i, `<svg height="${dims.height}"`);
    }
  }

  let updated = openTag + raw.slice(openMatch.index! + openMatch[0].length);
  if (openMatch.index! > 0) {
    updated = raw.slice(0, openMatch.index!) + updated;
  }

  // Detect whether SVG explicitly paints an opaque full-bleed dark backdrop rect
  const hasOpaqueDarkBg = /<rect\b[^>]*width\s*=\s*["']100%["'][^>]*fill\s*=\s*["'](?:#0|#1|#2|rgb\(\s*[0-4]\d)/i.test(
    updated,
  ) && !/<rect\b[^>]*width\s*=\s*["']100%["'][^>]*opacity\s*=\s*["']\.?0?\.[0-4]/i.test(updated);

  if (!hasOpaqueDarkBg) {
    // Normalize light root color style (`color:rgb(237, 237, 237)`) and `currentColor` for white PDF paper
    updated = updated.replace(
      /(<svg\b[^>]*\bstyle\s*=\s*["'][^"']*?\bcolor\s*:\s*)([^;"']+)/gi,
      (full, prefix: string, colorVal: string) =>
        isLightCssColor(colorVal) ? `${prefix}#0f172a` : full,
    );
    updated = updated.replace(/\bcurrentColor\b/gi, '#0f172a');
  }

  updated = updated.replace(
    /\bfont-family\s*=\s*["'][^"']*-apple-system[^"']*["']/gi,
    'font-family="Open Sans, Arial, Helvetica, sans-serif"',
  );

  return new TextEncoder().encode(updated);
}
