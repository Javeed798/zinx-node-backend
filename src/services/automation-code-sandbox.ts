import vm from 'node:vm';

import type { RunJson } from './automation-node-ops.js';

/** Run user snippet with `json` and `items` in scope; must return a plain object. */
export function runAutomationCode(code: string, json: RunJson, items: unknown[]): RunJson {
  const trimmed = code.trim();
  if (!trimmed) return { ...json };
  const sandbox: {
    json: RunJson;
    items: unknown[];
    result: RunJson | null;
  } = {
    json: { ...json },
    items,
    result: null,
  };
  vm.createContext(sandbox);
  const wrapped = `
    result = (function(json, items) {
      ${trimmed}
    })(json, items);
  `;
  vm.runInContext(wrapped, sandbox, { timeout: 250, displayErrors: true });
  const out = sandbox.result;
  if (out === null || typeof out !== 'object' || Array.isArray(out)) {
    throw new Error('Code step must return a plain object');
  }
  return out as RunJson;
}
