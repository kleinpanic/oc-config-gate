import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMergePatch } from "../dist/merge.js";
import { validateMergedConfig } from "../dist/validate.js";

test("a base config that never had a section is not reported as removed", () => {
  // README usage example: a gateway.reload patch on a config with no `plugins` key.
  const before = {
    agents: { list: [{ id: "meta", model: "gpt-5.5" }] },
    gateway: { reload: { mode: "hybrid" } },
  };
  const after = applyMergePatch(before, { gateway: { reload: { debounceMs: 300 } } });

  const result = validateMergedConfig(before, after);

  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});

test("a section the patch actually deletes is still reported", () => {
  const before = { agents: { list: [] }, plugins: { allow: ["oc-config-gate"] } };
  const after = applyMergePatch(before, { plugins: null });

  const result = validateMergedConfig(before, after);

  assert.equal(result.ok, false);
  assert.match(result.errors.join("; "), /plugins.*was removed/);
});
