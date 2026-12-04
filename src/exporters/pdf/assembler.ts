import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRef,
  PDFString,
} from 'pdf-lib';

export interface ExtractedOutlineEntry {
  title: string;
  pageIndex: number;
  left: number | null;
  top: number | null;
}

function decodePdfText(obj: unknown): string {
  if (obj instanceof PDFString) {
    return obj.decodeText();
  }
  if (obj instanceof PDFHexString) {
    return obj.decodeText();
  }
  return '';
}

function numberOrNull(obj: unknown): number | null {
  if (obj instanceof PDFNumber) return obj.asNumber();
  return null;
}

/**
 * Extracts flat/sibling outline bookmarks from a Typst-generated PDF using pdf-lib's object graph.
 */
export function extractOutlinesFromPdfDoc(doc: PDFDocument): ExtractedOutlineEntry[] {
  const results: ExtractedOutlineEntry[] = [];
  const outlinesRef = doc.catalog.get(PDFName.of('Outlines'));
  if (!outlinesRef) return results;

  const outlinesDict = doc.context.lookupMaybe(outlinesRef, PDFDict);
  if (!outlinesDict) return results;

  const pageRefToIndex = new Map<PDFRef, number>();
  const pages = doc.getPages();
  pages.forEach((p, idx) => {
    pageRefToIndex.set(p.ref, idx);
  });

  const namedDests = resolveNamedDestinations(doc, pageRefToIndex);

  const walkSiblingChain = (firstObj: PDFObject | undefined) => {
    let cur: PDFDict | undefined = firstObj
      ? doc.context.lookupMaybe(firstObj, PDFDict)
      : undefined;
    const visited = new Set<PDFDict>();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const title = decodePdfText(cur.get(PDFName.of('Title')));
      const destResolved = resolveDestination(doc, cur, pageRefToIndex, namedDests);
      if (title && destResolved) {
        results.push({
          title,
          pageIndex: destResolved.pageIndex,
          left: destResolved.left,
          top: destResolved.top,
        });
      }
      const childFirst = cur.get(PDFName.of('First'));
      if (childFirst) {
        walkSiblingChain(childFirst);
      }
      const next = cur.get(PDFName.of('Next'));
      cur = next ? doc.context.lookupMaybe(next, PDFDict) : undefined;
    }
  };

  walkSiblingChain(outlinesDict.get(PDFName.of('First')));
  return results;
}

function resolveNamedDestinations(
  doc: PDFDocument,
  pageRefToIndex: Map<PDFRef, number>,
): Map<string, { pageIndex: number; left: number | null; top: number | null }> {
  const map = new Map<string, { pageIndex: number; left: number | null; top: number | null }>();
  const namesDict = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  const destsTree = namesDict?.lookupMaybe(PDFName.of('Dests'), PDFDict);
  if (!destsTree) return map;

  const walkTree = (node: PDFDict) => {
    const namesArr = node.lookupMaybe(PDFName.of('Names'), PDFArray);
    if (namesArr) {
      for (let i = 0; i + 1 < namesArr.size(); i += 2) {
        const key = decodePdfText(namesArr.get(i));
        const valObj = doc.context.lookup(namesArr.get(i + 1));
        const parsed = parseDestArrayOrDict(doc, valObj, pageRefToIndex);
        if (key && parsed) map.set(key, parsed);
      }
    }
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) {
      for (let i = 0; i < kids.size(); i++) {
        const kid = doc.context.lookupMaybe(kids.get(i), PDFDict);
        if (kid) walkTree(kid);
      }
    }
  };

  walkTree(destsTree);
  return map;
}

function parseDestArrayOrDict(
  doc: PDFDocument,
  obj: unknown,
  pageRefToIndex: Map<PDFRef, number>,
): { pageIndex: number; left: number | null; top: number | null } | null {
  let arr: PDFArray | undefined;
  if (obj instanceof PDFArray) {
    arr = obj;
  } else if (obj instanceof PDFDict) {
    arr = obj.lookupMaybe(PDFName.of('D'), PDFArray);
  }
  if (!arr || arr.size() < 1) return null;

  const pageRef = arr.get(0);
  if (!(pageRef instanceof PDFRef)) return null;
  const pageIndex = pageRefToIndex.get(pageRef);
  if (pageIndex === undefined) return null;

  const mode = arr.size() > 1 ? arr.get(1) : undefined;
  if (mode instanceof PDFName && mode.asString() === '/XYZ') {
    return {
      pageIndex,
      left: arr.size() > 2 ? numberOrNull(doc.context.lookup(arr.get(2))) : null,
      top: arr.size() > 3 ? numberOrNull(doc.context.lookup(arr.get(3))) : null,
    };
  }
  return { pageIndex, left: null, top: null };
}

function resolveDestination(
  doc: PDFDocument,
  item: PDFDict,
  pageRefToIndex: Map<PDFRef, number>,
  namedDests: Map<string, { pageIndex: number; left: number | null; top: number | null }>,
): { pageIndex: number; left: number | null; top: number | null } | null {
  const destRaw = item.get(PDFName.of('Dest'));
  if (destRaw) {
    const lookedUp = doc.context.lookup(destRaw);
    if (lookedUp instanceof PDFString || lookedUp instanceof PDFHexString) {
      return namedDests.get(lookedUp.decodeText()) ?? null;
    }
    return parseDestArrayOrDict(doc, lookedUp, pageRefToIndex);
  }
  const action = item.lookupMaybe(PDFName.of('A'), PDFDict);
  if (action) {
    const d = action.get(PDFName.of('D'));
    if (d) {
      const lookedUp = doc.context.lookup(d);
      if (lookedUp instanceof PDFString || lookedUp instanceof PDFHexString) {
        return namedDests.get(lookedUp.decodeText()) ?? null;
      }
      return parseDestArrayOrDict(doc, lookedUp, pageRefToIndex);
    }
  }
  return null;
}

function attachOutlinesToMergedDoc(
  mergedDoc: PDFDocument,
  entries: Array<{ title: string; pageIndex: number; left: number | null; top: number | null }>,
): void {
  if (entries.length === 0) return;

  const pages = mergedDoc.getPages();
  const outlinesRef = mergedDoc.context.nextRef();
  const itemRefs = entries.map(() => mergedDoc.context.nextRef());

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const targetPage = pages[Math.min(Math.max(entry.pageIndex, 0), pages.length - 1)]!;
    const destArr = mergedDoc.context.obj([
      targetPage.ref,
      PDFName.of('XYZ'),
      entry.left !== null ? PDFNumber.of(entry.left) : null,
      entry.top !== null ? PDFNumber.of(entry.top) : null,
      null,
    ]);

    const itemDict = mergedDoc.context.obj({
      Title: PDFHexString.fromText(entry.title),
      Parent: outlinesRef,
      Dest: destArr,
    });
    if (i > 0) itemDict.set(PDFName.of('Prev'), itemRefs[i - 1]!);
    if (i + 1 < entries.length) itemDict.set(PDFName.of('Next'), itemRefs[i + 1]!);
    mergedDoc.context.assign(itemRefs[i]!, itemDict);
  }

  const outlinesDict = mergedDoc.context.obj({
    Type: PDFName.of('Outlines'),
    First: itemRefs[0]!,
    Last: itemRefs[itemRefs.length - 1]!,
    Count: PDFNumber.of(entries.length),
  });
  mergedDoc.context.assign(outlinesRef, outlinesDict);
  mergedDoc.catalog.set(PDFName.of('Outlines'), outlinesRef);
  mergedDoc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}

function rewriteTocJumpLinks(
  mergedDoc: PDFDocument,
  tocPageCount: number,
  messageTargets: Map<number, { pageIndex: number; left: number | null; top: number | null }>,
): void {
  const pages = mergedDoc.getPages();
  const jumpPrefix = 'https://threadvault.local/jump/';

  for (let p = 0; p < Math.min(tocPageCount, pages.length); p++) {
    const page = pages[p]!;
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;

    for (let i = 0; i < annots.size(); i++) {
      const annot = mergedDoc.context.lookupMaybe(annots.get(i), PDFDict);
      if (!annot) continue;
      const action = annot.lookupMaybe(PDFName.of('A'), PDFDict);
      if (!action) continue;
      const uriObj = action.get(PDFName.of('URI'));
      const uri = decodePdfText(mergedDoc.context.lookup(uriObj));
      if (!uri.startsWith(jumpPrefix)) continue;

      const msgIdx = Number(uri.slice(jumpPrefix.length));
      const target = messageTargets.get(msgIdx);
      if (!target) continue;

      const targetPage = pages[Math.min(Math.max(target.pageIndex, 0), pages.length - 1)]!;
      const destArr = mergedDoc.context.obj([
        targetPage.ref,
        PDFName.of('XYZ'),
        target.left !== null ? PDFNumber.of(target.left) : null,
        target.top !== null ? PDFNumber.of(target.top) : null,
        null,
      ]);
      annot.delete(PDFName.of('A'));
      annot.set(PDFName.of('Dest'), destArr);
    }
  }
}

export interface ChunkPdfInput {
  pdfBytes: Uint8Array;
  startMessageDisplayIndex: number;
}

/**
 * Merges a TOC/cover PDF + N body chunk PDFs (streamed sequentially) while
 * reconstructing PDF /Outlines and rewriting TOC jump annotations into real
 * internal page destinations.
 */
export async function assembleChunkedPdf(options: {
  title: string;
  tocPdfBytes: Uint8Array;
  bodyChunks: AsyncIterable<ChunkPdfInput> | ChunkPdfInput[];
}): Promise<{
  pdfBytes: Uint8Array;
  totalPages: number;
  outlineCount: number;
  rewrittenTocLinks: number;
}> {
  const merged = await PDFDocument.create();
  merged.setTitle(options.title);
  merged.setAuthor('ThreadVault');
  merged.setCreator('ThreadVault');
  merged.setProducer('ThreadVault Typst WASM + PDF Assembler');

  const tocDoc = await PDFDocument.load(options.tocPdfBytes);
  const tocPageCount = tocDoc.getPageCount();
  for (const page of await merged.copyPages(tocDoc, tocDoc.getPageIndices())) {
    merged.addPage(page);
  }

  const allOutlines: Array<{
    title: string;
    pageIndex: number;
    left: number | null;
    top: number | null;
  }> = [];

  if (tocPageCount > 0) {
    allOutlines.push({
      title: 'Table of Contents',
      pageIndex: 0,
      left: null,
      top: null,
    });
  }

  const messageTargets = new Map<
    number,
    { pageIndex: number; left: number | null; top: number | null }
  >();

  let runningPageOffset = tocPageCount;

  for await (const chunk of options.bodyChunks) {
    const chunkDoc = await PDFDocument.load(chunk.pdfBytes);
    const chunkOutlines = extractOutlinesFromPdfDoc(chunkDoc);

    for (let i = 0; i < chunkOutlines.length; i++) {
      const o = chunkOutlines[i]!;
      const globalTarget = {
        pageIndex: runningPageOffset + o.pageIndex,
        left: o.left,
        top: o.top,
      };
      allOutlines.push({
        title: o.title,
        ...globalTarget,
      });
      const displayIdx = chunk.startMessageDisplayIndex + i;
      messageTargets.set(displayIdx, globalTarget);
    }

    for (const page of await merged.copyPages(chunkDoc, chunkDoc.getPageIndices())) {
      merged.addPage(page);
    }
    runningPageOffset += chunkDoc.getPageCount();
  }

  attachOutlinesToMergedDoc(merged, allOutlines);
  const rewrittenTocLinks = rewriteTocJumpLinksCounted(merged, tocPageCount, messageTargets);

  const totalPages = merged.getPageCount();
  // Disable object-stream compression above 1,500 pages to avoid excessive JS heap pressure during save()
  const saved = await merged.save({ useObjectStreams: totalPages <= 1500 });
  return {
    pdfBytes: saved,
    totalPages,
    outlineCount: allOutlines.length,
    rewrittenTocLinks,
  };
}

function rewriteTocJumpLinksCounted(
  mergedDoc: PDFDocument,
  tocPageCount: number,
  messageTargets: Map<number, { pageIndex: number; left: number | null; top: number | null }>,
): number {
  const before = messageTargets.size;
  if (before === 0) return 0;
  rewriteTocJumpLinks(mergedDoc, tocPageCount, messageTargets);
  let count = 0;
  const pages = mergedDoc.getPages();
  for (let p = 0; p < Math.min(tocPageCount, pages.length); p++) {
    const annots = pages[p]!.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const annot = mergedDoc.context.lookupMaybe(annots.get(i), PDFDict);
      if (annot?.get(PDFName.of('Dest'))) count++;
    }
  }
  return count;
}
