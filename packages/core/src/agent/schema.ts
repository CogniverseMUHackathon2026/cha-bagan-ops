// A tiny hand-written schema validator (no libraries). Returns a list of problems; empty = valid.

export type Schema =
  | { type: "string"; minLength?: number; maxLength?: number; pattern?: RegExp; enum?: readonly string[] }
  | { type: "number"; min?: number; max?: number; integer?: boolean }
  | { type: "boolean" }
  | { type: "array"; items: Schema; minItems?: number; maxItems?: number }
  | {
      type: "object";
      properties: Record<string, Schema>;
      required?: readonly string[];
      additionalProperties?: boolean;
    };

export function validate(value: unknown, schema: Schema, path = "$"): string[] {
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") return [`${path}: expected string`];
      const p: string[] = [];
      if (schema.minLength !== undefined && value.length < schema.minLength) p.push(`${path}: shorter than ${schema.minLength}`);
      if (schema.maxLength !== undefined && value.length > schema.maxLength) p.push(`${path}: longer than ${schema.maxLength}`);
      if (schema.pattern && !schema.pattern.test(value)) p.push(`${path}: does not match ${schema.pattern}`);
      if (schema.enum && !schema.enum.includes(value)) p.push(`${path}: must be one of ${schema.enum.join(", ")}`);
      return p;
    }
    case "number": {
      if (typeof value !== "number" || Number.isNaN(value)) return [`${path}: expected number`];
      const p: string[] = [];
      if (schema.integer && !Number.isInteger(value)) p.push(`${path}: expected integer`);
      if (schema.min !== undefined && value < schema.min) p.push(`${path}: below ${schema.min}`);
      if (schema.max !== undefined && value > schema.max) p.push(`${path}: above ${schema.max}`);
      return p;
    }
    case "boolean":
      return typeof value === "boolean" ? [] : [`${path}: expected boolean`];
    case "array": {
      if (!Array.isArray(value)) return [`${path}: expected array`];
      const p: string[] = [];
      if (schema.minItems !== undefined && value.length < schema.minItems) p.push(`${path}: needs at least ${schema.minItems} item(s)`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) p.push(`${path}: at most ${schema.maxItems} item(s)`);
      value.forEach((v, i) => p.push(...validate(v, schema.items, `${path}[${i}]`)));
      return p;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${path}: expected object`];
      const obj = value as Record<string, unknown>;
      const p: string[] = [];
      for (const key of schema.required ?? []) {
        if (obj[key] === undefined) p.push(`${path}.${key}: required`);
      }
      for (const [key, v] of Object.entries(obj)) {
        const sub = schema.properties[key];
        if (!sub) {
          if (schema.additionalProperties === false) p.push(`${path}.${key}: not allowed`);
          continue;
        }
        if (v === undefined) continue;
        p.push(...validate(v, sub, `${path}.${key}`));
      }
      return p;
    }
  }
}

const str: Schema = { type: "string", minLength: 1, maxLength: 4000 };
const strList = (min = 0): Schema => ({ type: "array", items: str, minItems: min, maxItems: 50 });

export const ATTRIBUTION_SCHEMA: Schema = {
  type: "object",
  additionalProperties: false,
  required: [
    "object_kind", "object_name", "field", "previous_value", "current_value", "change_event",
    "mechanism", "evidence_ids", "ruled_out", "unknowns", "intent_reading", "narrative",
  ],
  properties: {
    declined: { type: "boolean" },
    object_kind: str,
    object_name: str,
    field: str,
    previous_value: { type: "string", maxLength: 200 },
    current_value: { type: "string", maxLength: 200 },
    change_event: str,
    mechanism: str,
    evidence_ids: strList(3),
    ruled_out: strList(1),
    unknowns: strList(0),
    intent_reading: str,
    narrative: str,
    related_changes: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["field", "previous_value", "current_value"],
        properties: { field: str, previous_value: { type: "string" }, current_value: { type: "string" } },
      },
    },
  },
};

export const DECLINED_SCHEMA: Schema = {
  type: "object",
  additionalProperties: false,
  required: ["declined", "missing_evidence"],
  properties: {
    declined: { type: "boolean" },
    missing_evidence: strList(1),
    narrative: str,
  },
};

export const PLAN_SCHEMA = (ladderKinds: readonly string[]): Schema => ({
  type: "object",
  additionalProperties: false,
  required: ["actions"],
  properties: {
    summary: str,
    actions: {
      type: "array",
      minItems: 1,
      maxItems: 7,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["ladder_level", "kind", "target", "rationale"],
        properties: {
          ladder_level: { type: "number", integer: true, min: 1, max: 7 },
          kind: { type: "string", enum: ladderKinds },
          target: str,
          field: str,
          to_value: { type: "string", maxLength: 200 },
          rationale: str,
        },
      },
    },
  },
});
