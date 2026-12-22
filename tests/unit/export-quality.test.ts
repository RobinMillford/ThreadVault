import { describe, expect, it } from 'vitest';
import { BlobReader, TextWriter, ZipReader, type FileEntry } from '@zip.js/zip.js';
import {
  cleanCitationLabel,
  cleanExtractedProseText,
  cleanGluedFileBadges,
  deduplicateCitationsAgainstBody,
} from '../../src/core/normalization/html-parser';
import { extractConciseMessageTitleSnippet } from '../../src/core/normalization/markdown-parser';
import type { Conversation } from '../../src/core/models/conversation';
import { DEFAULT_EXPORT_SETTINGS, type ExportSettings } from '../../src/core/models/settings';
import { exportToHtml } from '../../src/exporters/html/html-exporter';
import { exportToMarkdown } from '../../src/exporters/markdown/markdown-exporter';
import { buildCoverAndTocTypst, renderMessageToTypst } from '../../src/exporters/pdf/typst-builder';
import { packageZipArchive } from '../../src/exporters/zip/zip-exporter';
import type { StoredAssetRecord } from '../../src/storage/database';
import { detectImageDimensions } from '../../src/utils/image';
import { clipAtWordBoundary, formatReadableDate } from '../../src/exporters/pdf/templates';

function makePngWithSize(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

describe('Export quality & normalization improvements', () => {
  it('cleans glued uppercase file-type pill badges without touching normal filenames', () => {
    expect(cleanGluedFileBadges('Transcript_semesterwise_Marksheet.pdfPDF')).toBe(
      'Transcript_semesterwise_Marksheet.pdf',
    );
    expect(
      cleanGluedFileBadges('Declaration.pdfPDFPassport_compressed.pdfPDF'),
    ).toBe('Declaration.pdf, Passport_compressed.pdf');
    expect(cleanGluedFileBadges('report.docxDOCX')).toBe('report.docx');
    expect(cleanExtractedProseText('Check file.pdfPDF and \\$120')).toBe(
      'Check file.pdf and $120',
    );
    expect(cleanGluedFileBadges('normal.pdf and https://example.com/a.pdf/view')).toBe(
      'normal.pdf and https://example.com/a.pdf/view',
    );
  });

  it('normalizes citation labels and deduplicates URLs already linked inline', () => {
    expect(cleanCitationLabel('Federal Foreign Office+1')).toBe('Federal Foreign Office');
    expect(cleanCitationLabel('Institute of Computer Science +2')).toBe(
      'Institute of Computer Science',
    );
    const deduped = deduplicateCitationsAgainstBody(
      [
        { id: 'c1', index: 1, title: 'Already Linked', url: 'https://example.org/docs/' },
        { id: 'c2', index: 2, title: 'Extra Source', url: 'https://other.org/guide' },
      ],
      [
        {
          type: 'paragraph',
          inlines: [
            { type: 'link', text: 'Docs', href: 'https://EXAMPLE.ORG/docs' },
          ],
        },
      ],
    );
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.title).toBe('Extra Source');
  });

  it('uses image alt text for ToC snippets when no prose is present', () => {
    const snippet = extractConciseMessageTitleSnippet(
      {
        blocks: [{ type: 'image', src: 'https://example.com/s.png', alt: 'VIDEX Contact Screenshot' }],
        rawText: '',
      },
      56,
    );
    expect(snippet).toBe('Image: VIDEX Contact Screenshot');
  });

  it('detects PNG/GIF dimensions and scales tall scrolling screenshots legibly in Typst', () => {
    const tallPng = makePngWithSize(400, 1200);
    expect(detectImageDimensions(tallPng)).toEqual({ width: 400, height: 1200 });

    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x03, 0x58, 0x02]);
    expect(detectImageDimensions(gif)).toEqual({ width: 800, height: 600 });

    const typ = renderMessageToTypst({
      msg: {
        id: 'm_tall',
        role: 'user',
        orderIndex: 0,
        blocks: [{ type: 'image', assetId: 'img-tall', src: 'https://example.com/tall.png', alt: 'Full page' }],
        rawText: '',
        citations: [],
        attachments: [],
        metadata: {},
      },
      displayIndex: 1,
      settings: DEFAULT_EXPORT_SETTINGS.pdf,
      shadowAssets: new Map([['img-tall', '/assets/tall.png']]),
      shadowDims: new Map([['img-tall', { width: 400, height: 1200 }]]),
      assetsMeta: [],
    });
    expect(typ).toContain('height: 44em');
    expect(typ).toContain('width: 78%');
  });

  it('formats PDF cover metadata without a dangling pipe and clips headers at word boundaries', () => {
    expect(formatReadableDate('2026-12-21T17:01:21.041Z')).toBe('Dec 21, 2026');
    expect(clipAtWordBoundary('Alpha beta gamma delta epsilon', 18)).toBe('Alpha beta gamma…');

    const conv: Conversation = {
      schemaVersion: '1.0',
      id: 'c1',
      platform: 'chatgpt',
      title: 'Passport Form Declaration.pdfPDF',
      updatedAt: '2026-12-21T17:01:21.041Z',
      sourceMetadata: {},
      messages: [],
      branches: [],
      assets: [],
    };
    const typ = buildCoverAndTocTypst({
      conversation: conv,
      messageCount: 1,
      settings: { ...DEFAULT_EXPORT_SETTINGS.pdf, generateToc: false },
    });
    expect(typ).toContain('Dec 21, 2026');
    expect(typ).not.toContain('2026-12-21T17:01:21.041Z');
    expect(typ).not.toContain('#linebreak() #h');
    expect(typ).not.toContain('.pdfPDF');
  });

  it('deduplicates citations and removes duplicate timestamps in Markdown & adds role filters in HTML', () => {
    const conv: Conversation = {
      schemaVersion: '1.0',
      id: 'c2',
      platform: 'chatgpt',
      title: 'Visa Form Help',
      sourceMetadata: {},
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          orderIndex: 0,
          timestamp: '2026-12-21T10:00:00Z',
          blocks: [
            {
              type: 'paragraph',
              inlines: [
                { type: 'text', text: 'See ' },
                { type: 'link', text: 'Official Guide', href: 'https://diplo.example/guide' },
              ],
            },
          ],
          rawText: 'See Official Guide',
          citations: [
            { id: 'c1', index: 1, title: 'Official Guide+1', url: 'https://diplo.example/guide' },
            { id: 'c2', index: 2, title: 'Extra FAQ+2', url: 'https://diplo.example/faq' },
          ],
          attachments: [],
          metadata: {},
        },
      ],
      branches: [],
      assets: [],
    };
    const settings: ExportSettings = {
      ...DEFAULT_EXPORT_SETTINGS,
      markdown: { ...DEFAULT_EXPORT_SETTINGS.markdown, includeTimestamps: true },
    };
    const { markdown } = exportToMarkdown(conv, settings);
    expect(markdown).not.toContain('## [1] Assistant (2026-12-21T10:00:00Z)');
    expect(markdown).toContain('*Timestamp: 2026-12-21T10:00:00Z*');
    expect(markdown).not.toContain('Official Guide+1');
    expect(markdown).toContain('[Extra FAQ](https://diplo.example/faq)');

    const { html } = exportToHtml(conv, settings);
    expect(html).toContain('data-role-filter="user"');
    expect(html).toContain('data-role-filter="assistant"');
    expect(html).not.toContain('Extra FAQ+2');
  });

  it('adds README.txt and checksums.sha256 to ZIP archives', async () => {
    const conv: Conversation = {
      schemaVersion: '1.0',
      id: 'c3',
      platform: 'chatgpt',
      title: 'Archive.pdfPDF',
      sourceMetadata: {},
      messages: [],
      branches: [],
      assets: [
        {
          id: 'img-1',
          filename: 'pic.png',
          mimeType: 'image/png',
          size: 8,
          kind: 'image',
          status: 'available',
        },
      ],
    };
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 0x0a, 0x1a, 0x0a]);
    const assetsMap = new Map<string, StoredAssetRecord>([
      [
        'img-1',
        {
          id: 'img-1',
          conversationId: 'c3',
          filename: 'pic.png',
          mimeType: 'image/png',
          size: pngBytes.byteLength,
          checksum: 'deadbeef',
          bytes: pngBytes,
          createdAt: '2026-12-21T10:00:00Z',
        },
      ],
    ]);
    const zipBlob = await packageZipArchive({
      conversation: conv,
      files: [{ format: 'markdown', filename: 'chat.md', blob: new Blob(['# Hi'], { type: 'text/markdown' }) }],
      assets: assetsMap,
      includeAttachments: true,
    });

    const reader = new ZipReader(new BlobReader(zipBlob));
    const entries = await reader.getEntries();
    const names = entries.map((e) => e.filename);
    expect(names).toContain('README.txt');
    expect(names).toContain('checksums.sha256');
    const checksumEntry = entries.find((e) => !e.directory && e.filename === 'checksums.sha256') as FileEntry;
    const checksumText = await checksumEntry.getData(new TextWriter());
    expect(checksumText).toContain('chat.md');
    expect(checksumText).toContain('images/pic.png');
    await reader.close();
  });
});
