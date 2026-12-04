import { describe, expect, it } from 'vitest';
import { extractConversationFromDocument } from '../../src/adapters/chatgpt/dom-adapter';
import { SAMPLE_CHATGPT_DOM_HTML } from '../fixtures/sample-conversations';

describe('ChatGPT DOM Adapter', () => {
  it('extracts turns, code blocks with language, links, timestamps, and sanitizes XSS', async () => {
    const doc = new DOMParser().parseFromString(SAMPLE_CHATGPT_DOM_HTML, 'text/html');
    const conv = await extractConversationFromDocument(
      doc,
      'https://chatgpt.com/c/12345678-abcd-efgh',
    );

    expect(conv.id).toBe('12345678-abcd-efgh');
    expect(conv.title).toBe('DOM Extraction Test');
    expect(conv.messages).toHaveLength(2);
    expect(conv.messages[0]?.role).toBe('user');
    expect(conv.messages[0]?.timestamp).toBe('2026-12-04T10:00:00Z');

    // Script tag stripped cleanly
    expect(conv.messages[0]?.rawText).not.toContain('__xss');

    // Code block extracted without "Copy code" button noise
    const codeBlock = conv.messages[1]?.blocks.find((b) => b.type === 'code');
    expect(codeBlock?.type).toBe('code');
    if (codeBlock?.type === 'code') {
      expect(codeBlock.language).toBe('rust');
      expect(codeBlock.code).toContain('v.sort();');
      expect(codeBlock.code).not.toContain('Copy code');
    }

    // javascript: link sanitized away
    const serialized = JSON.stringify(conv.messages[1]);
    expect(serialized).not.toContain('javascript:alert');
    expect(serialized).toContain('https://doc.rust-lang.org/std/vec/struct.Vec.html');
  });

  it('detects partial extraction when non-contiguous turn gaps exist', async () => {
    const gapHtml = `
      <html><head><title>Gap Test | ChatGPT</title></head><body><main>
        <article data-testid="conversation-turn-2"><div data-message-author-role="user"><p>First loaded</p></div></article>
        <article data-testid="conversation-turn-6"><div data-message-author-role="assistant"><p>Later loaded</p></div></article>
      </main></body></html>
    `;
    const doc = new DOMParser().parseFromString(gapHtml, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/gap-test');

    expect(conv.extraction?.completeness).toBe('partial');
    expect(conv.extraction?.missingMessageCount).toBe(3);
    expect(conv.extraction?.warnings.some((w) => w.includes('non-contiguous turn gap'))).toBe(true);
    expect(conv.extraction?.warnings.some((w) => /official/i.test(w))).toBe(true);
  });

  it('warns on branch switchers, Continue generating buttons, and supports [data-message-id] fallback', async () => {
    const altHtml = `
      <html><head><title>Alt Layout | ChatGPT</title></head><body><main>
        <div data-message-id="fallback-1"><p>First prompt</p></div>
        <div data-message-id="fallback-2"><p>Partial answer</p><button>Continue generating</button><span>1 / 2</span></div>
      </main></body></html>
    `;
    const doc = new DOMParser().parseFromString(altHtml, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/alt-test');

    expect(conv.messages).toHaveLength(2);
    expect(conv.extraction?.completeness).toBe('partial');
    expect(conv.extraction?.warnings.some((w) => w.includes('Continue generating'))).toBe(true);
    expect(conv.extraction?.warnings.some((w) => w.includes('branches'))).toBe(true);
  });

  it('extracts li[data-message-role] and search-unit-key selector variants cleanly', async () => {
    const searchUnitHtml = `
      <html><head><title>Search Unit | ChatGPT</title></head><body><main>
        <div data-chatgpt-search-unit-key="turn-1:user"><p>Prompt via search unit</p></div>
        <div data-chatgpt-search-unit-key="turn-1:assistant"><div class="markdown"><p>Reply via search unit</p></div></div>
      </main></body></html>
    `;
    const doc1 = new DOMParser().parseFromString(searchUnitHtml, 'text/html');
    const conv1 = await extractConversationFromDocument(doc1, 'https://chatgpt.com/c/su-1');
    expect(conv1.messages).toHaveLength(2);
    expect(conv1.messages[0]?.role).toBe('user');
    expect(conv1.messages[1]?.role).toBe('assistant');
    expect(conv1.extraction?.completeness).toBe('complete');

    const liRoleHtml = `
      <html><head><title>LI Role | ChatGPT</title></head><body><main>
        <ul>
          <li data-message-role="user">User question</li>
          <li data-message-role="assistant">Assistant answer</li>
        </ul>
      </main></body></html>
    `;
    const doc2 = new DOMParser().parseFromString(liRoleHtml, 'text/html');
    const conv2 = await extractConversationFromDocument(doc2, 'https://chatgpt.com/c/li-1');
    expect(conv2.messages).toHaveLength(2);
    expect(conv2.messages[0]?.role).toBe('user');
    expect(conv2.messages[1]?.role).toBe('assistant');
  });

  it('extracts fallback prose containers while ignoring composer form and handles 0-message pages honestly', async () => {
    const proseHtml = `
      <html><head><title>Fallback Prose | ChatGPT</title></head><body><main>
        <div class="whitespace-pre-wrap">User text via prose fallback</div>
        <div class="markdown prose"><h6 class="sr-only">ChatGPT said:</h6><p>Assistant prose reply</p></div>
        <form><textarea>Draft unsent prompt</textarea></form>
      </main></body></html>
    `;
    const doc1 = new DOMParser().parseFromString(proseHtml, 'text/html');
    const conv1 = await extractConversationFromDocument(doc1, 'https://chatgpt.com/c/prose-1');
    expect(conv1.messages).toHaveLength(2);
    expect(conv1.messages[0]?.role).toBe('user');
    expect(conv1.messages[1]?.role).toBe('assistant');
    expect(conv1.messages[1]?.rawText).not.toContain('ChatGPT said:');
    expect(JSON.stringify(conv1.messages)).not.toContain('Draft unsent prompt');
    expect(conv1.extraction?.completeness).toBe('unverified');

    const emptyHtml = `<html><head><title>ChatGPT</title></head><body><main><form><textarea></textarea></form></main></body></html>`;
    const doc2 = new DOMParser().parseFromString(emptyHtml, 'text/html');
    const conv2 = await extractConversationFromDocument(doc2, 'https://chatgpt.com/');
    expect(conv2.messages).toHaveLength(0);
    expect(conv2.branches).toHaveLength(0);
    expect(conv2.extraction?.completeness).toBe('unverified');
    expect(conv2.extraction?.warnings.some((w) => /Official Archive Import/i.test(w))).toBe(true);
  });

  it('captures carousel images via srcset/data-src, converts favicon pills to citations, strips Mapbox noise, structures place cards, and cleans currency & glyph artifacts', async () => {
    const richHtml = `
      <html><head><title>Rich Widgets | ChatGPT</title></head><body><main>
        <article data-testid="conversation-turn-2">
          <div data-testid="turn-action-controls"><button>☑ Copy</button></div>
          <div data-message-author-role="assistant" data-message-id="msg-rich-1">
            <div class="carousel">
              <a href="https://example.com/story" rel="noopener">
                <img src="https://images.openai.com/static-rsc-4/low?purpose=inline"
                     srcset="https://images.openai.com/static-rsc-4/low?purpose=inline 400w, https://images.openai.com/static-rsc-4/high?purpose=inline 1200w"
                     alt="Skyline view" width="800" height="500" />
              </a>
              <img data-src="https://cdn.news.example.org/photo?id=9" alt="Harbor" width="600" height="400" />
            </div>
            <div class="markdown prose">
              <p>☑ GDP rose from \\$456.3 billion to \\$2,597 per capita.</p>
              <p>Sources:
                <a href="https://data.worldbank.org/indicator" rel="noopener">
                  <img src="https://www.google.com/s2/favicons?domain=data.worldbank.org" width="16" height="16" />
                  <span>World Bank</span><span>+1</span>
                </a>
                <a href="https://data.example.org/stats" rel="noopener">
                  <img src="https://t3.gstatic.com/faviconV2?url=https://data.example.org" />
                  <span>Data</span><span>+1</span>
                </a>
              </p>
              <div class="mapboxgl-map">
                <div class="mapboxgl-control-container">
                  <div>Use two fingers to move the map</div>
                  <div>Use ctrl + scroll to zoom the map</div>
                  <div class="mapboxgl-ctrl-attrib">© Mapbox</div>
                </div>
                <canvas></canvas>
              </div>
              <div data-testid="place-card-1">
                <h3>National Museum</h3>
                <span>4.8 ★</span>
                <span>History museum</span>
                <a href="https://maps.example.com/museum" rel="noopener">Directions</a>
              </div>
            </div>
          </div>
        </article>
      </main></body></html>
    `;

    const doc = new DOMParser().parseFromString(richHtml, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/rich-1');

    expect(conv.messages).toHaveLength(1);
    const msg = conv.messages[0]!;

    // Only real carousel images collected, NOT google/gstatic favicons
    expect(conv.assets.map((a) => a.sourceUrl)).toEqual([
      'https://images.openai.com/static-rsc-4/high?purpose=inline',
      'https://cdn.news.example.org/photo?id=9',
    ]);
    expect(JSON.stringify(msg)).not.toContain('s2/favicons');
    expect(JSON.stringify(msg)).not.toContain('faviconV2');

    // Citations normalized from pills without +1 badge noise
    expect(msg.citations.map((c) => c.title)).toContain('World Bank');
    expect(msg.citations.map((c) => c.title)).toContain('Data');

    // Currency $ unescaped and stray checkbox glyph removed
    expect(msg.rawText).toContain('$456.3 billion to $2,597');
    expect(msg.rawText).not.toContain('\\$456.3');
    expect(msg.rawText).not.toContain('☑');

    // Mapbox overlay noise stripped & place card structured as callout
    expect(msg.rawText).not.toContain('Use two fingers to move the map');
    expect(msg.rawText).not.toContain('Use ctrl + scroll to zoom the map');
    expect(msg.rawText).not.toContain('© Mapbox');
    const placeCallout = msg.blocks.find((b) => b.type === 'callout');
    expect(placeCallout?.type).toBe('callout');
    if (placeCallout?.type === 'callout') {
      expect(placeCallout.title).toBe('Locations & Places');
    }
  });

  it('preserves sequential block/list ordering alongside follow-up option labels, cleans sibling +1 citation pills, and cleans titles', async () => {
    const html = `
      <html><head><title>☑ Bangladesh Overview | ChatGPT</title></head><body><main>
        <article data-testid="conversation-turn-1">
          <div data-message-author-role="user" data-message-id="msg-u1"><p>hello tell me about bangladesh</p></div>
        </article>
        <article data-testid="conversation-turn-2">
          <div data-message-author-role="assistant" data-message-id="msg-a1">
            <div class="markdown prose">
              <h2>1. Geography</h2>
              <ul>
                <li>Total area: 147,570 sq km</li>
                <li>Major rivers: Padma, Jamuna, Meghna</li>
              </ul>
              <h2>2. Tourist Attractions</h2>
              <ul>
                <li><strong>Cox's Bazar</strong> – Longest sandy sea beach</li>
                <li><strong>Sundarbans</strong> – Mangrove forest</li>
              </ul>
              <span class="citation">
                <a href="https://www.thedailystar.net/sports" rel="noopener">The Daily Star</a>
                <span>+1</span>
              </span>
              <div data-testid="followup-question-card">
                <h3>What would you like to explore next?</h3>
                <div role="radiogroup">
                  <label><input type="radio" name="topic" checked /> Current situation of Bangladesh</label>
                  <label><input type="radio" name="topic" /> Bangladesh economy and GDP</label>
                </div>
              </div>
            </div>
          </div>
        </article>
        <article data-testid="conversation-turn-3">
          <div data-message-author-role="user" data-message-id="msg-u2"><p>top players</p></div>
        </article>
        <article data-testid="conversation-turn-4">
          <div data-message-author-role="assistant" data-message-id="msg-a2"><div class="markdown"><p>Shakib Al Hasan</p></div></div>
        </article>
      </main></body></html>
    `;

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/order-test');

    expect(conv.title).toBe('Bangladesh Overview');
    expect(conv.messages).toHaveLength(4);
    const msg = conv.messages[1]!;

    // Headings and lists stay strictly in sequential section order
    const blockTypes = msg.blocks.map((b) => b.type);
    expect(blockTypes.slice(0, 4)).toEqual(['heading', 'list', 'heading', 'list']);

    // Follow-up labels stay inline at the end without detaching earlier lists
    expect(msg.rawText).toContain('Current situation of Bangladesh');
    expect(msg.rawText).toContain('Bangladesh economy and GDP');

    // Sibling +1 citation badge cleaned into msg.citations
    expect(msg.citations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: 'The Daily Star', url: 'https://www.thedailystar.net/sports' }),
      ]),
    );
    expect(msg.rawText).not.toContain('The Daily Star+1');
  });
});
