import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import type { Conversation } from '../../core/models/conversation';
import type { VerificationReport } from '../../core/models/job';
import type { ExportFormat } from '../../core/models/settings';
import { cleanTitleOrHeadingText } from '../../core/normalization/html-parser';
import type { StoredAssetRecord } from '../../storage/database';
import { sha256Hex } from '../../utils/hash';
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

const PRECOMPRESSED_EXT_RE = /\.(?:webp|png|jpe?g|gif|avif|pdf|zip|gz|xz|zst|7z|rar|mp4|webm|mov|mkv|mp3|ogg|flac|m4a)$/i;

export async function packageZipArchive(input: ZipBundleInput): Promise<Blob> {
  const writer = new ZipWriter(new BlobWriter('application/zip'));
  const usedPaths = new Set<string>();
  const checksumLines: string[] = [];
  const includedFileNames: string[] = [];

  for (const file of input.files) {
    if (file.format === 'zip') continue;
    const entryName = makeUniqueBundlePath(file.filename, usedPaths);
    const bytes = new Uint8Array(await file.blob.arrayBuffer());
    const level = PRECOMPRESSED_EXT_RE.test(entryName) ? 0 : 6;
    await writer.add(entryName, new Uint8ArrayReader(bytes), { level });
    checksumLines.push(`${await sha256Hex(bytes)}  ${entryName}`);
    includedFileNames.push(entryName);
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
    const level = PRECOMPRESSED_EXT_RE.test(entryPath) ? 0 : 6;
    await writer.add(entryPath, new Uint8ArrayReader(entry.stored.bytes), { level });
    checksumLines.push(`${await sha256Hex(entry.stored.bytes)}  ${entryPath}`);
  }

  const cleanTitle = cleanTitleOrHeadingText(input.conversation.title) || input.conversation.title;
  const warnings = Array.from(
    new Set([
      ...(input.warnings ?? []),
      ...(input.verification?.warnings ?? []),
    ]),
  );

  const exportReport = {
    exportedBy: 'ThreadVault',
    exportedAt: new Date().toISOString(),
    conversationId: input.conversation.id,
    title: cleanTitle,
    platform: input.conversation.platform,
    messageCount: input.conversation.messages.length,
    includedFiles: includedFileNames,
    assetsIncluded: zipEntries.length,
    missingAssets,
    warnings,
    extraction: input.conversation.extraction,
    verification: input.verification,
  };

  const reportBytes = new TextEncoder().encode(JSON.stringify(exportReport, null, 2));
  const reportPath = makeUniqueBundlePath('export-report.json', usedPaths);
  await writer.add(reportPath, new Uint8ArrayReader(reportBytes));
  checksumLines.push(`${await sha256Hex(reportBytes)}  ${reportPath}`);

  const readmeLines = [
    'ThreadVault Conversation Archive Bundle',
    '=======================================',
    '',
    `Title: ${cleanTitle}`,
    `Platform: ${input.conversation.platform}`,
    `Messages: ${input.conversation.messages.length}`,
    `Exported At: ${exportReport.exportedAt}`,
    '',
    'Included Export Files:',
    ...includedFileNames.map((f) => `  - ${f}`),
    '',
    `Bundled Assets: ${zipEntries.length}`,
    `Missing / External Assets: ${missingAssets.length}`,
    ...(warnings.length > 0 ? ['', 'Warnings:', ...warnings.map((w) => `  - ${w}`)] : []),
    '',
    'Integrity:',
    '  Verify archive files with: sha256sum -c checksums.sha256',
    '',
  ];
  const readmePath = makeUniqueBundlePath('README.txt', usedPaths);
  await writer.add(readmePath, new TextReader(readmeLines.join('\n')));

  if (checksumLines.length > 0) {
    const checksumPath = makeUniqueBundlePath('checksums.sha256', usedPaths);
    await writer.add(checksumPath, new TextReader(checksumLines.join('\n') + '\n'));
  }

  return writer.close();
}
