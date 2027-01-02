export { default as questionRoutes } from './question.routes.ts';
export {
  serializeQuestion,
  getQuestionLinkedKPs,
  findQuestionRowById,
  listVisibleQuestions,
} from './question.repository.ts';
export {
  normalizeObjectiveAnswer,
  isObjectiveQuestionType,
  classifyGradingBucket,
  gradeSingleAnswer,
  gradeDrillQuestion,
  manualGradeQuestion,
  generateOnDemandGradeExplanation,
  updateKnowledgePointStats,
} from './grading.service.ts';
export {
  evaluateCalculationLocally,
  evaluateSafeMathExpression,
  parseCalcValue,
} from './calculationGrader.service.ts';
export {
  tryLocalTextExactOrMultiBlankGrade,
  hasPolarityOrNumericConflict,
} from './shortAnswerGrader.service.ts';
export {
  gradeHandwritingTwoStage,
  gradeHandwritingSinglePass,
  gradeHandwritingAdaptive,
  shouldUseSinglePassVision,
  inspectImageDataUrl,
  selectHandwritingThinkingProfile,
  resolveHandwritingVisionTarget,
  listHandwritingGradingTracesForUser,
  linkHandwritingTraceToAttempt,
} from './handwritingGrading.service.ts';
export {
  runBlindGradeAppealForUser,
  applyGradeAppealRevisionForUser,
  listGradeAppealsForUser,
} from './gradeAppeal.service.ts';
export {
  listQuestionsForUser,
  generateTargetedQuestions,
  generateQuestionDiagram,
  generateVariantQuestion,
  updateQuestionByAdmin,
  verifyQuestionByAdmin,
  crossCheckQuestion,
  lookupExternalTiku,
  deleteQuestionForUser,
  requestShareQuestionForUser,
  reviewShareQuestionByAdmin,
} from './question.service.ts';
export {
  getDrillSessionStateForUser,
  saveDrillSessionStateForUser,
  resetDrillRoundForUser,
  getDrillHistoryForUser,
} from './drillProgress.service.ts';
export {
  getSkimStateForUser,
  recordSkimInteractionForUser,
  saveSkimMetaForUser,
  resetSkimRoundForUser,
  getOrGenerateSkimHintForUser,
} from './skimDrill.service.ts';
export type {
  GradeOutcome,
  SubQuestionDef,
  SerializedQuestion,
  QuestionListFilter,
  GenerateQuestionsInput,
  GradeDrillInput,
} from './question.types.ts';
