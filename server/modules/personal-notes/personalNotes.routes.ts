import { Router } from 'express';
import type { PersonalNoteKind, PersonalNoteTargetType } from '../../../shared/contracts/index.ts';
import { requireAuthUser } from '../../services/permissions.ts';
import {
  createStandaloneNoteForUser,
  deletePersonalNoteForUser,
  findRelatedNotesForTarget,
  getOrCreateTargetNoteForUser,
  getPersonalNoteByIdForUser,
  listPersonalNotesForUser,
  lookupTargetNoteForUser,
  savePersonalNoteForUser,
  transferToPersonalNoteForUser,
} from './personalNotes.service.ts';
import { runPersonalNoteAiAssist } from './personalNotesAi.service.ts';

const router = Router();

router.get('/', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    res.json(
      listPersonalNotesForUser(user, {
        courseId: q.courseId,
        chapterId: q.chapterId,
        kpId: q.kpId,
        targetType: (q.targetType as 'all' | PersonalNoteTargetType) || 'all',
        noteKind: (q.noteKind as 'all' | PersonalNoteKind) || 'all',
        starredOnly: q.starredOnly === '1' || q.starredOnly === 'true',
        examFocusOnly: q.examFocusOnly === '1' || q.examFocusOnly === 'true',
        keyword: q.keyword,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/by-target', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    const targetType = q.targetType as 'question' | 'chapter' | 'kp';
    const targetId = String(q.targetId || '');
    if (!['question', 'chapter', 'kp'].includes(targetType) || !targetId) {
      res.status(400).json({ error: '缺少有效的 targetType 或 targetId' });
      return;
    }
    const readOnly = q.createIfMissing === '0' || q.createIfMissing === 'false' || q.readonly === '1' || q.readonly === 'true';
    if (readOnly) {
      const result = lookupTargetNoteForUser(user, {
        targetType,
        targetId,
        courseId: q.courseId || null,
        title: q.title,
      });
      res.json(result);
      return;
    }
    const note = getOrCreateTargetNoteForUser(user, {
      targetType,
      targetId,
      courseId: q.courseId || null,
      title: q.title,
      ensureHandwritingPage: q.ensureHandwritingPage === '1' || q.ensureHandwritingPage === 'true',
    });
    const relatedNotes = findRelatedNotesForTarget(user.id, targetType, targetId, note.id);
    res.json({ note, relatedNotes });
  } catch (err) {
    next(err);
  }
});

router.post('/', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const note = createStandaloneNoteForUser(user, (req.body || {}) as any);
    res.status(201).json({ note });
  } catch (err) {
    next(err);
  }
});

router.post('/transfer', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const result = transferToPersonalNoteForUser(user, (req.body || {}) as any);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json({ note: getPersonalNoteByIdForUser(user, req.params.id) });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const result = savePersonalNoteForUser(user, req.params.id, (req.body || {}) as any);
    if (!result.ok) {
      res.status(409).json({
        error: '检测到另一设备已更新该笔记，已返回最新版本，请选择保留方式或保存为冲突副本',
        code: 'NOTE_VERSION_CONFLICT',
        serverNote: result.serverNote,
      });
      return;
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(deletePersonalNoteForUser(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/ai-assist', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const result = await runPersonalNoteAiAssist(user, req.params.id, (req.body || {}) as any);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
