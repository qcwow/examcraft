export { default as aiAgentRoutes } from './agent.routes.ts';
export { listAgentTools, executeAgentTool } from './agent.service.ts';
export { AGENT_TOOLS, type AgentToolDefinition, type AgentToolPermission } from './tools/toolRegistry.ts';
export { runAgentTool, type ExecuteToolParams, type ExecuteToolResult } from './tools/toolExecutor.ts';
export { validateToolArgs, assertStrictConfirmation } from './tools/validation.ts';
export {
  getAuthorizedTeachersView,
  updateUserTeacherChoice,
  listUserConversations,
  createUserConversation,
  patchUserConversation,
  removeUserConversation,
  getConversationMessages,
  toggleMessageBookmark,
  saveMessageToPersonalNote,
  streamGlobalTeacherReply,
  askGlobalTeacherSync,
} from './teacher.service.ts';
