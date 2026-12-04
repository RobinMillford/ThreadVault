import {
  CONVERSATION_SCHEMA_VERSION,
  type ContentBlock,
  type Conversation,
  type Message,
} from '../src/core/models/conversation';

export interface SyntheticDatasetOptions {
  messageCount: number;
  includeCodeEvery?: number;
  includeTableEvery?: number;
  includeMathEvery?: number;
  includeMultilingualEvery?: number;
  longResponseMultiplier?: number;
  title?: string;
}

export function generateSyntheticConversation(
  options: SyntheticDatasetOptions,
): Conversation {
  const {
    messageCount,
    includeCodeEvery = 4,
    includeTableEvery = 8,
    includeMathEvery = 5,
    includeMultilingualEvery = 10,
    longResponseMultiplier = 1,
    title = `Synthetic Benchmark (${messageCount} messages)`,
  } = options;

  const messages: Message[] = [];
  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);

  for (let i = 0; i < messageCount; i++) {
    const idx = i + 1;
    const isUser = i % 2 === 0;
    const blocks: ContentBlock[] = [];

    const intro = isUser
      ? `Question #${idx}: Explain optimization pattern ${idx} and verify edge cases in chunked document rendering.`
      : `Response #${idx}: Analyzing pattern ${idx} with deterministic invariants, bounded memory usage, and verifiable checkpoints.`;

    blocks.push({
      type: 'paragraph',
      inlines: [
        { type: 'text', text: `${intro} ` },
        { type: 'link', href: `https://example.com/msg/${idx}`, text: `ref-${idx}` },
      ],
    });

    if (!isUser && longResponseMultiplier > 1) {
      for (let r = 0; r < longResponseMultiplier; r++) {
        blocks.push({
          type: 'paragraph',
          inlines: [
            {
              type: 'text',
              text: `Extended technical commentary block ${r + 1} for message #${idx}: preserving complete message ordering, AST fidelity, typography, and pagination stability across multi-thousand-page archives without silent truncation.`,
            },
          ],
        });
      }
    }

    if (includeMathEvery > 0 && idx % includeMathEvery === 0) {
      blocks.push({
        type: 'math',
        display: true,
        latex: `\\sum_{k=1}^{${(idx % 20) + 1}} \\frac{x_k^2}{\\sqrt{k + 1}} = \\alpha_{${idx}}`,
      });
    }

    if (includeCodeEvery > 0 && idx % includeCodeEvery === 0) {
      blocks.push({
        type: 'code',
        language: 'typescript',
        code: `export function processChunk${idx}(items: number[]): number {\n  return items.reduce((acc, x) => acc + x * ${idx}, 0);\n}`,
      });
    }

    if (includeTableEvery > 0 && idx % includeTableEvery === 0) {
      blocks.push({
        type: 'table',
        headers: [
          [{ type: 'text', text: 'Metric' }],
          [{ type: 'text', text: 'Observed' }],
          [{ type: 'text', text: 'Status' }],
        ],
        rows: [
          [
            [{ type: 'text', text: `Chunk-${idx}` }],
            [{ type: 'text', text: `${idx * 12} KB` }],
            [{ type: 'text', text: 'PASS' }],
          ],
          [
            [{ type: 'text', text: 'Ordering' }],
            [{ type: 'text', text: 'Monotonic' }],
            [{ type: 'text', text: 'VERIFIED' }],
          ],
        ],
      });
    }

    if (includeMultilingualEvery > 0 && idx % includeMultilingualEvery === 0) {
      blocks.push({
        type: 'paragraph',
        inlines: [
          {
            type: 'text',
            text: 'Multilingual: বাংলা বার্তা · हिन्दी · مرحبا بالعالم · 日本語 · 中文',
          },
        ],
      });
    }

    messages.push({
      id: `synth-msg-${idx}`,
      parentId: i > 0 ? `synth-msg-${i}` : undefined,
      role: isUser ? 'user' : 'assistant',
      modelSlug: isUser ? undefined : 'gpt-4o',
      timestamp: new Date(baseTs + i * 30000).toISOString(),
      blocks,
      rawText: intro,
      citations:
        idx % 12 === 0
          ? [{ id: `cit-${idx}`, index: 1, title: `Source ${idx}`, url: `https://example.com/src/${idx}` }]
          : [],
      attachments: [],
      orderIndex: i,
      metadata: { syntheticIndex: idx },
    });
  }

  return {
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    id: `synth-${messageCount}`,
    platform: 'chatgpt',
    title,
    createdAt: new Date(baseTs).toISOString(),
    updatedAt: new Date(baseTs + messageCount * 30000).toISOString(),
    sourceMetadata: { synthetic: true, messageCount },
    activeBranchId: 'branch_1',
    messages,
    branches: [
      {
        id: 'branch_1',
        name: 'Main Branch',
        rootMessageId: messages[0]?.id,
        leafMessageId: messages[messages.length - 1]?.id ?? 'synth-msg-1',
        messageIds: messages.map((m) => m.id),
        isDefault: true,
      },
    ],
    assets: [],
    extraction: {
      route: 'official_json',
      completeness: 'complete',
      sourceMessageCount: messages.length,
      extractedMessageCount: messages.length,
      missingMessageCount: 0,
      warnings: [],
      adapterVersion: '1.0.0',
    },
  };
}
