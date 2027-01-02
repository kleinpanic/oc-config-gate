import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldBlockToolCall } from "../dist/guard.js";

test("blocks non-meta direct config writes", () => {
  const result = shouldBlockToolCall({
    agentId: "school",
    toolName: "exec",
    payload: { cmd: "jq '.foo=true' ~/.openclaw/openclaw.json > /tmp/x && mv /tmp/x ~/.openclaw/openclaw.json" },
  });
  assert.equal(result.block, true);
  assert.match(result.reason, /oc_config_stage/);
});

test("blocks non-meta gateway restarts", () => {
  const result = shouldBlockToolCall({
    agentId: "main",
    toolName: "exec",
    payload: { cmd: "systemctl --user restart openclaw-gateway.service" },
  });
  assert.equal(result.block, true);
  assert.match(result.reason, /openclaw gateway restart --json/);
  assert.match(result.reason, /do not call systemd directly/);
});

test("blocks official gateway restart for non-meta too", () => {
  const result = shouldBlockToolCall({
    agentId: "school",
    toolName: "exec",
    payload: { cmd: "openclaw gateway restart --json" },
  });
  assert.equal(result.block, true);
  assert.match(result.reason, /ask meta/);
});

test("allows meta to manage config", () => {
  const result = shouldBlockToolCall({
    agentId: "meta",
    toolName: "exec",
    payload: { cmd: "systemctl --user restart openclaw-gateway.service" },
  });
  assert.equal(result.block, false);
});

test("uses configured direct-change allowlist", () => {
  const result = shouldBlockToolCall({
    agentId: "meta-openclaw-manager",
    toolName: "exec",
    payload: { cmd: "systemctl --user restart openclaw-gateway.service" },
    allowedAgentIds: ["meta-openclaw-manager"],
  });
  assert.equal(result.block, false);
});

test("blocks non-meta native file tools that target the config file", () => {
  for (const [toolName, payload] of [
    ["write", { path: "/home/someone/.openclaw/openclaw.json", content: "{}" }],
    ["edit", { file_path: "~/.openclaw/openclaw.json", old_string: "a", new_string: "b" }],
    ["apply_patch", { input: "*** Begin Patch\n*** Update File: /root/.openclaw/openclaw.json\n*** End Patch" }],
  ]) {
    const result = shouldBlockToolCall({ agentId: "school", toolName, payload });
    assert.equal(result.block, true, toolName);
    assert.match(result.reason, /oc_config_stage/);
  }
});

test("blocks non-meta shell writes to the config via $HOME or other absolute paths", () => {
  for (const cmd of [
    "cp /tmp/x $HOME/.openclaw/openclaw.json",
    "cp /tmp/x /root/.openclaw/openclaw.json",
    "echo '{}' >~/.openclaw/openclaw.json",
    "jq . x > ~/.openclaw/openclaw.json;true",
  ]) {
    const result = shouldBlockToolCall({ agentId: "school", toolName: "exec", payload: { cmd } });
    assert.equal(result.block, true, cmd);
  }
});

test("still allows non-meta reads and writes of other files", () => {
  assert.equal(
    shouldBlockToolCall({ agentId: "school", toolName: "read", payload: { path: "~/.openclaw/openclaw.json" } }).block,
    false,
  );
  assert.equal(
    shouldBlockToolCall({ agentId: "school", toolName: "write", payload: { path: "/repo/openclaw.plugin.json", content: "{}" } }).block,
    false,
  );
  assert.equal(
    shouldBlockToolCall({ agentId: "school", toolName: "exec", payload: { cmd: "cat ~/.openclaw/openclaw.json | jq .agents" } }).block,
    false,
  );
});

test("the guard does not block its own staging tools for config-path reasons", () => {
  // The guard's own guidance tells non-meta agents to stage config changes
  // with oc_config_stage. oc_config_stage only stages a patch (the write
  // happens after validation, safety-check and Discord approval) and
  // oc_config_apply is status-only for agents, so their agent-chosen free
  // text (reason, patch) must not trip the RPC/restart/config-path scans.
  for (const [toolName, payload] of [
    ["oc_config_stage", { reason: "tune gateway.reload.mode debounce", patch: { gateway: { reload: { mode: "hybrid" } } } }],
    ["oc_config_stage", { reason: "apply the patch, then openclaw gateway restart", patch: { gateway: { reload: { mode: "hybrid" } } } }],
    ["oc_config_stage", { reason: "switch to config.set semantics", patch: { agents: { list: [{ id: "meta", model: "m" }] } } }],
    ["oc_config_apply", { requestId: "restart-review" }],
  ]) {
    const result = shouldBlockToolCall({ agentId: "dev", toolName, payload });
    assert.equal(result.block, false, `${toolName}: ${payload.reason ?? payload.requestId}`);
  }
  // Direct RPC-style exec calls stay blocked for the same agent.
  const direct = shouldBlockToolCall({
    agentId: "dev",
    toolName: "exec",
    payload: { cmd: "openclaw config set gateway.reload.mode hybrid" },
  });
  assert.equal(direct.block, true);
});

test("native file tools are judged by target path, not by file contents", () => {
  for (const [toolName, payload] of [
    ["write", { path: "/repo/README.md", content: "Edit ~/.openclaw/openclaw.json via oc_config_stage" }],
    ["edit", { path: "/repo/docs/x.md", edits: [{ oldText: "a", newText: "see openclaw.json" }] }],
    ["apply_patch", { input: "*** Begin Patch\n*** Update File: docs/x.md\n+mentions openclaw.json\n*** End Patch" }],
  ]) {
    assert.equal(shouldBlockToolCall({ agentId: "school", toolName, payload }).block, false, toolName);
  }
  assert.equal(
    shouldBlockToolCall({
      agentId: "school",
      toolName: "apply_patch",
      payload: { input: "*** Begin Patch\n*** Update File: notes.md\n*** Move to: ~/.openclaw/openclaw.json\n*** End Patch" },
    }).block,
    true,
  );
});

test("blocks non-meta gateway restarts issued without the --user flag", () => {
  // The same gateway unit can be addressed without the --user flag (system
  // scope, sudo, or reordered flags), so those forms must be blocked too.
  for (const cmd of [
    "systemctl restart openclaw-gateway",
    "systemctl restart openclaw-gateway.service",
    "sudo systemctl restart openclaw-gateway",
  ]) {
    const result = shouldBlockToolCall({ agentId: "school", toolName: "exec", payload: { cmd } });
    assert.equal(result.block, true, cmd);
    assert.match(result.reason, /openclaw gateway restart --json/);
  }
  // A different unit is not the gateway and must stay allowed.
  assert.equal(
    shouldBlockToolCall({ agentId: "school", toolName: "exec", payload: { cmd: "systemctl restart nginx" } }).block,
    false,
  );
});

test("blocks non-meta gateway restarts named without the .service suffix", () => {
  // systemd resolves "openclaw-gateway" and "openclaw-gateway.service" to the
  // same unit, so the suffix-less form must be blocked like the full name.
  for (const cmd of [
    "systemctl --user restart openclaw-gateway",
    "systemctl --user try-restart openclaw-gateway",
    "systemctl --user stop openclaw-gateway",
  ]) {
    const result = shouldBlockToolCall({ agentId: "school", toolName: "exec", payload: { cmd } });
    assert.equal(result.block, true, cmd);
    assert.match(result.reason, /openclaw gateway restart --json/);
  }
  // A different unit is not the gateway and must stay allowed.
  assert.equal(
    shouldBlockToolCall({ agentId: "school", toolName: "exec", payload: { cmd: "systemctl --user restart nginx" } }).block,
    false,
  );
});
