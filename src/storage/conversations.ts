import type { Conversation } from '../core/models/conversation';
import { db } from './database';

export async function saveConversation(conversation: Conversation): Promise<void> {
  await db.conversations.put(conversation);
}

export async function getConversation(id: string): Promise<Conversation | undefined> {
  return db.conversations.get(id);
}

export async function getLatestConversation(): Promise<Conversation | undefined> {
  const all = await db.conversations.toArray();
  if (all.length === 0) return undefined;
  all.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return all[0];
}

export async function listConversations(): Promise<Conversation[]> {
  return db.conversations.toArray();
}

export async function deleteConversation(id: string): Promise<void> {
  await db.transaction('rw', db.conversations, db.assets, async () => {
    await db.conversations.delete(id);
    await db.assets.where('conversationId').equals(id).delete();
  });
}
