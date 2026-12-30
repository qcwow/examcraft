import { runAgentTool, type ExecuteToolParams, type ExecuteToolResult } from './tools/toolExecutor.ts';
import { AGENT_TOOLS } from './tools/toolRegistry.ts';

export function listAgentTools() {
  return AGENT_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    permission: t.permission,
    requiresConfirmation: t.requiresConfirmation,
    inputSchema: t.inputSchema,
  }));
}

export async function executeAgentTool(params: ExecuteToolParams): Promise<ExecuteToolResult> {
  return runAgentTool(params);
}
