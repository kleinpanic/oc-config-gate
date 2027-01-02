import type { OpenClawPluginApi } from "./types.js";

// Any path whose final segment is openclaw.json: ~/..., $HOME/..., /abs/..., relative, or bare.
const CONFIG_PATH_RE = /(?:^|[^\w.-])openclaw\.json(?![\w.-])/i;
// Native file-mutation tools; any of them touching the config path is a direct edit.
const FILE_EDIT_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch"]);
// The gate's own tools are the sanctioned path for non-meta config changes:
// oc_config_stage only stages a patch (the write happens after validation,
// safety-check and Discord approval) and oc_config_apply is status-only for
// agents. Their payloads carry agent-chosen free text, so scanning them for
// RPC/restart/config-path patterns would block the very tool this guard
// recommends whenever a reason mentions a config path such as gateway.reload.
const GATE_TOOL_NAMES = new Set(["oc_config_stage", "oc_config_apply"]);
// Commands that write by themselves (cp/mv/...), any shell redirect onto the config, or an
// interpreter/editor paired with a write indicator.
const CONFIG_WRITE_RE = /\b(?:cp|mv|tee|truncate|install|rsync|dd)\b|>\s*["']?[^\s"'|;&]*openclaw\.json|\b(?:cat|sed|perl|python3?|node|jq|printf|ed|vi|vim|nano)\b[\s\S]*(?:>|--in-place|-i\b|rename|writeFile|writeFileSync|copyFile|copyFileSync|move)/i;
const GATEWAY_RESTART_RE = /\b(?:systemctl\s+(?:--user\s+)?(?:restart|stop|kill|try-restart|reload-or-restart)\s+openclaw-gateway(?:\.service)?|kill\s+-(?:USR1|TERM|KILL)|pkill\b[\s\S]*openclaw|openclaw\s+(?:gateway\s+)?(?:restart|stop|reload))\b/i;
const CONFIG_RPC_RE = /\b(?:config\.(?:apply|patch|set|unset)|update\.run|gateway\.(?:restart|reload|stop))\b/i;
const DEFAULT_ALLOWED_AGENT_IDS = ["meta"];
const CONFIG_GUIDANCE =
  "For config changes, stage an RFC 7396 patch with oc_config_stage; approving the Discord card automatically validates, writes, blesses, and audits.";
const RESTART_GUIDANCE =
  "For an operator-approved gateway restart, do not call systemd directly; ask meta to use the official OpenClaw service command: openclaw gateway restart --json.";

export interface GuardDecision {
  block: boolean;
  reason?: string;
}

function stringifyParams(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const PATCH_TARGET_RE = /^\s*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

// Target paths of a native file-tool call, so file contents that merely mention
// openclaw.json are not treated as config edits. Null when no target is found,
// in which case the caller falls back to scanning the whole payload.
function fileEditTargets(payload: unknown): string[] | null {
  const targets: string[] = [];
  if (payload && typeof payload === "object") {
    const args = payload as Record<string, unknown>;
    for (const key of ["path", "file_path", "filePath"]) {
      if (typeof args[key] === "string") targets.push(args[key] as string);
    }
  }
  const patchText = typeof payload === "string"
    ? payload
    : payload && typeof payload === "object" && typeof (payload as Record<string, unknown>)["input"] === "string"
      ? (payload as Record<string, string>)["input"]
      : "";
  for (const match of patchText.matchAll(PATCH_TARGET_RE)) targets.push(match[1]!.trim());
  return targets.length > 0 ? targets : null;
}

function normalizeAgentId(ctx: Record<string, unknown>): string {
  const direct = ctx["agentId"];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const sessionKey = ctx["sessionKey"];
  if (typeof sessionKey === "string") {
    const match = sessionKey.match(/^agent:([^:]+)/);
    if (match?.[1]) return match[1];
  }
  return "";
}

export function shouldBlockToolCall(params: {
  agentId?: string;
  toolName?: string;
  payload?: unknown;
  allowedAgentIds?: string[];
}): GuardDecision {
  const agentId = params.agentId ?? "";
  const allowedAgentIds = new Set(
    (params.allowedAgentIds && params.allowedAgentIds.length > 0
      ? params.allowedAgentIds
      : DEFAULT_ALLOWED_AGENT_IDS
    ).map((id) => id.trim()).filter(Boolean),
  );
  if (allowedAgentIds.has(agentId)) return { block: false };

  const toolName = params.toolName ?? "";
  if (GATE_TOOL_NAMES.has(toolName.trim().toLowerCase())) return { block: false };
  const payload = stringifyParams(params.payload);
  const combined = `${toolName}\n${payload}`;

  if (CONFIG_RPC_RE.test(combined)) {
    return {
      block: true,
      reason: `Direct OpenClaw config/update/restart RPCs are blocked for non-meta agents. ${CONFIG_GUIDANCE} ${RESTART_GUIDANCE}`,
    };
  }

  const isFileEditTool = FILE_EDIT_TOOLS.has(toolName.trim().toLowerCase());
  const editTargets = isFileEditTool ? fileEditTargets(params.payload) : null;
  const blocksConfigWrite = editTargets
    ? editTargets.some((target) => CONFIG_PATH_RE.test(target))
    : CONFIG_PATH_RE.test(combined) && (isFileEditTool || CONFIG_WRITE_RE.test(combined));
  if (blocksConfigWrite) {
    return {
      block: true,
      reason: `Direct edits to ~/.openclaw/openclaw.json are blocked for non-meta agents. ${CONFIG_GUIDANCE}`,
    };
  }

  if (GATEWAY_RESTART_RE.test(combined)) {
    return {
      block: true,
      reason: `Direct gateway restarts are blocked for non-meta agents. ${RESTART_GUIDANCE}`,
    };
  }

  return { block: false };
}

export function registerConfigGuardHook(api: OpenClawPluginApi, allowedAgentIds?: string[]): void {
  if (typeof api.registerHook !== "function") {
    api.logger.warn("[oc-config-gate] registerHook unavailable; config guard hook not installed");
    return;
  }

  api.registerHook(
    "before_tool_call",
    (event, ctx) => {
      const eventRecord = event && typeof event === "object" ? event as Record<string, unknown> : {};
      const contextRecord = ctx ?? {};
      const toolName =
        typeof eventRecord["toolName"] === "string"
          ? eventRecord["toolName"]
          : typeof contextRecord["toolName"] === "string"
            ? contextRecord["toolName"] as string
            : "";
      const decision = shouldBlockToolCall({
        agentId: normalizeAgentId(contextRecord),
        toolName,
        payload: eventRecord["params"] ?? eventRecord,
        allowedAgentIds,
      });
      if (!decision.block) return undefined;
      api.logger.warn("[oc-config-gate] blocked unsafe config/restart tool call", {
        agentId: normalizeAgentId(contextRecord),
        toolName,
        reason: decision.reason,
      });
      return { block: true, blockReason: decision.reason };
    },
    { name: "oc-config-gate-tool-guard", priority: 1000 },
  );
}
