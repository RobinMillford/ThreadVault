import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import type { Conversation } from '../../core/models/conversation';
import type { VerificationReport } from '../../core/models/job';
import type { ExportFormat } from '../../core/models/settings';
import type { StoredAssetRecord } from '../../storage/database';
import { sanitizeZipRelativePath } from '../../utils/path';

export interface ZipBundleInput {
  conversation: Conversation;
  files: Array<{
    format: ExportFormat;
    filename: string;
    blob: Blob;
  }>;
  assets: Map<string, StoredAssetRecord>;
  verification?: VerificationReport;
  includeAttachments: boolean;
}

export async function packageZipArchive(input: ZipBundleInput): Promise<Blob> {
  const writer = new ZipWriter(new BlobWriter('application/zip'));
  const usedPaths = new Set<string>();

  const uniquePath = (rawPath: string): string => {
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
  };

  for (const file of input.files) {
    if (file.format === 'zip') continue;
    const entryName = uniquePath(file.filename);
    await writer.add(entryName, new BlobReader(file.blob));
  }

  // Deduplicate assets by checksum so identical binaries aren't written twice
  const writtenChecksums = new Set<string>();
  const missingAssets: Array<{ id: string; filename: string; reason: string }> = [];

  for (const assetMeta of input.conversation.assets) {
    if (assetMeta.kind === 'attachment' && !input.includeAttachments) {
      continue;
    }
    const stored = input.assets.get(assetMeta.id);
    if (!stored) {
      missingAssets.push({
        id: assetMeta.id,
        filename: assetMeta.filename,
        reason: assetMeta.errorMessage ?? 'Binary asset not available locally.',
      });
      continue;
    }
    if (writtenChecksums.has(stored.checksum)) {
      continue;
    }
    writtenChecksums.add(stored.checksum);
    const folder = assetMeta.kind === 'image' ? 'images' : 'attachments';
    const path = uniquePath(`${folder}/${assetMeta.filename}`);
    await writer.add(path, new Uint8ArrayReader(stored.bytes));
  }

  const exportReport = {
    exportedBy: 'ThreadVault',
    exportedAt: new Date().toISOString(),
    conversationId: input.conversation.id,
    title: input.conversation.title,
    platform: input.conversation.platform,
    messageCount: input.conversation.messages.length,
    includedFiles: input.files.map((f) => f.filename),
    assetsIncluded: writtenChecksums.size,
    missingAssets,
    extraction: input.conversation.extraction,
    verification: input.verification,
  };

  await writer.add(
    uniquePath('export-report.json'),
    new TextReader(JSON.stringify(exportReport, null, 2)),
  );

  return writer.close();
}
