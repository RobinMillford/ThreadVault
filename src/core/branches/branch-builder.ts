import type { Branch, ContentBlock, Conversation, Message } from '../models/conversation';
import type { MessageRoleFilter } from '../models/settings';

export interface MappingNodeLike {
  id: string;
  parent?: string | null;
  children?: string[];
  message?: unknown | null;
}

/**
 * Reconstructs branches from a ChatGPT `mapping` tree.
 * Every leaf node produces a root-to-leaf Branch, and the branch ending at `currentNodeId`
 * (or the latest leaf if missing) is marked `isDefault: true`.
 */
export function reconstructBranchesFromMapping(
  mapping: Record<string, MappingNodeLike>,
  currentNodeId?: string | null,
): {
  branches: Branch[];
  activeBranchId?: string;
  activePathNodeIds: string[];
  allOrderedNodeIds: string[];
} {
  const nodeIds = Object.keys(mapping);
  if (nodeIds.length === 0) {
    return { branches: [], activePathNodeIds: [], allOrderedNodeIds: [] };
  }

  // Build normalized children adjacency ensuring parent-child symmetry
  const childrenMap = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const id of nodeIds) {
    childrenMap.set(id, []);
  }
  for (const id of nodeIds) {
    const node = mapping[id]!;
    if (node.parent && mapping[node.parent]) {
      hasParent.add(id);
      const siblings = childrenMap.get(node.parent)!;
      if (!siblings.includes(id)) {
        siblings.push(id);
      }
    }
    for (const childId of node.children ?? []) {
      if (mapping[childId]) {
        hasParent.add(childId);
        const siblings = childrenMap.get(id)!;
        if (!siblings.includes(childId)) {
          siblings.push(childId);
        }
      }
    }
  }

  const roots = nodeIds.filter((id) => !hasParent.has(id));
  if (roots.length === 0) {
    roots.push(nodeIds[0]!);
  }

  // Walk active path backwards from currentNodeId with cycle guard
  const activePathNodeIds: string[] = [];
  if (currentNodeId && mapping[currentNodeId]) {
    const seen = new Set<string>();
    let cur: string | null | undefined = currentNodeId;
    while (cur && mapping[cur] && !seen.has(cur)) {
      seen.add(cur);
      activePathNodeIds.push(cur);
      cur = mapping[cur]!.parent;
    }
    activePathNodeIds.reverse();
  }

  // DFS all root-to-leaf paths (with cycle protection)
  const branches: Branch[] = [];
  const allOrderedNodeIds: string[] = [];
  const visitedForGlobalOrder = new Set<string>();

  function dfs(nodeId: string, path: string[], pathVisited: Set<string>, rootId: string): void {
    if (pathVisited.has(nodeId)) return;
    pathVisited.add(nodeId);
    path.push(nodeId);

    if (!visitedForGlobalOrder.has(nodeId)) {
      visitedForGlobalOrder.add(nodeId);
      allOrderedNodeIds.push(nodeId);
    }

    const kids = childrenMap.get(nodeId) ?? [];
    if (kids.length === 0) {
      const leafId = nodeId;
      const isDefault =
        activePathNodeIds.length > 0
          ? activePathNodeIds[activePathNodeIds.length - 1] === leafId
          : branches.length === 0;
      const branchIndex = branches.length + 1;
      branches.push({
        id: `branch_${branchIndex}`,
        name: isDefault ? `Main Branch` : `Branch ${branchIndex}`,
        rootMessageId: rootId,
        leafMessageId: leafId,
        messageIds: [...path],
        isDefault,
      });
    } else {
      for (const kid of kids) {
        dfs(kid, path, pathVisited, rootId);
      }
    }

    path.pop();
    pathVisited.delete(nodeId);
  }

  for (const root of roots) {
    dfs(root, [], new Set<string>(), root);
  }

  // Ensure any unreachable/orphan nodes aren't silently lost
  for (const id of nodeIds) {
    if (!visitedForGlobalOrder.has(id)) {
      visitedForGlobalOrder.add(id);
      allOrderedNodeIds.push(id);
    }
  }

  let activeBranch = branches.find((b) => b.isDefault);
  if (!activeBranch && branches.length > 0) {
    branches[0]!.isDefault = true;
    activeBranch = branches[0];
  }

  return {
    branches,
    activeBranchId: activeBranch?.id,
    activePathNodeIds:
      activePathNodeIds.length > 0 ? activePathNodeIds : (activeBranch?.messageIds ?? allOrderedNodeIds),
    allOrderedNodeIds,
  };
}

export function selectMessagesForBranchScope(
  conversation: Conversation,
  scope: 'active' | 'all',
): Message[] {
  if (scope === 'all' || conversation.branches.length <= 1) {
    return [...conversation.messages].sort((a, b) => a.orderIndex - b.orderIndex);
  }
  const activeBranch =
    conversation.branches.find((b) => b.id === conversation.activeBranchId) ??
    conversation.branches.find((b) => b.isDefault) ??
    conversation.branches[0];

  if (!activeBranch) {
    return [...conversation.messages].sort((a, b) => a.orderIndex - b.orderIndex);
  }

  const idSet = new Set(activeBranch.messageIds);
  const filtered = conversation.messages.filter((m) => idSet.has(m.id));
  if (filtered.length === 0) {
    return [...conversation.messages].sort((a, b) => a.orderIndex - b.orderIndex);
  }
  return filtered.sort((a, b) => a.orderIndex - b.orderIndex);
}

export interface MessageSelectionOptions {
  branchScope: 'active' | 'all';
  roleFilter?: MessageRoleFilter;
  includedMessageIds?: string[];
  excludedMessageIds?: string[];
}

export function hasCustomMessageFilter(options?: Partial<MessageSelectionOptions>): boolean {
  if (!options) return false;
  return Boolean(
    (options.roleFilter && options.roleFilter !== 'all') ||
      options.includedMessageIds !== undefined ||
      (options.excludedMessageIds && options.excludedMessageIds.length > 0),
  );
}

export function selectMessagesForExport(
  conversation: Conversation,
  options?: MessageSelectionOptions,
): Message[] {
  const scope = options?.branchScope ?? 'active';
  let selected = selectMessagesForBranchScope(conversation, scope);

  const roleFilter = options?.roleFilter;
  if (roleFilter === 'assistant' || roleFilter === 'user') {
    selected = selected.filter((m) => m.role === roleFilter);
  }

  if (options?.includedMessageIds !== undefined) {
    const includedSet = new Set(options.includedMessageIds);
    selected = selected.filter((m) => includedSet.has(m.id));
  }

  if (options?.excludedMessageIds && options.excludedMessageIds.length > 0) {
    const excludedSet = new Set(options.excludedMessageIds);
    selected = selected.filter((m) => !excludedSet.has(m.id));
  }

  return selected;
}

function collectAssetIdsFromBlocks(blocks: ContentBlock[], out: Set<string>): void {
  for (const block of blocks) {
    switch (block.type) {
      case 'image':
      case 'attachment':
        if (block.assetId) out.add(block.assetId);
        break;
      case 'paragraph':
      case 'heading':
        for (const inline of block.inlines) {
          if (inline.type === 'image' && inline.assetId) {
            out.add(inline.assetId);
          }
        }
        break;
      case 'list':
        for (const item of block.items) {
          collectAssetIdsFromBlocks(item.blocks, out);
        }
        break;
      case 'blockquote':
      case 'callout':
        collectAssetIdsFromBlocks(block.blocks, out);
        break;
      case 'table':
        for (const cell of block.headers) {
          for (const inline of cell) {
            if (inline.type === 'image' && inline.assetId) out.add(inline.assetId);
          }
        }
        for (const row of block.rows) {
          for (const cell of row) {
            for (const inline of cell) {
              if (inline.type === 'image' && inline.assetId) out.add(inline.assetId);
            }
          }
        }
        break;
      default:
        break;
    }
  }
}

export function collectUsedAssetIdsFromMessages(messages: Message[]): Set<string> {
  const used = new Set<string>();
  for (const msg of messages) {
    for (const attId of msg.attachments) {
      used.add(attId);
    }
    collectAssetIdsFromBlocks(msg.blocks, used);
  }
  return used;
}

export function filterConversationForSelection(
  conversation: Conversation,
  options?: MessageSelectionOptions,
): Conversation {
  const selectedMessages = selectMessagesForExport(conversation, options);
  if (!hasCustomMessageFilter(options) && selectedMessages.length === conversation.messages.length) {
    return conversation;
  }
  const usedAssetIds = collectUsedAssetIdsFromMessages(selectedMessages);
  const filteredAssets = hasCustomMessageFilter(options)
    ? conversation.assets.filter((asset) => usedAssetIds.has(asset.id))
    : conversation.assets;
  return {
    ...conversation,
    messages: selectedMessages,
    assets: filteredAssets,
  };
}
