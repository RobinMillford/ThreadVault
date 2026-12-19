import type { Conversation } from '../../core/models/conversation';
import {
  isOfficialChatGptConversation,
  normalizeOfficialChatGptConversation,
  type RawChatGptConversation,
} from '../official-import/chatgpt-json';

export const LIVE_API_ADAPTER_VERSION = '2026-12-18.api-v1';

const MAX_SINGLE_PREFETCH_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_PREFETCH_BYTES = 20 * 1024 * 1024;

export type ChatGptUrlTarget =
  | { kind: 'conversation'; id: string }
  | { kind: 'share'; id: string };

export function parseChatGptUrlTarget(urlString: string): ChatGptUrlTarget | null {
  try {
    const parsed = new URL(urlString);
    const convMatch = parsed.pathname.match(/\/c\/([a-zA-Z0-9-]+)/);
    if (convMatch?.[1]) {
      return { kind: 'conversation', id: convMatch[1] };
    }
    const shareMatch = parsed.pathname.match(/\/share\/(?:e\/)?([a-zA-Z0-9-]+)/);
    if (shareMatch?.[1]) {
      return { kind: 'share', id: shareMatch[1] };
    }
  } catch {
    // Invalid URL
  }
  return null;
}

function resolveDeviceId(doc: Document): string {
  try {
    const m = doc.cookie.match(/(?:^|;\s*)oai-device-id=([^;]+)/);
    if (m?.[1]) return decodeURIComponent(m[1]).trim();
  } catch {
    // Ignore cookie read errors
  }
  try {
    const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);
    const lsVal =
      win?.localStorage?.getItem('oai-device-id') ??
      win?.localStorage?.getItem('oai_device_id');
    if (lsVal?.trim()) return lsVal.trim();
  } catch {
    // Ignore storage read errors
  }
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Ignore crypto fallback errors
  }
  return '00000000-0000-4000-8000-000000000000';
}

function getAccountIdCookie(doc: Document): string | undefined {
  try {
    const m = doc.cookie.match(/(?:^|;\s*)_account=([^;]+)/);
    const val = m?.[1] ? decodeURIComponent(m[1]).trim() : undefined;
    if (!val || val === 'personal' || val === 'default') return undefined;
    return val;
  } catch {
    return undefined;
  }
}

function extractAccountIdFromJwt(token: string): string | undefined {
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return undefined;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const json = JSON.parse(atob(b64 + pad)) as Record<string, unknown>;
    const authClaim = json['https://api.openai.com/auth'];
    if (authClaim && typeof authClaim === 'object') {
      const id = (authClaim as Record<string, unknown>).chatgpt_account_id;
      if (typeof id === 'string' && id.trim() && id !== 'personal' && id !== 'default') {
        return id.trim();
      }
    }
  } catch {
    // Ignore malformed JWTs
  }
  return undefined;
}

async function fetchWithTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    return await fetcher(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

async function resolveAssetDownloadUrl(
  fetcher: typeof fetch,
  origin: string,
  rawPointer: string,
  assetId: string,
  headers: Record<string, string>,
): Promise<string | null> {
  const stripped = rawPointer.replace(/^[a-zA-Z0-9_-]+:\/\//, '').trim() || assetId;
  const candidates = rawPointer.startsWith('sediment://')
    ? [
        `${origin}/backend-api/files/download/${encodeURIComponent(stripped)}`,
        `${origin}/backend-api/files/${encodeURIComponent(stripped)}/download`,
      ]
    : [
        `${origin}/backend-api/files/${encodeURIComponent(stripped)}/download`,
        `${origin}/backend-api/files/download/${encodeURIComponent(stripped)}`,
      ];

  for (const endpoint of candidates) {
    try {
      const resp = await fetchWithTimeout(
        fetcher,
        endpoint,
        { credentials: 'include', headers },
        8000,
      );
      if (!resp.ok) continue;
      const json = (await resp.json()) as { download_url?: unknown };
      if (typeof json.download_url === 'string' && json.download_url.startsWith('http')) {
        return json.download_url;
      }
    } catch {
      // Try next endpoint format
    }
  }

  if (rawPointer.startsWith('sediment://') || stripped.startsWith('file_')) {
    return `${origin}/backend-api/estuary/content?id=${encodeURIComponent(stripped)}`;
  }

  return null;
}

export interface LiveApiExtractOptions {
  fetcher?: typeof fetch;
  captureDomImgCanvas?: (img: HTMLImageElement) => string | null;
  onFallback?: (reason: string) => void;
}

/**
 * Fetches the full, non-virtualized conversation JSON directly from ChatGPT's same-origin
 * backend endpoint using the user's active browser session, eliminating DOM scroll losses
 * on long conversations. Returns `null` when unavailable so callers can fall back to DOM capture.
 */
export async function extractConversationViaLiveApi(
  doc: Document,
  urlString: string,
  options: LiveApiExtractOptions = {},
): Promise<Conversation | null> {
  const target = parseChatGptUrlTarget(urlString);
  if (!target) return null;

  const fetcher = options.fetcher ?? fetch;
  let origin: string;
  try {
    origin = new URL(urlString).origin;
  } catch {
    return null;
  }

  const deviceId = resolveDeviceId(doc);
  const cookieAccountId = getAccountIdCookie(doc);
  const oaiLang =
    doc.documentElement?.lang?.trim() ||
    (typeof navigator !== 'undefined' ? navigator.language : '') ||
    'en-US';
  const commonHeaders: Record<string, string> = {
    Accept: '*/*',
    'oai-device-id': deviceId,
    'oai-language': oaiLang,
  };

  let accessToken: string | undefined;
  let accountId: string | undefined = cookieAccountId;
  let rawPayload: RawChatGptConversation | undefined;

  try {
    if (target.kind === 'conversation') {
      const sessionResp = await fetchWithTimeout(
        fetcher,
        `${origin}/api/auth/session`,
        { credentials: 'include', headers: commonHeaders },
        8000,
      );
      if (!sessionResp.ok) {
        options.onFallback?.(`Live session check returned HTTP ${sessionResp.status}`);
        return null;
      }
      const sessionJson = (await sessionResp.json()) as {
        accessToken?: unknown;
        account?: { id?: unknown };
      };
      if (typeof sessionJson.accessToken !== 'string' || !sessionJson.accessToken) {
        options.onFallback?.('Live session response omitted accessToken');
        return null;
      }
      accessToken = sessionJson.accessToken;
      if (typeof sessionJson.account?.id === 'string' && sessionJson.account.id.trim()) {
        const sessionAccountId = sessionJson.account.id.trim();
        if (sessionAccountId !== 'personal' && sessionAccountId !== 'default') {
          accountId = sessionAccountId;
        }
      }
      if (!accountId) {
        accountId = extractAccountIdFromJwt(accessToken);
      }

      const convResp = await fetchWithTimeout(
        fetcher,
        `${origin}/backend-api/conversation/${encodeURIComponent(target.id)}`,
        {
          credentials: 'include',
          headers: {
            ...commonHeaders,
            ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
            Authorization: `Bearer ${accessToken}`,
          },
        },
        20_000,
      );
      if (!convResp.ok) {
        options.onFallback?.(`Backend conversation API returned HTTP ${convResp.status}`);
        return null;
      }
      const convJson = (await convResp.json()) as unknown;
      if (!isOfficialChatGptConversation(convJson)) {
        options.onFallback?.('Backend conversation API returned unrecognized payload shape');
        return null;
      }
      rawPayload = convJson;
    } else {
      const shareResp = await fetchWithTimeout(
        fetcher,
        `${origin}/backend-api/share/${encodeURIComponent(target.id)}`,
        { credentials: 'include', headers: commonHeaders },
        15_000,
      );
      if (!shareResp.ok) {
        options.onFallback?.(`Share API returned HTTP ${shareResp.status}`);
        return null;
      }
      const shareJson = (await shareResp.json()) as unknown;
      if (!isOfficialChatGptConversation(shareJson)) {
        options.onFallback?.('Share API returned unrecognized payload shape');
        return null;
      }
      rawPayload = shareJson;
    }
  } catch (err) {
    options.onFallback?.(err instanceof Error ? err.message : 'Live session API request failed');
    return null;
  }

  if (!rawPayload) return null;

  const conversation = normalizeOfficialChatGptConversation(rawPayload);
  if (conversation.messages.length === 0) {
    return null;
  }

  // Prefetch image assets while same-origin session + bearer token are available in memory
  let totalPrefetched = 0;
  const domImgs = Array.from(doc.querySelectorAll('img')) as HTMLImageElement[];
  const authHeaders: Record<string, string> = {
    ...commonHeaders,
    ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
  };

  for (const asset of conversation.assets) {
    if (asset.kind !== 'image') continue;
    if (totalPrefetched >= MAX_TOTAL_PREFETCH_BYTES) break;

    const pointer = asset.sourceUrl ?? '';
    const fileId = pointer.replace(/^[a-zA-Z0-9_-]+:\/\//, '').trim() || asset.id;

    // 1. Check already-rendered <img> elements on the page matching this file ID
    const matchingImg = domImgs.find((el) => {
      const s = el.currentSrc || el.getAttribute('src') || '';
      return Boolean(s) && (s.includes(fileId) || s.includes(asset.id));
    });
    if (matchingImg) {
      const imgSrc = matchingImg.currentSrc || matchingImg.getAttribute('src') || '';
      if (imgSrc.startsWith('http://') || imgSrc.startsWith('https://')) {
        asset.sourceUrl = imgSrc;
      }
      if (options.captureDomImgCanvas) {
        const canvasDataUrl = options.captureDomImgCanvas(matchingImg);
        if (
          canvasDataUrl &&
          canvasDataUrl.length <= MAX_SINGLE_PREFETCH_BYTES * 1.4 &&
          totalPrefetched + canvasDataUrl.length <= MAX_TOTAL_PREFETCH_BYTES
        ) {
          asset.prefetchedDataUrl = canvasDataUrl;
          asset.status = 'external_only';
          delete asset.errorMessage;
          totalPrefetched += canvasDataUrl.length;
          continue;
        }
      }
    }

    // 2. Resolve file-service:// / sediment:// pointer via ChatGPT files download API
    if (
      (pointer.startsWith('file-service://') ||
        pointer.startsWith('sediment://') ||
        asset.id.startsWith('file-') ||
        asset.id.startsWith('file_')) &&
      accessToken
    ) {
      const dlUrl = await resolveAssetDownloadUrl(fetcher, origin, pointer, asset.id, authHeaders);
      if (dlUrl) {
        asset.sourceUrl = dlUrl;
        asset.status = 'external_only';
        delete asset.errorMessage;
        try {
          const isSameOrigin = new URL(dlUrl, origin).origin === origin;
          const imgResp = await fetchWithTimeout(
            fetcher,
            dlUrl,
            { credentials: isSameOrigin ? 'include' : 'omit' },
            12_000,
          );
          if (imgResp.ok) {
            const blob = await imgResp.blob();
            if (
              blob.size > 0 &&
              blob.size <= MAX_SINGLE_PREFETCH_BYTES &&
              totalPrefetched + blob.size <= MAX_TOTAL_PREFETCH_BYTES
            ) {
              asset.prefetchedDataUrl = await blobToDataUrl(blob);
              totalPrefetched += blob.size;
            }
          }
        } catch {
          // Leave resolved sourceUrl for asset-fetcher fallback
        }
      }
    }
  }

  // Drop stale "JSON alone" missing-asset warnings when images were resolved/prefetched
  const unresolvedImages = conversation.assets.filter(
    (a) => a.kind === 'image' && !a.prefetchedDataUrl && a.status === 'missing',
  );
  for (const att of conversation.assets) {
    if (att.kind === 'attachment' && att.status === 'missing') {
      att.errorMessage = 'Referenced file attachment from live ChatGPT conversation.';
    }
  }
  const cleanedWarnings = (conversation.extraction?.warnings ?? []).filter(
    (w) => !w.includes('do not have inline binary data in JSON alone'),
  );
  if (unresolvedImages.length > 0) {
    cleanedWarnings.push(
      `${unresolvedImages.length} image asset(s) could not be prefetched from the live session.`,
    );
  }

  conversation.sourceMetadata = {
    ...conversation.sourceMetadata,
    url: urlString,
    captureRoute: 'chatgpt_api',
  };
  conversation.extraction = {
    route: 'chatgpt_api',
    completeness: 'complete',
    sourceMessageCount: conversation.messages.length,
    extractedMessageCount: conversation.messages.length,
    missingMessageCount: 0,
    warnings: cleanedWarnings,
    adapterVersion: LIVE_API_ADAPTER_VERSION,
  };

  return conversation;
}
