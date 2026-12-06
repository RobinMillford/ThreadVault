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
import { exportToPdf } from '../../src/exporters/pdf/pdf-exporter';
import { LocalTypstEngine } from '../../src/exporters/pdf/typst-compiler';
import { packageZipArchive } from '../../src/exporters/zip/zip-exporter';
import { verifyExportOutputs } from '../../src/services/verification';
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

  it('maintains relative asset path parity across Markdown, non-standalone HTML, and deduplicated ZIP entries with clean prose & HTML sanitization', async () => {
    const [baseConv] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const conv = structuredClone(baseConv!);
    conv.title = '☑ Parity Archive';
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    // Add duplicate checksum image & external-only missing image + stray glyphs / currency escaping / untrusted <script>
    conv.assets = [
      {
        id: 'img-a',
        filename: 'photo.png',
        mimeType: 'image/png',
        size: pngBytes.byteLength,
        checksum: 'samehash',
        kind: 'image',
        sourceUrl: 'https://cdn.example.com/a.png',
        status: 'available',
      },
      {
        id: 'img-dup',
        filename: 'photo_copy.png',
        mimeType: 'image/png',
        size: pngBytes.byteLength,
        checksum: 'samehash',
        kind: 'image',
        sourceUrl: 'https://cdn.example.com/dup.png',
        status: 'available',
      },
      {
        id: 'img-ext',
        filename: 'missing.png',
        mimeType: 'image/png',
        size: 0,
        kind: 'image',
        sourceUrl: 'https://cdn.example.com/external.png',
        status: 'external_only',
      },
    ];

    conv.messages[0]!.blocks = [
      {
        type: 'paragraph',
        inlines: [
          { type: 'text', text: '☑ Budget grew from \\$456.3 billion <script>alert(1)</script>' },
        ],
      },
      {
        type: 'image',
        assetId: 'img-a',
        src: 'https://cdn.example.com/a.png',
        alt: 'Photo A',
      },
      {
        type: 'image',
        assetId: 'img-dup',
        src: 'https://cdn.example.com/dup.png',
        alt: 'Photo Dup',
      },
      {
        type: 'image',
        assetId: 'img-ext',
        src: 'https://cdn.example.com/external.png',
        alt: 'Photo Ext',
      },
    ];
    conv.messages[0]!.citations = [
      { id: 'c1', index: 1, title: 'Prothomalo+1', url: 'https://prothomalo.com' },
    ];

    const assetBinaries = new Map<string, StoredAssetRecord>([
      [
        'img-a',
        {
          id: 'img-a',
          conversationId: conv.id,
          filename: 'photo.png',
          mimeType: 'image/png',
          size: pngBytes.byteLength,
          checksum: 'samehash',
          bytes: pngBytes,
          createdAt: new Date().toISOString(),
        },
      ],
      [
        'img-dup',
        {
          id: 'img-dup',
          conversationId: conv.id,
          filename: 'photo_copy.png',
          mimeType: 'image/png',
          size: pngBytes.byteLength,
          checksum: 'samehash',
          bytes: pngBytes,
          createdAt: new Date().toISOString(),
        },
      ],
    ]);

    const { markdown } = exportToMarkdown(conv, ALL_BRANCH_SETTINGS, assetBinaries);
    expect(markdown).toContain('title: "Parity Archive"');
    expect(markdown).toContain('![Photo A](./images/photo.png)');
    // Checksum-deduplicated second image resolves to the same canonical ZIP relative path
    expect(markdown).toContain('![Photo Dup](./images/photo.png)');
    // Unbundled external image falls back to its URL instead of broken local path
    expect(markdown).toContain('![Photo Ext](https://cdn.example.com/external.png)');
    expect(markdown).toContain('$456.3 billion');
    expect(markdown).not.toContain('\\$456.3');
    expect(markdown).not.toContain('☑');
    expect(markdown).toContain('- [Prothomalo](https://prothomalo.com)');
    expect(markdown).not.toContain('Prothomalo+1');

    const nonStandaloneHtmlSettings: ExportSettings = {
      ...ALL_BRANCH_SETTINGS,
      html: { ...ALL_BRANCH_SETTINGS.html, standalone: false },
    };
    const { html } = exportToHtml(conv, nonStandaloneHtmlSettings, assetBinaries);
    expect(html).toContain('src="./images/photo.png"');
    expect(html).toContain('src="https://cdn.example.com/external.png"');
    expect(html).toContain('tv-collapse-btn');
    expect(html).toContain('tv-collapse-all');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('Prothomalo+1');

    const zipBlob = await packageZipArchive({
      conversation: conv,
      files: [
        { format: 'markdown', filename: 'conversation.md', blob: new Blob([markdown]) },
        { format: 'html', filename: 'conversation.html', blob: new Blob([html]) },
      ],
      assets: assetBinaries,
      includeAttachments: true,
    });
    const reader = new ZipReader(new BlobReader(zipBlob));
    const zipNames = (await reader.getEntries()).map((e) => e.filename);
    await reader.close();
    expect(zipNames).toContain('images/photo.png');
    expect(zipNames).not.toContain('images/photo_copy.png');
  });

  it('exports only selected messages (assistant-only or custom exclusions) cleanly across PDF, Markdown, HTML, JSON, and verification', async () => {
    const [conv] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const filteredSettings: ExportSettings = {
      ...DEFAULT_EXPORT_SETTINGS,
      formats: ['pdf', 'markdown', 'html', 'json'],
      advanced: {
        ...DEFAULT_EXPORT_SETTINGS.advanced,
        branchScope: 'active',
        roleFilter: 'assistant',
        excludedMessageIds: ['msg-2'],
      },
    };

    const md = exportToMarkdown(conv!, filteredSettings);
    const html = exportToHtml(conv!, filteredSettings);
    const json = exportToJsonString(conv!, filteredSettings);
    const pdf = await exportToPdf({
      jobId: 'msg-filter-test',
      conversation: conv!,
      settings: filteredSettings,
      engine: new LocalTypstEngine(),
    });

    expect(md.exportedMessageCount).toBe(1);
    expect(html.exportedMessageCount).toBe(1);
    expect(json.exportedMessageCount).toBe(1);
    expect(pdf.exportedMessageCount).toBe(1);

    const parsedJson = JSON.parse(json.json) as { messages: Array<{ id: string }>; assets: Array<{ id: string }> };
    expect(parsedJson.messages.map((m) => m.id)).toEqual(['msg-4a']);
    expect(parsedJson.assets.map((a) => a.id)).toEqual(['file-img-001']);
    expect(md.markdown).not.toContain('Raft Overview');
    expect(html.html).not.toContain('Raft Overview');

    const verification = await verifyExportOutputs({
      conversation: conv!,
      settings: filteredSettings,
      exportedCounts: {
        pdf: pdf.exportedMessageCount,
        markdown: md.exportedMessageCount,
        html: html.exportedMessageCount,
        json: json.exportedMessageCount,
      },
      pdfBytes: pdf.pdfBytes,
      markdownText: md.markdown,
      htmlText: html.html,
      jsonText: json.json,
    });

    expect(verification.passed).toBe(true);
  });
});
