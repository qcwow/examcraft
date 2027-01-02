import type {
  HandwritingDocument,
  HandwritingPage,
  HandwritingShapeElement,
  HandwritingStroke,
  HandwritingTextElement,
} from '../../../../shared/contracts/index.ts';

export interface HandwritingMergeAnalysis {
  canSafeMerge: boolean;
  mergedDoc: HandwritingDocument | null;
  reasons: string[];
  identical: boolean;
}

function isEraserStroke(stroke: HandwritingStroke): boolean {
  return stroke.tool === 'eraser_pixel';
}

function stableStrokeKey(s: HandwritingStroke): string {
  return JSON.stringify({
    id: s.id,
    tool: s.tool,
    color: s.color,
    width: s.width,
    opacity: s.opacity,
    pressureEnabled: s.pressureEnabled ?? null,
    points: s.points,
    bbox: s.bbox ?? null,
  });
}

function stableShapeKey(s: HandwritingShapeElement): string {
  return JSON.stringify({
    id: s.id,
    kind: s.kind,
    color: s.color,
    strokeWidth: s.strokeWidth,
    fillColor: s.fillColor ?? null,
    label: s.label ?? null,
    subLabels: s.subLabels ?? null,
    points: s.points ?? null,
    x1: s.x1,
    y1: s.y1,
    x2: s.x2,
    y2: s.y2,
  });
}

function stableTextKey(t: HandwritingTextElement): string {
  return JSON.stringify({
    id: t.id,
    x: t.x,
    y: t.y,
    text: t.text,
    color: t.color,
    fontSize: t.fontSize,
  });
}

function pageMetadataSignature(p: HandwritingPage): string {
  return JSON.stringify({
    label: p.label ?? '',
    subQuestionId: p.subQuestionId ?? null,
    template: p.template,
    orientation: p.orientation,
    width: p.width,
    height: p.height,
    backgroundImageUrl: p.backgroundImageUrl ?? null,
    backgroundMediaId: p.backgroundMediaId ?? null,
  });
}

export function pagesStructurallyEqual(a: HandwritingPage, b: HandwritingPage): boolean {
  if (a.id !== b.id) return false;
  if (pageMetadataSignature(a) !== pageMetadataSignature(b)) return false;
  if (a.strokes.length !== b.strokes.length) return false;
  if (a.shapes.length !== b.shapes.length) return false;
  if (a.texts.length !== b.texts.length) return false;
  for (let i = 0; i < a.strokes.length; i++) {
    if (stableStrokeKey(a.strokes[i]) !== stableStrokeKey(b.strokes[i])) return false;
  }
  for (let i = 0; i < a.shapes.length; i++) {
    if (stableShapeKey(a.shapes[i]) !== stableShapeKey(b.shapes[i])) return false;
  }
  for (let i = 0; i < a.texts.length; i++) {
    if (stableTextKey(a.texts[i]) !== stableTextKey(b.texts[i])) return false;
  }
  return true;
}

export function documentsStructurallyEqual(
  a: HandwritingDocument | null | undefined,
  b: HandwritingDocument | null | undefined
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.pages.length !== b.pages.length) return false;
  for (let i = 0; i < a.pages.length; i++) {
    if (!pagesStructurallyEqual(a.pages[i], b.pages[i])) return false;
  }
  return true;
}

function clonePage(p: HandwritingPage): HandwritingPage {
  return structuredClone(p);
}

/**
 * Attempts a safe, append-only 3-way merge of two modified copies of the same page.
 * Succeeds ONLY when:
 * 1. Metadata did not conflict (at most one side changed template/orientation/background).
 * 2. NEITHER side deleted or modified any element that existed in `base`.
 * 3. NEITHER side added an eraser stroke (`eraser_pixel` / `eraser_stroke`), since partial
 *    erasing can intersect strokes newly drawn on the other device.
 * 4. Added elements have no conflicting IDs with differing content.
 */
function trySafeMergePage(
  base: HandwritingPage,
  local: HandwritingPage,
  server: HandwritingPage
): { ok: true; page: HandwritingPage } | { ok: false; reason: string } {
  const pageName = local.label || server.label || base.label || `页面 ${base.order + 1}`;
  const baseMeta = pageMetadataSignature(base);
  const localMeta = pageMetadataSignature(local);
  const serverMeta = pageMetadataSignature(server);

  if (localMeta !== baseMeta && serverMeta !== baseMeta && localMeta !== serverMeta) {
    return { ok: false, reason: `「${pageName}」纸张样式或方向在两端同时修改` };
  }

  const mergeList = <T extends { id: string }>(
    baseItems: T[],
    localItems: T[],
    serverItems: T[],
    keyFn: (item: T) => string,
    checkEraser?: (item: T) => boolean
  ): { ok: true; items: T[] } | { ok: false; reason: string } => {
    const baseMap = new Map<string, string>();
    for (const it of baseItems) baseMap.set(it.id, keyFn(it));

    const localMap = new Map<string, { item: T; sig: string }>();
    for (const it of localItems) localMap.set(it.id, { item: it, sig: keyFn(it) });

    const serverMap = new Map<string, { item: T; sig: string }>();
    for (const it of serverItems) serverMap.set(it.id, { item: it, sig: keyFn(it) });

    // Check if either side deleted or mutated any base element (eraser, split-stroke, undo, clear, edit)
    for (const [id, bSig] of baseMap.entries()) {
      const l = localMap.get(id);
      const s = serverMap.get(id);
      if (!l || l.sig !== bSig || !s || s.sig !== bSig) {
        return {
          ok: false,
          reason: `「${pageName}」存在局部擦除、撤销/删除或重叠修改，需手动选择保留版本`,
        };
      }
    }

    const serverAdded: T[] = [];
    for (const it of serverItems) {
      if (!baseMap.has(it.id)) {
        if (checkEraser?.(it)) {
          return {
            ok: false,
            reason: `「${pageName}」另一设备执行了局部擦除，无法自动合并`,
          };
        }
        serverAdded.push(it);
      }
    }

    const localAdded: T[] = [];
    for (const it of localItems) {
      if (!baseMap.has(it.id)) {
        if (checkEraser?.(it)) {
          return {
            ok: false,
            reason: `「${pageName}」本地执行了局部擦除，无法自动合并`,
          };
        }
        const srvDup = serverMap.get(it.id);
        if (srvDup) {
          if (srvDup.sig !== keyFn(it)) {
            return {
              ok: false,
              reason: `「${pageName}」存在同 ID 元素冲突`,
            };
          }
          continue; // identical element already included in serverAdded
        }
        localAdded.push(it);
      }
    }

    return {
      ok: true,
      items: [
        ...baseItems.map((x) => structuredClone(x)),
        ...serverAdded.map((x) => structuredClone(x)),
        ...localAdded.map((x) => structuredClone(x)),
      ],
    };
  };

  const mergedStrokes = mergeList(base.strokes, local.strokes, server.strokes, stableStrokeKey, isEraserStroke);
  if (!mergedStrokes.ok) return mergedStrokes;

  const mergedShapes = mergeList(base.shapes, local.shapes, server.shapes, stableShapeKey);
  if (!mergedShapes.ok) return mergedShapes;

  const mergedTexts = mergeList(base.texts, local.texts, server.texts, stableTextKey);
  if (!mergedTexts.ok) return mergedTexts;

  const metaSource = localMeta !== baseMeta ? local : server;
  return {
    ok: true,
    page: {
      ...clonePage(metaSource),
      id: base.id,
      strokes: mergedStrokes.items,
      shapes: mergedShapes.items,
      texts: mergedTexts.items,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * 3-way conflict analyzer and safe merger for multi-device HandwritingDocuments.
 * NEVER drops strokes, deleted-vs-edited pages, partial erasures, or undo/redo conflicts.
 */
export function analyzeAndMergeHandwritingDocs(
  baseDoc: HandwritingDocument | null,
  localDoc: HandwritingDocument,
  serverDoc: HandwritingDocument
): HandwritingMergeAnalysis {
  if (documentsStructurallyEqual(localDoc, serverDoc)) {
    const activeExists = serverDoc.pages.some((p) => p.id === localDoc.activePageId);
    return {
      canSafeMerge: true,
      identical: true,
      reasons: [],
      mergedDoc: {
        ...structuredClone(serverDoc),
        activePageId: activeExists ? localDoc.activePageId : serverDoc.activePageId,
      },
    };
  }

  const reasons: string[] = [];

  // Without a common base ancestor, only disjoint new pages (or identical shared pages) can be safely merged.
  if (!baseDoc) {
    const serverById = new Map(serverDoc.pages.map((p) => [p.id, p]));
    const mergedPages: HandwritingPage[] = serverDoc.pages.map((p) => clonePage(p));
    for (const lp of localDoc.pages) {
      const sp = serverById.get(lp.id);
      if (!sp) {
        mergedPages.push(clonePage(lp));
      } else if (!pagesStructurallyEqual(lp, sp)) {
        reasons.push(`「${lp.label || sp.label || lp.id}」在两端均被修改且缺少共同基线版本`);
      }
    }
    if (reasons.length > 0) {
      return { canSafeMerge: false, mergedDoc: null, reasons, identical: false };
    }
    const reindexed = mergedPages.map((p, i) => ({ ...p, order: i }));
    const activeExists = reindexed.some((p) => p.id === localDoc.activePageId);
    return {
      canSafeMerge: true,
      identical: false,
      reasons: [],
      mergedDoc: {
        ...structuredClone(serverDoc),
        pages: reindexed,
        activePageId: activeExists ? localDoc.activePageId : reindexed[0]?.id || serverDoc.activePageId,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  const baseMap = new Map(baseDoc.pages.map((p) => [p.id, p]));
  const localMap = new Map(localDoc.pages.map((p) => [p.id, p]));
  const serverMap = new Map(serverDoc.pages.map((p) => [p.id, p]));

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  };
  for (const p of serverDoc.pages) addId(p.id);
  for (const p of localDoc.pages) addId(p.id);
  for (const p of baseDoc.pages) addId(p.id);

  const mergedPages: HandwritingPage[] = [];

  for (const pid of orderedIds) {
    const bp = baseMap.get(pid);
    const lp = localMap.get(pid);
    const sp = serverMap.get(pid);

    if (!bp) {
      if (lp && !sp) {
        mergedPages.push(clonePage(lp));
      } else if (!lp && sp) {
        mergedPages.push(clonePage(sp));
      } else if (lp && sp) {
        if (pagesStructurallyEqual(lp, sp)) {
          mergedPages.push(clonePage(sp));
        } else {
          reasons.push(`新增页面「${lp.label || pid}」在两端产生不同内容`);
        }
      }
      continue;
    }

    // Deleted on local
    if (!lp && sp) {
      if (pagesStructurallyEqual(bp, sp)) {
        // Server did not touch this page; deletion is safe
        continue;
      }
      reasons.push(`「${sp.label || bp.label || pid}」已在本地删除，但另一设备有新修改`);
      continue;
    }

    // Deleted on server
    if (lp && !sp) {
      if (pagesStructurallyEqual(bp, lp)) {
        // Local did not touch this page; server deletion is safe
        continue;
      }
      reasons.push(`「${lp.label || bp.label || pid}」已在另一设备删除，但本地有未同步修改`);
      continue;
    }

    // Deleted on both
    if (!lp && !sp) continue;

    // Present in all three
    const localUnchanged = pagesStructurallyEqual(bp, lp!);
    const serverUnchanged = pagesStructurallyEqual(bp, sp!);
    if (localUnchanged && serverUnchanged) {
      mergedPages.push(clonePage(sp!));
    } else if (localUnchanged) {
      mergedPages.push(clonePage(sp!));
    } else if (serverUnchanged) {
      mergedPages.push(clonePage(lp!));
    } else if (pagesStructurallyEqual(lp!, sp!)) {
      mergedPages.push(clonePage(sp!));
    } else {
      const merged = trySafeMergePage(bp, lp!, sp!);
      if (merged.ok) {
        mergedPages.push(merged.page);
      } else {
        reasons.push(merged.reason);
      }
    }
  }

  if (reasons.length > 0 || mergedPages.length === 0) {
    return {
      canSafeMerge: false,
      mergedDoc: null,
      reasons: reasons.length > 0 ? reasons : ['合并后页面为空，需手动确认保留版本'],
      identical: false,
    };
  }

  const reindexed = mergedPages.map((p, i) => ({ ...p, order: i }));
  const activeExists = reindexed.some((p) => p.id === localDoc.activePageId);

  return {
    canSafeMerge: true,
    identical: false,
    reasons: [],
    mergedDoc: {
      ...structuredClone(serverDoc),
      pages: reindexed,
      activePageId: activeExists ? localDoc.activePageId : reindexed[0].id,
      updatedAt: new Date().toISOString(),
    },
  };
}
