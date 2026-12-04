import { describe, expect, it } from 'vitest';
import { parseOfficialChatGptExport } from '../../src/adapters/official-import/chatgpt-json';
import { parseThreadVaultJson } from '../../src/adapters/official-import/threadvault-json';
import { selectMessagesForBranchScope } from '../../src/core/branches/branch-builder';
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
});
