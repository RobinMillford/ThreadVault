import { describe, expect, it } from 'vitest';
import {
  extractConversationViaLiveApi,
  parseChatGptUrlTarget,
} from '../../src/adapters/chatgpt/live-api-adapter';
import { parseOfficialChatGptExport } from '../../src/adapters/official-import/chatgpt-json';
import { parseThreadVaultJson } from '../../src/adapters/official-import/threadvault-json';
import {
  filterConversationForSelection,
  selectMessagesForBranchScope,
  selectMessagesForExport,
} from '../../src/core/branches/branch-builder';
import { normalizeLatexDelimiters, parseMarkdownToBlocks } from '../../src/core/normalization/markdown-parser';
import { sanitizeHtmlString } from '../../src/core/normalization/html-parser';
import { SAMPLE_CHATGPT_JSON } from '../fixtures/sample-conversations';

describe('Conversation Normalization & Branch Reconstruction', () => {
  it('parses official ChatGPT mapping tree with branches, math, tables, code, citations, and unsupported blocks', () => {
    const [conv] = parseOfficialChatGptExport([SAMPLE_CHATGPT_JSON]);
    expect(conv).toBeDefined();
    expect(conv!.id).toBe('conv-fixture-001');
    expect(conv!.title).toBe('Distributed Consensus & Multilingual Research');
    expect(conv!.messages).toHaveLength(5);
    expect(conv!.branches).toHaveLength(2);

    const activeMsgs = selectMessagesForBranchScope(conv!, 'active');
    expect(activeMsgs.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-3', 'msg-4a']);

    const allMsgs = selectMessagesForBranchScope(conv!, 'all');
    expect(allMsgs.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-3', 'msg-4a', 'msg-3b']);

    const unsupportedMsg = allMsgs.find((m) => m.id === 'msg-3b');
    expect(unsupportedMsg?.blocks[0]?.type).toBe('unsupported');

    const msg2 = activeMsgs[1]!;
    expect(msg2.citations).toHaveLength(1);
    expect(msg2.citations[0]?.url).toBe('https://raft.github.io/raft.pdf');
    expect(msg2.blocks.some((b) => b.type === 'math')).toBe(true);
    expect(msg2.blocks.some((b) => b.type === 'table')).toBe(true);
    expect(msg2.blocks.some((b) => b.type === 'code')).toBe(true);
    expect(msg2.timestamp).toBe(new Date(1730000040 * 1000).toISOString());

    // Attachment filename sanitized against path traversal
    const att = conv!.assets.find((a) => a.id === 'file-att-1');
    expect(att?.filename).toBe('spec.txt');
  });

  it('validates and migrates ThreadVault JSON schema cleanly', () => {
    const [conv] = parseOfficialChatGptExport(SAMPLE_CHATGPT_JSON);
    const reimported = parseThreadVaultJson(JSON.parse(JSON.stringify(conv)));
    expect(reimported.id).toBe(conv!.id);
    expect(reimported.messages).toHaveLength(conv!.messages.length);
    expect(reimported.branches).toHaveLength(conv!.branches.length);
  });

  it('normalizes LaTeX delimiters outside code blocks without touching fenced code', () => {
    const src = 'Inline \\(a+b\\) and\n```\n\\(not_math\\)\n```';
    const norm = normalizeLatexDelimiters(src);
    expect(norm).toContain('$a+b$');
    expect(norm).toContain('\\(not_math\\)');
    const blocks = parseMarkdownToBlocks('$$\nE = mc^2\n$$');
    expect(blocks[0]).toEqual({ type: 'math', latex: 'E = mc^2', display: true });
  });

  it('sanitizes dangerous HTML scripts and inline event handlers', () => {
    const clean = sanitizeHtmlString('<p onclick="alert(1)">Hello</p><script>evil()</script>');
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('onclick');
    expect(clean).toContain('Hello');
  });

  it('filters messages by roleFilter, excludedMessageIds, and includedMessageIds while pruning unused assets', () => {
    const [conv] = parseOfficialChatGptExport([SAMPLE_CHATGPT_JSON]);
    expect(conv).toBeDefined();

    const assistantOnly = selectMessagesForExport(conv!, {
      branchScope: 'active',
      roleFilter: 'assistant',
    });
    expect(assistantOnly.map((m) => m.id)).toEqual(['msg-2', 'msg-4a']);
    expect(assistantOnly.every((m) => m.role === 'assistant')).toBe(true);

    const userOnly = selectMessagesForExport(conv!, {
      branchScope: 'active',
      roleFilter: 'user',
    });
    expect(userOnly.map((m) => m.id)).toEqual(['msg-1', 'msg-3']);

    const withoutMiddle = selectMessagesForExport(conv!, {
      branchScope: 'active',
      excludedMessageIds: ['msg-2', 'msg-3'],
    });
    expect(withoutMiddle.map((m) => m.id)).toEqual(['msg-1', 'msg-4a']);

    const explicitPick = selectMessagesForExport(conv!, {
      branchScope: 'all',
      includedMessageIds: ['msg-1', 'msg-3', 'msg-3b'],
      excludedMessageIds: ['msg-3'],
    });
    expect(explicitPick.map((m) => m.id)).toEqual(['msg-1', 'msg-3b']);

    // msg-3 holds file-att-1 and msg-4a holds file-img-001; excluding msg-3 should prune file-att-1 while keeping msg-4a's file-img-001
    const scopedConv = filterConversationForSelection(conv!, {
      branchScope: 'active',
      excludedMessageIds: ['msg-3'],
    });
    expect(scopedConv.messages.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-4a']);
    expect(scopedConv.assets.map((a) => a.id)).toEqual(['file-img-001']);
  });

  it('captures full non-virtualized threads via Live ChatGPT API with Canvas, citation cleanup, big file attachments, and graceful fallback', async () => {
    expect(parseChatGptUrlTarget('https://chatgpt.com/c/abc-123')).toEqual({
      kind: 'conversation',
      id: 'abc-123',
    });
    expect(parseChatGptUrlTarget('https://chatgpt.com/g/g-xyz/c/def-456')).toEqual({
      kind: 'conversation',
      id: 'def-456',
    });
    expect(parseChatGptUrlTarget('https://chatgpt.com/share/share-789')).toEqual({
      kind: 'share',
      id: 'share-789',
    });

    const livePayload = {
      id: 'conv-live-1',
      title: 'Local LLM Setup',
      current_node: 'n-reply',
      mapping: {
        root: { id: 'root', parent: null, children: ['n-sys'], message: null },
        'n-sys': {
          id: 'n-sys',
          parent: 'root',
          children: ['n-user'],
          message: {
            id: 'm-sys',
            author: { role: 'system' },
            content: { content_type: 'user_editable_context', text: 'Custom instructions' },
            metadata: { is_visually_hidden_from_conversation: true },
          },
        },
        'n-user': {
          id: 'n-user',
          parent: 'n-sys',
          children: ['n-tool-stub'],
          message: {
            id: 'm-user',
            author: { role: 'user' },
            content: { content_type: 'text', parts: ['Check my big setup log and run $ollama run llama3$.'] },
            metadata: {
              attachments: [
                { id: 'att-log-1', name: 'server-debug.log', size: 2500000, mimeType: 'text/plain' },
              ],
            },
          },
        },
        'n-tool-stub': {
          id: 'n-tool-stub',
          parent: 'n-user',
          children: ['n-canvas'],
          message: {
            id: 'm-stub',
            author: { role: 'assistant' },
            content: { content_type: 'text', parts: [''] },
            metadata: {},
          },
        },
        'n-canvas': {
          id: 'n-canvas',
          parent: 'n-tool-stub',
          children: ['n-reply'],
          message: {
            id: 'm-canvas',
            author: { role: 'assistant' },
            content: {
              content_type: 'code',
              text: JSON.stringify({
                name: 'Ollama Config',
                type: 'document',
                content: 'Use 4-bit Q4_K_M quantization.',
              }),
            },
            metadata: {},
          },
        },
        'n-reply': {
          id: 'n-reply',
          parent: 'n-canvas',
          children: [],
          message: {
            id: 'm-reply',
            author: { role: 'assistant' },
            content: {
              content_type: 'text',
              parts: ['See docs \uE200cite\uE202turn0search0\uE201 for details.'],
            },
            metadata: {
              content_references: [
                {
                  matched_text: '\uE200cite\uE202turn0search0\uE201',
                  alt: '[Ollama Docs](https://ollama.com)',
                  title: 'Ollama Docs',
                  url: 'https://ollama.com',
                },
              ],
            },
          },
        },
      },
    };

    const doc = new DOMParser().parseFromString('<html><body></body></html>', 'text/html');
    const seenConvHeaders: Array<HeadersInit | undefined> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/session')) {
        return new Response(
          JSON.stringify({ accessToken: 'tok-test', account: { id: 'ws-team-42' } }),
          { status: 200 },
        );
      }
      if (url.includes('/backend-api/conversation/conv-live-1')) {
        seenConvHeaders.push(init?.headers);
        return new Response(JSON.stringify(livePayload), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const conv = await extractConversationViaLiveApi(doc, 'https://chatgpt.com/c/conv-live-1', {
      fetcher: mockFetch,
    });
    expect(conv).not.toBeNull();
    expect((seenConvHeaders[0] as Record<string, string>)?.['ChatGPT-Account-Id']).toBe('ws-team-42');
    expect(conv!.extraction?.route).toBe('chatgpt_api');
    expect(conv!.extraction?.completeness).toBe('complete');
    // Skips hidden system context and empty tool-call stub; keeps user + canvas + final reply
    expect(conv!.messages.map((m) => m.id)).toEqual(['m-user', 'm-canvas', 'm-reply']);
    expect(conv!.messages[0]?.rawText).toContain('server-debug.log');
    // Shell command `$ollama run llama3$` kept as plain text, not math node
    expect(conv!.messages[0]?.blocks.some((b) => b.type === 'paragraph' && b.inlines.some((n) => n.type === 'math'))).toBe(false);
    expect(conv!.messages[1]?.rawText).toContain('Ollama Config');
    expect(conv!.messages[1]?.rawText).toContain('Q4_K_M');
    expect(conv!.messages[2]?.rawText).toContain('Ollama Docs');
    expect(conv!.messages[2]?.rawText).not.toContain('\uE200');
    expect((seenConvHeaders[0] as Record<string, string>)?.['oai-device-id']).toBeTruthy();
    expect((seenConvHeaders[0] as Record<string, string>)?.['oai-language']).toBeTruthy();

    // JWT fallback for ChatGPT-Account-Id + structured widget parts + onFallback notification
    const jwtPayload = btoa(
      JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'jwt-acct-99' } }),
    );
    const jwtToken = `hdr.${jwtPayload}.sig`;
    const jwtHeaders: Array<HeadersInit | undefined> = [];
    const widgetPayload = {
      title: 'Widget Payload',
      conversation_id: 'conv-live-2',
      current_node: 'wn2',
      mapping: {
        wn1: { id: 'wn1', parent: null, children: ['wn2'], message: null },
        wn2: {
          id: 'wn2',
          parent: 'wn1',
          children: [],
          message: {
            id: 'm-widget',
            author: { role: 'assistant' },
            content: {
              content_type: 'multimodal_text',
              parts: [
                { title: 'Checklist', items: [{ label: 'Revised CV', value: 'Ready' }, 'LOM'] },
              ],
            },
          },
        },
      },
    };
    const widgetFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/session')) {
        return new Response(JSON.stringify({ accessToken: jwtToken }), { status: 200 });
      }
      if (url.includes('/backend-api/conversation/conv-live-2')) {
        jwtHeaders.push(init?.headers);
        return new Response(JSON.stringify(widgetPayload), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };
    const conv2 = await extractConversationViaLiveApi(doc, 'https://chatgpt.com/c/conv-live-2', {
      fetcher: widgetFetch,
    });
    expect(conv2).not.toBeNull();
    expect((jwtHeaders[0] as Record<string, string>)?.['ChatGPT-Account-Id']).toBe('jwt-acct-99');
    expect(conv2!.messages[0]?.rawText).toContain('Checklist');
    expect(conv2!.messages[0]?.rawText).toContain('Revised CV');

    // Graceful null return on auth failure with fallback reason callback
    let fallbackReason = '';
    const failFetch: typeof fetch = async () => new Response('Forbidden', { status: 403 });
    const fallback = await extractConversationViaLiveApi(doc, 'https://chatgpt.com/c/conv-live-1', {
      fetcher: failFetch,
      onFallback: (reason) => {
        fallbackReason = reason;
      },
    });
    expect(fallback).toBeNull();
    expect(fallbackReason).toContain('403');
  });
});
