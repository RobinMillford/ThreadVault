import { BlobReader, TextWriter, Uint8ArrayWriter, ZipReader, type FileEntry } from '@zip.js/zip.js';
import type { Conversation } from '../../core/models/conversation';
import { parseOfficialChatGptExport } from './chatgpt-json';
import { isThreadVaultJson, parseThreadVaultJson } from './threadvault-json';
import { storeAssetBytes } from '../../storage/assets';
import { sanitizeFilename } from '../../utils/path';

function guessMimeFromFilename(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

export async function importArchiveZip(zipBlob: Blob): Promise<Conversation[]> {
  const reader = new ZipReader(new BlobReader(zipBlob));
  const entries = await reader.getEntries();

  try {
    const fileMap = new Map<string, FileEntry>();
    let conversationsJsonEntry: FileEntry | undefined;
    let threadVaultJsonEntry: FileEntry | undefined;

    for (const entry of entries) {
      if (entry.directory) continue;
      const fileEntry = entry as FileEntry;
      const normName = fileEntry.filename.replace(/\\/g, '/');
      const base = normName.split('/').pop()?.toLowerCase() ?? '';
      fileMap.set(normName, fileEntry);

      if (base === 'conversations.json' && !conversationsJsonEntry) {
        conversationsJsonEntry = fileEntry;
      } else if (base === 'conversation.json' && !threadVaultJsonEntry) {
        threadVaultJsonEntry = fileEntry;
      }
    }

    let conversations: Conversation[] = [];
    if (conversationsJsonEntry) {
      const text = await conversationsJsonEntry.getData(new TextWriter());
      const parsed = JSON.parse(text);
      conversations = parseOfficialChatGptExport(parsed);
    } else if (threadVaultJsonEntry) {
      const text = await threadVaultJsonEntry.getData(new TextWriter());
      const parsed = JSON.parse(text);
      if (isThreadVaultJson(parsed)) {
        conversations = [parseThreadVaultJson(parsed)];
      }
    } else {
      throw new Error('ZIP archive does not contain conversations.json or conversation.json.');
    }

    // Match binary assets inside ZIP to conversation assets by ID or filename
    for (const conv of conversations) {
      for (let i = 0; i < conv.assets.length; i++) {
        const asset = conv.assets[i]!;
        const matchedEntry = Array.from(fileMap.entries()).find(([path]) => {
          const base = path.split('/').pop() ?? '';
          return (
            base === asset.filename ||
            base.includes(asset.id) ||
            (asset.originalFilename && base === asset.originalFilename)
          );
        });

        if (matchedEntry) {
          const bytes = await matchedEntry[1].getData(new Uint8ArrayWriter());
          const actualName = sanitizeFilename(matchedEntry[0].split('/').pop() ?? asset.filename);
          const stored = await storeAssetBytes({
            id: asset.id,
            conversationId: conv.id,
            filename: actualName,
            mimeType: guessMimeFromFilename(actualName),
            bytes,
            kind: asset.kind,
            sourceUrl: asset.sourceUrl,
          });
          conv.assets[i] = stored;
        }
      }

      if (conv.extraction) {
        const remainingMissing = conv.assets.filter((a) => a.status === 'missing').length;
        conv.extraction.warnings = conv.extraction.warnings.filter(
          (w) => !w.includes('do not have inline binary data'),
        );
        if (remainingMissing > 0) {
          conv.extraction.warnings.push(
            `${remainingMissing} referenced asset(s) could not be found in the ZIP archive.`,
          );
        }
      }
    }

    return conversations;
  } finally {
    await reader.close();
  }
}
