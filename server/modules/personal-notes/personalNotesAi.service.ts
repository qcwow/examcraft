import type {
  AiProviderId,
  AuthUser,
  PersonalNoteAiAction,
  PersonalNoteAiAssistRequest,
  PersonalNoteAiAssistResponse,
} from '../../../shared/contracts/index.ts';
import { invokeUnifiedChat } from '../../infrastructure/ai/router.ts';
import { resolveProviderRuntime } from '../../infrastructure/ai/providerConfig.ts';
import type { ContentPart } from '../../infrastructure/ai/providers/types.ts';
import { supportsVisionModel } from '../../services/llm.ts';
import { HttpError } from '../../services/permissions.ts';
import { getPersonalNoteByIdForUser } from './personalNotes.service.ts';

const DATA_IMAGE_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/;

const ACTION_INSTRUCTIONS: Record<PersonalNoteAiAction, string> = {
  ocr_text:
    '请准确识别手写笔记图片中的全部中文、英文、数字和数学公式，整理为排版清晰的 Markdown + LaTeX 笔记，不编造未写出的内容。',
  to_latex:
    '请将手写内容中的所有数学公式、计算推导或网络协议公式精确转换为规范的 LaTeX 表达式（行内使用 $...$，独立公式使用 $$...$$），并附简短说明。',
  check_derivation:
    '请仔细检查手写推导步骤与数值计算是否正确：逐行核对公式、单位换算和边界条件，明确指出正确部分与潜在错误，并给出正确推导。',
  check_uml:
    '请检查手写或绘制的 UML 图形：核对参与者、类/用例、箭头方向（依赖/泛化/包含/扩展/聚合/组合）与多重性标注是否符合规范，指出可改进之处。',
  explain_step:
    '请结合当前笔记内容，耐心、通俗地分步解释这段手写或文字背后的核心原理、公式来源及适用条件。',
  summarize:
    '请将当前笔记提炼为适合考前快速背诵的结构化速记摘要（核心结论、必背公式/关键词、常见易错点）。',
  generate_quiz:
    '请严格基于当前笔记知识点，出 2～3 道针对性的大学期末练习题（含标准答案与简明解析），帮助自测巩固。',
};

/**
 * Explicit user-triggered AI assistant for Personal Notes (supports Vision handwriting recognition,
 * LaTeX conversion, derivation/UML verification, summarization, and quiz generation).
 *
 * - Strictly invokes ONLY on explicit user click (NEVER on note open/save/browse).
 * - Checks real model vision capability before sending images; fails transparently with actionable guidance.
 * - Routes through unified `invokeUnifiedChat` so per-user quotas & Token/cost metering are accurately logged!
 */
export async function runPersonalNoteAiAssist(
  user: AuthUser,
  noteId: string,
  req: PersonalNoteAiAssistRequest
): Promise<PersonalNoteAiAssistResponse> {
  const note = getPersonalNoteByIdForUser(user, noteId);
  const action: PersonalNoteAiAction = ACTION_INSTRUCTIONS[req.action] ? req.action : 'explain_step';
  const imageDataUrl = req.imageDataUrl ? String(req.imageDataUrl).trim() : '';

  if (imageDataUrl && !DATA_IMAGE_RE.test(imageDataUrl)) {
    throw new HttpError(400, '手写识别图片格式无效，请重新导出后再试', 'INVALID_IMAGE');
  }

  const hasImage = Boolean(imageDataUrl);
  const providerId = req.provider ? (String(req.provider) as AiProviderId) : undefined;
  const modelName = req.model ? String(req.model).trim() : undefined;

  // Verify real vision model capability when image is attached
  let resolvedProviderId: AiProviderId | undefined = providerId;
  let resolvedModelName: string | undefined = modelName;
  if (hasImage) {
    let resolved;
    try {
      resolved = resolveProviderRuntime({
        user,
        providerId,
        modelName,
        purpose: 'vision',
      });
    } catch (err) {
      // If default vision provider (e.g. Gemini) is not enabled/allowed for this user,
      // fall back to checking the user's chat provider before failing cleanly with VISION_MODEL_REQUIRED!
      if (!providerId) {
        resolved = resolveProviderRuntime({
          user,
          modelName,
          purpose: 'chat',
        });
      } else {
        throw err;
      }
    }
    const isVisionCapable =
      resolved.providerType === 'gemini' || supportsVisionModel(resolved.modelName);
    if (!isVisionCapable) {
      throw new HttpError(
        400,
        `当前模型（${resolved.modelName}）不支持图片视觉识别，请在右上角或系统设置中切换支持视觉的模型（如 Gemini）后再识别手写内容。`,
        'VISION_MODEL_REQUIRED'
      );
    }
    resolvedProviderId = resolved.providerId;
    resolvedModelName = resolved.modelName;
  }

  const instruction = ACTION_INSTRUCTIONS[action];
  const userCustom = req.customPrompt ? String(req.customPrompt).trim() : '';
  const textSnippet = (req.textContext || note.plainText || '').trim().slice(0, 4000);

  const promptText = [
    `【所属课程】${note.courseName}`,
    `【笔记标题】${note.title}`,
    note.kpNames.length > 0 ? `【关联考点】${note.kpNames.join('、')}` : '',
    textSnippet ? `【笔记文字上下文】\n${textSnippet}` : '',
    `【任务要求】${instruction}`,
    userCustom ? `【用户补充提问】${userCustom}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const userContent: string | ContentPart[] = hasImage
    ? [
        { type: 'text', text: promptText },
        { type: 'image_url', image_url: { url: imageDataUrl } },
      ]
    : promptText;

  const result = await invokeUnifiedChat(
    [
      {
        role: 'system',
        content:
          '你是 ExamCraft 的专业大学期末辅导助教。请用准确、清晰、结构化的中文 Markdown + LaTeX 回答学生的手写/文字笔记问题；发现推导或画图错误时直接给出依据，绝不凭空编造。',
      },
      { role: 'user', content: userContent },
    ],
    {
      user,
      providerId: resolvedProviderId,
      modelName: resolvedModelName,
      purpose: hasImage ? 'vision' : 'chat',
      temperature: 0.25,
      maxTokens: 2048,
      usageContext: {
        userId: user.id,
        courseId: note.courseId || undefined,
        feature: 'personal_note_ai',
      },
    }
  );

  return {
    ok: true,
    action,
    contentMarkdown: result.content.trim(),
    provider: result.providerId,
    model: result.model,
    usage: {
      promptTokens: result.usage?.promptTokens ?? 0,
      completionTokens: result.usage?.completionTokens ?? 0,
      totalTokens: result.usage?.totalTokens ?? 0,
    },
  };
}
