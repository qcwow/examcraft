import React, { useMemo, useState } from 'react';
import { Image as ImageIcon, Table2 } from 'lucide-react';
import type { QuestionMediaItem, StructuredTableSpec } from '../../../shared/contracts/index';
import { RichContent } from '../../components/RichContent';
import { QuestionMedia } from './QuestionMedia';

export function parseBlankAnswersMap(raw: string): Record<string, string> {
  const s = String(raw || '').trim();
  if (!s) return {};
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(obj)) {
          const id = String(k).replace(/[^\d]/g, '');
          if (id) out[id] = String(v ?? '');
        }
        return out;
      }
    } catch {
      // fall through
    }
  }
  const map: Record<string, string> = {};
  const re = /(?:^|[\s;；,，\n])(?:[（(](\d{1,2})[)）]|\[(\d{1,2})\]|(\d{1,2})\s*[.、:：])\s*/g;
  const hits: Array<{ id: string; start: number; contentStart: number }> = [];
  for (const m of s.matchAll(re)) {
    const id = m[1] || m[2] || m[3];
    if (!id) continue;
    const idx = m.index ?? 0;
    hits.push({ id, start: idx, contentStart: idx + m[0].length });
  }
  if (hits.length > 0) {
    for (let i = 0; i < hits.length; i++) {
      const end = i + 1 < hits.length ? hits[i + 1].start : s.length;
      map[hits[i].id] = s.slice(hits[i].contentStart, end).replace(/^[：:\s]+|[;；,\s]+$/g, '').trim();
    }
  }
  return map;
}

export function serializeBlankAnswersMap(map: Record<string, string>): string {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    const id = String(k).replace(/[^\d]/g, '');
    if (id && v !== undefined) cleaned[id] = v;
  }
  if (Object.values(cleaned).every((v) => !v.trim())) return '';
  return JSON.stringify(cleaned);
}

interface StructuredTableRendererProps {
  tables?: StructuredTableSpec[];
  /** Optional raw answer string (JSON or numbered text) for interactive multi-blank mode */
  rawAnswerValue?: string;
  /** When provided and !readOnly, renders interactive inputs inside blank cells */
  onChangeAnswerValue?: (nextRawValue: string) => void;
  readOnly?: boolean;
  showAnswers?: boolean;
  compact?: boolean;
  className?: string;
}

/**
 * Renders complex exam tables with full rowSpan/colSpan merged cells, multi-row headers,
 * numbered fill-in-the-blank slots (interactive or read-only), and optional HD cropped
 * original table image fallback (never duplicating flattened OCR text!).
 */
export const StructuredTableRenderer: React.FC<StructuredTableRendererProps> = ({
  tables = [],
  rawAnswerValue = '',
  onChangeAnswerValue,
  readOnly = true,
  showAnswers = false,
  compact = false,
  className = '',
}) => {
  const [preferImageMap, setPreferImageMap] = useState<Record<string, boolean>>({});
  const blankValues = useMemo(() => parseBlankAnswersMap(rawAnswerValue), [rawAnswerValue]);

  if (!tables || tables.length === 0) return null;

  const handleBlankChange = (blankId: string, val: string) => {
    if (!onChangeAnswerValue) return;
    const next = { ...blankValues, [blankId]: val };
    onChangeAnswerValue(serializeBlankAnswersMap(next));
  };

  return (
    <div className={`my-3 space-y-3 ${className}`} data-testid="structured-table-container">
      {tables.map((table, ti) => {
        const hasFallbackImg = Boolean(table.fallbackImageUrl);
        const showFallbackImage =
          hasFallbackImg &&
          (table.renderMode === 'image_fallback' || table.rows.length === 0 || Boolean(preferImageMap[table.id]));
        const answerByBlankId = new Map<string, string>();
        for (const b of table.blanks || []) {
          if (b.id && b.answer) answerByBlankId.set(b.id, b.answer);
        }

        const fallbackMediaItems: QuestionMediaItem[] = hasFallbackImg
          ? [
              {
                id: table.fallbackMediaId || `${table.id}_img`,
                questionId: '',
                courseId: '',
                role: 'stem',
                sortOrder: 0,
                caption: table.title || table.caption || `原卷表格 ${ti + 1}`,
                altText: table.title || '原卷高清表格图',
                url: table.fallbackImageUrl!,
                mimeType: 'image/png',
                fileSize: 0,
                width: null,
                height: null,
                extractionMethod: 'table_fallback',
                visibility: 'public',
              },
            ]
          : [];

        return (
          <div
            key={table.id || ti}
            data-testid={`structured-table-${table.id || ti}`}
            className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden print:break-inside-avoid"
          >
            {(table.title || hasFallbackImg || (table.blanks && table.blanks.length > 0)) && (
              <div className="no-print flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/90 px-3 py-1.5 text-[11px] text-slate-600">
                <div className="flex items-center gap-1.5 font-semibold text-slate-700">
                  <Table2 className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                  <span>{table.title || `结构化表格${tables.length > 1 ? ` ${ti + 1}` : ''}`}</span>
                  {table.blanks && table.blanks.length > 0 && (
                    <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700">
                      共 {table.blanks.length} 处填空
                    </span>
                  )}
                </div>
                {hasFallbackImg && table.rows.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setPreferImageMap((prev) => ({ ...prev, [table.id]: !prev[table.id] }))
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    {showFallbackImage ? (
                      <>
                        <Table2 className="h-3 w-3 text-indigo-500" /> 切回结构化表格
                      </>
                    ) : (
                      <>
                        <ImageIcon className="h-3 w-3 text-indigo-500" /> 对照原卷表格图
                      </>
                    )}
                  </button>
                )}
              </div>
            )}

            {showFallbackImage ? (
              <div className="p-2">
                <QuestionMedia media={fallbackMediaItems} compact={compact} className="!my-0" />
              </div>
            ) : (
              <div className="w-full overflow-x-auto">
                <table className="w-full border-collapse text-xs sm:text-sm text-slate-800">
                  {table.headers && table.headers.length > 0 && (
                    <thead>
                      {table.headers.map((hr, hi) => (
                        <tr key={hi} className="bg-slate-100/90">
                          {hr.cells.map((cell, ci) => (
                            <th
                              key={ci}
                              rowSpan={cell.rowSpan && cell.rowSpan > 1 ? cell.rowSpan : undefined}
                              colSpan={cell.colSpan && cell.colSpan > 1 ? cell.colSpan : undefined}
                              className={`border border-slate-300 px-3 py-2 font-bold text-slate-800 ${
                                cell.align === 'left'
                                  ? 'text-left'
                                  : cell.align === 'right'
                                    ? 'text-right'
                                    : 'text-center'
                              }`}
                            >
                              {cell.content}
                            </th>
                          ))}
                        </tr>
                      ))}
                    </thead>
                  )}
                  <tbody>
                    {table.rows.map((row, ri) => (
                      <tr key={ri} className="hover:bg-slate-50/50">
                        {row.cells.map((cell, ci) => {
                          const Tag = cell.isHeader ? 'th' : 'td';
                          const isBlank = Boolean(cell.blankId);
                          const blankId = cell.blankId || '';
                          const blankLabel = cell.blankLabel || (blankId ? `（${blankId}）` : '');
                          const stdAns = showAnswers && blankId ? answerByBlankId.get(blankId) : undefined;
                          const alignCls =
                            cell.align === 'left'
                              ? 'text-left'
                              : cell.align === 'right'
                                ? 'text-right'
                                : 'text-center';

                          return (
                            <Tag
                              key={ci}
                              rowSpan={cell.rowSpan && cell.rowSpan > 1 ? cell.rowSpan : undefined}
                              colSpan={cell.colSpan && cell.colSpan > 1 ? cell.colSpan : undefined}
                              data-blank-id={isBlank ? blankId : undefined}
                              className={`border border-slate-300 ${compact ? 'px-2 py-1.5' : 'px-3 py-2'} align-middle ${alignCls} ${
                                cell.isHeader
                                  ? 'bg-slate-100/70 font-bold text-slate-800'
                                  : isBlank
                                    ? 'bg-indigo-50/45'
                                    : 'bg-white'
                              }`}
                            >
                              {isBlank ? (
                                <div className="flex flex-col items-center justify-center gap-1">
                                  {!readOnly && onChangeAnswerValue ? (
                                    <div className="flex items-center gap-1.5 w-full min-w-[110px]">
                                      <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 text-[11px] font-bold text-indigo-800">
                                        {blankLabel}
                                      </span>
                                      <input
                                        type="text"
                                        data-testid={`table-blank-input-${blankId}`}
                                        value={blankValues[blankId] || ''}
                                        onChange={(e) => handleBlankChange(blankId, e.target.value)}
                                        placeholder={`填写 ${blankLabel}`}
                                        className="w-full min-w-[72px] rounded-md border border-indigo-300 bg-white px-2 py-1 text-xs font-medium text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-400"
                                      />
                                    </div>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-bold text-indigo-800">
                                      {blankLabel}
                                      {blankValues[blankId] ? (
                                        <span className="font-semibold text-slate-900">{blankValues[blankId]}</span>
                                      ) : null}
                                    </span>
                                  )}
                                  {stdAns && (
                                    <span className="text-[11px] font-semibold text-emerald-700">
                                      参考：{stdAns}
                                    </span>
                                  )}
                                </div>
                              ) : /[$`\\]/.test(cell.content) ? (
                                <RichContent content={cell.content} className="!text-inherit [&>p]:my-0" />
                              ) : (
                                <span className="whitespace-pre-wrap">{cell.content}</span>
                              )}
                            </Tag>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {table.caption && (
              <div className="border-t border-slate-100 bg-slate-50/50 px-3 py-1 text-[11px] text-slate-500 text-center">
                {table.caption}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
