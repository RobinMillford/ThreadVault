import type { Conversation } from '../core/models/conversation';
import { parseOfficialChatGptExport } from './official-import/chatgpt-json';
import { isThreadVaultJson, parseThreadVaultJson } from './official-import/threadvault-json';
import { importArchiveZip } from './official-import/zip-archive-importer';
import { importHtmlArchive } from './html-import/html-importer';
import { importMarkdownArchive } from './markdown-import/markdown-importer';

export async function importConversationsFromFile(file: File): Promise<Conversation[]> {
  const lower = file.name.toLowerCase();

  if (lower.endsWith('.zip')) {
    return importArchiveZip(file);
  }

  const text = await file.text();

  if (lower.endsWith('.json')) {
    const parsed = JSON.parse(text) as unknown;
    if (isThreadVaultJson(parsed)) {
      return [parseThreadVaultJson(parsed)];
    }
    return parseOfficialChatGptExport(parsed);
  }

  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    return [importHtmlArchive(text, file.name)];
  }

  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return [importMarkdownArchive(text, file.name)];
  }

  // Try JSON sniff as fallback
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isThreadVaultJson(parsed)) return [parseThreadVaultJson(parsed)];
    return parseOfficialChatGptExport(parsed);
  } catch {
    throw new Error(`Unsupported file format: ${file.name}. Supported: .json, .zip, .html, .md`);
  }
}
