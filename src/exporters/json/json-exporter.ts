import type { Conversation } from '../../core/models/conversation';
import type { ExportSettings } from '../../core/models/settings';
import { filterConversationForSelection } from '../../core/branches/branch-builder';

export function exportToJsonString(
  conversation: Conversation,
  settings: ExportSettings,
): { json: string; exportedMessageCount: number } {
  const scoped = filterConversationForSelection(conversation, settings.advanced);

  const payload: Conversation = {
    schemaVersion: scoped.schemaVersion,
    id: scoped.id,
    platform: scoped.platform,
    title: scoped.title,
    ...(scoped.createdAt ? { createdAt: scoped.createdAt } : {}),
    ...(scoped.updatedAt ? { updatedAt: scoped.updatedAt } : {}),
    sourceMetadata: settings.advanced.includeSourceMetadata ? scoped.sourceMetadata : {},
    ...(scoped.activeBranchId ? { activeBranchId: scoped.activeBranchId } : {}),
    messages: scoped.messages,
    branches: scoped.branches,
    assets: scoped.assets,
    ...(scoped.extraction ? { extraction: scoped.extraction } : {}),
  };

  return {
    json: JSON.stringify(payload, null, 2),
    exportedMessageCount: scoped.messages.length,
  };
}
