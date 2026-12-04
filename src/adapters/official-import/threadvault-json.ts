import type { Conversation } from '../../core/models/conversation';
import { migrateConversation } from '../../core/models/schemas';

export function isThreadVaultJson(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
  const rec = payload as Record<string, unknown>;
  return typeof rec.schemaVersion === 'string' && Array.isArray(rec.messages);
}

export function parseThreadVaultJson(payload: unknown): Conversation {
  const conv = migrateConversation(payload);
  return {
    ...conv,
    extraction: conv.extraction ?? {
      route: 'threadvault_json',
      completeness: 'complete',
      sourceMessageCount: conv.messages.length,
      extractedMessageCount: conv.messages.length,
      missingMessageCount: 0,
      warnings: [],
      adapterVersion: '1.0.0',
    },
  };
}
