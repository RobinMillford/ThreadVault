import type { Conversation } from '../../core/models/conversation';
import type { ExportSettings } from '../../core/models/settings';
import { selectMessagesForBranchScope } from '../../core/branches/branch-builder';

export function exportToJsonString(
  conversation: Conversation,
  settings: ExportSettings,
): { json: string; exportedMessageCount: number } {
  const selectedMessages = selectMessagesForBranchScope(
    conversation,
    settings.advanced.branchScope,
  );

  const payload: Conversation = {
    schemaVersion: conversation.schemaVersion,
    id: conversation.id,
    platform: conversation.platform,
    title: conversation.title,
    ...(conversation.createdAt ? { createdAt: conversation.createdAt } : {}),
    ...(conversation.updatedAt ? { updatedAt: conversation.updatedAt } : {}),
    sourceMetadata: settings.advanced.includeSourceMetadata ? conversation.sourceMetadata : {},
    ...(conversation.activeBranchId ? { activeBranchId: conversation.activeBranchId } : {}),
    messages: selectedMessages,
    branches: conversation.branches,
    assets: conversation.assets,
    ...(conversation.extraction ? { extraction: conversation.extraction } : {}),
  };

  return {
    json: JSON.stringify(payload, null, 2),
    exportedMessageCount: selectedMessages.length,
  };
}
