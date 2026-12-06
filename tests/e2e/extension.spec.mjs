import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipReader, ZipWriter } from '@zip.js/zip.js';

const EXTENSION_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');
const USER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-e2e-profile-'));
const DOWNLOADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-e2e-downloads-'));

const VALID_1X1_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
);

async function buildSampleChatGptZip(outPath) {
  const writer = new ZipWriter(new BlobWriter('application/zip'));
  const conversations = [
    {
      id: 'e2e-conv-1',
      title: 'Playwright E2E Verification Thread',
      create_time: 1730000000,
      update_time: 1730000500,
      current_node: 'n4',
      mapping: {
        root: { id: 'root', parent: null, children: ['n1'], message: null },
        n1: {
          id: 'n1',
          parent: 'root',
          children: ['n2'],
          message: {
            id: 'm1',
            author: { role: 'user' },
            create_time: 1730000010,
            content: {
              content_type: 'text',
              parts: ['Test Typst WASM + PNG image inside real Chrome MV3 offscreen document.'],
            },
          },
        },
        n2: {
          id: 'n2',
          parent: 'n1',
          children: ['n3'],
          message: {
            id: 'm2',
            author: { role: 'assistant' },
            create_time: 1730000020,
            content: {
              content_type: 'multimodal_text',
              parts: [
                '# Typst Offscreen Test\n\nFormula: $a^2 + b^2 = c^2$\n\n```ts\nexport const ok = true;\n```\n\n| Item | Status |\n|---|---|\n| WASM | Loaded |',
                {
                  content_type: 'image_asset_pointer',
                  asset_pointer: 'file-service://file-e2e-img-1',
                  width: 64,
                  height: 64,
                },
              ],
            },
          },
        },
        n3: {
          id: 'n3',
          parent: 'n2',
          children: ['n4'],
          message: {
            id: 'm3',
            author: { role: 'user' },
            create_time: 1730000030,
            content: { content_type: 'text', parts: ['Also test Bengali: বাংলা এবং English.'] },
          },
        },
        n4: {
          id: 'n4',
          parent: 'n3',
          children: [],
          message: {
            id: 'm4',
            author: { role: 'assistant' },
            create_time: 1730000040,
            content: { content_type: 'text', parts: ['Confirmed! [Link](https://example.com)'] },
          },
        },
      },
    },
  ];
  await writer.add('conversations.json', new TextReader(JSON.stringify(conversations)));
  await writer.add('file-e2e-img-1.png', new Uint8ArrayReader(VALID_1X1_PNG));
  const blob = await writer.close();
  fs.writeFileSync(outPath, Buffer.from(await blob.arrayBuffer()));
}

async function run() {
  const sampleZipFile = path.join(os.tmpdir(), 'tv-e2e-sample.zip');
  await buildSampleChatGptZip(sampleZipFile);

  console.log('Launching Chromium with unpacked extension:', EXTENSION_PATH);
  const context = await chromium.launchPersistentContext(USER_DATA_DIR, {
    channel: 'chromium',
    headless: true,
    acceptDownloads: true,
    downloadsPath: DOWNLOADS_DIR,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--no-sandbox',
    ],
  });

  try {
    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent('serviceworker', { timeout: 15000 });
    }
    const extUrl = serviceWorker.url();
    const match = extUrl.match(/^chrome-extension:\/\/([^/]+)\//);
    if (!match) throw new Error(`Unexpected service worker URL: ${extUrl}`);
    const extId = match[1];
    console.log('Loaded extension ID:', extId);

    const consoleErrors = [];
    const page = await context.newPage();
    page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`console.error: ${msg.text()}`);
    });

    await page.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=ThreadVault');

    // Upload official ChatGPT ZIP archive containing conversations.json + PNG image
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles(sampleZipFile);
    await page.waitForSelector('strong:has-text("Playwright E2E Verification Thread")', { timeout: 10000 });
    await page.waitForSelector('text=4 messages', { timeout: 5000 });
    await page.waitForSelector('text=1 assets', { timeout: 5000 });
    await page.waitForSelector('text=COMPLETE', { timeout: 5000 });

    // Exercise Message Selection controls (Assistant Only -> Pick Messages -> restore All)
    await page.waitForSelector('[data-testid="message-selection-card"]', { timeout: 5000 });
    await page.click('button:has-text("Assistant Only (2)")');
    await page.waitForSelector('text=2 / 4 selected', { timeout: 5000 });
    await page.click('button:has-text("Pick Messages")');
    await page.waitForSelector('.tv-msg-list', { timeout: 5000 });
    await page.click('button:has-text("All (4)")');
    await page.waitForSelector('text=4 / 4 selected', { timeout: 5000 });
    await page.click('button:has-text("Hide Messages")');

    // Select all 5 formats
    for (const labelText of ['Markdown', 'HTML', 'JSON', 'ZIP Package']) {
      const cb = page.locator(`label:has-text("${labelText}") input[type="checkbox"]`);
      if (!(await cb.isChecked())) {
        await cb.check();
      }
    }

    // Trigger export via MV3 Background -> Offscreen -> Web Worker -> Typst WASM -> Verification -> Downloads
    await page.click('button:has-text("Export Conversation")');

    await page.waitForSelector('text=/Verified: PASS|FAILED/', { timeout: 30000 });
    const jobsDump = await page.evaluate(async () => {
      return new Promise((resolve) => {
        const req = globalThis.indexedDB.open('threadvault_db');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('jobs', 'readonly');
          const getAll = tx.objectStore('jobs').getAll();
          getAll.onsuccess = () => resolve(getAll.result);
        };
        req.onerror = () => resolve([]);
      });
    });

    const job = jobsDump[0];
    if (!job || job.stage !== 'completed' || !job.verification?.passed) {
      throw new Error(`Export job did not complete cleanly: ${JSON.stringify(job)}`);
    }
    if (job.assetsProcessed !== 1 || job.generatedFiles.length !== 5) {
      throw new Error(`Unexpected asset/file counts: ${JSON.stringify(job)}`);
    }

    // Inspect the actual ZIP artifact persisted in IndexedDB to confirm embedded image + 4 formats + report
    const zipContents = await page.evaluate(async (jobId) => {
      return new Promise((resolve) => {
        const req = globalThis.indexedDB.open('threadvault_db');
        req.onsuccess = async () => {
          const db = req.result;
          const tx = db.transaction('artifacts', 'readonly');
          const reqArt = tx.objectStore('artifacts').get(`${jobId}_zip`);
          reqArt.onsuccess = async () => {
            const rec = reqArt.result;
            const buf = await rec.blob.arrayBuffer();
            resolve(Array.from(new Uint8Array(buf)));
          };
        };
      });
    }, job.id);

    const zipReader = new ZipReader(new BlobReader(new Blob([new Uint8Array(zipContents)])));
    const zipEntries = await zipReader.getEntries();
    const zipNames = zipEntries.map((e) => e.filename);
    await zipReader.close();
    console.log('Exported ZIP entries:', zipNames);
    for (const expected of [
      'conversation.pdf',
      'conversation.md',
      'conversation.html',
      'conversation.json',
      'export-report.json',
      'images/file-e2e-img-1.png',
    ]) {
      if (!zipNames.includes(expected)) {
        throw new Error(`Missing expected ZIP entry: ${expected}`);
      }
    }

    // Verify closing and reopening popup preserves job history & verified result
    await page.close();
    const page2 = await context.newPage();
    await page2.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: 'networkidle' });
    await page2.waitForSelector('text=Verified: PASS', { timeout: 10000 });
    await page2.waitForSelector('text=Download Files (5)', { timeout: 10000 });

    if (consoleErrors.length > 0) {
      throw new Error(`Console/page errors detected:\n${consoleErrors.join('\n')}`);
    }

    console.log('E2E Extension test (with ZIP asset round-trip & popup recovery) PASSED cleanly!');
  } finally {
    await context.close();
    fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
    fs.rmSync(DOWNLOADS_DIR, { recursive: true, force: true });
    fs.rmSync(sampleZipFile, { force: true });
  }
}

run().catch((err) => {
  console.error('E2E Extension test FAILED:', err);
  process.exit(1);
});
