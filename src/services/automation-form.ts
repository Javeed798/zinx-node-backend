import type { WorkflowGraph } from '../dtos/automation.schema.js';

export type FormFieldDef = {
  name: string;
  label?: string;
  type?: 'text' | 'email' | 'number' | 'textarea';
  required?: boolean;
};

export function findFormTriggerNode(graph: WorkflowGraph) {
  for (const raw of graph.nodes ?? []) {
    const data = (raw.data ?? {}) as Record<string, unknown>;
    const nodeType = String(data.nodeType ?? raw.type ?? '');
    if (nodeType === 'trigger.form') {
      return { nodeId: raw.id, data };
    }
  }
  return null;
}

export function formFieldsFromTrigger(data: Record<string, unknown>): FormFieldDef[] {
  if (!Array.isArray(data.fields)) return [];
  return data.fields
    .map((f) => {
      if (!f || typeof f !== 'object') return null;
      const row = f as Record<string, unknown>;
      const name = typeof row.name === 'string' ? row.name.trim() : '';
      if (!name) return null;
      return {
        name,
        label: typeof row.label === 'string' ? row.label : name,
        type:
          row.type === 'email' || row.type === 'number' || row.type === 'textarea'
            ? row.type
            : 'text',
        required: row.required === true,
      } satisfies FormFieldDef;
    })
    .filter((f) => f !== null) as FormFieldDef[];
}

export function validateFormSubmission(
  fields: FormFieldDef[],
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = payload[field.name];
    if (raw === undefined || raw === null || raw === '') {
      if (field.required) throw new Error(`Field "${field.label ?? field.name}" is required`);
      continue;
    }
    if (field.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`Field "${field.label ?? field.name}" must be a number`);
      out[field.name] = n;
      continue;
    }
    if (field.type === 'email') {
      const s = String(raw).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
        throw new Error(`Field "${field.label ?? field.name}" must be a valid email`);
      }
      out[field.name] = s;
      continue;
    }
    out[field.name] = typeof raw === 'string' ? raw : String(raw);
  }
  return out;
}

export function graphUsesTriggerType(graph: WorkflowGraph, triggerType: string): boolean {
  return (graph.nodes ?? []).some((n) => {
    const data = (n.data ?? {}) as Record<string, unknown>;
    return String(data.nodeType ?? n.type ?? '') === triggerType;
  });
}
