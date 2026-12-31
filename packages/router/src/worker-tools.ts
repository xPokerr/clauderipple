import { deferredToolDefinitions } from "./compat.ts";
import type { Provider, WorkerToolProfileMode } from "./config.ts";
import type { AnthropicMessage, AnthropicRequest, AnthropicTool } from "./providers/chatgpt/translate.ts";
import { workflowTaskText } from "./routing.ts";

export const LOCAL_WORKER_TOOLS_NOTE = "This delegation is using the local tool profile. ToolSearch may find client-deferred tools, not MCP tools hidden by this profile. If a hidden tool is required, ask the coordinator to continue with [[ripple-tools: full]].";

export function supportsWorkerToolProfile(provider: Provider["type"], model: string): boolean {
  return provider === "chatgpt" || (provider === "command-code" && /^(?:deepseek\/|deepseek-)/i.test(model));
}

export function validWorkerToolHeader(agentId: unknown): boolean {
  return typeof agentId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(agentId);
}

export function isServerTool(tool: AnthropicTool): boolean {
  return tool.type !== undefined && tool.type !== "custom";
}

/** All declarations this stateless request carries, with explicit/first-deferred precedence. */
export function declaredTools(req: AnthropicRequest): AnthropicTool[] {
  const lifted = deferredToolDefinitions(req.messages, req.tools);
  return lifted.length > 0 ? [...(req.tools ?? []), ...lifted] : req.tools ?? [];
}

// A delegation header, not a classifier. Missing task or ambiguous text keeps the full catalog.
function localDelegation(messages: AnthropicMessage[], mode: WorkerToolProfileMode): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content } = messages[i]!;
    if (role !== "user") continue;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (!Array.isArray(blocks)) return false;
    const nonText = blocks.filter((b) => b.type !== "text" && b.type !== "tool_addition" && b.type !== "tool_removal");
    let text = blocks.flatMap((b) => b.type === "text" && typeof b.text === "string" && b.text.length ? [b.text] : []).join("\n");
    if (!text.trim() && nonText.every((b) => b.type === "tool_result")) continue;
    if (nonText.length > 0) return false;
    // The relayed user text is indented. A computed frame is only valid at an unindented boundary.
    const frame = text.replace(/^\[Workflow harness — user request\][^\n]*\n(?:[ \t][^\n]*\n|\r?\n)*/, "");
    if (frame !== text || frame.startsWith("[Workflow harness — computed task]")) {
      const task = workflowTaskText(frame);
      if (task === undefined || !/^\[Workflow harness — computed task\][^\n]*The computed task text follows:\r?\n/.test(frame) ||
          task.split(/\r?\n/).some((line) => line.trim() && !/^[ \t]/.test(line))) return false;
      text = task;
    }
    const markers = text.match(/\[\[\s*ripple-tools\s*:/g)?.length ?? 0;
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (/^\[\[\s*(?:ripple|gpt)\s*:[^\]]+\]\]$/.test(lines[0] ?? "")) {
      lines.shift();
      if (lines[0]?.startsWith("Model reason:")) lines.shift();
    }
    if (markers === 0) return mode === "always" && !!lines[0] && !/^(?:<system-reminder>|\[Workflow harness —)/.test(lines[0]);
    return markers === 1 && lines[0] === "[[ripple-tools: local]]";
  }
  return false;
}

/** The reduced declarations, or undefined when the provider must use its normal catalog. */
export function localWorkerTools(req: AnthropicRequest, mode: WorkerToolProfileMode = "off"): AnthropicTool[] | undefined {
  if ((req.tool_choice && req.tool_choice.type !== "auto") || !localDelegation(req.messages, mode)) return;
  const current = req.tools ?? [];
  const late = deferredToolDefinitions(req.messages, undefined);
  const lateNames = new Set(late.map((t) => t.name));
  const called = new Set(req.messages.flatMap(({ content }) => Array.isArray(content)
    ? content.flatMap((b) => b.type === "tool_use" && typeof b.name === "string" ? [b.name] : []) : []));
  const kept = current.filter((t) => typeof t?.name !== "string" || !t.name.startsWith("mcp__") || isServerTool(t) || t.defer_loading === true ||
    (!lateNames.has(t.name) && called.has(t.name)));
  const keptNames = new Set(kept.map((t) => t.name));
  const explicit = new Map(current.map((t) => [t.name, t]));
  // Late declarations append even for an MCP whose eager declaration was previously hidden.
  const local = [...kept, ...late.filter((t) => !keptNames.has(t.name)).map((t) => explicit.get(t.name) ?? t)];
  return local.length < declaredTools(req).length ? local : undefined;
}
