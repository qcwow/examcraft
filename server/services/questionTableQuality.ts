import zlib from 'node:zlib';
import type {
  ImportExtractionMeta,
  ImportMediaRef,
  QuestionMediaItem,
  QuestionType,
  StructuredTableBlankDef,
  StructuredTableCell,
  StructuredTableRow,
  StructuredTableSpec,
} from '../../shared/contracts/index.ts';

export const TABLE_REFERENCE_RE =
  /(填写下[面列]?的?表格|填写下表|完成下表|填表|如下表所示|如下表|见下表|见表\s*\d|如表\s*\d|下表中|表格如下|填入下表|对照表|补全下表|补充下表|补全表格|将下表)/i;

export const FIGURE_REFERENCE_RE =
  /(如图所示|如下图|见下图|见上图|见图\s*\d|如图\s*\d|根据下图|根据上图|根据图示|图中所示|图示如下|下图所示|上图所示|由图可知|看图|读图|图\s*\d+[-–.]\d+|如下左表所示|如上右表所示|网络拓扑图?|拓扑结构|电路图|流程图|UML\s*图|用例图|类图|时序图|顺序图|状态图|状态转换图|活动图|坐标图|函数图|树形图|波形图|逻辑图)/i;

export const ANSWER_IMAGE_LEAK_RE =
  /(参考答案|标准答案|答案与解析|答案解析|答案图|评分标准图|阅卷答案|answer[_\s-]?key|solution[_\s-]?img)/i;

const TABLE_CELL_DOMAIN_TOKENS = [
  '层次名称',
  '主要协议',
  '应用层',
  '表示层',
  '会话层',
  '传输层',
  '网络层',
  '网际层',
  '数据链路层',
  '网络接口层',
  '物理层',
  '目的网络',
  '下一跳',
  '子网掩码',
  '路由表',
  '状态转换',
  '真值表',
  '协议数据单元',
  '进程名',
  '到达时间',
  '服务时间',
  '页号',
  '块号',
  '特征值',
];

export function hasMarkdownPipeTable(text: string): boolean {
  const s = String(text || '');
  return /\|[^\n]+\|\s*\n\s*\|[\s:-]+(?:\|[\s:-]+)+\|?/.test(s);
}

/**
 * Extract numbered blank indices like `(1)` / `（1）` / `[1]` / `①` from text.
 */
export function extractNumberedBlankMarkers(text: string): string[] {
  const s = String(text || '');
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /[（(](\d{1,2})[)）]|\[(\d{1,2})\]/g;
  for (const m of s.matchAll(re)) {
    const num = m[1] || m[2];
    if (!num || Number(num) <= 0 || Number(num) > 30) continue;
    if (!seen.has(num)) {
      seen.add(num);
      found.push(num);
    }
  }
  return found;
}

/**
 * Lightweight PDF vector drawing heuristic: inspects uncompressed or Flate-compressed
 * PDF content streams for vector rectangle/line table borders (`re`, `m ... l ... S`).
 * Never throws; returns false for non-PDF buffers.
 */
export function detectPdfVectorTableOrGraphic(pdfBuffer?: Buffer | null): {
  hasVectorLines: boolean;
  estimatedDrawingOps: number;
} {
  if (!pdfBuffer || pdfBuffer.length < 64) {
    return { hasVectorLines: false, estimatedDrawingOps: 0 };
  }
  const head = pdfBuffer.subarray(0, Math.min(16, pdfBuffer.length)).toString('latin1');
  if (!head.includes('%PDF-')) {
    return { hasVectorLines: false, estimatedDrawingOps: 0 };
  }

  let totalOps = 0;
  const countOps = (streamText: string) => {
    const rectOps = (streamText.match(/\b\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+re\b/g) || []).length;
    const lineOps = (streamText.match(/\b\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+l\b/g) || []).length;
    totalOps += rectOps + Math.floor(lineOps / 2);
  };

  // Scan raw stream blocks (bounded to first 4 MB to stay fast on huge PDFs)
  const slice = pdfBuffer.length > 4 * 1024 * 1024 ? pdfBuffer.subarray(0, 4 * 1024 * 1024) : pdfBuffer;
  const latin = slice.toString('latin1');
  countOps(latin);

  if (totalOps < 10) {
    let cursor = 0;
    let inspectedStreams = 0;
    while (inspectedStreams < 40 && totalOps < 20) {
      const startIdx = latin.indexOf('stream', cursor);
      if (startIdx < 0) break;
      let dataStart = startIdx + 6;
      if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
      else if (latin[dataStart] === '\n' || latin[dataStart] === '\r') dataStart += 1;
      const endIdx = latin.indexOf('endstream', dataStart);
      if (endIdx < 0) break;
      cursor = endIdx + 9;
      inspectedStreams += 1;

      const streamLen = endIdx - dataStart;
      if (streamLen <= 0 || streamLen > 512 * 1024) continue;
      const dictWindow = latin.slice(Math.max(0, startIdx - 220), startIdx);
      if (/\/FlateDecode/i.test(dictWindow)) {
        try {
          const inflated = zlib.inflateSync(slice.subarray(dataStart, endIdx));
          countOps(inflated.toString('latin1'));
        } catch {
          // ignore non-standard or predictor-encoded streams
        }
      }
    }
  }

  return {
    hasVectorLines: totalOps >= 8,
    estimatedDrawingOps: totalOps,
  };
}

export interface VisualLayoutNeedAssessment {
  isPoor: boolean;
  isHybrid: boolean;
  needsVision: boolean;
  hasFigureCue: boolean;
  hasTableCue: boolean;
  hasFlattenedTable: boolean;
  reasons: string[];
}

/**
 * Evaluate whether a PDF page requires visual/multimodal layout analysis.
 * CRITICAL: NEVER skips vision solely because the text layer has >= 35 chars!
 * Any page with figure references, table references, flattened-table OCR artifacts,
 * or detected vector table/diagram strokes MUST route through visual analysis.
 */
export function assessPageVisualLayoutNeeds(
  text: string,
  options?: { hasPdfVectorLines?: boolean }
): VisualLayoutNeedAssessment {
  const clean = String(text || '').trim();
  const reasons: string[] = [];

  if (clean.length < 35) {
    return {
      isPoor: true,
      isHybrid: false,
      needsVision: true,
      hasFigureCue: false,
      hasTableCue: false,
      hasFlattenedTable: false,
      reasons: ['页面文字层过少（疑似扫描件或纯图页）'],
    };
  }

  const replacementRatio = (clean.match(/[\uFFFD□]/g) || []).length / clean.length;
  if (replacementRatio > 0.08) {
    return {
      isPoor: true,
      isHybrid: false,
      needsVision: true,
      hasFigureCue: false,
      hasTableCue: false,
      hasFlattenedTable: false,
      reasons: ['页面文字层存在大量乱码字符，需多模态视觉重识'],
    };
  }

  const hasFigureCue = FIGURE_REFERENCE_RE.test(clean);
  const hasTableCue = TABLE_REFERENCE_RE.test(clean);
  const flatCheck = detectFlattenedTableAnomaly({
    stem: clean,
    structuredTables: [],
    mediaItems: [],
  });
  const hasFlattenedTable = flatCheck.isFlattened;

  if (hasFigureCue) reasons.push('检测到图示/拓扑/电路/UML 引用');
  if (hasTableCue) reasons.push('检测到表格/填表结构引用');
  if (hasFlattenedTable) reasons.push(...flatCheck.reasons);
  if (options?.hasPdfVectorLines && (hasTableCue || hasFigureCue || extractNumberedBlankMarkers(clean).length >= 2)) {
    reasons.push('PDF 包含矢量边框/线条绘制结构');
  }

  const needsVision = hasFigureCue || hasTableCue || hasFlattenedTable;
  return {
    isPoor: false,
    isHybrid: needsVision,
    needsVision,
    hasFigureCue,
    hasTableCue,
    hasFlattenedTable,
    reasons: Array.from(new Set(reasons)),
  };
}

export interface FlattenedTableCheckResult {
  isFlattened: boolean;
  missingTableAsset: boolean;
  orphanedBlanks: string[];
  reasons: string[];
}

/**
 * Detects when an OCR or PDF text-layer extraction flattened a table into continuous prose
 * (e.g. the OSI/RM vs TCP/IP merged-cell table case) or left numbered blanks without visual positions.
 */
export function detectFlattenedTableAnomaly(params: {
  stem: string;
  type?: QuestionType | string;
  subQuestions?: Array<{ prompt?: string }>;
  structuredTables?: StructuredTableSpec[];
  mediaItems?: Array<{ role?: string; url?: string }>;
}): FlattenedTableCheckResult {
  const stem = String(params.stem || '').trim();
  const reasons: string[] = [];

  const hasPipeTable = hasMarkdownPipeTable(stem);
  const validTables = normalizeStructuredTables(params.structuredTables || []);
  const hasStructuredTable = validTables.some((t) => t.rows.length > 0 || Boolean(t.fallbackImageUrl || t.fallbackMediaId));
  const hasVisualMedia = (params.mediaItems || []).some((m) =>
    ['stem', 'sub_question', 'shared_material'].includes(String(m.role || 'stem'))
  );
  const hasVisualTableRepresentation = hasPipeTable || hasStructuredTable || hasVisualMedia;

  const hasTableRef = TABLE_REFERENCE_RE.test(stem);
  const hasFigureRef = FIGURE_REFERENCE_RE.test(stem);
  const blankNums = extractNumberedBlankMarkers(stem);
  const hasSubQuestions = Array.isArray(params.subQuestions) && params.subQuestions.length >= 2;

  // Heuristic A: Explicit table reference without Markdown table, structuredTable, or table image
  let missingTableAsset = false;
  if (hasTableRef && !hasVisualTableRepresentation) {
    missingTableAsset = true;
    reasons.push('题干要求填写或参考表格，但缺少结构化表格、Markdown 表格或原卷表格配图');
  }

  // Heuristic B: Adjacent/mashed blank markers or domain table tokens collapsed into continuous text
  let isFlattened = false;
  const domainHits = TABLE_CELL_DOMAIN_TOKENS.filter((tok) => stem.includes(tok));
  const mashedBlankSequence = /[（(]\d{1,2}[)）]\s*[（(]\d{1,2}[)）]/.test(stem);
  const inlineBlankWithoutNewlines =
    blankNums.length >= 3 &&
    !hasPipeTable &&
    !hasSubQuestions &&
    stem.split('\n').filter((l) => l.trim().length > 0).length <= 5;
  const gluedChineseCells =
    /(?:应用层应用层|层次名称\s+[^\n]*协议[^\n]*层|表示层\s*[（(]\d+[)）]\s*传输层|网络接口层\s+[^\n]*物理层)/.test(stem);

  if (!hasVisualTableRepresentation) {
    if (gluedChineseCells) {
      isFlattened = true;
      reasons.push('检测到表格单元格文字被 OCR/PDF 压平成连续文本（列边界与合并单元格丢失）');
    } else if (hasTableRef && (blankNums.length >= 2 || domainHits.length >= 3 || mashedBlankSequence)) {
      isFlattened = true;
      reasons.push('检测到原卷表格被压平成连续文字且缺少表格结构');
    } else if (domainHits.length >= 4 && (blankNums.length >= 2 || mashedBlankSequence)) {
      isFlattened = true;
      reasons.push('检测到多个表格字段/层次名称与填空编号混排在连续文本中，疑似表格结构丢失');
    } else if (mashedBlankSequence && inlineBlankWithoutNewlines) {
      isFlattened = true;
      reasons.push('检测到多个连续填空编号（如 (1)(2)(3)）粘连在无表格文本中，疑似表格被压平');
    }
  } else if (gluedChineseCells && hasVisualMedia && !hasStructuredTable) {
    // Even if an image is attached, flag duplicated flattened OCR garbage in the stem!
    reasons.push('题干同时保留了被压平的表格 OCR 文本，建议清理冗余文字仅保留引导语与高清表格图');
  }

  // Heuristic C: Numbered blank markers referencing visual positions without table/figure/subQuestions
  const orphanedBlanks: string[] = [];
  if (blankNums.length >= 2 && (hasTableRef || hasFigureRef || mashedBlankSequence) && !hasVisualTableRepresentation && !hasSubQuestions) {
    orphanedBlanks.push(...blankNums);
    reasons.push(`存在填空编号 ${blankNums.map((n) => `(${n})`).join('、')} 但缺少对应的表格或图示视觉位置`);
  }

  return {
    isFlattened: isFlattened || missingTableAsset,
    missingTableAsset,
    orphanedBlanks,
    reasons: Array.from(new Set(reasons)),
  };
}

/**
 * Inspect media items attached to a question/draft for answer-leak or bad-crop anomalies.
 */
export function inspectQuestionMediaQuality(params: {
  mediaItems?: Array<Partial<ImportMediaRef> | Partial<QuestionMediaItem>>;
  answerMediaItems?: Array<Partial<ImportMediaRef> | Partial<QuestionMediaItem>>;
  extractionMeta?: ImportExtractionMeta;
  imageReviewStatus?: string;
}): { valid: boolean; blockingReasons: string[]; warnings: string[] } {
  const blockingReasons: string[] = [];
  const warnings: string[] = [];
  const nonAnswerRoles = new Set(['stem', 'option', 'sub_question', 'shared_material']);

  if (params.imageReviewStatus === 'wrong_image') {
    blockingReasons.push('题目配图已被标记为「错图」，需替换正确图片后方可核验/发布');
  }
  if (params.imageReviewStatus === 'cropped_incomplete') {
    blockingReasons.push('题目配图已被标记为「裁切不完整」，请重新框选裁剪关键区域');
  }
  if (params.extractionMeta?.answerImageLeakSuspected) {
    blockingReasons.push('检测到题干配图疑似混入参考答案或解析图片，请人工核对并移至答案配图区');
  }

  for (const m of params.mediaItems || []) {
    const role = String(m.role || 'stem');
    const caption = String(m.caption || '');
    const sourceFile = String((m as { sourceFile?: string }).sourceFile || '');
    if (nonAnswerRoles.has(role) && ANSWER_IMAGE_LEAK_RE.test(`${caption} ${sourceFile}`)) {
      blockingReasons.push(`题干/材料配图「${caption || sourceFile}」疑似为答案或解析图，禁止混入题目正面`);
    }
    const bbox = (m as { bbox?: [number, number, number, number] | null }).bbox;
    if (Array.isArray(bbox) && bbox.length === 4) {
      const [, , w, h] = bbox.map(Number);
      if (Number.isFinite(w) && Number.isFinite(h) && (w < 15 || h < 15)) {
        blockingReasons.push(`配图「${caption || m.id || '未命名'}」裁剪区域过小（${w}×${h}），疑似缺失关键内容`);
      }
    }
    const width = (m as { width?: number | null }).width;
    const height = (m as { height?: number | null }).height;
    if (typeof width === 'number' && typeof height === 'number' && (width < 24 || height < 24)) {
      warnings.push(`配图「${caption || m.id}」分辨率偏低（${width}×${height}px），建议替换为高清原图`);
    }
  }

  return {
    valid: blockingReasons.length === 0,
    blockingReasons: Array.from(new Set(blockingReasons)),
    warnings: Array.from(new Set(warnings)),
  };
}

/**
 * Validate and normalize `StructuredTableSpec[]` safely from JSON/LLM/API inputs.
 */
export function normalizeStructuredTables(raw: unknown): StructuredTableSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: StructuredTableSpec[] = [];

  const normRow = (rowObj: unknown, forceHeader = false): StructuredTableRow | null => {
    const rawCells = Array.isArray(rowObj)
      ? rowObj
      : rowObj && typeof rowObj === 'object' && Array.isArray((rowObj as { cells?: unknown[] }).cells)
        ? (rowObj as { cells: unknown[] }).cells
        : null;
    if (!rawCells || rawCells.length === 0) return null;

    const cells: StructuredTableCell[] = [];
    for (const c of rawCells) {
      if (typeof c === 'string' || typeof c === 'number') {
        const text = String(c).trim();
        const blankM = text.match(/^[（(](\d{1,2})[)）]$/);
        cells.push({
          content: text,
          isHeader: forceHeader || undefined,
          blankId: blankM ? blankM[1] : undefined,
          blankLabel: blankM ? text : undefined,
        });
      } else if (c && typeof c === 'object') {
        const co = c as Record<string, unknown>;
        const content = String(co.content ?? co.text ?? '').trim();
        const rowSpan = Number(co.rowSpan ?? co.rowspan);
        const colSpan = Number(co.colSpan ?? co.colspan);
        const align = co.align === 'left' || co.align === 'center' || co.align === 'right' ? co.align : undefined;
        let blankId = co.blankId ? String(co.blankId).trim() : undefined;
        let blankLabel = co.blankLabel ? String(co.blankLabel).trim() : undefined;
        if (!blankId) {
          const bm = content.match(/^[（(](\d{1,2})[)）]$/);
          if (bm) {
            blankId = bm[1];
            blankLabel = content;
          }
        }
        cells.push({
          content,
          rowSpan: Number.isFinite(rowSpan) && rowSpan > 1 ? Math.min(30, Math.floor(rowSpan)) : undefined,
          colSpan: Number.isFinite(colSpan) && colSpan > 1 ? Math.min(20, Math.floor(colSpan)) : undefined,
          isHeader: forceHeader || Boolean(co.isHeader) || undefined,
          align,
          blankId,
          blankLabel: blankLabel || (blankId ? `（${blankId}）` : undefined),
        });
      }
    }
    return cells.length > 0 ? { cells } : null;
  };

  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const headers: StructuredTableRow[] = [];
    if (Array.isArray(obj.headers)) {
      for (const h of obj.headers) {
        const r = normRow(h, true);
        if (r) headers.push(r);
      }
    }
    const rows: StructuredTableRow[] = [];
    if (Array.isArray(obj.rows)) {
      for (const r of obj.rows) {
        const nr = normRow(r, false);
        if (nr) rows.push(nr);
      }
    }

    // Auto-collect blank definitions from cells if not explicitly provided
    const blankMap = new Map<string, StructuredTableBlankDef>();
    if (Array.isArray(obj.blanks)) {
      for (const b of obj.blanks) {
        if (!b || typeof b !== 'object') continue;
        const bo = b as Record<string, unknown>;
        const id = String(bo.id ?? '').trim();
        if (!id) continue;
        blankMap.set(id, {
          id,
          label: String(bo.label || `（${id}）`).trim(),
          answer: typeof bo.answer === 'string' && bo.answer.trim() ? bo.answer.trim() : undefined,
          score: typeof bo.score === 'number' && Number.isFinite(bo.score) && bo.score > 0 ? bo.score : undefined,
        });
      }
    }
    for (const r of [...headers, ...rows]) {
      for (const c of r.cells) {
        if (c.blankId && !blankMap.has(c.blankId)) {
          blankMap.set(c.blankId, {
            id: c.blankId,
            label: c.blankLabel || `（${c.blankId}）`,
          });
        }
      }
    }

    const fallbackMediaId = typeof obj.fallbackMediaId === 'string' && obj.fallbackMediaId.trim() ? obj.fallbackMediaId.trim() : null;
    const fallbackImageUrl = typeof obj.fallbackImageUrl === 'string' && obj.fallbackImageUrl.trim() ? obj.fallbackImageUrl.trim() : null;
    const renderMode =
      obj.renderMode === 'image_fallback' && (fallbackImageUrl || fallbackMediaId)
        ? 'image_fallback'
        : rows.length > 0
          ? 'structured'
          : fallbackImageUrl || fallbackMediaId
            ? 'image_fallback'
            : null;

    if (!renderMode) return;

    out.push({
      id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `tbl_${idx + 1}`,
      title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : undefined,
      caption: typeof obj.caption === 'string' && obj.caption.trim() ? obj.caption.trim() : undefined,
      headers: headers.length > 0 ? headers : undefined,
      rows,
      blanks: blankMap.size > 0 ? Array.from(blankMap.values()).sort((a, b) => Number(a.id) - Number(b.id)) : undefined,
      fallbackMediaId,
      fallbackImageUrl,
      renderMode,
    });
  });

  return out;
}

/**
 * Strip standard blank answers from structured tables while a student is actively taking a formal mock exam.
 */
export function sanitizeStructuredTablesForExam(
  tables: StructuredTableSpec[] | undefined,
  hideAnswers: boolean
): StructuredTableSpec[] {
  if (!tables || tables.length === 0) return [];
  if (!hideAnswers) return tables;
  return tables.map((t) => ({
    ...t,
    blanks: t.blanks?.map((b) => ({
      id: b.id,
      label: b.label,
      score: b.score,
    })),
  }));
}

/**
 * Serialize structured tables cleanly for AI teacher & AI grading prompts (preserving rowspan/colspan & blank positions).
 */
export function formatStructuredTablesForAiPrompt(
  tables: StructuredTableSpec[] | undefined,
  options?: { includeAnswers?: boolean }
): string {
  if (!tables || tables.length === 0) return '';
  const blocks: string[] = [];
  tables.forEach((t, ti) => {
    const lines: string[] = [];
    lines.push(`【题目结构化表格 ${ti + 1}${t.title ? `：${t.title}` : ''}】`);
    if (t.headers && t.headers.length > 0) {
      t.headers.forEach((hr, ri) => {
        const desc = hr.cells
          .map((c) => {
            const spans = [c.rowSpan && c.rowSpan > 1 ? `跨${c.rowSpan}行` : '', c.colSpan && c.colSpan > 1 ? `跨${c.colSpan}列` : '']
              .filter(Boolean)
              .join(',');
            return `${c.content || '空'}${spans ? `[${spans}]` : ''}`;
          })
          .join(' | ');
        lines.push(`表头行${ri + 1}: | ${desc} |`);
      });
    }
    t.rows.forEach((row, ri) => {
      const desc = row.cells
        .map((c) => {
          const spans = [c.rowSpan && c.rowSpan > 1 ? `跨${c.rowSpan}行` : '', c.colSpan && c.colSpan > 1 ? `跨${c.colSpan}列` : '']
            .filter(Boolean)
            .join(',');
          const cellLabel = c.blankId ? `${c.blankLabel || `（${c.blankId}）`}[填空#${c.blankId}]` : c.content || '空';
          return `${cellLabel}${spans ? `[${spans}]` : ''}`;
        })
        .join(' | ');
      lines.push(`第${ri + 1}行: | ${desc} |`);
    });
    if (options?.includeAnswers && t.blanks && t.blanks.some((b) => b.answer)) {
      lines.push(
        `表格各空参考答案: ${t.blanks
          .map((b) => `${b.label}=${b.answer || '见标准答案'}`)
          .join('；')}`
      );
    }
    blocks.push(lines.join('\n'));
  });
  return blocks.join('\n\n');
}
