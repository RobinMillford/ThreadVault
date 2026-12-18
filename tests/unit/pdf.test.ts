import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { acquireConversationAssets } from '../../src/acquisition/asset-fetcher';
import { parseOfficialChatGptExport } from '../../src/adapters/official-import/chatgpt-json';
import { DEFAULT_EXPORT_SETTINGS, type ExportSettings, type PdfTemplate } from '../../src/core/models/settings';
import { exportToPdf } from '../../src/exporters/pdf/pdf-exporter';
import { LocalTypstEngine } from '../../src/exporters/pdf/typst-compiler';
import { verifyExportOutputs } from '../../src/services/verification';
import type { StoredAssetRecord } from '../../src/storage/database';
import { generateSyntheticConversation } from '../../scripts/generate-fixtures';
import { SAMPLE_CHATGPT_JSON } from '../fixtures/sample-conversations';

// Valid 1x1 red PNG
const VALID_1X1_PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

const sharedEngine = new LocalTypstEngine();

describe('Typst PDF Engine & Chunked Assembler', () => {
  it('renders all 4 PDF templates with embedded PNG image, math, tables, multilingual text, and clickable links', async () => {
    const [conv] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const assetBinaries = new Map<string, StoredAssetRecord>([
      [
        'file-img-001',
        {
          id: 'file-img-001',
          conversationId: conv!.id,
          filename: 'file-img-001.png',
          mimeType: 'image/png',
          size: VALID_1X1_PNG.byteLength,
          checksum: 'png1x1',
          bytes: VALID_1X1_PNG,
          createdAt: new Date().toISOString(),
        },
      ],
    ]);

    const templates: PdfTemplate[] = ['classic', 'academic', 'compact', 'developer'];
    for (const template of templates) {
      const settings: ExportSettings = {
        ...DEFAULT_EXPORT_SETTINGS,
        pdf: {
          ...DEFAULT_EXPORT_SETTINGS.pdf,
          template,
        },
      };

      const res = await exportToPdf({
        jobId: `test-${template}`,
        conversation: conv!,
        settings,
        assetBinaries,
        engine: sharedEngine,
      });

      expect(res.mode).toBe('single');
      expect(res.pageCount).toBeGreaterThanOrEqual(2);
      expect(res.outlineCount).toBeGreaterThanOrEqual(4);
      expect(res.exportedMessageCount).toBe(4);

      const report = await verifyExportOutputs({
        conversation: conv!,
        settings,
        exportedCounts: { pdf: res.exportedMessageCount },
        pdfBytes: res.pdfBytes,
      });
      expect(report.passed).toBe(true);
      expect(report.pdfVerifiedTextChars).toBeGreaterThan(50);
    }
  });

  it('compiles chunked PDF and reconstructs outlines + clickable TOC links across chunks', async () => {
    const conv = generateSyntheticConversation({
      messageCount: 30,
      includeCodeEvery: 5,
      includeTableEvery: 10,
      includeMathEvery: 6,
      includeMultilingualEvery: 10,
    });

    const settings: ExportSettings = {
      ...DEFAULT_EXPORT_SETTINGS,
      advanced: {
        ...DEFAULT_EXPORT_SETTINGS.advanced,
        chunkSizeMessages: 10,
      },
    };

    const res = await exportToPdf({
      jobId: 'chunked-test-30',
      conversation: conv,
      settings,
      engine: sharedEngine,
      forceChunked: true,
    });

    expect(res.mode).toBe('chunked');
    expect(res.exportedMessageCount).toBe(30);
    expect(res.pageCount).toBeGreaterThanOrEqual(5);
    // 1 TOC outline + 30 message outlines = 31
    expect(res.outlineCount).toBe(31);

    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(res.pdfBytes), verbosity: 0 });
    const pdf = await loadingTask.promise;
    const outline = await pdf.getOutline();
    expect(outline).not.toBeNull();
    expect(outline!.length).toBe(31);

    // Verify page 1 TOC contains internal Dest link annotations (not broken local URLs)
    const p1 = await pdf.getPage(1);
    const p1Annots = await p1.getAnnotations();
    const internalJumpLinks = p1Annots.filter((a) => a.subtype === 'Link' && a.dest && !a.url);
    expect(internalJumpLinks.length).toBeGreaterThan(0);

    await loadingTask.destroy();
  });

  it('renders currency $ without backslash escaping, strips stray ☑ glyphs, and embeds WebP bytes even if original filename had .png', async () => {
    const valid1x1Webp = Uint8Array.from(
      atob('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='),
      (c) => c.charCodeAt(0),
    );
    const conv = generateSyntheticConversation({ messageCount: 1 });
    conv.messages[0] = {
      id: 'msg-currency-webp',
      role: 'assistant',
      blocks: [
        {
          type: 'paragraph',
          inlines: [
            { type: 'text', text: '☑ Revenue grew from \\$456.3 billion to \\$2,597 per user, and ' },
            { type: 'math', latex: 'E = m c^2' },
            { type: 'text', text: '.' },
          ],
        },
        {
          type: 'image',
          assetId: 'webp-img-1',
          src: 'https://images.openai.com/static-rsc-4/test?purpose=inline',
          alt: 'Chart photo',
        },
      ],
      rawText: '☑ Revenue grew from \\$456.3 billion to \\$2,597 per user.',
      citations: [],
      attachments: ['webp-img-1'],
      orderIndex: 0,
      metadata: {},
    };
    conv.assets = [
      {
        id: 'webp-img-1',
        filename: 'image_1.png', // deliberately mismatched filename extension
        mimeType: 'image/webp',
        size: valid1x1Webp.byteLength,
        kind: 'image',
        sourceUrl: 'https://images.openai.com/static-rsc-4/test?purpose=inline',
        status: 'available',
      },
    ];
    conv.branches = [
      {
        id: 'main',
        name: 'Main',
        rootMessageId: 'msg-currency-webp',
        leafMessageId: 'msg-currency-webp',
        messageIds: ['msg-currency-webp'],
        isDefault: true,
      },
    ];

    const assetBinaries = new Map<string, StoredAssetRecord>([
      [
        'webp-img-1',
        {
          id: 'webp-img-1',
          conversationId: conv.id,
          filename: 'image_1.png',
          mimeType: 'image/webp',
          size: valid1x1Webp.byteLength,
          checksum: 'webp1x1',
          bytes: valid1x1Webp,
          createdAt: new Date().toISOString(),
        },
      ],
    ]);

    const res = await exportToPdf({
      jobId: 'currency-webp-test',
      conversation: conv,
      settings: DEFAULT_EXPORT_SETTINGS,
      assetBinaries,
      engine: sharedEngine,
    });

    expect(res.pdfBytes.byteLength).toBeGreaterThan(1000);

    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(res.pdfBytes), verbosity: 0 });
    const pdf = await loadingTask.promise;
    let allText = '';
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      allText += tc.items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
    }
    await loadingTask.destroy();

    expect(allText).toContain('$456.3 billion');
    expect(allText).toContain('$2,597');
    expect(allText).not.toContain('\\$456.3');
    expect(allText).not.toContain('\\$2,597');
    expect(allText).not.toContain('☑');
  });

  it('keeps TOC titles concise without image alt concatenation, strips +1 pills in citations, and renders photo strips + multi-column tables cleanly', async () => {
    const valid1x1Webp = Uint8Array.from(
      atob('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='),
      (c) => c.charCodeAt(0),
    );
    const conv = generateSyntheticConversation({ messageCount: 1 });
    conv.title = '☑ hello tell me about bangladesh';
    conv.messages[0] = {
      id: 'msg-toc-strip-table',
      role: 'assistant',
      blocks: [
        {
          type: 'image',
          assetId: 'strip-img-1',
          src: 'https://images.openai.com/static-rsc-4/flag?purpose=inline',
          alt: 'Flag of Bangladesh waving in the wind against white cloudy blue sky',
        },
        {
          type: 'image',
          assetId: 'strip-img-2',
          src: 'https://images.openai.com/static-rsc-4/dhaka?purpose=inline',
          alt: 'Dhaka city skyline aerial photograph',
        },
        {
          type: 'heading',
          level: 2,
          inlines: [{ type: 'text', text: '🇧🇩 Bangladesh – An Overview' }],
        },
        {
          type: 'table',
          headers: [
            [{ type: 'text', text: 'Category' }],
            [{ type: 'text', text: 'Information' }],
          ],
          rows: [
            [
              [{ type: 'text', text: 'Capital' }],
              [{ type: 'text', text: 'Dhaka, the largest city and economic hub' }],
            ],
          ],
        },
      ],
      rawText: 'Flag of Bangladesh waving in the wind against white cloudy blue sky Bangladesh – An Overview',
      citations: [
        {
          id: 'cit_1',
          index: 1,
          title: 'Prothomalo+1',
          url: 'https://www.prothomalo.com',
        },
      ],
      attachments: ['strip-img-1', 'strip-img-2'],
      orderIndex: 0,
      metadata: {},
    };
    conv.assets = [
      {
        id: 'strip-img-1',
        filename: 'flag.webp',
        mimeType: 'image/webp',
        size: valid1x1Webp.byteLength,
        kind: 'image',
        sourceUrl: 'https://images.openai.com/static-rsc-4/flag?purpose=inline',
        status: 'available',
      },
      {
        id: 'strip-img-2',
        filename: 'dhaka.webp',
        mimeType: 'image/webp',
        size: valid1x1Webp.byteLength,
        kind: 'image',
        sourceUrl: 'https://images.openai.com/static-rsc-4/dhaka?purpose=inline',
        status: 'available',
      },
    ];
    conv.branches = [
      {
        id: 'main',
        name: 'Main',
        rootMessageId: 'msg-toc-strip-table',
        leafMessageId: 'msg-toc-strip-table',
        messageIds: ['msg-toc-strip-table'],
        isDefault: true,
      },
    ];

    const assetBinaries = new Map<string, StoredAssetRecord>([
      [
        'strip-img-1',
        {
          id: 'strip-img-1',
          conversationId: conv.id,
          filename: 'flag.webp',
          mimeType: 'image/webp',
          size: valid1x1Webp.byteLength,
          checksum: 's1',
          bytes: valid1x1Webp,
          createdAt: new Date().toISOString(),
        },
      ],
      [
        'strip-img-2',
        {
          id: 'strip-img-2',
          conversationId: conv.id,
          filename: 'dhaka.webp',
          mimeType: 'image/webp',
          size: valid1x1Webp.byteLength,
          checksum: 's2',
          bytes: valid1x1Webp,
          createdAt: new Date().toISOString(),
        },
      ],
    ]);

    const res = await exportToPdf({
      jobId: 'toc-strip-table-test',
      conversation: conv,
      settings: DEFAULT_EXPORT_SETTINGS,
      assetBinaries,
      engine: sharedEngine,
    });

    expect(res.pdfBytes.byteLength).toBeGreaterThan(1000);

    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(res.pdfBytes), verbosity: 0 });
    const pdf = await loadingTask.promise;
    const outline = await pdf.getOutline();
    expect(outline?.[0]?.title).toBe('#1 Assistant: Bangladesh – An Overview');

    let allText = '';
    let categoryX = -1;
    let infoX = -1;
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      for (const it of tc.items) {
        if ('str' in it) {
          if (it.str.trim() === 'Category') categoryX = it.transform[4];
          if (it.str.trim() === 'Information') infoX = it.transform[4];
        }
      }
      allText += tc.items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
    }
    await loadingTask.destroy();

    expect(categoryX).toBeGreaterThan(0);
    expect(infoX).toBeGreaterThan(categoryX + 40);
    expect(allText).not.toContain('Prothomalo+1');
    expect(allText).toContain('Prothomalo');
    expect(allText).not.toContain('☑');
  });

  it('clamps oversized conversation titles on cover Page 1 so TOC stays on Page 1 alongside math blocks', async () => {
    const hugeTitle = Array.from({ length: 100 }, (_, i) => `overflowtoken${i}`).join(' ');
    const baseConv = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON)[0]!;
    const conv = {
      ...baseConv,
      id: 'oversized-cover-title',
      title: hugeTitle,
      activeBranchId: undefined,
      branches: [],
      messages: [
        {
          id: 'm1',
          orderIndex: 0,
          role: 'user' as const,
          authorRole: 'user',
          blocks: [
            {
              type: 'paragraph' as const,
              inlines: [
                { type: 'text' as const, text: 'The pipe is ' },
                { type: 'text' as const, text: 'frozen', bold: true },
              ],
            },
          ],
          citations: [],
          attachments: [],
          metadata: {},
        },
        {
          id: 'm2',
          orderIndex: 1,
          role: 'assistant' as const,
          authorRole: 'assistant',
          blocks: [
            {
              type: 'paragraph' as const,
              inlines: [
                { type: 'text' as const, text: 'Inline ' },
                { type: 'math' as const, latex: 'N_c K_1', display: false },
              ],
            },
            {
              type: 'math' as const,
              latex: 'f_{\\max}(e) = \\frac{c_{\\min}}{d_{\\max}}',
              display: true,
            },
          ],
          citations: [],
          attachments: [],
          metadata: {},
        },
      ],
    };

    const res = await exportToPdf({
      jobId: 'cover-clamp-test',
      conversation: conv,
      settings: DEFAULT_EXPORT_SETTINGS,
      engine: sharedEngine,
    });

    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(res.pdfBytes), verbosity: 0 });
    const pdf = await loadingTask.promise;
    const page1 = await pdf.getPage(1);
    const page1Tc = await page1.getTextContent();
    const page1Text = page1Tc.items.map((it) => ('str' in it ? it.str : '')).join(' ');
    await loadingTask.destroy();

    expect(page1Text).toContain('THREADVAULT CONVERSATION ARCHIVE');
    expect(page1Text).toContain('Table of Contents');
    expect(page1Text).not.toContain('overflowtoken99');
  });

  it('embeds data:image/svg+xml;charset=utf-8 ChatGPT dark-mode diagrams into Typst PDF without fallback warnings', async () => {
    const svgRaw = `<svg font-family="-apple-system-body, ui-sans-serif, sans-serif" data-d-component="svg" viewBox="0 0 340 200" fill="currentColor" style="color:rgb(237, 237, 237)"><rect x="20" y="10" width="300" height="40" opacity=".13" stroke="#64748b"/><text x="170" y="34" font-size="11" font-weight="600" fill="currentColor" text-anchor="middle">User / Task Request</text><rect x="20" y="70" width="300" height="45" opacity=".12" stroke="#8b5cf6"/><text x="170" y="96" font-size="12" font-weight="600" fill="currentColor" text-anchor="middle">AgentOps Control Tower</text></svg>`;
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgRaw)}`;
    const baseConv = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON)[0]!;
    const conv = {
      ...baseConv,
      id: 'pdf-svg-diagram-test',
      title: 'AgentOps Architecture',
      activeBranchId: undefined,
      branches: [],
      messages: [
        {
          id: 'm1',
          orderIndex: 0,
          role: 'assistant' as const,
          authorRole: 'assistant',
          blocks: [
            { type: 'image' as const, assetId: 'svg-diag-1', src: svgDataUrl, alt: 'AgentOps Diagram' },
          ],
          citations: [],
          attachments: ['svg-diag-1'],
          metadata: {},
        },
      ],
      assets: [
        {
          id: 'svg-diag-1',
          filename: 'image_1.svg',
          mimeType: 'image/svg+xml',
          size: 0,
          kind: 'image' as const,
          sourceUrl: svgDataUrl,
          status: 'available' as const,
        },
      ],
    };

    const { assetBinaries, warnings } = await acquireConversationAssets(conv, { includeImages: true });
    expect(warnings).toHaveLength(0);

    const res = await exportToPdf({
      jobId: 'svg-embed-pdf-test',
      conversation: conv,
      settings: DEFAULT_EXPORT_SETTINGS,
      assetBinaries,
      engine: sharedEngine,
    });

    expect(res.pdfBytes.byteLength).toBeGreaterThan(2000);
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(res.pdfBytes), verbosity: 0 });
    const pdf = await loadingTask.promise;
    let allText = '';
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      allText += tc.items.map((it) => ('str' in it ? it.str : '')).join(' ') + '\n';
    }
    await loadingTask.destroy();

    expect(allText).not.toContain('Image unavailable locally');
    expect(allText).not.toContain('data:image/svg+xml');
    expect(allText).toContain('AgentOps Control Tower');
  });

  it('compiles PDF cleanly when prose or math contains shell/multi-letter identifiers like $ollama$, $E_{total}$, or unbalanced parens', async () => {
    const baseConv = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON)[0]!;
    const conv = {
      ...baseConv,
      id: 'pdf-ollama-math-test',
      title: 'Local LLM Setup with Ollama',
      activeBranchId: undefined,
      branches: [],
      messages: [
        {
          id: 'm1',
          orderIndex: 0,
          role: 'user' as const,
          authorRole: 'user',
          blocks: [
            {
              type: 'paragraph' as const,
              inlines: [
                { type: 'text' as const, text: 'Run ' },
                { type: 'math' as const, latex: 'ollama' },
                { type: 'text' as const, text: ' and check ' },
                { type: 'math' as const, latex: 'E_{total} = P_{in} - P_{loss}' },
                { type: 'text' as const, text: ' and ' },
                { type: 'math' as const, latex: 'f(x + \\$5' },
              ],
            },
          ],
          citations: [],
          attachments: [],
          metadata: {},
        },
      ],
      assets: [],
    };

    const res = await exportToPdf({
      jobId: 'ollama-math-test',
      conversation: conv,
      settings: DEFAULT_EXPORT_SETTINGS,
      engine: sharedEngine,
    });

    expect(res.pdfBytes.byteLength).toBeGreaterThan(1000);
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(res.pdfBytes), verbosity: 0 });
    const pdf = await loadingTask.promise;
    const page1 = await pdf.getPage(1);
    const tc = await page1.getTextContent();
    const text = tc.items.map((it) => ('str' in it ? it.str : '')).join(' ');
    await loadingTask.destroy();
    expect(text).toContain('ollama');
  });
});
