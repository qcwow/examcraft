export { default as bookmarksRoutes } from './bookmarks.routes.ts';
export {
  formatAiNoteHeader,
  getBookmarkForUser,
  listBookmarksForUser,
  listPersonalNotesHubForUser,
  resolveCanonicalBookmarkTarget,
  upsertBookmarkForUser,
  type BookmarkRecordView,
  type BookmarkTargetType,
  type NoteWriteMode,
  type PersonalNoteHubItem,
  type PersonalNotesHubResponse,
} from './bookmarks.service.ts';
