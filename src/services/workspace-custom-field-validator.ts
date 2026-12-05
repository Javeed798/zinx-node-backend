import { ValidationError } from '../errors/validation-error.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { CustomFieldEntity, CustomFieldType } from './workspace-settings.types.js';

export type CustomFieldValues = Record<string, unknown>;

export class WorkspaceCustomFieldValidator {
  constructor(private readonly sql: UnitOfWork) {}

  async validate(
    workspaceId: string,
    entity: CustomFieldEntity,
    values: CustomFieldValues | undefined,
  ): Promise<CustomFieldValues> {
    if (values === undefined) {
      return {};
    }

    const defs = await this.sql.read((tx) =>
      tx.query<{
        key: string;
        label: string;
        fieldType: CustomFieldType;
        required: boolean;
        options: string[];
      }>(
        `SELECT key, label, field_type AS "fieldType", required, options
           FROM core_workspace_custom_fields
          WHERE workspace_id = $1 AND entity = $2`,
        [workspaceId, entity],
      ),
    );

    if (defs.length === 0) {
      if (Object.keys(values).length > 0) {
        throw new ValidationError({ customFields: 'Custom fields are not configured for this record type' });
      }
      return {};
    }

    const allowed = new Map(defs.map((def) => [def.key, def]));
    const output: CustomFieldValues = {};

    for (const [key, raw] of Object.entries(values)) {
      const def = allowed.get(key);
      if (def === undefined) {
        throw new ValidationError({ [`customFields.${key}`]: 'Unknown custom field' });
      }
      output[key] = this.coerceValue(def, raw);
    }

    for (const def of defs) {
      if (!def.required) continue;
      const value = output[def.key];
      if (value === undefined || value === null || value === '') {
        throw new ValidationError({ [`customFields.${def.key}`]: `${def.label} is required` });
      }
    }

    return output;
  }

  private coerceValue(
    def: { fieldType: CustomFieldType; options: string[]; label: string },
    raw: unknown,
  ): unknown {
    switch (def.fieldType) {
      case 'boolean':
        if (typeof raw === 'boolean') return raw;
        if (raw === 'true' || raw === '1') return true;
        if (raw === 'false' || raw === '0') return false;
        throw new ValidationError({ field: `${def.label} must be true or false` });
      case 'number': {
        const num = typeof raw === 'number' ? raw : Number(raw);
        if (!Number.isFinite(num)) {
          throw new ValidationError({ field: `${def.label} must be a number` });
        }
        return num;
      }
      case 'date': {
        const text = String(raw);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
          throw new ValidationError({ field: `${def.label} must be YYYY-MM-DD` });
        }
        return text;
      }
      case 'url': {
        const text = String(raw).trim();
        try {
          // eslint-disable-next-line no-new
          new URL(text);
        } catch {
          throw new ValidationError({ field: `${def.label} must be a valid URL` });
        }
        return text;
      }
      case 'select': {
        const text = String(raw).trim();
        if (!def.options.includes(text)) {
          throw new ValidationError({ field: `${def.label} must be one of the configured options` });
        }
        return text;
      }
      default:
        return String(raw).trim();
    }
  }
}
