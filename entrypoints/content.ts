import { extractConversationFromDocument } from '../src/adapters/chatgpt/dom-adapter';
import type { Conversation } from '../src/core/models/conversation';
import type { ExtensionMessage, ExtractResponse } from '../src/services/messages';

const MAX_SINGLE_PREFETCH_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_PREFETCH_BYTES = 20 * 1024 * 1024;

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

function captureRenderedImgViaCanvas(img: HTMLImageElement): string | null {
  try {
    if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) {
      return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    // Throws SecurityError on CORS-tainted canvases; caught cleanly
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

function isSameOriginUrl(url: string, pageOrigin: string): boolean {
  try {
    return new URL(url, pageOrigin).origin === pageOrigin;
  } catch {
    return false;
  }
}

async function prefetchAccessiblePageImages(conversation: Conversation, doc: Document): Promise<void> {
  let totalPrefetched = 0;
  const pageOrigin = window.location.origin;

  const domImgs = Array.from(doc.querySelectorAll('img')) as HTMLImageElement[];

  for (const asset of conversation.assets) {
    if (asset.kind !== 'image' || !asset.sourceUrl) continue;
    if (asset.sourceUrl.startsWith('data:')) continue;
    if (totalPrefetched >= MAX_TOTAL_PREFETCH_BYTES) break;

    const url = asset.sourceUrl;
    const isBlob = url.startsWith('blob:');
    const isSameOrigin = isSameOriginUrl(url, pageOrigin);

    // 1. Fetch blob: or same-origin URLs directly with page session cookies
    if (isBlob || isSameOrigin) {
      try {
        const resp = await fetch(url, { credentials: isSameOrigin ? 'include' : 'omit' });
        if (resp.ok) {
          const blob = await resp.blob();
          if (blob.size > 0 && blob.size <= MAX_SINGLE_PREFETCH_BYTES && totalPrefetched + blob.size <= MAX_TOTAL_PREFETCH_BYTES) {
            asset.prefetchedDataUrl = await blobToDataUrl(blob);
            totalPrefetched += blob.size;
            continue;
          }
        }
      } catch {
        // Fall through to canvas or offscreen asset fetcher
      }
    }

    // 2. Fallback to reading already-decoded CORS-clean rendered <img> pixels via canvas
    const matchingImg = domImgs.find(
      (el) => (el.currentSrc || el.getAttribute('src') || '') === url,
    );
    if (matchingImg) {
      const dataUrl = captureRenderedImgViaCanvas(matchingImg);
      if (dataUrl && dataUrl.length <= MAX_SINGLE_PREFETCH_BYTES * 1.4 && totalPrefetched + dataUrl.length <= MAX_TOTAL_PREFETCH_BYTES) {
        asset.prefetchedDataUrl = dataUrl;
        totalPrefetched += dataUrl.length;
      }
    }
  }
}

export default defineContentScript({
  matches: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  runAt: 'document_idle',
  main() {
    chrome.runtime.onMessage.addListener(
      (
        msg: ExtensionMessage,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (response: ExtractResponse) => void,
      ) => {
        if (msg?.type !== 'CONTENT_EXTRACT_CONVERSATION') {
          return false;
        }

        extractConversationFromDocument(document, window.location.href, {
          autoScrollToLoad: msg.autoScrollToLoad,
          maxScrollSteps: 360,
          scrollDelayMs: 140,
          maxScrollDurationMs: 45_000,
        })
          .then(async (conversation) => {
            if (conversation.messages.length === 0) {
              console.warn(
                '[ThreadVault:content] Extracted 0 messages from page DOM:',
                conversation.extraction?.warnings ?? [],
              );
            } else if (conversation.assets.length > 0) {
              await prefetchAccessiblePageImages(conversation, document);
            }
            sendResponse({ ok: true, conversation });
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });

        return true;
      },
    );
  },
});
