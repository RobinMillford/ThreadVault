import type { Message } from '../core/models/conversation';

export interface MessageChunkPlan {
  chunkIndex: number;
  startIndex: number;
  endIndex: number; // exclusive
  messages: Message[];
  estimatedBytes: number;
}

export function estimateMessageWeightBytes(msg: Message): number {
  let bytes = (msg.rawText?.length ?? 0) + 256;
  for (const b of msg.blocks) {
    if (b.type === 'code') bytes += b.code.length + 128;
    else if (b.type === 'table') bytes += b.rows.length * 120;
    else if (b.type === 'image') bytes += 4096;
  }
  return bytes;
}

/**
 * Splits messages into adaptive chunks strictly at message boundaries.
 * Balances both maxMessagesPerChunk and maxBytesPerChunk so code-heavy
 * or table-heavy conversations don't blow Typst WASM memory.
 */
export function buildAdaptiveChunks(
  messages: Message[],
  options: {
    targetMessagesPerChunk?: number;
    maxEstimatedBytesPerChunk?: number;
  } = {},
): MessageChunkPlan[] {
  const maxMsgs = Math.max(10, options.targetMessagesPerChunk ?? 80);
  const maxBytes = Math.max(64 * 1024, options.maxEstimatedBytesPerChunk ?? 220 * 1024);

  const chunks: MessageChunkPlan[] = [];
  let start = 0;

  while (start < messages.length) {
    let end = start;
    let runningBytes = 0;

    while (end < messages.length && end - start < maxMsgs) {
      const w = estimateMessageWeightBytes(messages[end]!);
      if (end > start && runningBytes + w > maxBytes) {
        break;
      }
      runningBytes += w;
      end++;
    }

    chunks.push({
      chunkIndex: chunks.length,
      startIndex: start,
      endIndex: end,
      messages: messages.slice(start, end),
      estimatedBytes: runningBytes,
    });
    start = end;
  }

  return chunks;
}
