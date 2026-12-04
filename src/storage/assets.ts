import type { Asset } from '../core/models/conversation';
import { sha256Hex } from '../utils/hash';
import { sanitizeFilename } from '../utils/path';
import { db, type StoredAssetRecord } from './database';

export async function storeAssetBytes(params: {
  id: string;
  conversationId: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  kind?: Asset['kind'];
  sourceUrl?: string;
}): Promise<Asset> {
  const checksum = await sha256Hex(params.bytes);
  const existing = await db.assets
    .where('conversationId')
    .equals(params.conversationId)
    .filter((a) => a.checksum === checksum)
    .first();

  if (existing) {
    return {
      id: existing.id,
      filename: existing.filename,
      originalFilename: params.filename,
      mimeType: existing.mimeType,
      size: existing.size,
      kind: params.kind ?? 'other',
      checksum,
      sourceUrl: params.sourceUrl,
      localReference: `idb://assets/${existing.id}`,
      status: 'available',
    };
  }

  const safeName = sanitizeFilename(params.filename, `asset_${params.id}`);
  const record: StoredAssetRecord = {
    id: params.id,
    conversationId: params.conversationId,
    filename: safeName,
    mimeType: params.mimeType || 'application/octet-stream',
    size: params.bytes.byteLength,
    checksum,
    bytes: params.bytes,
    createdAt: new Date().toISOString(),
  };
  await db.assets.put(record);

  return {
    id: params.id,
    filename: safeName,
    originalFilename: params.filename,
    mimeType: record.mimeType,
    size: record.size,
    kind: params.kind ?? 'other',
    checksum,
    sourceUrl: params.sourceUrl,
    localReference: `idb://assets/${params.id}`,
    status: 'available',
  };
}

export async function getAssetBytes(assetId: string): Promise<StoredAssetRecord | undefined> {
  return db.assets.get(assetId);
}

export async function getConversationAssetsMap(
  conversationId: string,
): Promise<Map<string, StoredAssetRecord>> {
  const rows = await db.assets.where('conversationId').equals(conversationId).toArray();
  const map = new Map<string, StoredAssetRecord>();
  for (const row of rows) {
    map.set(row.id, row);
  }
  return map;
}
