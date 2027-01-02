import type {
  AuthUser,
  ImportAnswerSource,
  ImportDualVerifyInfo,
  ImportDuplicateInfo,
  ImportExtractionMeta,
  ImportMediaRef,
  ImportPublishMode,
  ImportRecommendedKp,
  ImportSubQuestionItem,
  QuestionType,
  StructuredTableSpec,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid } from '../../db.ts';
import { computeStemHash } from '../../services/bankHealth.ts';
import { HttpError } from '../../services/permissions.ts';
import { attachMaterialMediaToQuestion } from '../../services/questionMedia.service.ts';
import { computeQuestionFingerprint } from '../../services/questionQuality.ts';
import { normalizeStructuredTables } from '../../services/questionTableQuality.ts';
import { analyzeQuestionDuplicate } from './importDedupe.service.ts';
import { checkQuestionNumberContinuity } from './importExtractor.service.ts';
import { normalizeTrueFalseAnswer, validateImportItemForPublish } from './importValidation.service.ts';

export interface PaperCompletenessSummary {
  publishedCount: number;
  expectedCount: number;
  missingCount: number;
  currentTotalScore: number;
  expectedTotalScore: number;
  scoreDiff: number;
}

export interface PublishImportResult {
  jobId: string;
  publishedCount: number;
  reusedDuplicateCount: number;
  skippedAlreadyPublished: number;
  skippedDeferredCount: number;
  skippedDeferredItems: Array<{ itemId: string; rawNumber: string; reason: string }>;
  blockedItems: Array<{ itemId: string; rawNumber: string; reason: string }>;
  createdQuestionIds: string[];
  publishedTemplateId: string | null;
  paperAuditWarnings: string[];
  paperCompleteness: PaperCompletenessSummary | null;
}

/**
 * Snapshot a published question into `question_versions` whenever a question already referenced
 * by exams or historical attempts is modified later.
 */
export function recordQuestionVersionSnapshot(questionId: string, changeReason: string, userId: string): void {
  const existing = db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as Record<string, unknown> | undefined;
  if (!existing) return;
  const maxRow = db
    .prepare('SELECT COALESCE(MAX(version_no), 0) AS max_v FROM question_versions WHERE question_id = ?')
    .get(questionId) as { max_v: number };
  db.prepare(`
    INSERT INTO question_versions (id, question_id, version_no, snapshot_json, change_reason, changed_by_user_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(uid(), questionId, Number(maxRow.max_v || 0) + 1, JSON.stringify(existing), changeReason, userId, nowIso());
}

function verifyReusablePublicQuestion(questionId: string, courseId: string): { id: string } | null {
  const row = db
    .prepare(`
      SELECT id
      FROM questions
      WHERE id = ?
        AND course_id = ?
        AND owner_user_id IS NULL
        AND COALESCE(visibility, 'public') = 'public'
        AND COALESCE(quality_status, 'unverified') != 'disabled'
      LIMIT 1
    `)
    .get(questionId, courseId) as { id: string } | undefined;
  return row || null;
}

function resolvePublishQualityStatuses(params: {
  answerSource: ImportAnswerSource;
  aiVerify: ImportDualVerifyInfo;
  isBatchPublish: boolean;
}): { qualityStatus: 'human_verified' | 'ai_reviewed' | 'unverified'; verifiedStatus: 'human_verified' | 'ai_consistent' | 'unverified' } {
  const { answerSource, aiVerify, isBatchPublish } = params;
  // Never falsely stamp human_verified on AI-completed items solely because they went through batch publish!
  if (isBatchPublish && answerSource === 'ai_completed') {
    if (aiVerify?.status === 'consistent') {
      return { qualityStatus: 'ai_reviewed', verifiedStatus: 'ai_consistent' };
    }
    return { qualityStatus: 'unverified', verifiedStatus: 'unverified' };
  }
  if (isBatchPublish && answerSource === 'ai_verified') {
    return { qualityStatus: 'ai_reviewed', verifiedStatus: 'ai_consistent' };
  }
  return { qualityStatus: 'human_verified', verifiedStatus: 'human_verified' };
}

/**
 * Transactional, strictly idempotent publication of approved import staging items into the
 * shared course public question bank (+ optional shared exam_templates restoration).
 *
 * Guarantees:
 * 1. Explicit `actionOnPublish === 'skip'` items are skipped cleanly before any write, staying in staging.
 * 2. Strict quality gate validates options/answers/media/sub-questions/AI conflicts before releasing.
 * 3. Re-running publish on already-published items is 100% idempotent (zero duplicate questions/sources).
 * 4. Incremental/partial publishing ALWAYS rebuilds `exam_templates` from ALL published items of the job
 *    in original paper order — NEVER overwriting previously published questions!
 * 5. `answer_conflict` with `reuse_existing` truly reuses the verified public question; `create_new` requires explicit decision.
 * 6. Intra-batch duplicates share the first published question ID when reusing.
 * 7. NEVER alters any user's personal `user_kp_mastery`, `exams`, `exam_items`, or `question_attempts`.
 * 8. NEVER leaks private uploader identity, private materials, or personal stats into public questions.
 */
export function publishImportJobItemsByAdmin(params: {
  admin: AuthUser;
  jobId: string;
  itemIds?: string[];
  publishMode?: ImportPublishMode;
  createSuggestedKps?: boolean;
  reviewNote?: string;
}): PublishImportResult {
  const { admin, jobId, itemIds, createSuggestedKps = false, reviewNote = '' } = params;
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅管理员可将录题批次正式审核发布至公共题库', 'FORBIDDEN');
  }

  const jobRow = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!jobRow) throw new HttpError(404, '录题批次不存在', 'NOT_FOUND');

  const courseId = String(jobRow.course_id);
  const effectivePublishMode: ImportPublishMode =
    params.publishMode || (String(jobRow.publish_mode || 'bank_only') as ImportPublishMode);
  const examYear = String(jobRow.exam_year || '');
  const semester = String(jobRow.semester || '');
  const paperName = String(jobRow.paper_name || '');
  const paperVariant = String(jobRow.paper_variant || '');
  const sourceType = String(jobRow.source_type || 'past_exam');
  const contributorId = String(jobRow.contributor_user_id);
  const isBatchPublish = !itemIds || itemIds.length !== 1;

  const allItems = db
    .prepare('SELECT * FROM question_import_items WHERE job_id = ? ORDER BY sort_order ASC, created_at ASC')
    .all(jobId) as Array<Record<string, unknown>>;

  const selectedSet = itemIds && itemIds.length > 0 ? new Set(itemIds) : null;
  const targetItems = allItems.filter((row) => {
    const id = String(row.id);
    if (selectedSet && !selectedSet.has(id)) return false;
    const status = String(row.status);
    return status !== 'rejected' && status !== 'disabled';
  });

  const fileHashRow = db
    .prepare("SELECT file_hash FROM question_import_files WHERE job_id = ? AND role IN ('paper', 'image') ORDER BY sort_order ASC LIMIT 1")
    .get(jobId) as { file_hash?: string } | undefined;
  const primaryFileHash = String(fileHashRow?.file_hash || '');

  const createdQuestionIds: string[] = [];
  const skippedDeferredItems: Array<{ itemId: string; rawNumber: string; reason: string }> = [];
  const blockedItems: Array<{ itemId: string; rawNumber: string; reason: string }> = [];
  let publishedCount = 0;
  let reusedDuplicateCount = 0;
  let skippedAlreadyPublished = 0;
  const paperAuditWarnings: string[] = [];
  let publishedTemplateId: string | null = jobRow.published_template_id ? String(jobRow.published_template_id) : null;
  let paperCompleteness: PaperCompletenessSummary | null = null;

  const now = nowIso();

  runInTransaction(() => {
    // Track draftItemId -> publishedQuestionId within this transaction for intra-batch duplicate reuse
    const draftIdToPublishedQid = new Map<string, string>();
    for (const row of allItems) {
      if (row.published_question_id) {
        draftIdToPublishedQid.set(String(row.id), String(row.published_question_id));
      }
    }

    for (const row of targetItems) {
      const itemId = String(row.id);
      const rawNumber = String(row.raw_number || '');

      // 1. Strict idempotency: already-published item is never re-inserted or double-counted!
      if (row.published_question_id) {
        skippedAlreadyPublished += 1;
        continue;
      }

      const stem = String(row.stem || '').trim();
      const qType = String(row.type || 'single_choice') as QuestionType;
      const rawAnswer = String(row.answer || '').trim();
      const answer = qType === 'true_false' ? normalizeTrueFalseAnswer(rawAnswer) || rawAnswer : rawAnswer;
      const answerSource = String(row.answer_source || 'missing') as ImportAnswerSource;
      const explanation = String(row.explanation || '');
      const sharedMat = String(row.shared_material || '').trim();
      const options = safeJsonParse<string[]>(String(row.options_json || '[]'), []);
      const mediaItems = safeJsonParse<ImportMediaRef[]>(String(row.media_items_json || '[]'), []);
      const answerMediaItems = safeJsonParse<ImportMediaRef[]>(String(row.answer_media_items_json || '[]'), []);
      const subQuestions = safeJsonParse<ImportSubQuestionItem[]>(String(row.sub_questions_json || '[]'), []);
      const structuredTables = normalizeStructuredTables(
        safeJsonParse<StructuredTableSpec[]>(String(row.structured_tables_json || '[]'), [])
      );
      const paperSectionLabel = String(row.paper_section_label || row.section_title || '').trim();
      const rubric = safeJsonParse<string[]>(String(row.scoring_rubric_json || '[]'), []);
      const needsImage = Number(row.needs_image || 0) === 1;
      const aiVerify = safeJsonParse<ImportDualVerifyInfo>(String(row.ai_verify_json || '{}'), { status: 'not_run' });
      const extractionMeta = safeJsonParse<ImportExtractionMeta>(String(row.extraction_meta_json || '{}'), {});
      const dup = safeJsonParse<ImportDuplicateInfo>(String(row.duplicate_json || '{}'), {
        kind: 'none',
        similarityScore: 0,
        reason: '',
      });

      // 2. Explicit `skip` handling BEFORE any publish write: stay in staging, zero side effects!
      if (dup.actionOnPublish === 'skip') {
        skippedDeferredItems.push({
          itemId,
          rawNumber,
          reason: '已设置为「暂不发布」，保留在暂存区等待后续审核',
        });
        continue;
      }

      // 3. Re-evaluate live dedupe against current public bank & already-published intra-batch items
      //    when no explicit `create_new` or `reuse_existing` decision was locked on a valid target.
      let effectiveDup: ImportDuplicateInfo = { ...dup };
      if (effectiveDup.actionOnPublish === 'reuse_existing') {
        // Resolve intra-batch draft target if matchedQuestionId wasn't filled yet
        if (!effectiveDup.matchedQuestionId && effectiveDup.matchedDraftItemId) {
          const resolvedQid = draftIdToPublishedQid.get(effectiveDup.matchedDraftItemId);
          if (resolvedQid) effectiveDup.matchedQuestionId = resolvedQid;
        }
      } else if (effectiveDup.actionOnPublish !== 'create_new') {
        const liveDup = analyzeQuestionDuplicate(courseId, {
          stem,
          options,
          answer,
          jobId,
          excludeItemId: itemId,
          maxSortOrder: Number(row.sort_order || 0),
        });
        if (liveDup.kind !== 'none') {
          effectiveDup = {
            ...liveDup,
            actionOnPublish: liveDup.kind === 'answer_conflict' ? undefined : liveDup.actionOnPublish,
            decisionConfirmed: false,
          };
          if (!effectiveDup.matchedQuestionId && effectiveDup.matchedDraftItemId) {
            const resolvedQid = draftIdToPublishedQid.get(effectiveDup.matchedDraftItemId);
            if (resolvedQid) effectiveDup.matchedQuestionId = resolvedQid;
          }
        }
      }

      // 4. Unified strict pre-publish quality gate
      const validation = validateImportItemForPublish({
        courseId,
        type: qType,
        stem,
        options,
        answer,
        answerSource,
        explanation,
        sharedMaterial: sharedMat,
        subQuestions,
        structuredTables,
        scoringRubric: rubric,
        needsImage,
        mediaItems,
        answerMediaItems,
        duplicate: effectiveDup,
        aiVerify,
        extractionMeta,
        status: String(row.status || ''),
        isBatchPublish,
      });

      if (!validation.valid) {
        blockedItems.push({
          itemId,
          rawNumber,
          reason: validation.blockingReasons.join('；'),
        });
        continue;
      }

      const recKps = safeJsonParse<ImportRecommendedKp[]>(String(row.recommended_kps_json || '[]'), []);
      const suggestedNewKps = safeJsonParse<string[]>(String(row.suggested_new_kps_json || '[]'), []);
      const effectivePaperScore = Number(row.paper_score || 0) || defaultScoreForType(qType);

      let finalQuestionId: string | null = null;

      // 5. Handle `reuse_existing` (including `answer_conflict`, `exact_duplicate`, `layout_variant`,
      //    `option_order_variant`, `similar`, `variant`, and intra-batch duplicates!)
      const wantsReuse =
        effectiveDup.actionOnPublish === 'reuse_existing' ||
        ((effectiveDup.kind === 'exact_duplicate' ||
          effectiveDup.kind === 'layout_variant' ||
          effectiveDup.kind === 'option_order_variant') &&
          effectiveDup.actionOnPublish !== 'create_new');

      if (wantsReuse) {
        let candidateReuseId = effectiveDup.matchedQuestionId || null;
        if (!candidateReuseId && effectiveDup.matchedDraftItemId) {
          candidateReuseId = draftIdToPublishedQid.get(effectiveDup.matchedDraftItemId) || null;
        }
        if (candidateReuseId) {
          const verified = verifyReusablePublicQuestion(candidateReuseId, courseId);
          if (verified) {
            finalQuestionId = verified.id;
            reusedDuplicateCount += 1;
          } else if (effectiveDup.actionOnPublish === 'reuse_existing') {
            blockedItems.push({
              itemId,
              rawNumber,
              reason: '指定复用的已有题目不存在、已停用或不属于当前课程公共题库，请重新查重后再发布',
            });
            continue;
          }
        } else if (effectiveDup.actionOnPublish === 'reuse_existing') {
          blockedItems.push({
            itemId,
            rawNumber,
            reason: '选择复用已有题但未定位到有效的已发布公共题目，请先发布前置原题或重新查重',
          });
          continue;
        }
      }

      // 6. Create brand-new public question when not reusing
      if (!finalQuestionId) {
        finalQuestionId = uid();
        const stemHash = computeStemHash(stem);
        const fingerprint = computeQuestionFingerprint(stem, options);
        const kpNames = recKps.filter((k) => k.confirmed).map((k) => k.kpName);
        const dbSource = sourceType === 'past_exam' ? 'extracted_past_exam' : 'manual';
        const { qualityStatus, verifiedStatus } = resolvePublishQualityStatuses({
          answerSource,
          aiVerify,
          isBatchPublish,
        });
        const finalStem =
          sharedMat && !stem.includes(sharedMat.slice(0, 20)) ? `【材料】\n${sharedMat}\n\n${stem}` : stem;
        const sourceBasisText = [
          examYear ? `${examYear}年` : '',
          semester || '',
          paperName || '',
          paperVariant ? `${paperVariant}卷` : '',
          rawNumber ? `第${rawNumber}题` : '',
          row.section_title ? String(row.section_title) : '',
        ]
          .filter(Boolean)
          .join(' · ');

        db.prepare(`
          INSERT INTO questions (
            id, course_id, chapter_id, type, paper_section_label, difficulty, stem, options_json, answer, explanation,
            knowledge_points_json, source, is_ai_generated, verified_status, verify_note, quality_status,
            visibility, owner_user_id, creator_user_id, share_status, share_reviewed_by, share_review_note,
            generation_model, stem_hash, normalized_fingerprint, needs_image, image_review_status,
            sub_questions_json, structured_tables_json, rubric_json, source_basis, source_page, source_question_no, source_job_id, created_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            'public', NULL, ?, 'approved', ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?
          )
        `).run(
          finalQuestionId,
          courseId,
          row.chapter_id ? String(row.chapter_id) : null,
          qType,
          paperSectionLabel,
          String(row.difficulty || 'medium'),
          finalStem,
          JSON.stringify(options),
          answer,
          explanation,
          JSON.stringify(kpNames),
          dbSource,
          answerSource === 'ai_completed' || answerSource === 'ai_verified' ? 1 : 0,
          verifiedStatus,
          reviewNote ||
            (qualityStatus === 'human_verified'
              ? '来自智能录题中心管理员审核入库'
              : '来自智能录题中心批量入库（AI 补全答案待人工复核）'),
          qualityStatus,
          contributorId,
          admin.id,
          reviewNote || '智能录题中心审核通过',
          String(row.ai_model || ''),
          stemHash,
          fingerprint,
          0,
          mediaItems.length > 0 ? 'verified' : 'none',
          JSON.stringify(subQuestions),
          JSON.stringify(structuredTables),
          JSON.stringify(rubric),
          sourceBasisText,
          row.source_page ? Number(row.source_page) : null,
          rawNumber,
          jobId,
          now
        );

        // Attach confirmed media assets to the newly published public question (preserving ALL metadata:
        // role, optionKey, subQuestionId, sortOrder, displayPosition, bbox, sourcePage, sourceQuestionNo, sourceFile!)
        const allAttachedMedia = [...mediaItems, ...answerMediaItems];
        const materialIdToPublicMedia = new Map<string, { id: string; url: string }>();
        for (let mi = 0; mi < allAttachedMedia.length; mi++) {
          const m = allAttachedMedia[mi];
          if (m.materialMediaId) {
            const attached = attachMaterialMediaToQuestion({
              uploadedByUserId: admin.id,
              questionId: finalQuestionId,
              materialMediaId: m.materialMediaId,
              role: m.role || 'stem',
              optionKey: m.optionKey,
              subQuestionId: m.subQuestionId,
              sortOrder: m.sortOrder !== undefined ? m.sortOrder : mi,
              displayPosition: m.displayPosition,
              caption: m.caption || '',
              sourceQuestionNo: rawNumber,
              sourceFile: m.sourceFile || paperName || undefined,
              bbox: m.bbox ?? null,
            });
            materialIdToPublicMedia.set(m.materialMediaId, { id: attached.id, url: attached.url });
          }
        }

        // Remap any structuredTables fallbackMediaId from staging material_media -> newly published public question_media
        if (structuredTables.length > 0 && materialIdToPublicMedia.size > 0) {
          let remapped = false;
          const nextTables = structuredTables.map((tbl) => {
            if (tbl.fallbackMediaId && materialIdToPublicMedia.has(tbl.fallbackMediaId)) {
              const pub = materialIdToPublicMedia.get(tbl.fallbackMediaId)!;
              remapped = true;
              return { ...tbl, fallbackMediaId: pub.id, fallbackImageUrl: pub.url };
            }
            return tbl;
          });
          if (remapped) {
            db.prepare('UPDATE questions SET structured_tables_json = ? WHERE id = ?').run(
              JSON.stringify(nextTables),
              finalQuestionId
            );
          }
        }

        createdQuestionIds.push(finalQuestionId);
        publishedCount += 1;
      }

      // 7. Link confirmed KPs (and optional admin-approved suggested new KPs)
      const kpIdsToLink = new Set<string>(recKps.filter((k) => k.confirmed && k.kpId).map((k) => k.kpId));
      if (createSuggestedKps && suggestedNewKps.length > 0) {
        for (const newKpName of suggestedNewKps) {
          const cleanName = newKpName.trim();
          if (!cleanName) continue;
          const existingKp = db
            .prepare('SELECT id FROM knowledge_points WHERE course_id = ? AND name = ? LIMIT 1')
            .get(courseId, cleanName) as { id: string } | undefined;
          if (existingKp) {
            kpIdsToLink.add(existingKp.id);
          } else {
            const newKpId = uid();
            db.prepare(`
              INSERT INTO knowledge_points (id, course_id, chapter_id, kp_code, name, importance, scope_status, summary, created_at)
              VALUES (?, ?, ?, ?, ?, 'medium', 'normal', '来自智能录题中心审核补充知识点', ?)
            `).run(newKpId, courseId, row.chapter_id ? String(row.chapter_id) : null, `IMP-${newKpId.slice(0, 6)}`, cleanName, now);
            kpIdsToLink.add(newKpId);
          }
        }
      }

      for (const kpId of kpIdsToLink) {
        // Ensure KP actually belongs to this course before linking
        const kpInCourse = db
          .prepare('SELECT id FROM knowledge_points WHERE id = ? AND course_id = ? LIMIT 1')
          .get(kpId, courseId) as { id: string } | undefined;
        if (!kpInCourse) continue;
        db.prepare(`
          INSERT OR IGNORE INTO question_knowledge_points (
            question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at
          ) VALUES (?, ?, 0.95, 'manual', 'confirmed', '录题中心审核关联', ?, ?)
        `).run(finalQuestionId, kpId, now, now);
      }

      // 8. Record provenance in `question_source_records` idempotently (accumulates multi-year appearances!)
      const existingSourceRec = db
        .prepare(`
          SELECT id FROM question_source_records
          WHERE question_id = ? AND import_job_id = ? AND COALESCE(raw_number, '') = ?
          LIMIT 1
        `)
        .get(finalQuestionId, jobId, rawNumber) as { id: string } | undefined;

      if (!existingSourceRec) {
        db.prepare(`
          INSERT INTO question_source_records (
            id, question_id, course_id, import_job_id, source_type, exam_year, semester,
            paper_name, paper_variant, raw_number, paper_score, file_hash, contributor_user_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          uid(),
          finalQuestionId,
          courseId,
          jobId,
          sourceType,
          examYear,
          semester,
          paperName,
          paperVariant,
          rawNumber,
          effectivePaperScore,
          primaryFileHash,
          contributorId,
          now
        );
      }

      // 9. Update staging item status & published_question_id
      db.prepare(`
        UPDATE question_import_items
        SET status = 'published',
            published_question_id = ?,
            duplicate_json = ?,
            reviewer_user_id = ?,
            review_note = CASE WHEN ? != '' THEN ? ELSE review_note END,
            updated_at = ?
        WHERE id = ?
      `).run(finalQuestionId, JSON.stringify(effectiveDup), admin.id, reviewNote, reviewNote, now, itemId);

      draftIdToPublishedQid.set(itemId, finalQuestionId);
    }

    // 10. Rebuild exam_templates from ALL valid published items across the ENTIRE job (NEVER overwrite with partial subset!)
    const allJobItemsAfter = db
      .prepare('SELECT * FROM question_import_items WHERE job_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(jobId) as Array<Record<string, unknown>>;

    const validNonRejectedItems = allJobItemsAfter.filter((r) => {
      const st = String(r.status || '');
      return st !== 'rejected' && st !== 'disabled';
    });

    const allPublishedPaperItems = validNonRejectedItems
      .filter((r) => String(r.status || '') === 'published' && Boolean(r.published_question_id))
      .map((r) => {
        const qType = String(r.type || 'single_choice');
        const subQs = safeJsonParse<ImportSubQuestionItem[]>(String(r.sub_questions_json || '[]'), []);
        return {
          itemId: String(r.id),
          qid: String(r.published_question_id),
          rawNumber: String(r.raw_number || ''),
          sortOrder: Number(r.sort_order || 0),
          score: Number(r.paper_score || 0) || defaultScoreForType(qType),
          type: qType,
          sectionTitle: String(r.section_title || ''),
          sharedMaterial: String(r.shared_material || ''),
          subQuestions: subQs,
        };
      });

    if (
      (effectivePublishMode === 'paper_only' || effectivePublishMode === 'bank_and_paper') &&
      allPublishedPaperItems.length > 0
    ) {
      // Deduplicate questionId within the restored paper while preserving original order
      const seenQids = new Set<string>();
      const uniquePaperItems: typeof allPublishedPaperItems = [];
      let duplicatePaperEntries = 0;
      for (const entry of allPublishedPaperItems) {
        if (seenQids.has(entry.qid)) {
          duplicatePaperEntries += 1;
          continue;
        }
        seenQids.add(entry.qid);
        uniquePaperItems.push(entry);
      }

      if (duplicatePaperEntries > 0) {
        paperAuditWarnings.push(`同批次内有 ${duplicatePaperEntries} 道重复题指向同一公共题，试卷模板已自动去重避免重复入卷。`);
      }

      const currentTotalScore = Math.round(uniquePaperItems.reduce((s, it) => s + it.score, 0) * 10) / 10;
      const expectedTotalScore =
        Math.round(
          validNonRejectedItems.reduce(
            (s, r) => s + (Number(r.paper_score || 0) || defaultScoreForType(String(r.type || 'single_choice'))),
            0
          ) * 10
        ) / 10;
      const expectedCount = validNonRejectedItems.length;
      const publishedInPaper = allPublishedPaperItems.length;
      const missingCount = Math.max(0, expectedCount - publishedInPaper);
      const scoreDiff = Math.round((expectedTotalScore - currentTotalScore) * 10) / 10;

      paperCompleteness = {
        publishedCount: uniquePaperItems.length,
        expectedCount,
        missingCount,
        currentTotalScore,
        expectedTotalScore,
        scoreDiff,
      };

      if (missingCount > 0) {
        paperAuditWarnings.push(
          `试卷尚未补齐：已入卷 ${uniquePaperItems.length}/${expectedCount} 题（还缺 ${missingCount} 题，当前总分 ${currentTotalScore} 分 / 预计总分 ${expectedTotalScore} 分，差 ${scoreDiff} 分）。`
        );
      } else if (Math.abs(currentTotalScore - 100) > 0.1) {
        paperAuditWarnings.push(
          `当前还原试卷总分为 ${currentTotalScore} 分（与常规 100 分存在差异，请在试卷库或蓝图中核对各题分值）。`
        );
      }

      const sectionAcc = new Map<string, { type: string; label: string; count: number; totalScore: number }>();
      for (const it of uniquePaperItems) {
        const label = it.sectionTitle || it.type;
        const cur = sectionAcc.get(label) || { type: it.type, label, count: 0, totalScore: 0 };
        cur.count += 1;
        cur.totalScore += it.score;
        sectionAcc.set(label, cur);
      }
      const sectionsJson = JSON.stringify(
        Array.from(sectionAcc.values()).map((s) => ({
          type: s.type,
          label: s.label,
          count: s.count,
          scorePerItem: Math.round((s.totalScore / Math.max(1, s.count)) * 10) / 10,
        }))
      );

      const questionItemsJson = JSON.stringify(
        uniquePaperItems.map((it, idx) => {
          const rawRow = validNonRejectedItems.find((r) => String(r.id) === it.itemId);
          const rawPaperScore = rawRow ? Number(rawRow.paper_score || 0) : 0;
          const hasExplicitPaperScore = Number.isFinite(rawPaperScore) && rawPaperScore > 0;
          return {
            questionId: it.qid,
            order: idx + 1,
            rawNumber: it.rawNumber,
            maxScore: hasExplicitPaperScore ? rawPaperScore : it.score,
            score: hasExplicitPaperScore ? rawPaperScore : undefined,
            originalScore: hasExplicitPaperScore ? rawPaperScore : null,
            scoreSource: hasExplicitPaperScore ? 'original_paper' : 'estimated_by_type',
            type: it.type,
            sectionTitle: it.sectionTitle,
            sharedMaterial: it.sharedMaterial || undefined,
            subQuestions: it.subQuestions.length > 0 ? it.subQuestions : undefined,
          };
        })
      );

      const courseSchoolRow = db.prepare('SELECT school FROM courses WHERE id = ?').get(courseId) as { school?: string } | undefined;
      const schoolName = String(courseSchoolRow?.school || '');
      const hasExplicitScoresOnAll = uniquePaperItems.every((it) => {
        const rawRow = validNonRejectedItems.find((r) => String(r.id) === it.itemId);
        return Boolean(rawRow && Number(rawRow.paper_score || 0) > 0);
      });
      const origTotalScore = hasExplicitScoresOnAll && missingCount === 0 ? currentTotalScore : null;
      const origContainsAnswers = Number(jobRow.has_answer || 0) === 1 && Number(jobRow.has_separate_answer_file || 0) === 0 ? 1 : 0;
      const completenessStatus = missingCount > 0 ? 'partial' : 'complete';
      const srcMatId = jobRow.source_material_id ? String(jobRow.source_material_id) : null;

      const templateTitle =
        paperName ||
        `${examYear ? `${examYear} ` : ''}${semester ? `${semester} ` : ''}历年真题还原卷${paperVariant ? `（${paperVariant}卷）` : ''}`;

      const scopeCoverageJson = JSON.stringify({
        summary:
          missingCount > 0
            ? `已还原 ${uniquePaperItems.length}/${expectedCount} 题（还缺 ${missingCount} 题）`
            : `还原原卷顺序共 ${uniquePaperItems.length} 题`,
        examYear,
        semester,
        paperVariant,
        importJobId: jobId,
        sourceMaterialId: srcMatId,
        publishedCount: uniquePaperItems.length,
        expectedCount,
        missingCount,
        currentTotalScore,
        expectedTotalScore,
        scoreDiff,
      });

      const templateDesc =
        missingCount > 0
          ? `由智能录题中心分批还原（${examYear || '未标年份'}${paperVariant ? ` ${paperVariant}卷` : ''}，已入卷 ${uniquePaperItems.length}/${expectedCount} 题，尚缺 ${missingCount} 题）`
          : `由智能录题中心还原（${examYear || '未标年份'}${paperVariant ? ` ${paperVariant}卷` : ''}，共 ${uniquePaperItems.length} 题）`;

      if (!publishedTemplateId) {
        publishedTemplateId = uid();
        db.prepare(`
          INSERT INTO exam_templates (
            id, course_id, title, description, question_items_json, blueprint_json,
            duration_minutes, total_score, difficulty_label, scope_coverage_json,
            source_mode, paper_kind, exam_year, semester, school_name, paper_variant,
            original_total_score, original_duration_minutes, expected_question_count,
            source_material_id, import_job_id, original_file_contains_answers,
            completeness_status, verified_status, creator_user_id, usage_count, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            120, ?, 'mixed', ?,
            'past_exam', 'past_exam', ?, ?, ?, ?,
            ?, NULL, ?,
            ?, ?, ?,
            ?, 'human_verified', ?, 0, ?, ?
          )
        `).run(
          publishedTemplateId,
          courseId,
          templateTitle,
          templateDesc,
          questionItemsJson,
          sectionsJson,
          currentTotalScore,
          scopeCoverageJson,
          examYear,
          semester,
          schoolName,
          paperVariant,
          origTotalScore,
          expectedCount,
          srcMatId,
          jobId,
          origContainsAnswers,
          completenessStatus,
          contributorId,
          now,
          now
        );
      } else {
        db.prepare(`
          UPDATE exam_templates
          SET title = ?, description = ?, question_items_json = ?, blueprint_json = ?,
              total_score = ?, scope_coverage_json = ?, source_mode = 'past_exam', paper_kind = 'past_exam',
              exam_year = ?, semester = ?, school_name = ?, paper_variant = ?,
              original_total_score = COALESCE(original_total_score, ?),
              expected_question_count = ?, source_material_id = COALESCE(source_material_id, ?),
              import_job_id = COALESCE(import_job_id, ?), original_file_contains_answers = ?,
              completeness_status = ?, updated_at = ?
          WHERE id = ?
        `).run(
          templateTitle,
          templateDesc,
          questionItemsJson,
          sectionsJson,
          currentTotalScore,
          scopeCoverageJson,
          examYear,
          semester,
          schoolName,
          paperVariant,
          origTotalScore,
          expectedCount,
          srcMatId,
          jobId,
          origContainsAnswers,
          completenessStatus,
          now,
          publishedTemplateId
        );
      }
    }

    // 11. Recompute job final status AND full stats_json distinguishing published / skippedDeferred / rejected / blocked!
    let remainingUnpublished = 0;
    let totalPublished = 0;
    let pendingConfirm = 0;
    let missingAnswer = 0;
    let missingImage = 0;
    let suspectedDuplicate = 0;
    let unlinkedKp = 0;
    let disputedCount = 0;
    let approvedCount = 0;
    let skippedDeferredCount = 0;
    let blockedCount = 0;
    let rejectedCount = 0;

    for (const r of allJobItemsAfter) {
      const st = String(r.status || '');
      const d = safeJsonParse<ImportDuplicateInfo>(String(r.duplicate_json || '{}'), {
        kind: 'none',
        similarityScore: 0,
        reason: '',
      });
      const aiV = safeJsonParse<ImportDualVerifyInfo>(String(r.ai_verify_json || '{}'), { status: 'not_run' });
      const media = safeJsonParse<ImportMediaRef[]>(String(r.media_items_json || '[]'), []);
      const ansMedia = safeJsonParse<ImportMediaRef[]>(String(r.answer_media_items_json || '[]'), []);

      if (st === 'published') {
        totalPublished += 1;
      } else if (st === 'rejected' || st === 'disabled') {
        rejectedCount += 1;
      } else {
        remainingUnpublished += 1;
        if (d.actionOnPublish === 'skip') {
          skippedDeferredCount += 1;
        } else {
          const vCheck = validateImportItemForPublish({
            courseId,
            type: String(r.type || 'single_choice') as QuestionType,
            stem: String(r.stem || ''),
            options: safeJsonParse<string[]>(String(r.options_json || '[]'), []),
            answer: String(r.answer || ''),
            answerSource: String(r.answer_source || 'missing') as ImportAnswerSource,
            explanation: String(r.explanation || ''),
            sharedMaterial: String(r.shared_material || ''),
            subQuestions: safeJsonParse<ImportSubQuestionItem[]>(String(r.sub_questions_json || '[]'), []),
            structuredTables: normalizeStructuredTables(
              safeJsonParse<StructuredTableSpec[]>(String(r.structured_tables_json || '[]'), [])
            ),
            scoringRubric: safeJsonParse<string[]>(String(r.scoring_rubric_json || '[]'), []),
            needsImage: Number(r.needs_image || 0) === 1,
            mediaItems: media,
            answerMediaItems: ansMedia,
            duplicate: d,
            aiVerify: aiV,
            extractionMeta: safeJsonParse<ImportExtractionMeta>(String(r.extraction_meta_json || '{}'), {}),
            status: st,
          });
          if (!vCheck.valid) blockedCount += 1;
        }
      }

      if (st === 'approved') approvedCount += 1;
      if (st === 'pending_contributor' || st === 'pending_admin' || st === 'needs_revision') pendingConfirm += 1;
      if (!String(r.answer || '').trim()) missingAnswer += 1;
      if (Number(r.needs_image || 0) === 1 && media.length === 0) missingImage += 1;
      if (d.kind && d.kind !== 'none') suspectedDuplicate += 1;
      if (st === 'disputed' || aiV.status === 'conflict' || d.kind === 'answer_conflict') disputedCount += 1;
      const kps = safeJsonParse<ImportRecommendedKp[]>(String(r.recommended_kps_json || '[]'), []);
      if (kps.filter((k) => k.confirmed).length === 0) unlinkedKp += 1;
    }

    const cont = checkQuestionNumberContinuity(
      allJobItemsAfter.map((r) => ({
        rawNumber: String(r.raw_number || ''),
        sectionTitle: String(r.section_title || ''),
      }))
    );

    const updatedStatsJson = JSON.stringify({
      totalExtracted: allJobItemsAfter.length,
      pendingConfirm,
      missingAnswer,
      missingImage,
      suspectedDuplicate,
      unlinkedKp,
      disputedCount,
      approvedCount,
      publishedCount: totalPublished,
      skippedDeferredCount,
      blockedCount,
      rejectedCount,
      missingNumbers: cont.missingNumbers,
    });

    const nextJobStatus =
      totalPublished > 0 && remainingUnpublished === 0
        ? 'published'
        : totalPublished > 0
          ? 'partially_published'
          : String(jobRow.status);

    db.prepare(`
      UPDATE question_import_jobs
      SET status = ?,
          stats_json = ?,
          reviewer_user_id = ?,
          review_note = CASE WHEN ? != '' THEN ? ELSE review_note END,
          published_template_id = ?,
          updated_at = ?
      WHERE id = ?
    `).run(nextJobStatus, updatedStatsJson, admin.id, reviewNote, reviewNote, publishedTemplateId, now, jobId);
  });

  return {
    jobId,
    publishedCount,
    reusedDuplicateCount,
    skippedAlreadyPublished,
    skippedDeferredCount: skippedDeferredItems.length,
    skippedDeferredItems,
    blockedItems,
    createdQuestionIds,
    publishedTemplateId,
    paperAuditWarnings,
    paperCompleteness,
  };
}

function defaultScoreForType(type: string): number {
  switch (type) {
    case 'single_choice':
    case 'multiple_choice':
      return 2;
    case 'true_false':
    case 'fill_blank':
      return 1;
    case 'short_answer':
      return 5;
    case 'calculation':
    case 'code_reading':
    case 'code_fill':
      return 8;
    case 'modeling':
    case 'programming':
    case 'analysis':
    case 'proof':
      return 10;
    case 'material_analysis':
      return 15;
    default:
      return 5;
  }
}
