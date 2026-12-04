import type { RawChatGptConversation } from '../../src/adapters/official-import/chatgpt-json';

export const SAMPLE_CHATGPT_JSON: RawChatGptConversation = {
  id: 'conv-fixture-001',
  conversation_id: 'conv-fixture-001',
  title: 'Distributed Consensus & Multilingual Research',
  create_time: 1730000000,
  update_time: 1730001200,
  default_model_slug: 'gpt-4o',
  current_node: 'node-4a',
  mapping: {
    'node-root': {
      id: 'node-root',
      parent: null,
      children: ['node-1'],
      message: null,
    },
    'node-1': {
      id: 'node-1',
      parent: 'node-root',
      children: ['node-2'],
      message: {
        id: 'msg-1',
        author: { role: 'user' },
        create_time: 1730000010,
        content: {
          content_type: 'text',
          parts: [
            'Explain Raft consensus with math, a comparison table, TypeScript code, and test Bengali/Arabic/CJK.',
          ],
        },
        metadata: {},
      },
    },
    'node-2': {
      id: 'node-2',
      parent: 'node-1',
      children: ['node-3', 'node-3b'],
      message: {
        id: 'msg-2',
        author: { role: 'assistant' },
        create_time: 1730000040,
        content: {
          content_type: 'text',
          parts: [
            [
              '# Raft Overview',
              '',
              'Quorum size is defined by:',
              '',
              '\\[ Q = \\frac{N}{2} + 1 \\]',
              '',
              'Inline probability: \\( p < 0.05 \\).',
              '',
              '| Role | Responsibility | Heartbeat |',
              '| :--- | :---: | ---: |',
              '| Leader | AppendEntries | 50ms |',
              '| Follower | Vote & Replicate | Passive |',
              '',
              '```typescript',
              'export function hasQuorum(votes: number, total: number): boolean {',
              '  return votes >= Math.floor(total / 2) + 1;',
              '}',
              '```',
              '',
              '- Bengali: বাংলা ভাষা সুন্দর।',
              '- Hindi: हिन्दी परीक्षण।',
              '- Arabic: مرحبا بالعالم',
              '- CJK: 中文 · 日本語 · 한국어',
              '',
              'Reference: [Raft Paper](https://raft.github.io/raft.pdf)',
            ].join('\n'),
          ],
        },
        metadata: {
          model_slug: 'gpt-4o',
          citations: [
            {
              metadata: {
                title: 'In Search of an Understandable Consensus Algorithm',
                url: 'https://raft.github.io/raft.pdf',
              },
            },
          ],
        },
      },
    },
    'node-3': {
      id: 'node-3',
      parent: 'node-2',
      children: ['node-4a'],
      message: {
        id: 'msg-3',
        author: { role: 'user' },
        create_time: 1730000100,
        content: {
          content_type: 'text',
          parts: ['Show the attached architecture diagram and custom block.'],
        },
        metadata: {
          attachments: [
            {
              id: 'file-att-1',
              name: '../../../evil/spec.txt',
              size: 42,
              mimeType: 'text/plain',
            },
          ],
        },
      },
    },
    'node-4a': {
      id: 'node-4a',
      parent: 'node-3',
      children: [],
      message: {
        id: 'msg-4a',
        author: { role: 'assistant' },
        create_time: 1730000200,
        content: {
          content_type: 'multimodal_text',
          parts: [
            'Here is the main branch response with an image pointer:',
            {
              content_type: 'image_asset_pointer',
              asset_pointer: 'file-service://file-img-001',
              width: 64,
              height: 64,
            },
          ],
        },
        metadata: { model_slug: 'gpt-4o' },
      },
    },
    'node-3b': {
      id: 'node-3b',
      parent: 'node-2',
      children: [],
      message: {
        id: 'msg-3b',
        author: { role: 'user' },
        create_time: 1730000300,
        content: {
          content_type: 'custom_widget',
          payload: { widget: 'poll', options: ['A', 'B'] },
        },
        metadata: {},
      },
    },
  },
};

export const SAMPLE_CHATGPT_DOM_HTML = `
<!DOCTYPE html>
<html>
<head><title>DOM Extraction Test | ChatGPT</title></head>
<body>
  <main>
    <div class="overflow-y-auto" style="height: 600px;">
      <article data-testid="conversation-turn-2">
        <div data-message-author-role="user" data-message-id="dom-u1">
          <div class="whitespace-pre-wrap">How do I sort an array in Rust?<script>window.__xss=true;</script></div>
          <time datetime="2026-12-04T10:00:00Z"></time>
        </div>
      </article>
      <article data-testid="conversation-turn-3">
        <div data-message-author-role="assistant" data-message-id="dom-a1" data-message-model-slug="gpt-4o">
          <div class="markdown">
            <p>Use <code onclick="alert(1)">slice::sort</code>:</p>
            <pre><div><span>rust</span><button>Copy code</button></div><code class="language-rust">let mut v = vec![3, 1, 2];
v.sort();</code></pre>
            <p>See <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html" rel="noopener">Rust Docs</a> or <a href="javascript:alert(1)">bad link</a>.</p>
          </div>
        </div>
      </article>
    </div>
  </main>
</body>
</html>
`;
