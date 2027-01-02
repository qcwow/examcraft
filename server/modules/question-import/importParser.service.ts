import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { extractText } from 'unpdf';
import type {
  ImportExcelColumnMapping,
  MaterialMediaItem,
  QuestionDifficulty,
  QuestionType,
} from '../../../shared/contracts/index.ts';
import { db, nowIso } from '../../db.ts';
import { extractDocxMedia, extractPdfMedia, extractPptxMedia } from '../../services/mediaExtractor.ts';
import { isLocalOcrAvailable, ocrImageFile } from '../../services/ocr.ts';
import { cleanText } from '../../services/parser.ts';
import { saveMaterialMediaBuffer, resolveSafeMediaAbsolutePath } from '../../services/questionMedia.service.ts';
import {
  assessPageVisualLayoutNeeds,
  detectPdfVectorTableOrGraphic,
} from '../../services/questionTableQuality.ts';
import { cropPngBuffer } from './importImageUtil.ts';
import {
  extractPdfGeometryPages,
  type PdfEmbeddedImagePlacement,
  type PdfPageLayoutInfo,
  type PdfPositionedLine,
} from './importPdfGeometry.ts';

const execFileAsync = promisify(execFile);

export const IMPORT_SUPPORTED_EXTENSIONS = new Set([
  '.pdf',
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.txt',
  '.md',
  '.markdown',
  '.tex',
  '.latex',
  '.xlsx',
  '.xls',
  '.csv',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.heic',
  '.tif',
  '.tiff',
  '.html',
  '.htm',
  '.rtf',
  '.json',
  '.zip',
]);

const ZIP_MAX_FILES = 30;
const ZIP_MAX_UNCOMPRESSED_BYTES = 60 * 1024 * 1024; // 60 MB

export interface ParsedPageUnit {
  pageNo: number;
  text: string;
  charCount: number;
  mode: 'text' | 'ocr' | 'vision' | 'hybrid';
  needsVision: boolean;
  hasVectorLayout?: boolean;
  layoutReasons?: string[];
  layoutInfo?: PdfPageLayoutInfo;
  positionedLines?: PdfPositionedLine[];
  embeddedImages?: PdfEmbeddedImagePlacement[];
  imageUrl?: string;
  imageBase64?: string;
  mediaIds: string[];
}

export interface TabularImportData {
  headers: string[];
  rows: Array<Record<string, string>>;
  suggestedMapping: ImportExcelColumnMapping;
}

export interface StructuredJsonQuestionSeed {
  rawNumber?: string;
  sectionTitle?: string;
  type?: QuestionType;
  stem: string;
  options?: string[];
  answer?: string;
  explanation?: string;
  difficulty?: QuestionDifficulty;
  paperScore?: number | null;
  knowledgePoints?: string[];
  sharedMaterial?: string;
  subQuestions?: Array<{ label: string; prompt: string; score?: number; answer?: string; explanation?: string }>;
}

export interface ParsedImportFileResult {
  fileHash: string;
  fileExt: string;
  pageCount: number;
  parseStatus: 'parsed' | 'needs_vision' | 'failed';
  parseEngine: string;
  extractedText: string;
  pages: ParsedPageUnit[];
  media: MaterialMediaItem[];
  tabular?: TabularImportData;
  directQuestions?: StructuredJsonQuestionSeed[];
  errorMessage?: string;
  warnings: string[];
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Parse page range strings like "1-5", "1,3,5-8" into sorted 1-based page numbers.
 */
export function parsePageRangeSpec(spec: string | undefined, totalPages: number): number[] {
  const maxP = Math.max(1, totalPages);
  const clean = String(spec || '').trim();
  if (!clean) return Array.from({ length: maxP }, (_, i) => i + 1);
  const set = new Set<number>();
  for (const part of clean.split(/[,，;\s]+/)) {
    const seg = part.trim();
    if (!seg) continue;
    const rangeM = seg.match(/^(\d+)\s*[-–~]\s*(\d+)$/);
    if (rangeM) {
      const a = Math.max(1, Math.min(maxP, Number(rangeM[1])));
      const b = Math.max(1, Math.min(maxP, Number(rangeM[2])));
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let p = lo; p <= hi; p++) set.add(p);
    } else if (/^\d+$/.test(seg)) {
      const p = Number(seg);
      if (p >= 1 && p <= maxP) set.add(p);
    }
  }
  return set.size > 0 ? Array.from(set).sort((a, b) => a - b) : Array.from({ length: maxP }, (_, i) => i + 1);
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function htmlToStructuredMarkdown(html: string): string {
  let out = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');

  // Convert HTML tables cleanly into Markdown tables
  out = out.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_full, inner: string) => {
    const trMatches = inner.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
    const tableRows: string[][] = [];
    for (const tr of trMatches) {
      const cells = (tr.match(/<(?:td|th)\b[^>]*>[\s\S]*?<\/(?:td|th)>/gi) || []).map((c) =>
        decodeXmlEntities(c.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))
          .replace(/\|/g, '\\|')
          .replace(/\s+/g, ' ')
          .trim()
      );
      if (cells.length > 0) tableRows.push(cells);
    }
    if (tableRows.length === 0) return '\n';
    const maxCols = Math.max(...tableRows.map((r) => r.length));
    const padRow = (r: string[]) => Array.from({ length: maxCols }, (_, i) => r[i] || '');
    const header = padRow(tableRows[0]);
    const sep = Array.from({ length: maxCols }, () => '---');
    const body = tableRows.slice(1).map((r) => `| ${padRow(r).join(' | ')} |`);
    return `\n\n| ${header.join(' | ')} |\n| ${sep.join(' | ')} |\n${body.join('\n')}\n\n`;
  });

  out = out
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, txt) => `\n${'#'.repeat(Number(lvl))} ${txt}\n`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|section|article)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');

  return cleanText(decodeXmlEntities(out));
}

function stripRtfFallback(raw: string): string {
  const withoutGroups = raw
    .replace(/\{\\\*\\[^{}]+\}/g, '')
    .replace(/\\par[d]?\b/g, '\n')
    .replace(/\\line\b/g, '\n')
    .replace(/\\tab\b/g, '\t')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, code) => {
      const n = Number(code);
      return String.fromCharCode(n < 0 ? n + 65536 : n);
    })
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '');
  return cleanText(withoutGroups);
}

/** RFC-4180 CSV parser supporting quoted multiline cells and UTF-8 BOM */
export function parseCsvText(raw: string): string[][] {
  const text = raw.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/** Pure zero-dependency XLSX OOXML worksheet reader via JSZip */
export async function parseXlsxBuffer(buffer: Buffer): Promise<string[][]> {
  const zip = await JSZip.loadAsync(buffer);
  const sharedStrings: string[] = [];
  const ssFile = zip.files['xl/sharedStrings.xml'];
  if (ssFile) {
    const xml = await ssFile.async('string');
    const siMatches = xml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tRuns = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      sharedStrings.push(
        tRuns.map((r) => decodeXmlEntities(r.replace(/<[^>]+>/g, ''))).join('')
      );
    }
  }

  const sheetKey =
    Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort()[0] || null;
  if (!sheetKey) {
    throw new Error('XLSX 文件中未找到有效的工作表 (xl/worksheets/sheet1.xml)');
  }

  const sheetXml = await zip.files[sheetKey].async('string');
  const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
  const matrix: string[][] = [];

  for (const rowXml of rowMatches) {
    const cells: string[] = [];
    const cMatches = rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) || [];
    for (const cXml of cMatches) {
      const refM = cXml.match(/\br="([A-Z]+)\d+"/i);
      const colIdx = refM ? colLettersToIndex(refM[1].toUpperCase()) : cells.length;
      const typeM = cXml.match(/\bt="([^"]+)"/);
      const cellType = typeM ? typeM[1] : '';

      let value = '';
      if (cellType === 's') {
        const vM = cXml.match(/<v>(\d+)<\/v>/);
        if (vM) value = sharedStrings[Number(vM[1])] || '';
      } else if (cellType === 'inlineStr') {
        const tRuns = cXml.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
        value = tRuns.map((r) => decodeXmlEntities(r.replace(/<[^>]+>/g, ''))).join('');
      } else {
        const vM = cXml.match(/<v>([\s\S]*?)<\/v>/);
        if (vM) value = decodeXmlEntities(vM[1]);
      }

      while (cells.length <= colIdx) cells.push('');
      cells[colIdx] = value.trim();
    }
    if (cells.some((c) => c.length > 0)) matrix.push(cells);
  }

  return matrix;
}

export function detectExcelColumnMapping(headers: string[]): ImportExcelColumnMapping {
  const m: ImportExcelColumnMapping = {};
  for (const h of headers) {
    const clean = h.trim();
    const low = clean.toLowerCase();
    if (!m.rawNumber && /^(题号|序号|编号|no\.?|number|#)$/i.test(clean)) m.rawNumber = clean;
    else if (!m.type && /(题型|题目类型|type|category)/i.test(low)) m.type = clean;
    else if (!m.stem && /(题干|题目|问题|题面|stem|question|content|title)/i.test(low)) m.stem = clean;
    else if (!m.optionA && /^(选项\s*a|a选项|opt\s*a|option\s*a|a)$/i.test(clean)) m.optionA = clean;
    else if (!m.optionB && /^(选项\s*b|b选项|opt\s*b|option\s*b|b)$/i.test(clean)) m.optionB = clean;
    else if (!m.optionC && /^(选项\s*c|c选项|opt\s*c|option\s*c|c)$/i.test(clean)) m.optionC = clean;
    else if (!m.optionD && /^(选项\s*d|d选项|opt\s*d|option\s*d|d)$/i.test(clean)) m.optionD = clean;
    else if (!m.optionsCombined && /(选项|options|choices)/i.test(low)) m.optionsCombined = clean;
    else if (!m.answer && /(答案|参考答案|标准答案|answer|key)/i.test(low)) m.answer = clean;
    else if (!m.explanation && /(解析|详解|解答|分析|explanation|analysis)/i.test(low)) m.explanation = clean;
    else if (!m.knowledgePoint && /(知识点|考点|章节|kp|knowledge|topic)/i.test(low)) m.knowledgePoint = clean;
    else if (!m.difficulty && /(难度|difficulty|level)/i.test(low)) m.difficulty = clean;
    else if (!m.score && /(分值|分数|score|points)/i.test(low)) m.score = clean;
  }
  return m;
}

export function normalizeQuestionTypeFromText(raw: string): QuestionType {
  const s = String(raw || '').trim().toLowerCase();
  if (/单选|single/.test(s)) return 'single_choice';
  if (/多选|不定项|multiple/.test(s)) return 'multiple_choice';
  if (/判断|是非|true_false|bool/.test(s)) return 'true_false';
  if (/程序填空|代码填空|code_fill/.test(s)) return 'code_fill';
  if (/程序阅读|读程序|写结果|code_reading/.test(s)) return 'code_reading';
  if (/填空|fill/.test(s)) return 'fill_blank';
  if (/材料分析|案例分析|material/.test(s)) return 'material_analysis';
  if (/建模|uml|画图|modeling/.test(s)) return 'modeling';
  if (/计算|推导|calculation/.test(s)) return 'calculation';
  if (/证明|proof/.test(s)) return 'proof';
  if (/编程|算法|programming|coding/.test(s)) return 'programming';
  if (/分析|论述|综合|analysis/.test(s)) return 'analysis';
  if (/简答|问答|名词解释|short/.test(s)) return 'short_answer';
  return 'single_choice';
}

export function normalizeDifficultyFromText(raw: string): QuestionDifficulty {
  const s = String(raw || '').trim().toLowerCase();
  if (/简|易|基础|easy|1/.test(s)) return 'easy';
  if (/难|压轴|综合|hard|3/.test(s)) return 'hard';
  return 'medium';
}

export function buildTabularQuestions(
  tabular: TabularImportData,
  overrideMapping?: ImportExcelColumnMapping
): StructuredJsonQuestionSeed[] {
  const map = { ...tabular.suggestedMapping, ...(overrideMapping || {}) };
  const results: StructuredJsonQuestionSeed[] = [];

  for (let i = 0; i < tabular.rows.length; i++) {
    const row = tabular.rows[i];
    const stem = (map.stem ? row[map.stem] : '') || Object.values(row).find((v) => v.length >= 6) || '';
    if (!stem.trim()) continue;

    const options: string[] = [];
    const optCols: Array<[string, string | undefined]> = [
      ['A', map.optionA],
      ['B', map.optionB],
      ['C', map.optionC],
      ['D', map.optionD],
    ];
    for (const [letter, col] of optCols) {
      if (!col || !row[col]) continue;
      const val = row[col].trim();
      if (!val) continue;
      options.push(/^[A-F][.、:：\s]/i.test(val) ? val : `${letter}. ${val}`);
    }
    if (options.length === 0 && map.optionsCombined && row[map.optionsCombined]) {
      const split = row[map.optionsCombined]
        .split(/\n|\|+|；|;/)
        .map((s) => s.trim())
        .filter(Boolean);
      options.push(...split);
    }

    const rawType = map.type ? row[map.type] : '';
    let type = rawType ? normalizeQuestionTypeFromText(rawType) : options.length >= 2 ? 'single_choice' : 'short_answer';
    const answer = (map.answer ? row[map.answer] : '').trim();
    if (!rawType && options.length >= 2 && /^[A-F]{2,}$/i.test(answer.replace(/[^A-F]/gi, ''))) {
      type = 'multiple_choice';
    }
    if (!rawType && options.length === 0 && /^(对|错|正确|错误|T|F|√|×|true|false)$/i.test(answer)) {
      type = 'true_false';
    }

    const rawKp = map.knowledgePoint ? row[map.knowledgePoint] : '';
    const kpList = rawKp
      ? rawKp
          .split(/[,，、;；|]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const rawScore = map.score ? Number(row[map.score]) : NaN;

    results.push({
      rawNumber: (map.rawNumber ? row[map.rawNumber] : '') || String(i + 1),
      type,
      stem: stem.trim(),
      options,
      answer,
      explanation: (map.explanation ? row[map.explanation] : '').trim(),
      difficulty: normalizeDifficultyFromText(map.difficulty ? row[map.difficulty] : 'medium'),
      paperScore: Number.isFinite(rawScore) && rawScore > 0 ? rawScore : null,
      knowledgePoints: kpList,
    });
  }
  return results;
}

function scorePageTextQuality(
  text: string,
  options?: { hasPdfVectorLines?: boolean }
): {
  isPoor: boolean;
  isHybrid: boolean;
  needsVision: boolean;
  reasons: string[];
} {
  const assessed = assessPageVisualLayoutNeeds(text, options);
  return {
    isPoor: assessed.isPoor,
    isHybrid: assessed.isHybrid,
    needsVision: assessed.needsVision,
    reasons: assessed.reasons,
  };
}

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * Inspect legacy Office binary files (.xls / .doc / .ppt) before invoking any external converter
 * so truncated or corrupted files (e.g. 4-byte magic stub) are ALWAYS rejected deterministically
 * instead of being misread by LibreOffice as plain text!
 */
export function inspectLegacyOfficeBuffer(
  buffer: Buffer,
  ext: '.xls' | '.doc' | '.ppt'
): {
  kind: 'ole2' | 'biff' | 'ooxml_zip' | 'html_table' | 'xml_spreadsheet' | 'rtf' | 'corrupted' | 'empty';
  reason?: string;
} {
  if (!buffer || buffer.length === 0) {
    return { kind: 'empty', reason: `${ext.toUpperCase()} 文件内容为空，请检查后重新上传。` };
  }

  // Check if someone renamed a modern OOXML (.xlsx/.docx/.pptx) to legacy extension
  if (buffer.length >= 30 && buffer.subarray(0, 4).equals(ZIP_MAGIC)) {
    return { kind: 'ooxml_zip' };
  }

  // Check valid OLE2 Compound File Binary Format (CFBF):
  // Must have full 8-byte header D0 CF 11 E0 A1 B1 1A E1, >= 512 bytes, valid byte order FF FE,
  // and valid sector size shift (uSectorShift at offset 30..31 is 9 for v3 or 12 for v4).
  if (buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) {
    if (buffer.length < 512 || !buffer.subarray(0, 8).equals(OLE2_MAGIC)) {
      return {
        kind: 'corrupted',
        reason: `检测到 ${ext.toUpperCase()} 文件头部不完整或已损坏（字节长度 ${buffer.length}，非有效 OLE2 文档）。请用 Excel/WPS 重新打开并另存为 ${
          ext === '.xls' ? '.xlsx 或 .csv' : ext === '.doc' ? '.docx 或 PDF' : '.pptx 或 PDF'
        } 后重新上传。`,
      };
    }
    const byteOrder = buffer.readUInt16LE(28);
    const sectorShift = buffer.readUInt16LE(30);
    if (byteOrder !== 0xfffe || sectorShift < 7 || sectorShift > 16) {
      return {
        kind: 'corrupted',
        reason: `检测到 ${ext.toUpperCase()} 文件结构已损坏（无效的 OLE2 扇区头）。请用 Office/WPS 另存为 ${
          ext === '.xls' ? '.xlsx 或 .csv' : ext === '.doc' ? '.docx 或 PDF' : '.pptx 或 PDF'
        } 后重新上传。`,
      };
    }
    return { kind: 'ole2' };
  }

  if (ext === '.xls') {
    // Legacy BIFF2/3/4/5/8 BOF record (0x0009, 0x0209, 0x0409, 0x0809) with valid length
    if (buffer.length >= 32) {
      const recId = buffer.readUInt16LE(0);
      const recLen = buffer.readUInt16LE(2);
      if ((recId === 0x0009 || recId === 0x0209 || recId === 0x0409 || recId === 0x0809) && recLen >= 4 && recLen <= 64 && 4 + recLen <= buffer.length) {
        return { kind: 'biff' };
      }
    }

    // Many campus/export systems generate HTML tables or SpreadsheetML XML with .xls extension
    const headText = buffer.subarray(0, Math.min(512, buffer.length)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (/^(?:<!DOCTYPE\s+html|<html\b|<table\b)/i.test(headText)) {
      return { kind: 'html_table' };
    }
    if (/^<\?xml\b/i.test(headText) && /Workbook|spreadsheet|Worksheet/i.test(buffer.subarray(0, Math.min(2048, buffer.length)).toString('utf8'))) {
      return { kind: 'xml_spreadsheet' };
    }
  }

  if (ext === '.doc') {
    const headText = buffer.subarray(0, Math.min(64, buffer.length)).toString('utf8').trimStart();
    if (headText.startsWith('{\\rtf')) return { kind: 'rtf' };
  }

  return {
    kind: 'corrupted',
    reason: `检测到 ${ext.toUpperCase()} 文件已损坏或格式不匹配（无法识别有效文档结构）。请用 Office/WPS 重新另存为 ${
      ext === '.xls' ? '.xlsx 或 .csv' : ext === '.doc' ? '.docx 或 PDF' : '.pptx 或 PDF'
    } 后重新上传。`,
  };
}

function parseHtmlTableToMatrix(html: string): string[][] {
  const trMatches = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  const matrix: string[][] = [];
  for (const tr of trMatches) {
    const cells = (tr.match(/<(?:td|th)\b[^>]*>[\s\S]*?<\/(?:td|th)>/gi) || []).map((c) =>
      decodeXmlEntities(c.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim()
    );
    if (cells.some((c) => c.length > 0)) matrix.push(cells);
  }
  return matrix;
}

function parseSpreadsheetMlToMatrix(xml: string): string[][] {
  const rowMatches = xml.match(/<Row\b[^>]*>[\s\S]*?<\/Row>/gi) || [];
  const matrix: string[][] = [];
  for (const r of rowMatches) {
    const cells: string[] = [];
    const cellMatches = r.match(/<Cell\b[^>]*>[\s\S]*?<\/Cell>/gi) || [];
    for (const c of cellMatches) {
      const idxM = c.match(/ss:Index="(\d+)"/i);
      if (idxM) {
        const targetIdx = Math.max(0, Number(idxM[1]) - 1);
        while (cells.length < targetIdx) cells.push('');
      }
      const dataM = c.match(/<Data\b[^>]*>([\s\S]*?)<\/Data>/i);
      cells.push(dataM ? decodeXmlEntities(dataM[1].replace(/<[^>]+>/g, '')).trim() : '');
    }
    if (cells.some((c) => c.length > 0)) matrix.push(cells);
  }
  return matrix;
}

function isGarbledBinaryText(text: string): boolean {
  const clean = text.trim();
  if (!clean) return true;
  const badChars = (clean.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/g) || []).length;
  return badChars / clean.length > 0.05;
}

async function tryConvertWithSystemTool(filePath: string, ext: string): Promise<{ text?: string; error?: string }> {
  // macOS textutil handles .doc and .rtf natively
  if ((ext === '.doc' || ext === '.rtf') && process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('textutil', ['-convert', 'txt', '-stdout', filePath], {
        timeout: 20000,
        maxBuffer: 15 * 1024 * 1024,
      });
      if (stdout && stdout.trim().length > 0 && !isGarbledBinaryText(stdout)) {
        return { text: cleanText(stdout) };
      }
    } catch {
      // fall through
    }
  }

  // LibreOffice headless fallback if installed on Linux/Docker
  if (ext === '.doc' || ext === '.ppt' || ext === '.xls') {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'examcraft-lo-'));
    try {
      const targetFmt = ext === '.doc' ? 'txt' : ext === '.xls' ? 'csv' : 'txt';
      await execFileAsync('soffice', ['--headless', '--convert-to', targetFmt, '--outdir', tmpDir, filePath], {
        timeout: 45000,
      });
      const files = await fs.readdir(tmpDir);
      const outFile = files.find((f) => f.endsWith(`.${targetFmt}`));
      if (outFile) {
        const content = await fs.readFile(path.join(tmpDir, outFile), 'utf8');
        if (!content.trim() || isGarbledBinaryText(content)) {
          const targetHint = ext === '.doc' ? '.docx 或 PDF' : ext === '.ppt' ? '.pptx 或 PDF' : '.xlsx 或 .csv';
          return {
            error: `旧版 ${ext.toUpperCase()} 文件转换结果为空或存在乱码（文件可能损坏）。请使用 Office/WPS 另存为 ${targetHint} 后重新上传。`,
          };
        }
        return { text: ext === '.xls' ? content : cleanText(content) };
      }
    } catch {
      // soffice not available or conversion failed
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const targetHint = ext === '.doc' ? '.docx 或 PDF' : ext === '.ppt' ? '.pptx 或 PDF' : '.xlsx 或 .csv';
  return {
    error: `当前服务器未安装旧版 ${ext.toUpperCase()} 转换引擎（LibreOffice）。请使用 WPS / Office 将文件另存为 ${targetHint} 后重新上传。`,
  };
}

async function renderPdfPagesIfAvailable(
  pdfPath: string,
  pageNumbers: number[],
  courseId: string,
  materialId: string,
  ownerUserId: string
): Promise<Map<number, { media: MaterialMediaItem; base64: string }>> {
  const result = new Map<number, { media: MaterialMediaItem; base64: string }>();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'examcraft-pdfpg-'));
  try {
    for (const p of pageNumbers.slice(0, 30)) {
      const prefix = path.join(tmpDir, `p_${p}`);
      try {
        await execFileAsync('pdftoppm', ['-png', '-r', '200', '-f', String(p), '-l', String(p), pdfPath, prefix], {
          timeout: 30000,
        });
        const files = await fs.readdir(tmpDir);
        const match = files.find((f) => f.startsWith(`p_${p}-`) && f.endsWith('.png'));
        if (!match) continue;
        const buf = await fs.readFile(path.join(tmpDir, match));
        const media = saveMaterialMediaBuffer({
          materialId,
          courseId,
          buffer: buf,
          pageNumber: p,
          sortOrder: p,
          originalRef: `import:pdf:page:${p}`,
          caption: `试卷第 ${p} 页原图`,
          contextText: `第 ${p} 页原卷扫描预览`,
          extractionMethod: 'pdf_page_render',
          visibility: 'private',
          ownerUserId,
        });
        result.set(p, { media, base64: `data:image/png;base64,${buf.toString('base64')}` });
      } catch {
        // pdftoppm unavailable in environment
        break;
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  return result;
}

/**
 * Ensures a private staging row exists in `materials` (`id = import:<jobId>`) so `material_media`
 * foreign-key integrity is strictly preserved for extracted DOCX/PPTX/PDF/Image diagrams!
 */
function ensureImportStagingMaterial(jobId: string, courseId: string, ownerUserId: string, originalName: string): string {
  const materialId = `import:${jobId}`;
  db.prepare(`
    INSERT OR IGNORE INTO materials (
      id, course_id, title, category, file_name, file_type, raw_text,
      char_count, chapter_count, created_at, owner_user_id, visibility, uploaded_by_user_id
    ) VALUES (?, ?, ?, 'past_exam', ?, 'import_staging', '', 0, 0, ?, ?, 'private', ?)
  `).run(
    materialId,
    courseId,
    `[录题附件暂存] ${originalName.slice(0, 60)}`,
    originalName,
    nowIso(),
    ownerUserId,
    ownerUserId
  );
  return materialId;
}

/**
 * Unified multi-format parser for the Smart Question Import Center.
 * Handles PDF (text/scanned/hybrid), DOCX/DOC, PPTX/PPT, XLSX/XLS/CSV, TXT/MD/LaTeX/HTML/RTF/JSON, Images, and ZIP.
 */
export async function parseImportFile(params: {
  filePath: string;
  originalName: string;
  courseId: string;
  jobId: string;
  ownerUserId: string;
  pageRange?: string;
  maxPages?: number;
}): Promise<ParsedImportFileResult> {
  const { filePath, originalName, courseId, jobId, ownerUserId, pageRange, maxPages = 120 } = params;
  const ext = path.extname(originalName).toLowerCase();
  const buffer = await fs.readFile(filePath);
  const fileHash = sha256Buffer(buffer);
  const warnings: string[] = [];
  const stagingMaterialId = ensureImportStagingMaterial(jobId, courseId, ownerUserId, originalName);
  const mediaCtx = {
    materialId: stagingMaterialId,
    courseId,
    visibility: 'private' as const,
    ownerUserId,
  };

  if (!IMPORT_SUPPORTED_EXTENSIONS.has(ext)) {
    return {
      fileHash,
      fileExt: ext,
      pageCount: 0,
      parseStatus: 'failed',
      parseEngine: 'unsupported',
      extractedText: '',
      pages: [],
      media: [],
      errorMessage: `暂不支持 ${ext || '未知'} 格式。支持 PDF、DOCX、PPTX、XLSX/CSV、TXT/MD/LaTeX/HTML/RTF、JSON、常见图片及 ZIP 试卷包。`,
      warnings,
    };
  }

  // 1. ZIP batch archive (with Zip-Slip, file count & uncompressed size limits!)
  if (ext === '.zip') {
    const zip = await JSZip.loadAsync(buffer);
    const unsafeEntries = Object.values(zip.files).filter((entry) => {
      if (entry.dir) return false;
      const rawName = String((entry as unknown as { unsafeOriginalName?: string }).unsafeOriginalName || entry.name || '');
      const norm = rawName.replace(/\\/g, '/');
      return norm.startsWith('/') || norm.split('/').includes('..');
    });
    if (unsafeEntries.length > 0) {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 0,
        parseStatus: 'failed',
        parseEngine: 'zip',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: `ZIP 压缩包包含非法路径条目（疑似目录穿越：${unsafeEntries[0].name}），已安全拦截。`,
        warnings,
      };
    }

    const entries = Object.values(zip.files).filter((entry) => {
      if (entry.dir) return false;
      const norm = entry.name.replace(/\\/g, '/');
      if (norm.startsWith('/') || norm.includes('..') || norm.startsWith('__MACOSX/') || path.posix.basename(norm).startsWith('.')) {
        return false;
      }
      const entryExt = path.posix.extname(norm).toLowerCase();
      return entryExt !== '.zip' && IMPORT_SUPPORTED_EXTENSIONS.has(entryExt);
    });

    if (entries.length === 0) {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 0,
        parseStatus: 'failed',
        parseEngine: 'zip',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: 'ZIP 压缩包内未找到受支持的试卷文档或图片文件。',
        warnings,
      };
    }

    if (entries.length > ZIP_MAX_FILES) {
      warnings.push(`ZIP 包含 ${entries.length} 个文件，已按安全限制仅解析前 ${ZIP_MAX_FILES} 个有效文件。`);
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'examcraft-zipimport-'));
    const allPages: ParsedPageUnit[] = [];
    const allMedia: MaterialMediaItem[] = [];
    const allDirect: StructuredJsonQuestionSeed[] = [];
    const textChunks: string[] = [];
    let totalBytes = 0;
    let runningPage = 1;

    try {
      for (const entry of entries.slice(0, ZIP_MAX_FILES)) {
        const buf = await entry.async('nodebuffer');
        totalBytes += buf.length;
        if (totalBytes > ZIP_MAX_UNCOMPRESSED_BYTES) {
          warnings.push(`ZIP 解压总大小超过 ${Math.round(ZIP_MAX_UNCOMPRESSED_BYTES / 1024 / 1024)}MB 上限，已截断后续文件。`);
          break;
        }
        const safeName = `${runningPage}_${path.posix.basename(entry.name).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_')}`;
        const tmpPath = path.join(tmpDir, safeName);
        await fs.writeFile(tmpPath, buf);
        const sub = await parseImportFile({
          filePath: tmpPath,
          originalName: path.posix.basename(entry.name),
          courseId,
          jobId,
          ownerUserId,
          maxPages: Math.max(10, maxPages - allPages.length),
        });
        if (sub.warnings.length > 0) warnings.push(...sub.warnings);
        if (sub.media.length > 0) allMedia.push(...sub.media);
        if (sub.directQuestions && sub.directQuestions.length > 0) allDirect.push(...sub.directQuestions);
        for (const pg of sub.pages) {
          allPages.push({ ...pg, pageNo: runningPage++ });
        }
        if (sub.extractedText.trim()) {
          textChunks.push(`<!-- FILE: ${path.posix.basename(entry.name)} -->\n${sub.extractedText.trim()}`);
        }
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    return {
      fileHash,
      fileExt: ext,
      pageCount: Math.max(1, allPages.length),
      parseStatus: allPages.some((p) => p.needsVision) ? 'needs_vision' : 'parsed',
      parseEngine: 'zip_batch',
      extractedText: textChunks.join('\n\n'),
      pages: allPages,
      media: allMedia,
      directQuestions: allDirect.length > 0 ? allDirect : undefined,
      warnings,
    };
  }

  // 2. PDF (Stage-1 geometry + native text + embedded image bboxes + HD page render!)
  if (ext === '.pdf') {
    let rawPages: string[] = [];
    let totalPages = 0;
    let geometryPages = new Map<number, {
      text: string;
      lines: PdfPositionedLine[];
      layout: PdfPageLayoutInfo;
      embeddedImages: PdfEmbeddedImagePlacement[];
    }>();
    let extractedMedia: MaterialMediaItem[] = [];

    // Stage 1A: Pure-Node PDF geometry extraction (column detection, reading order, chrome filtering, embedded raster bboxes)
    try {
      const prelimRes = await extractText(new Uint8Array(buffer), { mergePages: false });
      const prelimPages = Array.isArray(prelimRes.text)
        ? prelimRes.text.map((p) => cleanText(String(p || '')))
        : [cleanText(String(prelimRes.text || ''))];
      totalPages = prelimRes.totalPages || prelimPages.length || 1;
      rawPages = prelimPages;
    } catch {
      rawPages = [];
      totalPages = 1;
      warnings.push('PDF 文字层读取异常，已切换为扫描/视觉解析通道。');
    }

    const selectedPages = parsePageRangeSpec(pageRange, totalPages).slice(0, maxPages);
    if (totalPages > maxPages && !pageRange) {
      warnings.push(`PDF 共 ${totalPages} 页，超出单次上限 ${maxPages} 页，已截取前 ${maxPages} 页（可通过页码范围分段导入）。`);
    }

    try {
      const geo = await extractPdfGeometryPages({
        pdfBuffer: buffer,
        selectedPages,
        courseId,
        materialId: `import:${jobId}`,
        ownerUserId,
        maxImages: 60,
      });
      if (geo.totalPages > totalPages) totalPages = geo.totalPages;
      for (const gp of geo.pages) {
        geometryPages.set(gp.pageNo, {
          text: gp.text,
          lines: gp.lines,
          layout: gp.layout,
          embeddedImages: gp.embeddedImages,
        });
        if (gp.text.trim().length > 0) {
          rawPages[gp.pageNo - 1] = gp.text;
        }
      }
      extractedMedia = [...geo.extractedMedia];
    } catch {
      // Fallback gracefully to system `extractPdfMedia` if unpdf geometry probe fails on malformed PDF
    }

    // Fallback to `pdfimages` only if unpdf found 0 embedded raster images
    if (extractedMedia.length === 0) {
      try {
        extractedMedia = await extractPdfMedia({ pdfPath: filePath, pagesText: rawPages, ctx: mediaCtx, maxImages: 60 });
      } catch {
        extractedMedia = [];
      }
    }

    const vectorInfo = detectPdfVectorTableOrGraphic(buffer);
    const pagesNeedingRender: number[] = [];
    const pageQualities = new Map<
      number,
      { isPoor: boolean; isHybrid: boolean; needsVision: boolean; reasons: string[] }
    >();
    for (const p of selectedPages) {
      const gp = geometryPages.get(p);
      const txt = gp?.text || rawPages[p - 1] || '';
      const q = scorePageTextQuality(txt, { hasPdfVectorLines: vectorInfo.hasVectorLines });
      const pageHasExtractedRaster =
        (gp && gp.embeddedImages.length > 0) || extractedMedia.some((m) => m.pageNumber === p);
      // Always render page previews for visual layout verification, cropping, and left-pane source comparison
      const shouldRender =
        q.isPoor || q.isHybrid || q.needsVision || pageHasExtractedRaster || selectedPages.length <= 20;
      const effectiveQ = {
        ...q,
        isHybrid: q.isHybrid || (!q.isPoor && pageHasExtractedRaster),
        needsVision: q.needsVision || pageHasExtractedRaster,
        reasons:
          pageHasExtractedRaster && !q.reasons.includes('页面包含内嵌图片')
            ? [...q.reasons, '页面包含内嵌图片']
            : q.reasons,
      };
      pageQualities.set(p, effectiveQ);
      if (shouldRender) pagesNeedingRender.push(p);
    }

    // Render high-DPI PNGs for scanned, vector-table, diagram, and hybrid pages (if pdftoppm is installed)
    const renderedPreviews =
      pagesNeedingRender.length > 0
        ? await renderPdfPagesIfAvailable(filePath, pagesNeedingRender, courseId, `import:${jobId}`, ownerUserId)
        : new Map();

    const ocrAvailable = pagesNeedingRender.length > 0 ? await isLocalOcrAvailable() : false;
    const pages: ParsedPageUnit[] = [];
    const mediaList: MaterialMediaItem[] = [...extractedMedia];

    for (const p of selectedPages) {
      const gp = geometryPages.get(p);
      let text = gp?.text || rawPages[p - 1] || '';
      const q = pageQualities.get(p) || { isPoor: false, isHybrid: false, needsVision: false, reasons: [] };
      const preview = renderedPreviews.get(p);
      if (preview) mediaList.push(preview.media);
      const pageMediaIds = extractedMedia.filter((m) => m.pageNumber === p).map((m) => m.id);
      if (preview) pageMediaIds.push(preview.media.id);

      let mode: ParsedPageUnit['mode'] = q.isHybrid ? 'hybrid' : 'text';
      let needsVision = q.needsVision;

      if (q.isPoor) {
        mode = 'vision';
        needsVision = true;
        if (preview && ocrAvailable) {
          try {
            const absPath = path.join(path.dirname(filePath), `ocr_p_${p}.png`);
            const rawPng = Buffer.from(preview.base64.replace(/^data:image\/png;base64,/, ''), 'base64');
            await fs.writeFile(absPath, rawPng);
            const ocrText = await ocrImageFile(absPath);
            await fs.rm(absPath, { force: true }).catch(() => {});
            if (ocrText.trim().length >= 30) text = cleanText(ocrText);
          } catch {
            // keep vision mode with empty/partial aux text
          }
        }
      } else if (q.isHybrid) {
        mode = 'hybrid';
        needsVision = true;
      }

      pages.push({
        pageNo: p,
        text,
        charCount: text.length,
        mode,
        needsVision,
        hasVectorLayout: vectorInfo.hasVectorLines,
        layoutReasons: q.reasons,
        layoutInfo: gp?.layout,
        positionedLines: gp?.lines,
        embeddedImages: gp?.embeddedImages,
        imageUrl: preview?.media.url,
        imageBase64: preview?.base64,
        mediaIds: pageMediaIds,
      });
    }

    const combinedText = pages
      .filter((pg) => pg.text.trim().length > 0)
      .map((pg) => `<!-- PAGE ${pg.pageNo} -->\n${pg.text}`)
      .join('\n\n');

    return {
      fileHash,
      fileExt: ext,
      pageCount: selectedPages.length,
      parseStatus: pages.some((p) => p.needsVision) ? 'needs_vision' : 'parsed',
      parseEngine: pages.every((p) => p.mode === 'text') ? 'unpdf_local' : 'pdf_hybrid',
      extractedText: combinedText,
      pages,
      media: mediaList,
      warnings,
    };
  }

  // 3. DOCX
  if (ext === '.docx') {
    const htmlRes = await mammoth.convertToHtml({ buffer });
    const text = htmlToStructuredMarkdown(htmlRes.value || '');
    const media = await extractDocxMedia(buffer, mediaCtx).catch(() => []);
    return {
      fileHash,
      fileExt: ext,
      pageCount: 1,
      parseStatus: 'parsed',
      parseEngine: 'mammoth_docx',
      extractedText: text,
      pages: [
        {
          pageNo: 1,
          text,
          charCount: text.length,
          mode: media.length > 0 ? 'hybrid' : 'text',
          needsVision: false,
          mediaIds: media.map((m) => m.id),
        },
      ],
      media,
      warnings,
    };
  }

  // 4. PPTX
  if (ext === '.pptx') {
    const zip = await JSZip.loadAsync(buffer);
    const slideFiles = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0) - Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0));
    const media = await extractPptxMedia(buffer, mediaCtx).catch(() => []);
    const selectedSlides = parsePageRangeSpec(pageRange, Math.max(1, slideFiles.length)).slice(0, maxPages);
    const pages: ParsedPageUnit[] = [];

    for (const slideNo of selectedSlides) {
      const key = slideFiles[slideNo - 1];
      if (!key) continue;
      const xml = await zip.files[key].async('string');
      const paragraphs = xml.match(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g) || [];
      const lines: string[] = [];
      for (const p of paragraphs) {
        const runs = p.match(/<(?:a:t|m:t)[^>]*>([\s\S]*?)<\/(?:a:t|m:t)>/g) || [];
        const line = runs.map((r) => decodeXmlEntities(r.replace(/<[^>]+>/g, ''))).join('').trim();
        if (line) lines.push(line);
      }
      const txt = cleanText(lines.join('\n'));
      const slideMediaIds = media.filter((m) => m.pageNumber === slideNo).map((m) => m.id);
      pages.push({
        pageNo: slideNo,
        text: txt,
        charCount: txt.length,
        mode: slideMediaIds.length > 0 ? 'hybrid' : 'text',
        needsVision: false,
        mediaIds: slideMediaIds,
      });
    }

    const combinedText = pages
      .filter((p) => p.text.trim())
      .map((p) => `<!-- PAGE ${p.pageNo} -->\n${p.text}`)
      .join('\n\n');

    return {
      fileHash,
      fileExt: ext,
      pageCount: pages.length,
      parseStatus: 'parsed',
      parseEngine: 'jszip_pptx',
      extractedText: combinedText,
      pages,
      media,
      warnings,
    };
  }

  // 5. Legacy binary Office (.doc / .ppt / .xls) with strict structural validation BEFORE conversion
  if (ext === '.doc' || ext === '.ppt' || ext === '.xls') {
    const inspection = inspectLegacyOfficeBuffer(buffer, ext);
    if (inspection.kind === 'empty' || inspection.kind === 'corrupted') {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 0,
        parseStatus: 'failed',
        parseEngine: 'legacy_office_invalid',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: inspection.reason || `检测到 ${ext.toUpperCase()} 文件已损坏，请转换后重新上传。`,
        warnings,
      };
    }

    // Handle HTML-table / SpreadsheetML XML / renamed-XLSX files carrying a .xls extension
    if (ext === '.xls' && (inspection.kind === 'html_table' || inspection.kind === 'xml_spreadsheet' || inspection.kind === 'ooxml_zip')) {
      try {
        const matrix =
          inspection.kind === 'ooxml_zip'
            ? await parseXlsxBuffer(buffer)
            : inspection.kind === 'html_table'
              ? parseHtmlTableToMatrix(buffer.toString('utf8'))
              : parseSpreadsheetMlToMatrix(buffer.toString('utf8'));
        if (matrix.length < 2) {
          return {
            fileHash,
            fileExt: ext,
            pageCount: 1,
            parseStatus: 'failed',
            parseEngine: `legacy_xls_${inspection.kind}`,
            extractedText: '',
            pages: [],
            media: [],
            errorMessage: 'XLS 表格内容为空或缺少有效表头与题目行（至少需要 1 行表头 + 1 行题目）。',
            warnings,
          };
        }
        const headers = matrix[0].map((h, idx) => h || `列${idx + 1}`);
        const rows = matrix.slice(1).map((r) => {
          const obj: Record<string, string> = {};
          headers.forEach((h, idx) => {
            obj[h] = r[idx] || '';
          });
          return obj;
        });
        const suggestedMapping = detectExcelColumnMapping(headers);
        const tabular: TabularImportData = { headers, rows, suggestedMapping };
        const directQuestions = buildTabularQuestions(tabular);
        if (directQuestions.length === 0) {
          return {
            fileHash,
            fileExt: ext,
            pageCount: 1,
            parseStatus: 'failed',
            parseEngine: `legacy_xls_${inspection.kind}`,
            extractedText: '',
            pages: [],
            media: [],
            errorMessage: 'XLS 表格中未识别到有效题目行，请检查表头字段或另存为 .xlsx/.csv 后重试。',
            warnings,
          };
        }
        const summaryText = directQuestions
          .map((q, i) => `${q.rawNumber || i + 1}. ${q.stem}\n${(q.options || []).join('\n')}\n答案：${q.answer || ''}`)
          .join('\n\n');
        return {
          fileHash,
          fileExt: ext,
          pageCount: 1,
          parseStatus: 'parsed',
          parseEngine: `legacy_xls_${inspection.kind}`,
          extractedText: summaryText,
          pages: [{ pageNo: 1, text: summaryText, charCount: summaryText.length, mode: 'text', needsVision: false, mediaIds: [] }],
          media: [],
          tabular,
          directQuestions,
          warnings,
        };
      } catch {
        return {
          fileHash,
          fileExt: ext,
          pageCount: 0,
          parseStatus: 'failed',
          parseEngine: 'legacy_office_invalid',
          extractedText: '',
          pages: [],
          media: [],
          errorMessage: 'XLS 文件结构损坏无法读取，请使用 Excel / WPS 另存为 .xlsx 或 .csv 后重新上传。',
          warnings,
        };
      }
    }

    if (ext === '.doc' && inspection.kind === 'rtf') {
      const rtfText = stripRtfFallback(buffer.toString('utf8'));
      if (!rtfText.trim()) {
        return {
          fileHash,
          fileExt: ext,
          pageCount: 0,
          parseStatus: 'failed',
          parseEngine: 'legacy_doc_rtf',
          extractedText: '',
          pages: [],
          media: [],
          errorMessage: 'DOC 文件内容为空，请另存为 .docx 或 PDF 后重新上传。',
          warnings,
        };
      }
      return {
        fileHash,
        fileExt: ext,
        pageCount: 1,
        parseStatus: 'parsed',
        parseEngine: 'legacy_doc_rtf',
        extractedText: rtfText,
        pages: [{ pageNo: 1, text: rtfText, charCount: rtfText.length, mode: 'text', needsVision: false, mediaIds: [] }],
        media: [],
        warnings,
      };
    }

    const conv = await tryConvertWithSystemTool(filePath, ext);
    if (conv.error || !conv.text) {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 0,
        parseStatus: 'failed',
        parseEngine: 'legacy_office',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: conv.error || `无法解析 ${ext} 文件，请转换为新版格式后重试。`,
        warnings,
      };
    }

    // For valid .xls converted to CSV by LibreOffice, validate & parse into structured tabular questions!
    if (ext === '.xls') {
      const matrix = parseCsvText(conv.text);
      if (matrix.length < 2) {
        return {
          fileHash,
          fileExt: ext,
          pageCount: 1,
          parseStatus: 'failed',
          parseEngine: 'system_converter_xls',
          extractedText: '',
          pages: [],
          media: [],
          errorMessage: '旧版 XLS 转换后缺少有效表头或题目数据行（可能为空表或损坏），请另存为 .xlsx 或 .csv 后重新上传。',
          warnings,
        };
      }
      const headers = matrix[0].map((h, idx) => h || `列${idx + 1}`);
      const rows = matrix.slice(1).map((r) => {
        const obj: Record<string, string> = {};
        headers.forEach((h, idx) => {
          obj[h] = r[idx] || '';
        });
        return obj;
      });
      const suggestedMapping = detectExcelColumnMapping(headers);
      const tabular: TabularImportData = { headers, rows, suggestedMapping };
      const directQuestions = buildTabularQuestions(tabular);
      if (directQuestions.length === 0) {
        return {
          fileHash,
          fileExt: ext,
          pageCount: 1,
          parseStatus: 'failed',
          parseEngine: 'system_converter_xls',
          extractedText: '',
          pages: [],
          media: [],
          errorMessage: '旧版 XLS 转换后未提取到有效题目内容，请另存为 .xlsx 或 .csv 后重新上传。',
          warnings,
        };
      }
      const summaryText = directQuestions
        .map((q, i) => `${q.rawNumber || i + 1}. ${q.stem}\n${(q.options || []).join('\n')}\n答案：${q.answer || ''}`)
        .join('\n\n');
      return {
        fileHash,
        fileExt: ext,
        pageCount: 1,
        parseStatus: 'parsed',
        parseEngine: 'system_converter_xls',
        extractedText: summaryText,
        pages: [{ pageNo: 1, text: summaryText, charCount: summaryText.length, mode: 'text', needsVision: false, mediaIds: [] }],
        media: [],
        tabular,
        directQuestions,
        warnings,
      };
    }

    return {
      fileHash,
      fileExt: ext,
      pageCount: 1,
      parseStatus: 'parsed',
      parseEngine: 'system_converter',
      extractedText: conv.text,
      pages: [{ pageNo: 1, text: conv.text, charCount: conv.text.length, mode: 'text', needsVision: false, mediaIds: [] }],
      media: [],
      warnings,
    };
  }

  // 6. Spreadsheets (.xlsx / .csv)
  if (ext === '.xlsx' || ext === '.csv') {
    let matrix: string[][];
    try {
      matrix = ext === '.xlsx' ? await parseXlsxBuffer(buffer) : parseCsvText(buffer.toString('utf8'));
    } catch (err) {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 0,
        parseStatus: 'failed',
        parseEngine: ext === '.xlsx' ? 'jszip_xlsx' : 'csv_parser',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: `表格文件损坏或格式异常：${(err as Error).message || '无法读取工作表'}。请用 Excel/WPS 重新另存为 .xlsx 或 .csv。`,
        warnings,
      };
    }
    if (matrix.length < 2) {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 1,
        parseStatus: 'failed',
        parseEngine: ext === '.xlsx' ? 'jszip_xlsx' : 'csv_parser',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: '表格缺少有效表头或题目数据行（至少需要 1 行表头 + 1 行题目）。',
        warnings,
      };
    }
    const headers = matrix[0].map((h, idx) => h || `列${idx + 1}`);
    const rows = matrix.slice(1).map((r) => {
      const obj: Record<string, string> = {};
      headers.forEach((h, idx) => {
        obj[h] = r[idx] || '';
      });
      return obj;
    });
    const suggestedMapping = detectExcelColumnMapping(headers);
    const tabular: TabularImportData = { headers, rows, suggestedMapping };
    const directQuestions = buildTabularQuestions(tabular);
    const summaryText = directQuestions
      .map((q, i) => `${q.rawNumber || i + 1}. ${q.stem}\n${(q.options || []).join('\n')}\n答案：${q.answer || ''}`)
      .join('\n\n');

    return {
      fileHash,
      fileExt: ext,
      pageCount: 1,
      parseStatus: 'parsed',
      parseEngine: ext === '.xlsx' ? 'jszip_xlsx' : 'csv_parser',
      extractedText: summaryText,
      pages: [{ pageNo: 1, text: summaryText, charCount: summaryText.length, mode: 'text', needsVision: false, mediaIds: [] }],
      media: [],
      tabular,
      directQuestions,
      warnings,
    };
  }

  // 7. Structured JSON Question Bank
  if (ext === '.json') {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(buffer.toString('utf8')) as unknown;
    } catch {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 0,
        parseStatus: 'failed',
        parseEngine: 'json_bank',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: 'JSON 文件语法损坏，无法解析。请校验 JSON 格式后重新上传。',
        warnings,
      };
    }
    const arr = Array.isArray(rawJson)
      ? rawJson
      : rawJson && typeof rawJson === 'object' && Array.isArray((rawJson as { questions?: unknown[] }).questions)
        ? (rawJson as { questions: unknown[] }).questions
        : [];
    const directQuestions: StructuredJsonQuestionSeed[] = [];
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i] as Record<string, unknown>;
      const stem = String(item.stem || item.question || item.title || '').trim();
      if (!stem) continue;
      directQuestions.push({
        rawNumber: String(item.rawNumber || item.number || i + 1),
        sectionTitle: String(item.sectionTitle || item.section || ''),
        type: normalizeQuestionTypeFromText(String(item.type || 'single_choice')),
        stem,
        options: Array.isArray(item.options) ? item.options.map(String) : [],
        answer: String(item.answer || ''),
        explanation: String(item.explanation || ''),
        difficulty: normalizeDifficultyFromText(String(item.difficulty || 'medium')),
        paperScore: typeof item.score === 'number' ? item.score : typeof item.paperScore === 'number' ? item.paperScore : null,
        knowledgePoints: Array.isArray(item.knowledgePoints) ? item.knowledgePoints.map(String) : [],
        sharedMaterial: String(item.sharedMaterial || ''),
      });
    }
    if (directQuestions.length === 0) {
      return {
        fileHash,
        fileExt: ext,
        pageCount: 1,
        parseStatus: 'failed',
        parseEngine: 'json_bank',
        extractedText: '',
        pages: [],
        media: [],
        errorMessage: 'JSON 文件中未找到包含 stem / question 字段的题目数组。',
        warnings,
      };
    }
    return {
      fileHash,
      fileExt: ext,
      pageCount: 1,
      parseStatus: 'parsed',
      parseEngine: 'json_bank',
      extractedText: directQuestions.map((q, i) => `${i + 1}. ${q.stem}`).join('\n'),
      pages: [{ pageNo: 1, text: `JSON 结构化题库（${directQuestions.length} 题）`, charCount: directQuestions.length * 20, mode: 'text', needsVision: false, mediaIds: [] }],
      media: [],
      directQuestions,
      warnings,
    };
  }

  // 8. Images (.png, .jpg, .jpeg, .webp, .gif, .heic, .tif, .tiff)
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.tif', '.tiff'].includes(ext)) {
    let imgBuf = buffer;
    let effectiveMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';

    // Convert HEIC / TIFF on macOS using built-in `sips` if available
    if (ext === '.heic' || ext === '.tif' || ext === '.tiff') {
      const tmpOut = path.join(os.tmpdir(), `ec_img_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`);
      try {
        await execFileAsync('sips', ['-s', 'format', 'jpeg', filePath, '--out', tmpOut], { timeout: 15000 });
        imgBuf = await fs.readFile(tmpOut);
        effectiveMime = 'image/jpeg';
        await fs.rm(tmpOut, { force: true }).catch(() => {});
      } catch {
        return {
          fileHash,
          fileExt: ext,
          pageCount: 0,
          parseStatus: 'failed',
          parseEngine: 'image_convert',
          extractedText: '',
          pages: [],
          media: [],
          errorMessage: `当前运行环境无法直接解码 ${ext.toUpperCase()} 图片，请转换为 JPG 或 PNG 后上传。`,
          warnings,
        };
      }
    }

    const savedMedia = saveMaterialMediaBuffer({
      materialId: `import:${jobId}`,
      courseId,
      buffer: imgBuf,
      pageNumber: 1,
      sortOrder: 0,
      originalRef: originalName,
      caption: originalName.replace(/\.[^.]+$/, ''),
      contextText: '用户上传录题图片',
      extractionMethod: 'upload',
      visibility: 'private',
      ownerUserId,
    });

    let ocrText = '';
    if (await isLocalOcrAvailable()) {
      try {
        ocrText = await ocrImageFile(filePath);
      } catch {
        ocrText = '';
      }
    }

    const b64 = `data:${effectiveMime};base64,${imgBuf.toString('base64')}`;

    // CRITICAL: Uploaded images / pasted screenshots / lecture slides MUST ALWAYS route to
    // multimodal Vision understanding first — NEVER skip vision based on OCR character count!
    // Local OCR text (if available) is kept strictly as auxiliary cross-check / fallback context.
    return {
      fileHash,
      fileExt: ext,
      pageCount: 1,
      parseStatus: 'needs_vision',
      parseEngine: 'image_multimodal_pending',
      extractedText: ocrText,
      pages: [
        {
          pageNo: 1,
          text: ocrText,
          charCount: ocrText.length,
          mode: 'vision',
          needsVision: true,
          imageUrl: savedMedia.url,
          imageBase64: b64,
          mediaIds: [savedMedia.id],
        },
      ],
      media: [savedMedia],
      warnings,
    };
  }

  // 9. HTML / RTF / TXT / Markdown / LaTeX
  let text = '';
  let engine = 'plain_text';
  if (ext === '.html' || ext === '.htm') {
    text = htmlToStructuredMarkdown(buffer.toString('utf8'));
    engine = 'html_markdown';
  } else if (ext === '.rtf') {
    const conv = await tryConvertWithSystemTool(filePath, '.rtf');
    text = conv.text || stripRtfFallback(buffer.toString('utf8'));
    engine = conv.text ? 'textutil_rtf' : 'rtf_stripper';
  } else {
    text = cleanText(buffer.toString('utf8'));
    engine = ext === '.tex' || ext === '.latex' ? 'latex_text' : 'plain_text';
  }

  return {
    fileHash,
    fileExt: ext,
    pageCount: 1,
    parseStatus: 'parsed',
    parseEngine: engine,
    extractedText: text,
    pages: [{ pageNo: 1, text, charCount: text.length, mode: 'text', needsVision: false, mediaIds: [] }],
    media: [],
    warnings,
  };
}

/**
 * Parse a separate answer key text OR an end-of-paper answer section into a map keyed by raw question number.
 * Supports:
 * - Compact blocks: "1-5 ABCDA" / "1~5: A B C D A"
 * - Numbered lines: "1. A" / "2、BCD" / "第3题：答案..." / "(4) 正确"
 * - Multi-line subjective answers & explanations
 */
export function parseAnswerKeyMap(rawText: string): Map<string, { answer: string; explanation: string }> {
  const map = new Map<string, { answer: string; explanation: string }>();
  const text = cleanText(rawText || '');
  if (!text) return map;

  // 1. Compact range format: "1-5 ABCDA" or "1～5 A B C D A"
  for (const m of text.matchAll(/(\d{1,3})\s*[-–~～]\s*(\d{1,3})\s*[：:.\s]+([A-Fa-f√×对错TF\s]{2,40})/g)) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    const tokens = m[3].replace(/\s+/g, '').split('');
    if (end >= start && tokens.length === end - start + 1) {
      for (let i = 0; i < tokens.length; i++) {
        map.set(String(start + i), { answer: tokens[i].toUpperCase(), explanation: '' });
      }
    }
  }

  // 1b. Inline multi-pair horizontal answer sheet: "1.B 2.C 3.D 4.A ..." or "1、A  2、B  3、CD"
  for (const rawLine of text.split('\n')) {
    const inlinePairs = Array.from(
      rawLine.matchAll(/(?:^|\s)(\d{1,3})\s*[.、:：\)]\s*([A-Fa-f]{1,6}|对|错|正确|错误|T|F|√|×)(?=\s+\d{1,3}\s*[.、:：\)]|\s*$)/g)
    );
    if (inlinePairs.length >= 2) {
      for (const p of inlinePairs) {
        if (!map.has(p[1])) {
          map.set(p[1], { answer: p[2].toUpperCase(), explanation: '' });
        }
      }
    }
  }

  // 2. Numbered answer blocks: "1. A", "2、正确", "第3题：..."
  const lines = text.split('\n');
  let activeNum: string | null = null;
  let activeLines: string[] = [];

  const flush = () => {
    if (!activeNum || activeLines.length === 0) return;
    const joined = activeLines.join('\n').trim();
    const expMatch = joined.match(/^([\s\S]*?)(?:\n|^)\s*(?:【?解析】?|详解|解答)[:：\s]+([\s\S]+)$/);
    const ans = (expMatch ? expMatch[1] : joined).replace(/^(?:【?答案】?|参考答案|标准答案)[:：\s]*/, '').trim();
    const exp = expMatch ? expMatch[2].trim() : '';
    if (ans && !map.has(activeNum)) {
      map.set(activeNum, { answer: ans, explanation: exp });
    }
  };

  for (const line of lines) {
    const m = line.trim().match(/^(?:第\s*)?(\d{1,3})(?:\s*题)?\s*[.、:：\)]\s*(.*)$/);
    if (m) {
      flush();
      activeNum = m[1];
      activeLines = m[2] ? [m[2]] : [];
    } else if (activeNum) {
      activeLines.push(line);
    }
  }
  flush();

  return map;
}

/**
 * Automatically crop a necessary figure/diagram region (`bbox` normalized [x, y, w, h] in 0..1000)
 * from an uploaded screenshot / PDF page image so we NEVER attach an entire answer-bearing
 * lecture screenshot directly as a clean question figure!
 */
export async function cropFigureRegionFromMaterialMedia(params: {
  sourceMaterialMediaId: string;
  bbox: [number, number, number, number];
  courseId: string;
  jobId: string;
  ownerUserId: string;
  caption?: string;
  pageNumber?: number | null;
}): Promise<MaterialMediaItem | null> {
  const row = db
    .prepare('SELECT storage_path, width, height, material_id FROM material_media WHERE id = ?')
    .get(params.sourceMaterialMediaId) as
    | { storage_path: string; width: number | null; height: number | null; material_id: string }
    | undefined;
  if (!row) return null;

  const [nx, ny, nw, nh] = params.bbox;
  if (
    !Number.isFinite(nx) ||
    !Number.isFinite(ny) ||
    !Number.isFinite(nw) ||
    !Number.isFinite(nh) ||
    nw < 30 ||
    nh < 30 ||
    nx < 0 ||
    ny < 0
  ) {
    return null;
  }

  let srcAbs: string;
  try {
    srcAbs = resolveSafeMediaAbsolutePath(row.storage_path);
  } catch {
    return null;
  }

  const imgW = Number(row.width || 0);
  const imgH = Number(row.height || 0);
  if (imgW < 40 || imgH < 40) return null;

  const px = Math.max(0, Math.min(imgW - 10, Math.round((nx / 1000) * imgW)));
  const py = Math.max(0, Math.min(imgH - 10, Math.round((ny / 1000) * imgH)));
  const pw = Math.max(20, Math.min(imgW - px, Math.round((nw / 1000) * imgW)));
  const ph = Math.max(20, Math.min(imgH - py, Math.round((nh / 1000) * imgH)));

  const tmpOut = path.join(os.tmpdir(), `ec_crop_${Date.now()}_${Math.random().toString(36).slice(2)}.png`);
  try {
    let croppedBuf: Buffer | null = null;
    // 1. Primary cross-platform pure Node.js lossless PNG cropper (works on Alpine Docker, Linux, macOS, Windows!)
    const srcBuf = await fs.readFile(srcAbs);
    croppedBuf = cropPngBuffer(srcBuf, px, py, pw, ph);

    // 2. Fallback for non-PNG sources (JPEG/WebP/etc.): macOS sips -> Linux ImageMagick/python3 Pillow
    if (!croppedBuf) {
      if (process.platform === 'darwin') {
        await execFileAsync(
          'sips',
          ['-s', 'format', 'png', '--cropOffset', String(py), String(px), '-c', String(ph), String(pw), srcAbs, '--out', tmpOut],
          { timeout: 15000 }
        );
        croppedBuf = await fs.readFile(tmpOut);
      } else {
        try {
          const pyScript = `from PIL import Image\nim=Image.open(${JSON.stringify(srcAbs)})\nim.crop((${px},${py},${px + pw},${py + ph})).save(${JSON.stringify(tmpOut)}, format='PNG')`;
          await execFileAsync('python3', ['-c', pyScript], { timeout: 15000 });
          croppedBuf = await fs.readFile(tmpOut);
        } catch {
          // Try ffmpeg or magick/convert if available in container
          try {
            await execFileAsync(
              'convert',
              [srcAbs, '-crop', `${pw}x${ph}+${px}+${py}`, '+repage', `png:${tmpOut}`],
              { timeout: 15000 }
            );
            croppedBuf = await fs.readFile(tmpOut);
          } catch {
            croppedBuf = null;
          }
        }
      }
    }

    if (!croppedBuf || croppedBuf.length < 64) return null;
    return saveMaterialMediaBuffer({
      materialId: row.material_id || `import:${params.jobId}`,
      courseId: params.courseId,
      buffer: croppedBuf,
      pageNumber: params.pageNumber ?? 1,
      sortOrder: 99,
      originalRef: `crop:${params.sourceMaterialMediaId}`,
      caption: params.caption || '自动裁剪题目配图',
      contextText: '视觉模型定位裁剪的纯题目配图区域',
      extractionMethod: 'vision_crop',
      bbox: [nx, ny, nw, nh],
      visibility: 'private',
      ownerUserId: params.ownerUserId,
    });
  } catch (err) {
    console.warn(`[QuestionImport] cropFigureRegionFromMaterialMedia failed for ${params.sourceMaterialMediaId}:`, (err as Error).message);
    return null;
  } finally {
    await fs.rm(tmpOut, { force: true }).catch(() => {});
  }
}
