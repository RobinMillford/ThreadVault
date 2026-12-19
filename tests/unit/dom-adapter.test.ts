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

  it('captures 4+ turns across conversation-turn-list wrappers and mixed role/turn selectors with rich images, tables, and lists', async () => {
    const multiTurnHtml = `
      <html><head><title>University of Wurzburg | ChatGPT</title></head><body><main>
        <div data-testid="conversation-turn-list">
          <article data-testid="conversation-turn-1">
            <div data-message-author-role="user" data-message-id="m-u1"><p>tell me about university of wurzburg</p></div>
          </article>
          <article data-testid="conversation-turn-2">
            <div data-message-author-role="assistant" data-message-id="m-a1">
              <div class="carousel"><img src="https://images.openai.com/static-rsc-4/campus?purpose=inline" alt="JMU Campus" width="800" height="500" /></div>
              <div class="markdown prose">
                <h2>University of Würzburg</h2>
                <table><thead><tr><th>Area</th><th>Strength</th></tr></thead><tbody><tr><td>Physics</td><td>Quantum optics</td></tr></tbody></table>
                <ul><li>10 faculties</li><li>25,000+ students</li></ul>
              </div>
            </div>
          </article>
          <div data-message-author-role="user" data-message-id="m-u2"><p>tell me about PhD funding</p></div>
          <div data-turn="assistant" data-message-id="m-a2">
            <div class="markdown prose">
              <p>PhD positions often follow TV-L E13.</p>
              <ol><li>Individual doctorate</li><li>Structured graduate school</li></ol>
            </div>
          </div>
        </div>
      </main></body></html>
    `;

    const doc = new DOMParser().parseFromString(multiTurnHtml, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/wurzburg-4');

    expect(conv.messages).toHaveLength(4);
    expect(conv.messages.map((m) => m.id)).toEqual(['m-u1', 'm-a1', 'm-u2', 'm-a2']);
    expect(conv.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(conv.assets.map((a) => a.sourceUrl)).toEqual([
      'https://images.openai.com/static-rsc-4/campus?purpose=inline',
    ]);
    expect(conv.messages[1]?.blocks.some((b) => b.type === 'table')).toBe(true);
    expect(conv.messages[1]?.blocks.some((b) => b.type === 'list')).toBe(true);
    expect(conv.messages[3]?.blocks.some((b) => b.type === 'list')).toBe(true);
    expect(conv.extraction?.completeness).toBe('complete');
  });

  it('collects virtualized turns incrementally across upward/downward scroll sweeps and reports partial when step limit cuts off', async () => {
    const virtualHtml = `
      <html><head><title>Virtualized Thread | ChatGPT</title></head><body>
        <div id="outer-scroller" class="overflow-y-auto">
          <main id="thread-main"></main>
        </div>
      </body></html>
    `;
    const doc = new DOMParser().parseFromString(virtualHtml, 'text/html');
    const scroller = doc.getElementById('outer-scroller') as HTMLElement;
    const main = doc.getElementById('thread-main')!;

    const renderWindow = (top: number) => {
      if (top < 600) {
        main.innerHTML = `
          <article data-testid="conversation-turn-1"><div data-message-author-role="user" data-message-id="v-1"><p>Q1</p><pre class="overflow-y-auto"><code>code</code></pre></div></article>
          <article data-testid="conversation-turn-2"><div data-message-author-role="assistant" data-message-id="v-2"><div class="markdown"><p>A1</p></div></div></article>
        `;
      } else {
        main.innerHTML = `
          <article data-testid="conversation-turn-3"><div data-message-author-role="user" data-message-id="v-3"><p>Q2</p></div></article>
          <article data-testid="conversation-turn-4"><div data-message-author-role="assistant" data-message-id="v-4"><div class="markdown"><p>A2</p></div></div></article>
        `;
      }
    };

    let currentTop = 900;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 1800, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => currentTop,
      set: (val: number) => {
        currentTop = val;
        renderWindow(currentTop);
      },
      configurable: true,
    });
    renderWindow(currentTop);

    const fullConv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/virt-1', {
      autoScrollToLoad: true,
      maxScrollSteps: 20,
      scrollDelayMs: 0,
    });

    expect(fullConv.messages.map((m) => m.id)).toEqual(['v-1', 'v-2', 'v-3', 'v-4']);
    expect(fullConv.extraction?.completeness).toBe('complete');
    expect(fullConv.extraction?.extractedMessageCount).toBe(4);

    // Simulate step limit cutting off mid-sweep from top
    currentTop = 900;
    renderWindow(currentTop);
    const partialConv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/virt-2', {
      autoScrollToLoad: true,
      maxScrollSteps: 1,
      scrollDelayMs: 0,
    });
    expect(partialConv.extraction?.completeness).toBe('partial');
    expect(partialConv.extraction?.warnings.some((w) => /step limit/i.test(w))).toBe(true);
  });

  it('deduplicates nested or repeated assistant turns without dropping distinct short user turns', async () => {
    const longAnswer =
      'Here is a detailed thermodynamic derivation covering heat conduction, boundary resistance, and freezing behavior in pipes over extended exposure.';
    const dupHtml = `
      <html>
        <head><title>Pipe Heat Transfer | ChatGPT</title></head>
        <body>
          <main id="dup-main">
            <div data-testid="conversation-turn-1" data-message-author-role="user" data-message-id="u1">
              <div class="whitespace-pre-wrap">Yes</div>
            </div>
            <div data-testid="conversation-turn-2" data-message-author-role="assistant" data-message-id="a1">
              <div class="markdown"><p>Initial answer explaining the setup.</p></div>
            </div>
            <div data-testid="conversation-turn-3" data-message-author-role="user" data-message-id="u2">
              <div class="whitespace-pre-wrap">Yes</div>
            </div>
            <article data-testid="conversation-turn-4">
              <div data-message-author-role="assistant">
                <div data-message-author-role="assistant">
                  <div class="markdown"><p>${longAnswer}</p></div>
                </div>
              </div>
            </article>
            <article data-testid="conversation-turn-4-duplicate">
              <div data-message-author-role="assistant">
                <div class="markdown"><p>${longAnswer}</p></div>
              </div>
            </article>
          </main>
        </body>
      </html>
    `;
    const doc = new DOMParser().parseFromString(dupHtml, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/dup-test');

    expect(conv.messages).toHaveLength(4);
    expect(conv.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(conv.messages[0]?.rawText?.trim()).toBe('Yes');
    expect(conv.messages[2]?.rawText?.trim()).toBe('Yes');
    expect(conv.messages[3]?.rawText).toContain('detailed thermodynamic derivation');
  });

  it('extracts KaTeX annotations instead of garbled katex-html and parses Markdown in user messages', async () => {
    const mathUserHtml = `
      <html>
        <head><title>Math &amp; Formatting - ChatGPT</title></head>
        <body>
          <main>
            <article data-testid="conversation-turn-1">
              <div data-message-author-role="user" data-message-id="um-1">
                <div class="whitespace-pre-wrap">The pipe is **frozen** at *minus* 10 degrees:\n- Check \`sensor_a\`<script>window.__xss=1</script></div>
              </div>
            </article>
            <article data-testid="conversation-turn-2">
              <div data-message-author-role="assistant" data-message-id="am-1">
                <div class="markdown">
                  <p>We compute <span class="katex"><span class="katex-mathml"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">N_c K_1</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">NcK1</span></span> first.</p>
                  <span class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">f_{\\max}(e) = \\frac{c_{\\min}}{d_{\\max}}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">fe,fcminfdmax</span></span></span>
                </div>
              </div>
            </article>
          </main>
        </body>
      </html>
    `;
    const doc = new DOMParser().parseFromString(mathUserHtml, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/katex-1');

    expect(conv.title).toBe('Math & Formatting');
    expect(conv.messages).toHaveLength(2);

    // User markdown formatting parsed and script stripped
    const userBlocks = conv.messages[0]?.blocks ?? [];
    expect(conv.messages[0]?.rawText).not.toContain('__xss');
    expect(conv.messages[0]?.rawText).not.toContain('**frozen**');
    const userPara = userBlocks.find((b) => b.type === 'paragraph');
    expect(userPara?.type === 'paragraph' && userPara.inlines.some((n) => n.type === 'text' && n.text === 'frozen' && n.bold)).toBe(true);
    expect(userPara?.type === 'paragraph' && userPara.inlines.some((n) => n.type === 'text' && n.text === 'minus' && n.italic)).toBe(true);
    expect(userBlocks.some((b) => b.type === 'list')).toBe(true);

    // Assistant KaTeX extracted cleanly without garbled .katex-html spans
    const assistantBlocks = conv.messages[1]?.blocks ?? [];
    const inlinePara = assistantBlocks.find((b) => b.type === 'paragraph');
    expect(
      inlinePara?.type === 'paragraph' &&
        inlinePara.inlines.some((n) => n.type === 'math' && n.latex === 'N_c K_1'),
    ).toBe(true);
    const displayMath = assistantBlocks.find((b) => b.type === 'math');
    expect(displayMath?.type === 'math' && displayMath.latex).toBe(
      'f_{\\max}(e) = \\frac{c_{\\min}}{d_{\\max}}',
    );
    expect(conv.messages[1]?.rawText).not.toContain('fe,fcminfdmax');
    expect(conv.messages[1]?.rawText).not.toContain('NcK1');
  });

  it('clamps cover titles instead of using a 300-word user prompt and prefers sidebar title when doc.title is generic', async () => {
    const longPrompt = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    const htmlNoSidebar = `
      <html>
        <head><title>ChatGPT</title></head>
        <body>
          <main>
            <div data-testid="conversation-turn-1" data-message-author-role="user" data-message-id="lt-1">
              <div class="whitespace-pre-wrap">${longPrompt}</div>
            </div>
            <div data-testid="conversation-turn-2" data-message-author-role="assistant" data-message-id="lt-2">
              <div class="markdown"><h1>Section Inside Turn Should Not Be Cover Title</h1><p>Reply</p></div>
            </div>
          </main>
        </body>
      </html>
    `;
    const doc1 = new DOMParser().parseFromString(htmlNoSidebar, 'text/html');
    const conv1 = await extractConversationFromDocument(doc1, 'https://chatgpt.com/c/long-title');
    expect(conv1.title.length).toBeLessThanOrEqual(80);
    expect(conv1.title.endsWith('…')).toBe(true);
    expect(conv1.title).not.toContain('Section Inside Turn');

    const htmlWithSidebar = `
      <html>
        <head><title>New chat - ChatGPT</title></head>
        <body>
          <nav><a href="/c/side-title" aria-current="page">Cryogenic Pipe Thermal Analysis</a></nav>
          <main>
            <div data-testid="conversation-turn-1" data-message-author-role="user" data-message-id="st-1">
              <div class="whitespace-pre-wrap">${longPrompt}</div>
            </div>
          </main>
        </body>
      </html>
    `;
    const doc2 = new DOMParser().parseFromString(htmlWithSidebar, 'text/html');
    const conv2 = await extractConversationFromDocument(doc2, 'https://chatgpt.com/c/side-title');
    expect(conv2.title).toBe('Cryogenic Pipe Thermal Analysis');
  });

  it('ignores citation/source/sidebar Show more buttons while flagging real Continue generating controls', async () => {
    const okHtml = `
      <html>
        <head><title>Sources Test | ChatGPT</title></head>
        <body>
          <nav><button>Show more</button></nav>
          <main>
            <div data-testid="conversation-turn-1" data-message-author-role="user" data-message-id="sm-1">
              <div class="whitespace-pre-wrap">Tell me about citations</div>
            </div>
            <div data-testid="conversation-turn-2" data-message-author-role="assistant" data-message-id="sm-2">
              <div class="markdown"><p>Here are your sources.</p></div>
              <div data-testid="citations-drawer"><button>Show more</button></div>
              <div class="sources-panel"><button>Load more sources</button></div>
            </div>
          </main>
        </body>
      </html>
    `;
    const okDoc = new DOMParser().parseFromString(okHtml, 'text/html');
    const okConv = await extractConversationFromDocument(okDoc, 'https://chatgpt.com/c/showmore-ok');
    expect(okConv.extraction?.completeness).toBe('complete');
    expect(okConv.extraction?.warnings).toHaveLength(0);

    const truncHtml = `
      <html>
        <head><title>Truncated Test | ChatGPT</title></head>
        <body>
          <main>
            <div data-testid="conversation-turn-1" data-message-author-role="assistant" data-message-id="tr-1">
              <div class="markdown"><p>Partial answer...</p></div>
              <button>Continue generating</button>
            </div>
          </main>
        </body>
      </html>
    `;
    const truncDoc = new DOMParser().parseFromString(truncHtml, 'text/html');
    const truncConv = await extractConversationFromDocument(truncDoc, 'https://chatgpt.com/c/showmore-trunc');
    expect(truncConv.extraction?.completeness).toBe('partial');
  });

  it('never gets stuck in an infinite middle-to-end scroll loop when page scroll anchoring rebounds scrollTop', async () => {
    const reboundHtml = `
      <html><head><title>Rebound Scroll Thread | ChatGPT</title></head><body>
        <div id="outer-scroller" class="overflow-y-auto">
          <main id="thread-main">
            <article data-testid="conversation-turn-1"><div data-message-author-role="user" data-message-id="rb-1"><p>Turn 1 question</p></div></article>
            <article data-testid="conversation-turn-2"><div data-message-author-role="assistant" data-message-id="rb-2"><div class="markdown"><p>Turn 2 answer</p></div></div></article>
            <article data-testid="conversation-turn-3"><div data-message-author-role="user" data-message-id="rb-3"><p>Turn 3 question</p></div></article>
            <article data-testid="conversation-turn-4"><div data-message-author-role="assistant" data-message-id="rb-4"><div class="markdown"><p>Turn 4 answer</p></div></div></article>
          </main>
        </div>
      </body></html>
    `;
    const doc = new DOMParser().parseFromString(reboundHtml, 'text/html');
    const scroller = doc.getElementById('outer-scroller') as HTMLElement;

    let currentTop = 6000;
    let scrollWrites = 0;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 8000, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => currentTop,
      set: (val: number) => {
        scrollWrites++;
        // Simulate ChatGPT ResizeObserver / overflow-anchor snapping middle scroll positions back to the end
        if (val >= 2000 && val <= 4500 && scrollWrites < 60) {
          currentTop = 6000;
        } else {
          currentTop = val;
        }
      },
      configurable: true,
    });

    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/rebound-1', {
      autoScrollToLoad: true,
      maxScrollSteps: 80,
      scrollDelayMs: 0,
    });

    expect(conv.messages.map((m) => m.id)).toEqual(['rb-1', 'rb-2', 'rb-3', 'rb-4']);
    expect(conv.extraction?.completeness).toBe('complete');
    // Must complete cleanly without exhausting maxScrollSteps (80) in a rebound loop
    expect(scrollWrites).toBeLessThan(65);
    expect(currentTop).toBe(6000);
  });

  it('captures button-wrapped images, contenteditable canvas turns, split assistant roleNodes, and bottom turns across virtualized sweeps', async () => {
    const complexHtml = `
      <html><head><title>Complex Modern Turns | ChatGPT</title></head><body>
        <div id="scroller" class="overflow-y-auto">
          <main id="main-root"></main>
        </div>
      </body></html>
    `;
    const doc = new DOMParser().parseFromString(complexHtml, 'text/html');
    const scroller = doc.getElementById('scroller') as HTMLElement;
    const main = doc.getElementById('main-root')!;

    const renderRange = (top: number) => {
      if (top < 700) {
        main.innerHTML = `
          <article data-testid="conversation-turn-1">
            <div data-message-author-role="user" data-message-id="cx-1">
              <button type="button"><img src="https://files.oaiusercontent.com/shot-1.png" alt="Screenshot" /></button>
              <div class="whitespace-pre-wrap">show it like this</div>
            </div>
          </article>
          <article data-testid="conversation-turn-2">
            <div data-message-author-role="assistant" data-message-id="cx-2a">
              <div class="markdown"></div>
              <button type="button"><p>Code output summary</p></button>
            </div>
            <div data-message-author-role="assistant" data-message-id="cx-2b">
              <div class="markdown"><p>Here is the structured answer based on your screenshot.</p></div>
            </div>
          </article>
        `;
      } else {
        main.innerHTML = `
          <article data-testid="conversation-turn-3">
            <div data-message-author-role="user" data-message-id="cx-3">
              <div class="whitespace-pre-wrap">Update the canvas draft</div>
            </div>
          </article>
          <article data-testid="conversation-turn-4">
            <div data-message-author-role="assistant" data-message-id="cx-4">
              <div contenteditable="true" data-testid="canvas-preview">Draft preview</div>
              <div class="markdown"><p>Got it. Updated your ELITE Research Lab entry.</p></div>
            </div>
          </article>
        `;
      }
    };

    let topPos = 1500;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    // Note: scrollHeight is intentionally slightly smaller than initial top so maxTop (1400) < pos step overshoot edge case is exercised
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => topPos,
      set: (v: number) => {
        topPos = v;
        renderRange(topPos);
      },
      configurable: true,
    });
    renderRange(topPos);

    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/complex-1', {
      autoScrollToLoad: true,
      maxScrollSteps: 30,
      scrollDelayMs: 0,
    });

    expect(conv.messages.map((m) => m.id)).toEqual(['cx-1', 'cx-2a', 'cx-2b', 'cx-3', 'cx-4']);
    expect(conv.messages[0]?.blocks.some((b) => b.type === 'image')).toBe(true);
    expect(conv.messages[1]?.rawText).toContain('Code output summary');
    expect(conv.messages[2]?.rawText).toContain('structured answer');
    expect(conv.messages[4]?.rawText).toContain('Updated your ELITE Research Lab entry');
    expect(conv.extraction?.completeness).toBe('complete');
  });

  it('captures both data:image/svg+xml;charset=utf-8 diagrams and inline data-d-component="svg" diagrams', async () => {
    const svgXml = `<svg data-d-component="svg" viewBox="0 0 340 200" fill="currentColor" style="color:rgb(237, 237, 237)"><rect x="10" y="10" width="320" height="50" opacity=".13" stroke="#64748b"/><text x="170" y="40" text-anchor="middle" fill="currentColor">AgentOps Control Tower</text></svg>`;
    const dataSvgUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgXml)}`;
    const html = `
      <html><head><title>SVG Diagrams | ChatGPT</title></head><body><main>
        <div data-testid="conversation-turn-1" data-message-author-role="assistant" data-message-id="svg-m1">
          <div class="markdown">
            <p>Diagram via img:</p>
            <img src="${dataSvgUri}" alt="Img Architecture Diagram" />
            <p>Inline SVG diagram:</p>
            ${svgXml}
          </div>
        </div>
      </main></body></html>
    `;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/svg-cap');

    expect(conv.messages).toHaveLength(1);
    const imgBlocks = conv.messages[0]?.blocks.filter((b) => b.type === 'image') ?? [];
    expect(imgBlocks).toHaveLength(2);
    expect(conv.assets).toHaveLength(2);
    expect(conv.assets.every((a) => a.mimeType === 'image/svg+xml')).toBe(true);
    expect(conv.assets[0]?.sourceUrl).toContain('data:image/svg+xml;charset=utf-8,');
    expect(conv.assets[1]?.sourceUrl).toContain('data:image/svg+xml;charset=utf-8,');
  });

  it('captures image-only blob: user turns, PDF attachment buttons, Canvas/ProseMirror bodies, and filters empty sibling role stubs', async () => {
    const html = `
      <html><head><title>Attachments & Canvas | ChatGPT</title></head><body><main>
        <article data-testid="conversation-turn-1">
          <div data-message-author-role="user" data-message-id="u-blob-only">
            <button type="button">
              <img src="blob:https://chatgpt.com/abc-123-def" alt="User attachment" />
            </button>
          </div>
        </article>
        <article data-testid="conversation-turn-2">
          <div data-message-author-role="assistant"></div>
          <div data-message-author-role="assistant" data-message-id="a-canvas">
            <div class="markdown"><p>Clarification regarding enrolment</p></div>
            <div data-testid="canvas-card">
              <div>Clarification regarding enrolment</div>
              <div class="ProseMirror" contenteditable="true">
                <p>Wait for visa issuance before completing formal university enrolment.</p>
              </div>
            </div>
          </div>
        </article>
        <article data-testid="conversation-turn-3">
          <div data-message-author-role="user" data-message-id="u-pdf-only">
            <button type="button" data-testid="attachment-chip">
              <div>offer_letter.pdf</div>
              <div>PDF</div>
            </button>
          </div>
        </article>
        <article data-testid="conversation-turn-4">
          <div data-message-author-role="assistant" data-message-id="a-placeholder-safe">
            <div data-testid="response-placeholder-wrapper">
              <div class="markdown"><p>Your offer letter is valid for Summer Semester 2027.</p></div>
            </div>
          </div>
        </article>
      </main></body></html>
    `;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/att-1');

    expect(conv.messages).toHaveLength(4);
    expect(conv.messages[0]?.role).toBe('user');
    expect(conv.messages[0]?.blocks.some((b) => b.type === 'image' && b.src === 'blob:https://chatgpt.com/abc-123-def')).toBe(true);

    expect(conv.messages[1]?.role).toBe('assistant');
    expect(conv.messages[1]?.rawText).toContain('Wait for visa issuance before completing formal university enrolment.');
    // Repeated Canvas title should be deduplicated
    expect(conv.messages[1]?.rawText?.match(/Clarification regarding enrolment/g)?.length).toBe(1);

    expect(conv.messages[2]?.role).toBe('user');
    expect(conv.messages[2]?.rawText).toContain('offer_letter.pdf');

    expect(conv.messages[3]?.role).toBe('assistant');
    expect(conv.messages[3]?.rawText).toContain('Summer Semester 2027');
  });

  it('preserves strict top-to-bottom chronological order during virtualized scroll sweeps even without numeric turnIndex', async () => {
    const html = `
      <html><head><title>No TurnIndex Virtual Scroll | ChatGPT</title></head><body>
        <div id="scroller" class="overflow-y-auto">
          <main id="thread"></main>
        </div>
      </body></html>
    `;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const scroller = doc.getElementById('scroller') as HTMLElement;
    const thread = doc.getElementById('thread')!;

    const renderWindow = (top: number) => {
      if (top < 600) {
        thread.innerHTML = `
          <article data-testid="turn-uuid-a"><div data-message-author-role="user" data-message-id="m1"><div class="whitespace-pre-wrap">First prompt</div></div></article>
          <article data-testid="turn-uuid-b"><div data-message-author-role="assistant" data-message-id="m2"><div class="markdown"><p>First reply</p></div></div></article>
        `;
      } else if (top < 1300) {
        thread.innerHTML = `
          <article data-testid="turn-uuid-c"><div data-message-author-role="user" data-message-id="m3"><div class="whitespace-pre-wrap">Middle prompt</div></div></article>
          <article data-testid="turn-uuid-d"><div data-message-author-role="assistant" data-message-id="m4"><div class="markdown"><p>Middle reply</p></div></div></article>
        `;
      } else {
        thread.innerHTML = `
          <article data-testid="turn-uuid-e"><div data-message-author-role="user" data-message-id="m5"><div class="whitespace-pre-wrap">Last prompt</div></div></article>
          <article data-testid="turn-uuid-f"><div data-message-author-role="assistant" data-message-id="m6"><div class="markdown"><p>Last reply</p></div></div></article>
        `;
      }
    };

    let currentTop = 1800;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 2400, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => currentTop,
      set: (val: number) => {
        currentTop = val;
        renderWindow(currentTop);
      },
      configurable: true,
    });
    renderWindow(currentTop);

    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/no-idx-virt', {
      autoScrollToLoad: true,
      maxScrollSteps: 30,
      scrollDelayMs: 0,
    });

    expect(conv.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    expect(conv.messages.map((m) => m.rawText?.trim())).toEqual([
      'First prompt',
      'First reply',
      'Middle prompt',
      'Middle reply',
      'Last prompt',
      'Last reply',
    ]);
  });

  it('uses Phase 3 gap backtracking to recover middle turns skipped by coarse scroll steps', async () => {
    const doc = new DOMParser().parseFromString(
      `<!DOCTYPE html>
      <html>
        <head><title>Gap Backtrack Chat</title></head>
        <body>
          <main style="overflow-y:auto">
            <div id="thread"></div>
          </main>
        </body>
      </html>`,
      'text/html',
    );

    const scroller = doc.querySelector('main') as HTMLElement;
    const thread = doc.getElementById('thread') as HTMLElement;

    const renderWindow = (top: number) => {
      if (top <= 520) {
        thread.innerHTML = `
          <article data-testid="conversation-turn-1"><div data-message-author-role="user" data-message-id="g1"><div class="whitespace-pre-wrap">First user question</div></div></article>
        `;
      } else if (top >= 620 && top <= 740) {
        // Narrow scroll window missed by coarse 432px up/down steps, hit by fine 150px gap backtracking
        thread.innerHTML = `
          <article data-testid="conversation-turn-2"><div data-message-author-role="assistant" data-message-id="g2"><div class="markdown"><p>Recovered middle reply</p></div></div></article>
        `;
      } else if (top >= 1250) {
        thread.innerHTML = `
          <article data-testid="conversation-turn-3"><div data-message-author-role="user" data-message-id="g3"><div class="whitespace-pre-wrap">Follow-up question</div></div></article>
          <article data-testid="conversation-turn-4"><div data-message-author-role="assistant" data-message-id="g4"><div class="markdown"><p>Final reply</p></div></div></article>
        `;
      } else {
        thread.innerHTML = '';
      }
    };

    let currentTop = 1800;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 2400, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => currentTop,
      set: (val: number) => {
        currentTop = val;
        renderWindow(currentTop);
      },
      configurable: true,
    });
    renderWindow(currentTop);

    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/gap-backtrack', {
      autoScrollToLoad: true,
      maxScrollSteps: 40,
      scrollDelayMs: 0,
    });

    expect(conv.messages.map((m) => m.id)).toEqual(['g1', 'g2', 'g3', 'g4']);
    expect(conv.messages[1]?.rawText?.trim()).toBe('Recovered middle reply');
  });

  it('preserves full multi-section replies when copyable .markdown cards, tables, blockquotes, and short widget buttons sit alongside outer prose', async () => {
    const html = `
      <html><head><title>Visa Checklist | ChatGPT</title></head><body><main>
        <article data-testid="conversation-turn-1">
          <div data-message-author-role="user" data-message-id="u-1">
            <button type="button"><span>Assistent_certificate.pdf</span><span>PDF</span></button>
            <div class="whitespace-pre-wrap">How should I represent my research documents?</div>
          </div>
        </article>
        <article data-testid="conversation-turn-2">
          <h6 class="sr-only">ChatGPT said:</h6>
          <div data-message-author-role="assistant" data-message-id="a-1">
            <p>Assuming you receive no additional experience certificate, use the two existing offer letters.</p>
            <h2>1. How to represent your research experience</h2>
            <table>
              <thead><tr><th>Position</th><th>Start date</th><th>End date</th></tr></thead>
              <tbody><tr><td>Research Intern</td><td>15 May 2026</td><td>15 September 2026</td></tr></tbody>
            </table>
            <h2>2. Final recommended Europass CV section</h2>
            <div class="markdown">
              <p><strong>RESEARCH EXPERIENCE</strong></p>
              <p><strong>ELITE Research Lab LLC</strong> Remote, Bangladesh</p>
              <ul>
                <li>Contributed to research on customer behaviour, AI adoption and agentic purchasing, with a manuscript submitted to the Journal of the Academy of Marketing Science.</li>
                <li>Participated in medical imaging research involving chest X-ray classification for COVID-19, pneumonia and normal cases.</li>
              </ul>
            </div>
            <h3>Why I recommend removing January from the main date range</h3>
            <p>Your first formal appointment starts in May and removing earlier informal involvement avoids confusion.</p>
            <h2>3. Final recommended LOM paragraph</h2>
            <div class="markdown">
              <p>Alongside my professional experience, I have participated in unpaid research collaboration with ELITE Research Lab LLC, USA, working remotely from Bangladesh. I received a formal appointment as a Research Intern in May 2026 and was subsequently appointed as a Research Assistant on 19 October 2026.</p>
            </div>
            <h2>5. Possible visa interview questions</h2>
            <blockquote><p>After leaving Betopia in August 2026, I continued my academic research activities.</p></blockquote>
            <h2>8. What I would submit in your situation</h2>
            <div class="checklist-widget">
              <button type="button">Revised Europass CV</button>
              <button type="button">Revised Letter of Motivation</button>
            </div>
            <h2>9. How worried should you be?</h2>
            <div><strong>8.36/10</strong> Undergraduate CGPA · <button type="button">IEEE</button> September 2026</div>
            <div data-testid="turn-action-controls"><button type="button">Copy</button></div>
          </div>
        </article>
      </main></body></html>
    `;

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const conv = await extractConversationFromDocument(doc, 'https://chatgpt.com/c/multi-section-1', {
      autoScrollToLoad: false,
    });

    expect(conv.messages).toHaveLength(2);
    // File chip spans separated cleanly without gluing `pdfPDF`
    expect(conv.messages[0]?.rawText).toContain('Assistent_certificate.pdf (PDF)');
    expect(conv.messages[0]?.rawText).not.toContain('pdfPDF');

    const reply = conv.messages[1]!;
    expect(reply.rawText).toContain('Assuming you receive no additional experience certificate');
    expect(reply.rawText).toContain('1. How to represent your research experience');
    expect(reply.rawText).toContain('15 May 2026');
    expect(reply.rawText).toContain('RESEARCH EXPERIENCE');
    expect(reply.rawText).toContain('Why I recommend removing January from the main date range');
    expect(reply.rawText).toContain('Alongside my professional experience');
    expect(reply.rawText).toContain('5. Possible visa interview questions');
    expect(reply.rawText).toContain('After leaving Betopia in August 2026');
    expect(reply.rawText).toContain('Revised Europass CV');
    expect(reply.rawText).toContain('8.36/10');
    expect(reply.rawText).toContain('IEEE');
    expect(reply.rawText).not.toContain('ChatGPT said:');
    expect(reply.blocks.some((b) => b.type === 'table')).toBe(true);
    expect(reply.blocks.some((b) => b.type === 'blockquote')).toBe(true);
  });
});
