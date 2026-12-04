import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import type { Conversation } from '../../core/models/conversation';
import type { VerificationReport } from '../../core/models/job';
import type { ExportFormat } from '../../core/models/settings';
import type { StoredAssetRecord } from '../../storage/database';
import { makeUniqueBundlePath, resolveBundleAssetPaths } from './asset-paths';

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
  includeImages?: boolean;
  warnings?: string[];
}

export async function packageZipArchive(input: ZipBundleInput): Promise<Blob> {
  const writer = new ZipWriter(new BlobWriter('application/zip'));
  const usedPaths = new Set<string>();

  for (const file of input.files) {
    if (file.format === 'zip') continue;
    const entryName = makeUniqueBundlePath(file.filename, usedPaths);
    await writer.add(entryName, new BlobReader(file.blob));
  }

  const { zipEntries, missingAssets } = resolveBundleAssetPaths(
    input.conversation.assets,
    input.assets,
    {
      includeAttachments: input.includeAttachments,
      includeImages: input.includeImages ?? true,
    },
  );

  for (const entry of zipEntries) {
    const entryPath = makeUniqueBundlePath(entry.zipPath, usedPaths);
    await writer.add(entryPath, new Uint8ArrayReader(entry.stored.bytes));
  }

  const exportReport = {
    exportedBy: 'ThreadVault',
    exportedAt: new Date().toISOString(),
    conversationId: input.conversation.id,
    title: input.conversation.title,
    platform: input.conversation.platform,
    messageCount: input.conversation.messages.length,
    includedFiles: input.files.filter((f) => f.format !== 'zip').map((f) => f.filename),
    assetsIncluded: zipEntries.length,
    missingAssets,
    warnings: Array.from(
      new Set([
        ...(input.warnings ?? []),
        ...(input.verification?.warnings ?? []),
      ]),
    ),
    extraction: input.conversation.extraction,
    verification: input.verification,
  };

  await writer.add(
    makeUniqueBundlePath('export-report.json', usedPaths),
    new TextReader(JSON.stringify(exportReport, null, 2)),
  );

  return writer.close();
}
