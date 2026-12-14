import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Conversation } from '../core/models/conversation';
import type { VerificationReport } from '../core/models/job';
import type { ExportFormat, ExportSettings } from '../core/models/settings';
import { filterConversationForSelection } from '../core/branches/branch-builder';
import { getExtensionApi } from '../utils/ext-api';

const ext = getExtensionApi();
if (ext?.runtime?.getURL) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = ext.runtime.getURL('wasm/pdf.worker.min.mjs');
}

export interface VerificationInput {
  conversation: Conversation;
  settings: ExportSettings;
  exportedCounts: Partial<Record<ExportFormat, number>>;
  pdfBytes?: Uint8Array;
  markdownText?: string;
  htmlText?: string;
  jsonText?: string;
}

export async function verifyExportOutputs(input: VerificationInput): Promise<VerificationReport> {
  const scoped = filterConversationForSelection(input.conversation, input.settings.advanced);
  const expectedCount = scoped.messages.length;
  const sourceMessageCount =
    input.conversation.extraction?.sourceMessageCount ?? input.conversation.messages.length;

  const errors: string[] = [];
  const warnings: string[] = [...(input.conversation.extraction?.warnings ?? [])];

  if (input.conversation.extraction?.completeness === 'partial') {
    warnings.push('Source extraction was partial; exported archive reflects only collected messages.');
  }

  for (const [fmt, count] of Object.entries(input.exportedCounts)) {
    if (typeof count === 'number' && count !== expectedCount) {
      errors.push(
        `Completeness mismatch in ${fmt}: expected ${expectedCount} messages, exported ${count}.`,
      );
    }
  }

  let pdfPageCount: number | undefined;
  let pdfOutlineCount: number | undefined;
  let pdfVerifiedTextChars = 0;
  let pdfExternalLinkCount = 0;

  if (input.pdfBytes) {
    try {
      // Pass a cloned buffer to pdfjs because pdfjs worker transport can detach the underlying ArrayBuffer
      const loadingTask = pdfjsLib.getDocument({
        data: new Uint8Array(input.pdfBytes),
        verbosity: 0,
      });
      const pdf = await loadingTask.promise;
      pdfPageCount = pdf.numPages;

      if (pdfPageCount <= 0) {
        errors.push('Generated PDF has 0 pages.');
      }

      const outline = await pdf.getOutline();
      pdfOutlineCount = outline ? outline.length : 0;

      // Sample first, middle, and last pages for selectable text and annotations
      const sampleIndices = Array.from(
        new Set([1, Math.ceil(pdf.numPages / 2), pdf.numPages].filter((n) => n >= 1 && n <= pdf.numPages)),
      );
      for (const pageNum of sampleIndices) {
        const page = await pdf.getPage(pageNum);
        const textContent = await page.getTextContent();
        for (const item of textContent.items) {
          if ('str' in item) {
            pdfVerifiedTextChars += item.str.length;
          }
        }
        const annots = await page.getAnnotations();
        for (const a of annots) {
          if (a.subtype === 'Link' && a.url) {
            pdfExternalLinkCount++;
          }
        }
      }

      if (expectedCount > 0 && pdfVerifiedTextChars === 0) {
        errors.push('Generated PDF contains no selectable text on sampled pages.');
      }
      if (input.settings.pdf.generateToc && expectedCount > 0 && pdfOutlineCount === 0) {
        warnings.push('Generated PDF has 0 top-level outline bookmarks.');
      }
      await loadingTask.destroy();
    } catch (err) {
      errors.push(
        `PDF verification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (input.jsonText) {
    try {
      const parsed = JSON.parse(input.jsonText) as { messages?: unknown[] };
      if (!Array.isArray(parsed.messages) || parsed.messages.length !== expectedCount) {
        errors.push(
          `JSON message verification failed: expected ${expectedCount}, got ${parsed.messages?.length ?? 0}.`,
        );
      }
    } catch (err) {
      errors.push(`Invalid JSON generated: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (input.markdownText !== undefined && expectedCount > 0) {
    if (!input.markdownText.trim()) {
      errors.push('Generated Markdown is empty.');
    } else {
      const headingMatches = input.markdownText.match(/^##\s+/gm);
      if (!headingMatches || headingMatches.length < expectedCount) {
        errors.push(
          `Markdown message verification failed: expected at least ${expectedCount} message headings, found ${headingMatches?.length ?? 0}.`,
        );
      }
    }
  }

  if (input.htmlText !== undefined && expectedCount > 0) {
    if (!input.htmlText.includes('<!DOCTYPE html>') || !input.htmlText.includes('tv-message')) {
      errors.push('Generated HTML is missing required archive structure.');
    } else {
      const msgMatches = input.htmlText.match(/class="tv-message\s+/g);
      if (!msgMatches || msgMatches.length !== expectedCount) {
        errors.push(
          `HTML message verification failed: expected ${expectedCount} rendered messages, found ${msgMatches?.length ?? 0}.`,
        );
      }
      const mainSplit = input.htmlText.split('<main class="tv-main">')[1]?.split('</main>')[0] ?? '';
      if (/<script\b/i.test(mainSplit)) {
        errors.push('HTML security verification failed: unexpected <script tag inside message body.');
      }
    }
  }

  const missingAssets = scoped.assets
    .filter((a) => a.status !== 'available')
    .map((a) => a.filename);

  return {
    passed: errors.length === 0,
    sourceMessageCount,
    normalizedMessageCount: input.conversation.messages.length,
    exportedMessageCounts: input.exportedCounts,
    pdfPageCount,
    pdfOutlineCount,
    pdfVerifiedTextChars: input.pdfBytes ? pdfVerifiedTextChars : undefined,
    pdfExternalLinkCount: input.pdfBytes ? pdfExternalLinkCount : undefined,
    missingAssets,
    warnings,
    errors,
    checkedAt: new Date().toISOString(),
  };
}
