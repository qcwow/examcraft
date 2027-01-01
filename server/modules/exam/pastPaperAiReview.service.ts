import fs from 'node:fs';
import path from 'node:path';
import type {
  AuthUser,
  PastPaperAiReviewEstimate,
  PastPaperAiReviewFinding,
  PastPaperAiReviewJob,
  QuestionType,
} from '../../../shared/contracts/index.ts';
import { db, MEDIA_DIR, nowIso, safeJsonParse, uid } from '../../db.ts';
import { findModelPricing } from '../../infrastructure/ai/metering.ts';
import { invokeUnifiedChat } from '../../infrastructure/ai/router.ts';
import { assertCourseManage } from '../../services/coursePermissions.ts';
import { extractJsonFromLLM, STEM_SYSTEM_PROMPT } from '../../services/llm.ts';
import { invalidatePastPaperAuditCacheByTemplate } from '../../services/pastPaperCacheInvalidator.ts';
import { HttpError } from '../../services/permissions.ts';
import { resolveReadyVisionProvider } from '../question-import/index.ts';
import {
  analyzeNumberingContinuity,
  parseConfirmedNormalSkips,
  parseTemplateQuestionEntries,
} from './pastPaperCompleteness.ts';
import {
  confirmNormalSkipByAdmin,
  createAndInsertMissingPaperQuestionByAdmin,
  insertOrReplacePaperSlotQuestionByAdmin,
  patchPaperSlotByAdmin,
  recordPastPaperReviewLog,
  updatePaperEditionAndMetaByAdmin,
} from './pastPaperReview.service.ts';

function assertSuperAdmin(user: AuthUser): void {
  if (user.role !== 'admin') {
    throw new HttpError(403, '仅超级管理员可发起 AI 原卷复核与框选识题', 'ADMIN_REQUIRED');
  }
}

interface PageAssetSource {
  pageNumber: number;
  cachedOcrText: string;
  imageDiskPath: string | null;
  mimeType: string;
}

function collectPaperPageAssets(row: Record<string, unknown>): PageAssetSource[] {
  const assets: PageAssetSource[] = [];
  const importJobId = row.import_job_id ? String(row.import_job_id) : null;
  const sourceMaterialId = row.source_material_id ? String(row.source_material_id) : null;

  if (importJobId) {
    const files = db
      .prepare(
        `SELECT pages_json, storage_path, mime_type, file_ext FROM question_import_files
         WHERE job_id = ? AND role IN ('paper', 'image')
         ORDER BY sort_order ASC, created_at ASC`
      )
      .all(importJobId) as Array<Record<string, unknown>>;

    let seq = 1;
    for (const f of files) {
      const pages = safeJsonParse<
        Array<{ pageNumber?: number; text?: string; imagePath?: string; mimeType?: string }>
      >(String(f.pages_json || '[]'), []);
      if (pages.length > 0) {
        for (const p of pages) {
          const disk = p.imagePath && fs.existsSync(p.imagePath) ? p.imagePath : null;
          assets.push({
            pageNumber: Number(p.pageNumber || seq),
            cachedOcrText: String(p.text || ''),
            imageDiskPath: disk,
            mimeType: String(p.mimeType || 'image/png'),
          });
          seq += 1;
        }
      } else if (f.storage_path && fs.existsSync(String(f.storage_path))) {
        const ext = String(f.file_ext || '').toLowerCase();
        const isImg = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
        assets.push({
          pageNumber: seq,
          cachedOcrText: '',
          imageDiskPath: isImg ? String(f.storage_path) : null,
          mimeType: String(f.mime_type || 'image/png'),
        });
        seq += 1;
      }
    }
  }

  if (assets.length === 0 && sourceMaterialId) {
    const mat = db.prepare('SELECT raw_text FROM materials WHERE id = ?').get(sourceMaterialId) as
      | { raw_text?: string }
      | undefined;
    const matMedia = db
      .prepare(
        `SELECT page_number, storage_path, mime_type, context_text FROM material_media
         WHERE material_id = ? ORDER BY COALESCE(page_number, 0) ASC, sort_order ASC LIMIT 30`
      )
      .all(sourceMaterialId) as Array<{
      page_number: number | null;
      storage_path: string;
      mime_type: string;
      context_text: string;
    }>;

    if (matMedia.length > 0) {
      matMedia.forEach((m, idx) => {
        const abs = path.resolve(MEDIA_DIR, String(m.storage_path || ''));
        assets.push({
          pageNumber: m.page_number ?? idx + 1,
          cachedOcrText: String(m.context_text || ''),
          imageDiskPath: fs.existsSync(abs) ? abs : null,
          mimeType: m.mime_type || 'image/png',
        });
      });
    } else if (mat?.raw_text && mat.raw_text.trim().length > 20) {
      // Split cached text into ~2500-char virtual pages to reuse without calling paid OCR again
      const text = mat.raw_text.trim();
      const chunkSize = 2500;
      for (let i = 0; i < text.length; i += chunkSize) {
        assets.push({
          pageNumber: Math.floor(i / chunkSize) + 1,
          cachedOcrText: text.slice(i, i + chunkSize),
          imageDiskPath: null,
          mimeType: 'text/plain',
        });
      }
    }
  }

  return assets;
}

/**
 * Step 1 of Admin AI Pre-Review: Zero-token cost estimation preview!
 * NEVER calls paid AI automatically — returns transparent page/token/cost estimate before admin confirms.
 */
export function estimatePastPaperAiReviewForAdmin(
  admin: AuthUser,
  templateId: string
): PastPaperAiReviewEstimate {
  assertSuperAdmin(admin);
  const row = db.prepare('SELECT * FROM exam_templates WHERE id = ?').get(templateId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');
  assertCourseManage(admin, String(row.course_id));

  const assets = collectPaperPageAssets(row);
  const cachedOcrPages = assets.filter((a) => a.cachedOcrText.trim().length >= 80).length;
  const visionPagesNeeded = assets.filter((a) => a.imageDiskPath && a.cachedOcrText.trim().length < 80).length;
  const totalPages = Math.max(1, assets.length);

  const visionProvider = resolveReadyVisionProvider();
  const modelName = visionProvider?.model || 'deepseek-chat';
  const providerId = visionProvider?.providerId || 'deepseek';
  const estimatedTokens = visionPagesNeeded * 2800 + Math.max(1, cachedOcrPages) * 1400;

  let estimatedCost: number | null = null;
  let currency = 'CNY';
  const pricing = findModelPricing(providerId, modelName);
  if (pricing) {
    currency = pricing.currency || 'CNY';
    const inputEst = Math.round(estimatedTokens * 0.65);
    const outputEst = Math.round(estimatedTokens * 0.35);
    estimatedCost =
      Math.round(((inputEst / 1_000_000) * pricing.cacheMissPer1M + (outputEst / 1_000_000) * pricing.outputPer1M) * 10000) /
      10000;
  }

  return {
    templateId,
    totalPages,
    cachedOcrPages,
    visionPagesNeeded,
    estimatedTokens,
    estimatedCost,
    currency,
    modelName,
    canRunVision: Boolean(visionProvider),
    reason:
      assets.length === 0
        ? '当前原卷未关联原始扫描页，AI 预审将基于已入库结构与公共题库进行核对与匹配推荐'
        : `将复用 ${cachedOcrPages} 页已有文本缓存，对 ${visionPagesNeeded} 页必要扫描图调用视觉模型进行结构化核对`,
  };
}

function serializeAiReviewJobRow(r: Record<string, unknown>): PastPaperAiReviewJob {
  const resObj = safeJsonParse<Record<string, unknown>>(String(r.result_json || '{}'), {});
  return {
    id: String(r.id),
    templateId: String(r.template_id),
    status: String(r.status || 'pending') as PastPaperAiReviewJob['status'],
    totalPages: Number(r.total_pages || 0),
    processedPages: Number(r.processed_pages || 0),
    estimatedTokens: Number(r.estimated_tokens || 0),
    estimatedCost: r.estimated_cost !== null && r.estimated_cost !== undefined ? Number(r.estimated_cost) : null,
    actualTokens: Number(r.actual_tokens || 0),
    actualCost: r.actual_cost !== null && r.actual_cost !== undefined ? Number(r.actual_cost) : null,
    currency: String(r.currency || 'CNY'),
    modelUsed: String(r.model_used || ''),
    detectedExpectedCount: typeof resObj.detectedExpectedCount === 'number' ? resObj.detectedExpectedCount : null,
    detectedTotalScore: typeof resObj.detectedTotalScore === 'number' ? resObj.detectedTotalScore : null,
    detectedDurationMinutes: typeof resObj.detectedDurationMinutes === 'number' ? resObj.detectedDurationMinutes : null,
    findings: Array.isArray(resObj.findings) ? (resObj.findings as PastPaperAiReviewFinding[]) : [],
    errorMessage: String(r.error_message || ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

const activePauseFlags = new Set<string>();

export function pausePastPaperAiReviewJobByAdmin(admin: AuthUser, jobId: string): PastPaperAiReviewJob {
  assertSuperAdmin(admin);
  const row = db.prepare('SELECT * FROM past_paper_ai_review_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, 'AI 复核任务不存在', 'NOT_FOUND');
  assertCourseManage(admin, String(row.course_id));

  activePauseFlags.add(jobId);
  db.prepare("UPDATE past_paper_ai_review_jobs SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'running'").run(
    nowIso(),
    jobId
  );
  const updated = db.prepare('SELECT * FROM past_paper_ai_review_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeAiReviewJobRow(updated);
}

export function getPastPaperAiReviewJobByAdmin(admin: AuthUser, jobId: string): PastPaperAiReviewJob {
  assertSuperAdmin(admin);
  const row = db.prepare('SELECT * FROM past_paper_ai_review_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, 'AI 复核任务不存在', 'NOT_FOUND');
  assertCourseManage(admin, String(row.course_id));
  return serializeAiReviewJobRow(row);
}

/**
 * Starts or resumes an admin-triggered AI Pre-Review job with page-by-page checkpoint persistence.
 * Reuses existing OCR text & page images, recommends existing public bank questions for gaps, and generates pending drafts!
 */
export async function startOrResumePastPaperAiReviewByAdmin(
  admin: AuthUser,
  templateId: string,
  options?: { resumeJobId?: string }
): Promise<PastPaperAiReviewJob> {
  assertSuperAdmin(admin);
  const tplRow = db.prepare('SELECT * FROM exam_templates WHERE id = ?').get(templateId) as Record<string, unknown> | undefined;
  if (!tplRow) throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');
  const courseId = String(tplRow.course_id);
  assertCourseManage(admin, courseId);

  const estimate = estimatePastPaperAiReviewForAdmin(admin, templateId);
  const assets = collectPaperPageAssets(tplRow);
  const entries = parseTemplateQuestionEntries(tplRow.question_items_json);
  const confirmedSkips = parseConfirmedNormalSkips(tplRow.confirmed_normal_skips_json);
  const numbering = analyzeNumberingContinuity(entries, confirmedSkips);

  const now = nowIso();
  let jobId = options?.resumeJobId || '';
  let existingFindings: PastPaperAiReviewFinding[] = [];
  let startPageIdx = 0;
  let totalTokens = 0;
  let totalCost = 0;

  if (jobId) {
    const prev = db.prepare('SELECT * FROM past_paper_ai_review_jobs WHERE id = ? AND template_id = ?').get(jobId, templateId) as
      | Record<string, unknown>
      | undefined;
    if (prev) {
      const parsed = serializeAiReviewJobRow(prev);
      existingFindings = parsed.findings;
      startPageIdx = parsed.processedPages;
      totalTokens = parsed.actualTokens;
      totalCost = parsed.actualCost || 0;
      activePauseFlags.delete(jobId);
      db.prepare("UPDATE past_paper_ai_review_jobs SET status = 'running', error_message = '', updated_at = ? WHERE id = ?").run(
        now,
        jobId
      );
    } else {
      jobId = '';
    }
  }

  if (!jobId) {
    jobId = uid();
    db.prepare(`
      INSERT INTO past_paper_ai_review_jobs (
        id, template_id, course_id, user_id, status, total_pages, processed_pages,
        estimated_tokens, estimated_cost, actual_tokens, actual_cost, currency,
        model_used, result_json, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'running', ?, 0, ?, ?, 0, 0, ?, ?, '{}', '', ?, ?)
    `).run(
      jobId,
      templateId,
      courseId,
      admin.id,
      estimate.totalPages,
      estimate.estimatedTokens,
      estimate.estimatedCost,
      estimate.currency,
      estimate.modelName,
      now,
      now
    );
  }

  // Gather candidate public bank questions NOT yet in template for matching recommendations
  const existingQids = new Set(entries.map((e) => e.questionId));
  const candidateBankRows = (
    db
      .prepare(
        `SELECT id, type, stem, source_basis, source_question_no
         FROM questions
         WHERE course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public'
           AND COALESCE(quality_status, 'unverified') != 'disabled'
         ORDER BY created_at DESC LIMIT 80`
      )
      .all(courseId) as Array<Record<string, unknown>>
  ).filter((q) => !existingQids.has(String(q.id)));

  // First, deterministic bank match recommendations for suspected gaps (0 tokens!)
  if (startPageIdx === 0 && numbering.suspectedGapEntries.length > 0 && candidateBankRows.length > 0) {
    const titleTokens = String(tplRow.title || '')
      .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    for (const gap of numbering.suspectedGapEntries) {
      const match = candidateBankRows.find((q) => {
        const qNo = String(q.source_question_no || '').trim();
        const basis = String(q.source_basis || '');
        const noMatches = qNo === gap.rawNumber || new RegExp(`第\\s*${gap.rawNumber}\\s*题`).test(basis);
        if (!noMatches) return false;
        return titleTokens.some((tok) => basis.includes(tok));
      });
      if (match) {
        existingFindings.push({
          id: uid(),
          kind: 'bank_match',
          sectionTitle: gap.sectionTitle,
          rawNumber: gap.rawNumber,
          sourcePage: null,
          bbox: null,
          confidence: 0.88,
          detectedScore: null,
          summary: `公共题库中已有疑似对应「${gap.displayLabel}」的原题（来源匹配：${String(match.source_basis || '').slice(0, 40)}）`,
          recommendedQuestionId: String(match.id),
          recommendedStemPreview: String(match.stem || '').slice(0, 120),
          applied: false,
        });
      }
    }
  }

  let detectedExpectedCount: number | null = null;
  let detectedTotalScore: number | null = null;
  let detectedDurationMinutes: number | null = null;
  const visionProvider = resolveReadyVisionProvider();

  try {
    const pagesToProcess = assets.length > 0 ? assets : [{ pageNumber: 1, cachedOcrText: '', imageDiskPath: null, mimeType: 'text/plain' }];
    for (let i = startPageIdx; i < pagesToProcess.length; i++) {
      if (activePauseFlags.has(jobId)) {
        activePauseFlags.delete(jobId);
        db.prepare(
          `UPDATE past_paper_ai_review_jobs
           SET status = 'paused', processed_pages = ?, actual_tokens = ?, actual_cost = ?, result_json = ?, updated_at = ?
           WHERE id = ?`
        ).run(
          i,
          totalTokens,
          totalCost,
          JSON.stringify({ detectedExpectedCount, detectedTotalScore, detectedDurationMinutes, findings: existingFindings }),
          nowIso(),
          jobId
        );
        return getPastPaperAiReviewJobByAdmin(admin, jobId);
      }

      const page = pagesToProcess[i];
      const existingListStr = entries
        .slice(0, 80)
        .map((e) => `${e.sectionTitle ? `[${e.sectionTitle}] ` : ''}#${e.rawNumber}(${e.maxScore}分)`)
        .join(', ');

      const prompt = [
        `你是一名严谨的高校历年真题原卷质检专家。请核对原卷《${String(tplRow.title)}》第 ${page.pageNumber} 页与当前已入库题号清单。`,
        `当前已入库题号：${existingListStr || '（空）'}`,
        `当前题号连续性检测到疑似跳号：${numbering.suspectedMissingNumbers.join('、') || '无'}`,
        page.cachedOcrText ? `该页已有文本缓存：\n${page.cachedOcrText.slice(0, 3500)}` : '',
        `请严格输出 JSON（不要解释文字）：`,
        `{`,
        `  "detectedExpectedCount": number | null,`,
        `  "detectedTotalScore": number | null,`,
        `  "detectedDurationMinutes": number | null,`,
        `  "findings": [`,
        `    {`,
        `      "kind": "missing_question" | "number_mismatch" | "score_detected" | "normal_skip",`,
        `      "sectionTitle": "大题名称",`,
        `      "rawNumber": "原题号",`,
        `      "bbox": [x, y, w, h] | null,`,
        `      "confidence": 0.0-1.0,`,
        `      "detectedScore": number | null,`,
        `      "summary": "简明结论",`,
        `      "draftQuestion": { "type": "single_choice|short_answer|...", "stem": "...", "options": [], "answer": "...", "explanation": "" } | null`,
        `    }`,
        `  ]`,
        `}`,
      ]
        .filter(Boolean)
        .join('\n');

      const useVisionImage = Boolean(page.imageDiskPath && visionProvider && page.cachedOcrText.trim().length < 80);
      if (useVisionImage || page.cachedOcrText.trim().length > 20) {
        const userContent =
          useVisionImage && page.imageDiskPath
            ? [
                { type: 'text' as const, text: prompt },
                {
                  type: 'image_url' as const,
                  image_url: {
                    url: `data:${page.mimeType};base64,${fs.readFileSync(page.imageDiskPath).toString('base64')}`,
                  },
                },
              ]
            : prompt;

        const resp = await invokeUnifiedChat(
          [
            { role: 'system', content: STEM_SYSTEM_PROMPT },
            { role: 'user', content: userContent },
          ],
          {
            user: admin,
            providerId: useVisionImage ? (visionProvider?.providerId as 'gemini' | 'deepseek' | undefined) : undefined,
            modelName: useVisionImage ? visionProvider?.model : undefined,
            purpose: useVisionImage ? 'vision' : 'chat',
            jsonMode: true,
            temperature: 0.1,
            maxTokens: 2500,
            usageContext: {
              userId: admin.id,
              courseId,
              feature: 'past_exam_extract',
            },
          }
        );

        if (resp.usage) {
          totalTokens += resp.usage.totalTokens || 0;
          totalCost += resp.usage.estimatedCost || 0;
        }

        const parsed = extractJsonFromLLM(resp.content) as Record<string, unknown> | null;
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.detectedExpectedCount === 'number' && parsed.detectedExpectedCount > 0) {
            detectedExpectedCount = Math.round(parsed.detectedExpectedCount);
          }
          if (typeof parsed.detectedTotalScore === 'number' && parsed.detectedTotalScore > 0) {
            detectedTotalScore = parsed.detectedTotalScore;
          }
          if (typeof parsed.detectedDurationMinutes === 'number' && parsed.detectedDurationMinutes > 0) {
            detectedDurationMinutes = Math.round(parsed.detectedDurationMinutes);
          }
          if (Array.isArray(parsed.findings)) {
            for (const f of parsed.findings as Array<Record<string, unknown>>) {
              const kind = String(f.kind || '');
              if (!['missing_question', 'number_mismatch', 'score_detected', 'normal_skip'].includes(kind)) continue;
              const rawBbox = f.bbox;
              const bbox =
                Array.isArray(rawBbox) && rawBbox.length === 4 && rawBbox.every((v) => typeof v === 'number')
                  ? (rawBbox as [number, number, number, number])
                  : null;
              existingFindings.push({
                id: uid(),
                kind: kind as PastPaperAiReviewFinding['kind'],
                sectionTitle: String(f.sectionTitle || ''),
                rawNumber: String(f.rawNumber || ''),
                sourcePage: page.pageNumber,
                bbox,
                confidence: typeof f.confidence === 'number' ? Math.max(0, Math.min(1, f.confidence)) : 0.7,
                detectedScore: typeof f.detectedScore === 'number' && f.detectedScore > 0 ? f.detectedScore : null,
                summary: String(f.summary || ''),
                draftQuestion:
                  f.draftQuestion && typeof f.draftQuestion === 'object'
                    ? {
                        type: String((f.draftQuestion as Record<string, unknown>).type || 'short_answer') as QuestionType,
                        stem: String((f.draftQuestion as Record<string, unknown>).stem || ''),
                        options: Array.isArray((f.draftQuestion as Record<string, unknown>).options)
                          ? ((f.draftQuestion as Record<string, unknown>).options as string[])
                          : [],
                        answer: String((f.draftQuestion as Record<string, unknown>).answer || ''),
                        explanation: String((f.draftQuestion as Record<string, unknown>).explanation || ''),
                      }
                    : null,
                applied: false,
              });
            }
          }
        }
      }

      // Persist checkpoint after every page
      db.prepare(
        `UPDATE past_paper_ai_review_jobs
         SET processed_pages = ?, actual_tokens = ?, actual_cost = ?, result_json = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        i + 1,
        totalTokens,
        Math.round(totalCost * 10000) / 10000,
        JSON.stringify({ detectedExpectedCount, detectedTotalScore, detectedDurationMinutes, findings: existingFindings }),
        nowIso(),
        jobId
      );
    }

    const doneAt = nowIso();
    db.prepare(
      `UPDATE past_paper_ai_review_jobs
       SET status = 'completed', processed_pages = total_pages, actual_tokens = ?, actual_cost = ?, result_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      totalTokens,
      Math.round(totalCost * 10000) / 10000,
      JSON.stringify({ detectedExpectedCount, detectedTotalScore, detectedDurationMinutes, findings: existingFindings }),
      doneAt,
      jobId
    );

    // Advance pending_review -> ai_prereviewed (NEVER overwrite human_verified or manual_confirmed expectedCount!)
    if (String(tplRow.review_status || 'pending_review') === 'pending_review') {
      db.prepare("UPDATE exam_templates SET review_status = 'ai_prereviewed', updated_at = ? WHERE id = ?").run(
        doneAt,
        templateId
      );
    }
    if (detectedExpectedCount && String(tplRow.expected_count_source || 'unknown') !== 'manual_confirmed') {
      db.prepare(
        "UPDATE exam_templates SET expected_question_count = ?, expected_count_source = 'ai_detected', updated_at = ? WHERE id = ?"
      ).run(detectedExpectedCount, doneAt, templateId);
    }
    recordPastPaperReviewLog({
      templateId,
      courseId,
      actorUserId: admin.id,
      action: 'ai_prereview_completed',
      prevReviewStatus: String(tplRow.review_status || 'pending_review'),
      nextReviewStatus: String(tplRow.review_status) === 'pending_review' ? 'ai_prereviewed' : String(tplRow.review_status),
      note: `AI 原卷预审完成，发现 ${existingFindings.length} 条建议（消耗 ${totalTokens} tokens）`,
      diff: { jobId, findingsCount: existingFindings.length, detectedExpectedCount },
    });
    invalidatePastPaperAuditCacheByTemplate(templateId);
  } catch (err) {
    db.prepare(
      `UPDATE past_paper_ai_review_jobs
       SET status = 'failed', error_message = ?, actual_tokens = ?, actual_cost = ?, updated_at = ?
       WHERE id = ?`
    ).run((err as Error).message || 'AI 预审失败', totalTokens, Math.round(totalCost * 10000) / 10000, nowIso(), jobId);
  }

  return getPastPaperAiReviewJobByAdmin(admin, jobId);
}

/**
 * Batch-confirms high-confidence findings from an AI Pre-Review job (>= minConfidence, default 0.85)
 * while leaving low-confidence findings for manual review!
 */
export function applyAiReviewFindingsByAdmin(
  admin: AuthUser,
  jobId: string,
  params: { findingIds?: string[]; minConfidence?: number }
): { appliedCount: number; job: PastPaperAiReviewJob } {
  assertSuperAdmin(admin);
  const job = getPastPaperAiReviewJobByAdmin(admin, jobId);
  const tplRow = db.prepare('SELECT * FROM exam_templates WHERE id = ?').get(job.templateId) as Record<string, unknown> | undefined;
  if (!tplRow) throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');

  const idSet = params.findingIds ? new Set(params.findingIds) : null;
  const minConf = typeof params.minConfidence === 'number' ? params.minConfidence : 0.85;

  let appliedCount = 0;
  const nextFindings = job.findings.map((f) => {
    if (f.applied) return f;
    const selected = idSet ? idSet.has(f.id) : f.confidence >= minConf;
    if (!selected) return f;

    try {
      if (f.kind === 'bank_match' && f.recommendedQuestionId) {
        insertOrReplacePaperSlotQuestionByAdmin(admin, job.templateId, {
          questionId: f.recommendedQuestionId,
          rawNumber: f.rawNumber,
          sectionTitle: f.sectionTitle,
          score: f.detectedScore,
          sourcePage: f.sourcePage,
          bbox: f.bbox,
          note: `接受 AI 推荐匹配（置信度 ${Math.round(f.confidence * 100)}%）`,
        });
        appliedCount += 1;
        return { ...f, applied: true };
      }
      if (f.kind === 'normal_skip') {
        confirmNormalSkipByAdmin(admin, job.templateId, {
          rawNumber: f.rawNumber,
          sectionTitle: f.sectionTitle,
          reason: f.summary || 'AI 预审确认原卷本身跳号',
        });
        appliedCount += 1;
        return { ...f, applied: true };
      }
      if (f.kind === 'missing_question' && f.draftQuestion?.stem) {
        createAndInsertMissingPaperQuestionByAdmin(admin, job.templateId, {
          rawNumber: f.rawNumber,
          sectionTitle: f.sectionTitle,
          score: f.detectedScore,
          type: f.draftQuestion.type,
          stem: f.draftQuestion.stem,
          options: f.draftQuestion.options,
          answer: f.draftQuestion.answer,
          explanation: f.draftQuestion.explanation,
          sourcePage: f.sourcePage,
          bbox: f.bbox,
          note: '接受 AI 预审补录草稿',
        });
        appliedCount += 1;
        return { ...f, applied: true };
      }
      if (f.kind === 'score_detected' && f.detectedScore) {
        const entries = parseTemplateQuestionEntries(tplRow.question_items_json);
        const matchIdx = entries.findIndex((e) => e.rawNumber === f.rawNumber);
        if (matchIdx >= 0) {
          patchPaperSlotByAdmin(admin, job.templateId, {
            order: matchIdx + 1,
            maxScore: f.detectedScore,
            scoreSource: 'original_paper',
            reviewNote: 'AI 预审识别原卷分值',
          });
          appliedCount += 1;
          return { ...f, applied: true };
        }
      }
    } catch {
      return f;
    }
    return f;
  });

  if (job.detectedExpectedCount && String(tplRow.expected_count_source || '') !== 'manual_confirmed' && !idSet) {
    updatePaperEditionAndMetaByAdmin(admin, job.templateId, {
      expectedQuestionCount: job.detectedExpectedCount,
      expectedCountSource: 'ai_detected',
      originalTotalScore: job.detectedTotalScore ?? undefined,
      originalDurationMinutes: job.detectedDurationMinutes ?? undefined,
      note: '应用 AI 预审检测的原卷总题数与分值',
    });
  }

  db.prepare('UPDATE past_paper_ai_review_jobs SET result_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify({
      detectedExpectedCount: job.detectedExpectedCount,
      detectedTotalScore: job.detectedTotalScore,
      detectedDurationMinutes: job.detectedDurationMinutes,
      findings: nextFindings,
    }),
    nowIso(),
    jobId
  );

  return { appliedCount, job: getPastPaperAiReviewJobByAdmin(admin, jobId) };
}

/**
 * Action 2 of Missing-Question Resolution Loop:
 * Extract a single missing question from a cropped original-paper region (base64 image from canvas bbox selection)
 * reusing existing configured Gemini multimodal vision model!
 */
export async function extractMissingQuestionFromRegionByAdmin(
  admin: AuthUser,
  templateId: string,
  params: {
    imageBase64: string;
    mimeType?: string;
    rawNumber?: string;
    sectionTitle?: string;
    sourcePage?: number | null;
    bbox?: [number, number, number, number] | null;
  }
): Promise<{
  type: QuestionType;
  stem: string;
  options: string[];
  answer: string;
  explanation: string;
  score: number | null;
  rawNumber: string;
  sectionTitle: string;
  modelUsed: string;
}> {
  assertSuperAdmin(admin);
  const tplRow = db.prepare('SELECT id, course_id, title FROM exam_templates WHERE id = ?').get(templateId) as
    | { id: string; course_id: string; title: string }
    | undefined;
  if (!tplRow) throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');
  assertCourseManage(admin, tplRow.course_id);

  const visionProvider = resolveReadyVisionProvider();
  if (!visionProvider) {
    throw new HttpError(400, '尚未配置支持视觉识图的 Gemini 多模态模型，请在模型配置中启用后再使用框选识题', 'VISION_MODEL_NOT_CONFIGURED');
  }

  const rawData = String(params.imageBase64 || '').replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
  if (!rawData || rawData.length < 64) {
    throw new HttpError(400, '框选区域图片数据无效', 'INVALID_IMAGE');
  }
  const mimeType = params.mimeType || 'image/png';

  const prompt = [
    `请精准识别这张从高校原卷《${tplRow.title}》框选出的单道试题截图（目标题号提示：${params.rawNumber || '未指定'}，大题：${params.sectionTitle || '未指定'}）。`,
    `要求：保留完整数学公式（LaTeX）、代码缩进与选项；自动过滤手写批注、页眉页脚与无关水印；不要编造题目。`,
    `严格输出 JSON：`,
    `{`,
    `  "rawNumber": "原题号",`,
    `  "sectionTitle": "所属大题",`,
    `  "type": "single_choice|multiple_choice|true_false|fill_blank|short_answer|calculation|analysis|programming|modeling|proof|material_analysis",`,
    `  "stem": "完整题干",`,
    `  "options": ["A. ...", "B. ..."],`,
    `  "answer": "参考答案（若截图不含答案可留空）",`,
    `  "explanation": "解析（若截图不含解析可留空）",`,
    `  "score": number | null`,
    `}`,
  ].join('\n');

  const resp = await invokeUnifiedChat(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${rawData}` } },
        ],
      },
    ],
    {
      user: admin,
      providerId: visionProvider.providerId as 'gemini' | 'deepseek',
      modelName: visionProvider.model,
      purpose: 'vision',
      jsonMode: true,
      temperature: 0.1,
      maxTokens: 2048,
      usageContext: {
        userId: admin.id,
        courseId: tplRow.course_id,
        feature: 'import_vision_ocr',
      },
    }
  );

  const parsed = extractJsonFromLLM(resp.content) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object' || !String(parsed.stem || '').trim()) {
    throw new HttpError(502, '视觉模型未能从框选区域提取到有效题干，请扩大框选范围或手动录入', 'EXTRACTION_FAILED');
  }

  return {
    type: (String(parsed.type || 'short_answer') as QuestionType),
    stem: String(parsed.stem || '').trim(),
    options: Array.isArray(parsed.options) ? parsed.options.map((o) => String(o).trim()).filter(Boolean) : [],
    answer: String(parsed.answer || '').trim(),
    explanation: String(parsed.explanation || '').trim(),
    score: typeof parsed.score === 'number' && parsed.score > 0 ? parsed.score : null,
    rawNumber: String(parsed.rawNumber || params.rawNumber || '').trim(),
    sectionTitle: String(parsed.sectionTitle || params.sectionTitle || '').trim(),
    modelUsed: resp.model,
  };
}
