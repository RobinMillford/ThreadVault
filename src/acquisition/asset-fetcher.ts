import type { Conversation } from '../core/models/conversation';
import { getConversationAssetsMap, storeAssetBytes } from '../storage/assets';
import { saveConversation } from '../storage/conversations';
import type { StoredAssetRecord } from '../storage/database';
import {
  detectImageFormatFromBytes,
  isTypstSupportedImageMime,
  mimeToImageExt,
  normalizeImageMime,
  replaceFilenameExtension,
} from '../utils/image';

export function parseDataUrl(dataUrl: string): { mimeType: string; bytes: Uint8Array } | null {
  const match = dataUrl.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/is);
  if (!match) return null;
  const mimeType = normalizeImageMime(match[1]) || 'application/octet-stream';
  const payload = match[2] || '';
  if (dataUrl.toLowerCase().includes(';base64,')) {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { mimeType, bytes };
  }
  const decoded = decodeURIComponent(payload);
  return { mimeType, bytes: new TextEncoder().encode(decoded) };
}

async function transcodeImageToPngIfNeeded(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ bytes: Uint8Array; mimeType: string; ext: string } | null> {
  if (
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas !== 'function'
  ) {
    return null;
  }
  try {
    const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = new OffscreenCanvas(
        Math.max(1, bitmap.width),
        Math.max(1, bitmap.height),
      );
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0);
      const pngBlob = await canvas.convertToBlob({ type: 'image/png' });
      const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
      if (pngBytes.byteLength === 0) return null;
      return { bytes: pngBytes, mimeType: 'image/png', ext: 'png' };
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}

async function normalizeAndValidateImageBytes(
  rawBytes: Uint8Array,
  headerOrDeclaredMime: string | undefined,
  filename: string,
): Promise<{ bytes: Uint8Array; mimeType: string; filename: string } | { error: string }> {
  if (rawBytes.byteLength === 0) {
    return { error: 'Empty image response (0 bytes).' };
  }

  const detected = detectImageFormatFromBytes(rawBytes);
  const declared = normalizeImageMime(headerOrDeclaredMime);

  let finalMime = detected?.mimeType ?? (declared.startsWith('image/') ? declared : '');
  if (!finalMime) {
    return {
      error: `Response is not a recognized image format (content-type: ${headerOrDeclaredMime || 'unknown'}).`,
    };
  }

  let finalBytes = rawBytes;
  let finalExt = detected?.ext ?? mimeToImageExt(finalMime) ?? 'png';

  if (!isTypstSupportedImageMime(finalMime)) {
    const transcoded = await transcodeImageToPngIfNeeded(rawBytes, finalMime);
    if (!transcoded) {
      return { error: `Unsupported image format for PDF embedding (${finalMime}).` };
    }
    finalBytes = transcoded.bytes;
    finalMime = transcoded.mimeType;
    finalExt = transcoded.ext;
  }

  return {
    bytes: finalBytes,
    mimeType: finalMime,
    filename: replaceFilenameExtension(filename, finalExt),
  };
}

export async function acquireConversationAssets(
  conversation: Conversation,
  options: {
    includeImages: boolean;
    fetcher?: typeof fetch;
    onProgress?: (processed: number, total: number) => Promise<void> | void;
  },
): Promise<{
  assetBinaries: Map<string, StoredAssetRecord>;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const existingMap = await getConversationAssetsMap(conversation.id);

  if (!options.includeImages) {
    return { assetBinaries: existingMap, warnings };
  }

  const fetcher = options.fetcher ?? fetch;
  const total = conversation.assets.length;
  let processed = 0;
  let updatedConversation = false;

  for (let i = 0; i < conversation.assets.length; i++) {
    const asset = conversation.assets[i]!;
    const existing = existingMap.get(asset.id);
    if (existing && existing.bytes.byteLength > 0 && isTypstSupportedImageMime(existing.mimeType)) {
      if (
        asset.status !== 'available' ||
        asset.filename !== existing.filename ||
        asset.mimeType !== existing.mimeType ||
        asset.prefetchedDataUrl
      ) {
        asset.filename = existing.filename;
        asset.mimeType = existing.mimeType;
        asset.size = existing.size;
        asset.status = 'available';
        delete asset.errorMessage;
        delete asset.prefetchedDataUrl;
        updatedConversation = true;
      }
      processed++;
      await options.onProgress?.(processed, total);
      continue;
    }

    if (asset.kind === 'image' && (asset.prefetchedDataUrl || asset.sourceUrl)) {
      try {
        let candidateBytes: Uint8Array | null = null;
        let candidateMime: string | undefined;

        const inlineSource =
          asset.prefetchedDataUrl ||
          (asset.sourceUrl?.startsWith('data:') ? asset.sourceUrl : undefined);

        if (inlineSource) {
          const parsed = parseDataUrl(inlineSource);
          if (parsed) {
            candidateBytes = parsed.bytes;
            candidateMime = parsed.mimeType;
          } else {
            asset.status = 'error';
            asset.errorMessage = 'Malformed inline data URL image.';
            warnings.push(`Could not decode inline image ${asset.filename}.`);
            updatedConversation = true;
          }
          if (asset.prefetchedDataUrl) {
            delete asset.prefetchedDataUrl;
            updatedConversation = true;
          }
        } else if (
          asset.sourceUrl &&
          (asset.sourceUrl.startsWith('https://') || asset.sourceUrl.startsWith('http://'))
        ) {
          // Strict privacy: never send credentials/cookies when fetching external image references
          const resp = await fetcher(asset.sourceUrl, { credentials: 'omit' });
          if (resp.ok) {
            candidateBytes = new Uint8Array(await resp.arrayBuffer());
            candidateMime = resp.headers.get('content-type') || asset.mimeType;
          } else {
            asset.status = 'error';
            asset.errorMessage = `HTTP ${resp.status} while fetching image.`;
            warnings.push(`Could not fetch image ${asset.filename}: HTTP ${resp.status}`);
            updatedConversation = true;
          }
        } else if (asset.sourceUrl?.startsWith('blob:')) {
          asset.status = 'external_only';
          asset.errorMessage = 'Blob image URL could not be captured from page context.';
          warnings.push(`Could not access blob image ${asset.filename} outside page context.`);
          updatedConversation = true;
        }

        if (candidateBytes) {
          const normalized = await normalizeAndValidateImageBytes(
            candidateBytes,
            candidateMime,
            asset.filename,
          );
          if ('error' in normalized) {
            asset.status = 'error';
            asset.errorMessage = normalized.error;
            warnings.push(`Skipped invalid image ${asset.filename}: ${normalized.error}`);
            updatedConversation = true;
          } else {
            const saved = await storeAssetBytes({
              id: asset.id,
              conversationId: conversation.id,
              filename: normalized.filename,
              mimeType: normalized.mimeType,
              bytes: normalized.bytes,
              kind: 'image',
              sourceUrl: asset.sourceUrl,
            });
            conversation.assets[i] = saved;
            updatedConversation = true;
          }
        }
      } catch (err) {
        asset.status = 'error';
        asset.errorMessage = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed acquiring image ${asset.filename}: ${asset.errorMessage}`);
        updatedConversation = true;
      }
    }

    processed++;
    await options.onProgress?.(processed, total);
  }

  if (updatedConversation) {
    await saveConversation(conversation);
  }

  const finalMap = await getConversationAssetsMap(conversation.id);
  return { assetBinaries: finalMap, warnings };
}
