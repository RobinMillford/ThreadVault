import { describe, expect, it } from 'vitest';
import { BlobReader, TextWriter, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { importHtmlArchive } from '../../src/adapters/html-import/html-importer';
import { importMarkdownArchive } from '../../src/adapters/markdown-import/markdown-importer';
import { parseOfficialChatGptExport } from '../../src/adapters/official-import/chatgpt-json';
import { parseThreadVaultJson } from '../../src/adapters/official-import/threadvault-json';
import { DEFAULT_EXPORT_SETTINGS, type ExportSettings } from '../../src/core/models/settings';
import { exportToHtml } from '../../src/exporters/html/html-exporter';
import { exportToJsonString } from '../../src/exporters/json/json-exporter';
import { exportToMarkdown } from '../../src/exporters/markdown/markdown-exporter';
import { packageZipArchive } from '../../src/exporters/zip/zip-exporter';
import type { StoredAssetRecord } from '../../src/storage/database';
import { sanitizeZipRelativePath } from '../../src/utils/path';
import { SAMPLE_CHATGPT_JSON } from '../fixtures/sample-conversations';

const ALL_BRANCH_SETTINGS: ExportSettings = {
  ...DEFAULT_EXPORT_SETTINGS,
  formats: ['markdown', 'html', 'json', 'zip'],
  advanced: {
    ...DEFAULT_EXPORT_SETTINGS.advanced,
    branchScope: 'all',
  },
};

describe('Markdown, HTML, JSON, and ZIP Exporters', () => {
  it('performs lossless JSON export and re-import round-trip', () => {
    const [original] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const { json, exportedMessageCount } = exportToJsonString(original!, ALL_BRANCH_SETTINGS);
    expect(exportedMessageCount).toBe(5);

    const reimported = parseThreadVaultJson(JSON.parse(json));
    expect(reimported.id).toBe(original!.id);
    expect(reimported.title).toBe(original!.title);
    expect(reimported.messages).toEqual(original!.messages);
    expect(reimported.branches).toEqual(original!.branches);
    expect(reimported.assets).toEqual(original!.assets);
  });

  it('exports clean Markdown with frontmatter, math, tables, code, and re-imports cleanly', () => {
    const [conv] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const { markdown, exportedMessageCount } = exportToMarkdown(conv!, ALL_BRANCH_SETTINGS);
    expect(exportedMessageCount).toBe(5);
    expect(markdown).toContain('title: "Distributed Consensus & Multilingual Research"');
    expect(markdown).toContain('```typescript');
    expect(markdown).toContain('| Leader | AppendEntries | 50ms |');
    expect(markdown).toContain('$$');

    const reimported = importMarkdownArchive(markdown, 'archive.md');
    expect(reimported.messages).toHaveLength(5);
    expect(reimported.title).toBe('Distributed Consensus & Multilingual Research');
  });

  it('exports offline HTML with KaTeX math, Shiki highlighting, TOC, search, and safe escaping', () => {
    const [conv] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const { html, exportedMessageCount } = exportToHtml(conv!, ALL_BRANCH_SETTINGS);
    expect(exportedMessageCount).toBe(5);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<math xmlns="http://www.w3.org/1998/Math/MathML"');
    expect(html).toContain('class="shiki github-light"');
    expect(html).toContain('id="tv-search"');

    const reimported = importHtmlArchive(html, 'archive.html');
    expect(reimported.messages).toHaveLength(5);
    expect(reimported.title).toBe('Distributed Consensus & Multilingual Research');
  });

  it('packages ZIP with deduplicated assets, safe paths, and export-report.json', async () => {
    const [conv] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const assetsMap = new Map<string, StoredAssetRecord>([
      [
        'file-img-001',
        {
          id: 'file-img-001',
          conversationId: conv!.id,
          filename: 'file-img-001.png',
          mimeType: 'image/png',
          size: pngBytes.byteLength,
          checksum: 'abc123',
          bytes: pngBytes,
          createdAt: new Date().toISOString(),
        },
      ],
    ]);
    conv!.assets = conv!.assets.map((a) =>
      a.id === 'file-img-001' ? { ...a, status: 'available', size: pngBytes.byteLength } : a,
    );

    const zipBlob = await packageZipArchive({
      conversation: conv!,
      files: [
        {
          format: 'markdown',
          filename: 'conversation.md',
          blob: new Blob(['# Hello'], { type: 'text/markdown' }),
        },
        {
          format: 'json',
          filename: 'conversation.json',
          blob: new Blob(['{}'], { type: 'application/json' }),
        },
      ],
      assets: assetsMap,
      includeAttachments: true,
    });

    const reader = new ZipReader(new BlobReader(zipBlob));
    const entries = await reader.getEntries();
    const names = entries.map((e) => e.filename);
    expect(names).toContain('conversation.md');
    expect(names).toContain('conversation.json');
    expect(names).toContain('images/file-img-001.png');
    expect(names).toContain('export-report.json');

    const reportEntry = entries.find((e) => !e.directory && e.filename === 'export-report.json') as FileEntry | undefined;
    const reportJson = JSON.parse(await reportEntry!.getData(new TextWriter()));
    expect(reportJson.assetsIncluded).toBe(1);
    expect(reportJson.missingAssets).toHaveLength(1);
    await reader.close();

    // Path traversal guard check
    expect(sanitizeZipRelativePath('../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeZipRelativePath('/..\\..\\secret.txt')).toBe('secret.txt');
  });
});
