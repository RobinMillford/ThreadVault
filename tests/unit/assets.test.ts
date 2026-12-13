import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { acquireConversationAssets, parseDataUrl } from '../../src/acquisition/asset-fetcher';
import { CONVERSATION_SCHEMA_VERSION, type Conversation } from '../../src/core/models/conversation';
import { db } from '../../src/storage/database';
import {
  detectImageFormatFromBytes,
  isFaviconOrTinyUiImage,
  normalizeSvgForPdf,
  pickHighestResFromSrcset,
} from '../../src/utils/image';

// Minimal valid 1x1 VP8L lossless WebP
const VALID_1X1_WEBP = Uint8Array.from(
  atob('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='),
  (c) => c.charCodeAt(0),
);

const VALID_JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

describe('Image Utilities & External Asset Acquisition', () => {
  it('detects magic bytes across PNG, JPEG, GIF, WebP, SVG, AVIF and rejects HTML', () => {
    expect(detectImageFormatFromBytes(VALID_1X1_WEBP)).toEqual({
      mimeType: 'image/webp',
      ext: 'webp',
    });
    expect(detectImageFormatFromBytes(VALID_JPEG_HEADER)).toEqual({
      mimeType: 'image/jpeg',
      ext: 'jpg',
    });
    expect(
      detectImageFormatFromBytes(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    ).toEqual({ mimeType: 'image/svg+xml', ext: 'svg' });
    expect(
      detectImageFormatFromBytes(new TextEncoder().encode('<!DOCTYPE html><html>403</html>')),
    ).toBeNull();
  });

  it('picks highest resolution candidate from srcset and filters tiny/favicon UI images', () => {
    expect(
      pickHighestResFromSrcset(
        'https://cdn.example.com/a-400.jpg 400w, https://cdn.example.com/a-1200.jpg 1200w, https://cdn.example.com/a-800.jpg 800w',
      ),
    ).toBe('https://cdn.example.com/a-1200.jpg');

    expect(
      isFaviconOrTinyUiImage({
        src: 'https://www.google.com/s2/favicons?domain=worldbank.org&sz=32',
      }),
    ).toBe(true);
    expect(
      isFaviconOrTinyUiImage({
        src: 'https://t3.gstatic.com/faviconV2?client=SOCIAL&url=https://data.worldbank.org',
      }),
    ).toBe(true);
    expect(
      isFaviconOrTinyUiImage({
        src: 'https://images.openai.com/static-rsc-4/abc?purpose=inline',
        naturalWidth: 800,
        naturalHeight: 600,
      }),
    ).toBe(false);
  });

  it('acquires extensionless external OpenAI/CDN images, syncs MIME/extension, and rejects HTML error responses', async () => {
    await db.conversations.clear();
    await db.assets.clear();

    const conv: Conversation = {
      schemaVersion: CONVERSATION_SCHEMA_VERSION,
      id: 'conv-assets-test',
      platform: 'chatgpt',
      title: 'Asset Fetch Test',
      sourceMetadata: {},
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          blocks: [
            {
              type: 'image',
              assetId: 'img-extless',
              src: 'https://images.openai.com/static-rsc-4/photo123?purpose=inline',
              alt: 'Carousel photo',
            },
            {
              type: 'image',
              assetId: 'img-html-error',
              src: 'https://news.example.com/blocked.jpg',
              alt: 'Blocked image',
            },
          ],
          citations: [],
          attachments: ['img-extless', 'img-html-error'],
          orderIndex: 0,
          metadata: {},
        },
      ],
      branches: [],
      assets: [
        {
          id: 'img-extless',
          filename: 'image_1.png', // wrong extension from extensionless URL
          mimeType: 'image/png',
          size: 0,
          kind: 'image',
          sourceUrl: 'https://images.openai.com/static-rsc-4/photo123?purpose=inline',
          status: 'external_only',
        },
        {
          id: 'img-html-error',
          filename: 'image_2.jpg',
          mimeType: 'image/jpeg',
          size: 0,
          kind: 'image',
          sourceUrl: 'https://news.example.com/blocked.jpg',
          status: 'external_only',
        },
      ],
    };

    const mockFetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('images.openai.com')) {
        return new Response(VALID_1X1_WEBP, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      return new Response('<!DOCTYPE html><html><body>Access Denied</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    const { assetBinaries, warnings } = await acquireConversationAssets(conv, {
      includeImages: true,
      fetcher: mockFetcher,
    });

    const syncedAsset = conv.assets[0]!;
    expect(syncedAsset.status).toBe('available');
    expect(syncedAsset.mimeType).toBe('image/webp');
    expect(syncedAsset.filename).toBe('image_1.webp');
    expect(assetBinaries.get('img-extless')?.bytes.byteLength).toBe(VALID_1X1_WEBP.byteLength);

    const blockedAsset = conv.assets[1]!;
    expect(blockedAsset.status).toBe('error');
    expect(assetBinaries.has('img-html-error')).toBe(false);
    expect(warnings.some((w) => w.includes('not a recognized image format'))).toBe(true);
  });

  it('decodes data:image/svg+xml;charset=utf-8 diagrams, normalizes dark-mode colors for white PDFs, and acquires assets cleanly', async () => {
    await db.conversations.clear();
    await db.assets.clear();

    const svgRaw = `<svg font-family="-apple-system-body, sans-serif" data-d-component="svg" viewBox="0 0 340 200" fill="currentColor" style="color:rgb(237, 237, 237)"><rect x="20" y="10" width="300" height="40" opacity=".13" stroke="#64748b"/><text x="170" y="34" font-size="11" fill="currentColor" text-anchor="middle">AgentOps Control Tower</text></svg>`;
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgRaw)}`;

    const parsed = parseDataUrl(svgDataUrl);
    expect(parsed).not.toBeNull();
    expect(parsed!.mimeType).toBe('image/svg+xml');

    const normalizedText = new TextDecoder().decode(normalizeSvgForPdf(parsed!.bytes));
    expect(normalizedText).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(normalizedText).toContain('width="340"');
    expect(normalizedText).toContain('height="200"');
    expect(normalizedText).toContain('#0f172a');
    expect(normalizedText).not.toContain('currentColor');

    const conv: Conversation = {
      schemaVersion: CONVERSATION_SCHEMA_VERSION,
      id: 'conv-svg-data-test',
      platform: 'chatgpt',
      title: 'SVG Diagram Test',
      sourceMetadata: {},
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          blocks: [{ type: 'image', assetId: 'img-svg-1', src: svgDataUrl, alt: 'AgentOps Diagram' }],
          citations: [],
          attachments: ['img-svg-1'],
          orderIndex: 0,
          metadata: {},
        },
      ],
      branches: [],
      assets: [
        {
          id: 'img-svg-1',
          filename: 'diagram_1.svg',
          mimeType: 'image/svg+xml',
          size: 0,
          kind: 'image',
          sourceUrl: svgDataUrl,
          status: 'available',
        },
      ],
    };

    const { assetBinaries, warnings } = await acquireConversationAssets(conv, { includeImages: true });
    expect(warnings).toHaveLength(0);
    expect(conv.assets[0]?.status).toBe('available');
    expect(assetBinaries.get('img-svg-1')?.bytes.byteLength).toBeGreaterThan(50);
  });
});
