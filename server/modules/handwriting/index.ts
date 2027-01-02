export { default as handwritingRoutes } from './handwriting.routes.ts';
export {
  getHandwritingDocForUser,
  listHandwritingDocsByExamForUser,
  listHandwritingConflictCopiesForUser,
  saveHandwritingDocForUser,
  deleteHandwritingDocForUser,
  createHandwritingSnapshotForUser,
  listHandwritingSnapshotsForUser,
} from './handwriting.service.ts';
