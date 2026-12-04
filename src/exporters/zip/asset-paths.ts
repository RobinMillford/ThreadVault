import type { Asset } from '../../core/models/conversation';
import type { StoredAssetRecord } from '../../storage/database';
import { sanitizeZipRelativePath } from '../../utils/path';

export interface ResolvedBundleAssets {
  /** Maps asset.id -> safe bundle-relative path (e.g. "images/photo.png", no leading "./") */
  zipPathByAssetId: Map<string, string>;
  /** Deduplicated binary entries to write into the ZIP archive */
  zipEntries: Array<{
    asset: Asset;
    zipPath: string;
    stored: StoredAssetRecord;
  }>;
  missingAssets: Array<{
    id: string;
    filename: string;
    reason: string;
  }>;
}

export function makeUniqueBundlePath(rawPath: string, usedPaths: Set<string>): string {
  const safe = sanitizeZipRelativePath(rawPath);
  if (!usedPaths.has(safe)) {
    usedPaths.add(safe);
    return safe;
  }
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  let counter = 2;
  while (usedPaths.has(`${base}_${counter}${ext}`)) {
    counter++;
  }
  const finalPath = `${base}_${counter}${ext}`;
  usedPaths.add(finalPath);
  return finalPath;
}

/**
 * Resolves deterministic, traversal-safe, checksum-deduplicated relative asset paths
 * shared identically across ZIP packaging, Markdown export, and non-standalone HTML export.
 */
export function resolveBundleAssetPaths(
  assets: Asset[],
  assetBinaries?: Map<string, StoredAssetRecord>,
  options: { includeAttachments?: boolean; includeImages?: boolean } = {},
): ResolvedBundleAssets {
  const includeAttachments = options.includeAttachments ?? true;
  const includeImages = options.includeImages ?? true;

  const zipPathByAssetId = new Map<string, string>();
  const zipEntries: ResolvedBundleAssets['zipEntries'] = [];
  const missingAssets: ResolvedBundleAssets['missingAssets'] = [];
  const usedPaths = new Set<string>();
  const checksumToPath = new Map<string, string>();

  for (const asset of assets) {
    if (asset.kind === 'attachment' && !includeAttachments) continue;
    if (asset.kind === 'image' && !includeImages) continue;

    const folder = asset.kind === 'image' ? 'images' : 'attachments';
    const rawRel = `${folder}/${asset.filename}`;

    if (assetBinaries) {
      const stored = assetBinaries.get(asset.id);
      if (!stored || stored.bytes.byteLength === 0) {
        missingAssets.push({
          id: asset.id,
          filename: asset.filename,
          reason: asset.errorMessage ?? 'Binary asset not available locally.',
        });
        continue;
      }
      const existingDedupPath = checksumToPath.get(stored.checksum);
      if (existingDedupPath) {
        zipPathByAssetId.set(asset.id, existingDedupPath);
        continue;
      }
      const uniqueZipPath = makeUniqueBundlePath(rawRel, usedPaths);
      checksumToPath.set(stored.checksum, uniqueZipPath);
      zipPathByAssetId.set(asset.id, uniqueZipPath);
      zipEntries.push({ asset, zipPath: uniqueZipPath, stored });
    } else {
      const uniqueZipPath = makeUniqueBundlePath(rawRel, usedPaths);
      zipPathByAssetId.set(asset.id, uniqueZipPath);
    }
  }

  return { zipPathByAssetId, zipEntries, missingAssets };
}
