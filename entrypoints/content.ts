import { extractConversationFromDocument } from '../src/adapters/chatgpt/dom-adapter';
import { extractConversationViaLiveApi } from '../src/adapters/chatgpt/live-api-adapter';
import type { Conversation } from '../src/core/models/conversation';
import type { ExtensionMessage, ExtractResponse } from '../src/services/messages';
import { getExtensionApi } from '../src/utils/ext-api';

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

async function prefetchAccessiblePageImages(
  conversation: Conversation,
  doc: Document,
  eagerCache: Map<string, string>,
  pendingEager: Promise<void>[],
): Promise<void> {
  if (pendingEager.length > 0) {
    await Promise.allSettled(pendingEager);
  }

  let totalPrefetched = 0;
  for (const dataUrl of eagerCache.values()) {
    totalPrefetched += dataUrl.length;
  }
  const pageOrigin = window.location.origin;

  const domImgs = Array.from(doc.querySelectorAll('img')) as HTMLImageElement[];

  for (const asset of conversation.assets) {
    if (asset.kind !== 'image' || !asset.sourceUrl) continue;
    if (asset.sourceUrl.startsWith('data:')) continue;

    const cached = eagerCache.get(asset.sourceUrl);
    if (cached) {
      asset.prefetchedDataUrl = cached;
      continue;
    }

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
    const ext = getExtensionApi();
    if (!ext) return;

    ext.runtime.onMessage.addListener(
      (
        msg: ExtensionMessage,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (response: ExtractResponse) => void,
      ) => {
        if (msg?.type !== 'CONTENT_EXTRACT_CONVERSATION') {
          return false;
        }

        const eagerCache = new Map<string, string>();
        const eagerStarted = new Set<string>();
        const pendingEager: Promise<void>[] = [];
        let eagerTotalBytes = 0;
        const pageOrigin = window.location.origin;

        const onImageObserved = (url: string, liveImg?: HTMLImageElement) => {
          if (!url || url.startsWith('data:') || eagerStarted.has(url)) return;
          if (eagerTotalBytes >= MAX_TOTAL_PREFETCH_BYTES) return;
          const isBlob = url.startsWith('blob:');
          const isSameOrigin = isSameOriginUrl(url, pageOrigin);
          if (!isBlob && !isSameOrigin && !liveImg) return;

          eagerStarted.add(url);
          const task = (async () => {
            if (isBlob || isSameOrigin) {
              try {
                const resp = await fetch(url, { credentials: isSameOrigin ? 'include' : 'omit' });
                if (resp.ok) {
                  const blob = await resp.blob();
                  if (
                    blob.size > 0 &&
                    blob.size <= MAX_SINGLE_PREFETCH_BYTES &&
                    eagerTotalBytes + blob.size <= MAX_TOTAL_PREFETCH_BYTES
                  ) {
                    const dataUrl = await blobToDataUrl(blob);
                    eagerCache.set(url, dataUrl);
                    eagerTotalBytes += dataUrl.length;
                    return;
                  }
                }
              } catch {
                // Fall back to canvas below
              }
            }
            if (liveImg) {
              const dataUrl = captureRenderedImgViaCanvas(liveImg);
              if (
                dataUrl &&
                dataUrl.length <= MAX_SINGLE_PREFETCH_BYTES * 1.4 &&
                eagerTotalBytes + dataUrl.length <= MAX_TOTAL_PREFETCH_BYTES
              ) {
                eagerCache.set(url, dataUrl);
                eagerTotalBytes += dataUrl.length;
              }
            }
          })();
          pendingEager.push(task);
        };

        (async () => {
          // Primary modern route: fetch complete non-virtualized conversation payload via active same-origin session
          let apiFallbackReason: string | undefined;
          const apiConversation = await extractConversationViaLiveApi(document, window.location.href, {
            captureDomImgCanvas: captureRenderedImgViaCanvas,
            onFallback: (reason) => {
              apiFallbackReason = reason;
            },
          }).catch((err) => {
            apiFallbackReason = err instanceof Error ? err.message : String(err);
            return null;
          });

          if (apiConversation && apiConversation.messages.length > 0) {
            if (apiConversation.assets.length > 0) {
              await prefetchAccessiblePageImages(apiConversation, document, eagerCache, pendingEager);
            }
            return apiConversation;
          }

          // Fallback route: DOM extraction + smooth auto-scroll when API route is unavailable (e.g. unsaved/logged-out chat)
          const domConversation = await extractConversationFromDocument(document, window.location.href, {
            autoScrollToLoad: msg.autoScrollToLoad,
            maxScrollSteps: 1200,
            scrollDelayMs: 120,
            maxScrollDurationMs: 120_000,
            onImageObserved,
          });
          if (apiFallbackReason && domConversation.extraction) {
            domConversation.extraction.warnings = [
              `Session API fallback to DOM (${apiFallbackReason}).`,
              ...domConversation.extraction.warnings,
            ];
          }
          if (domConversation.messages.length === 0) {
            console.warn(
              '[ThreadVault:content] Extracted 0 messages from page DOM:',
              domConversation.extraction?.warnings ?? [],
            );
          } else if (domConversation.assets.length > 0) {
            await prefetchAccessiblePageImages(domConversation, document, eagerCache, pendingEager);
          }
          return domConversation;
        })()
          .then((conversation) => {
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
