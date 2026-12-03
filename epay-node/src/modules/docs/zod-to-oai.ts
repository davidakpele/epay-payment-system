/**
 * Minimal Zod v4 -> OpenAPI 3.0 JSON Schema converter.
 *
 * zod-to-json-schema only handles Zod v3 (returns {} for v4).
 * This converter works directly off the _def internals of Zod v4,
 * which changed the typeName key to `type` and moved enum values to `entries`.
 */

import type { ZodTypeAny } from "zod";

type JsonSchema = Record<string, unknown>;

// Unwrap wrapping types (optional, nullable, default, transform, branded...)
function unwrap(def: Record<string, unknown>): Record<string, unknown> {
  const inner = def["innerType"] as { _def?: Record<string, unknown> } | undefined;
  if (inner?._def) return inner._def as Record<string, unknown>;
  return def;
}

export function zodToOpenApi(schema: ZodTypeAny): JsonSchema {
  const def = (schema as unknown as { _def: Record<string, unknown> })._def;
  if (!def) return {};
  const kind = def["type"] as string | undefined;

  switch (kind) {
    case "string": return buildString(def);
    case "number": return buildNumber(def);
    case "bigint": return { type: "integer", format: "int64" };
    case "boolean": return { type: "boolean" };
    case "date": return { type: "string", format: "date-time" };
    case "null": return { type: "null" as never };
    case "undefined": return {};
    case "any": case "unknown": return {};

    case "literal": {
      const v = def["value"];
      const t = typeof v;
      return {
        type: t === "number" ? "number" : t === "boolean" ? "boolean" : "string",
        enum: [v],
      };
    }

    case "enum": {
      const entries = def["entries"] as Record<string, unknown> | undefined;
      return {
        type: "string",
        enum: entries ? Object.values(entries) : [],
      };
    }

    case "nativeEnum": {
      const vals = def["values"] as Record<string, unknown> | undefined;
      return {
        type: "string",
        enum: vals ? Object.values(vals) : [],
      };
    }

    case "array": {
      const element = (def["element"] ?? def["type"]) as ZodTypeAny | undefined;
      return {
        type: "array",
        items: element ? zodToOpenApi(element) : {},
      };
    }

    case "tuple": {
      const items = (def["items"] as ZodTypeAny[] | undefined) ?? [];
      return {
        type: "array",
        items: items.length === 1 ? zodToOpenApi(items[0]) : { oneOf: items.map(zodToOpenApi) },
        minItems: items.length,
        maxItems: items.length,
      };
    }

    case "object": {
      const shape = def["shape"] as Record<string, ZodTypeAny> | undefined;
      if (!shape) return { type: "object" };
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [key, field] of Object.entries(shape)) {
        properties[key] = zodToOpenApi(field as ZodTypeAny);
        const fieldDef = (field as unknown as { _def: Record<string, unknown> })._def;
        const fieldKind = fieldDef?.["type"] as string | undefined;
        if (fieldKind !== "optional" && fieldKind !== "default") {
          required.push(key);
        }
      }
      const result: JsonSchema = { type: "object", properties };
      if (required.length) result["required"] = required;
      return result;
    }

    case "record": {
      const valueType = def["valueType"] as ZodTypeAny | undefined;
      return {
        type: "object",
        additionalProperties: valueType ? zodToOpenApi(valueType) : true,
      };
    }

    case "union": {
      const options = def["options"] as ZodTypeAny[] | undefined;
      if (!options?.length) return {};
      const schemas = options.map(zodToOpenApi);
      // Flatten optional-style unions (T | undefined) -> just T
      const nonNull = schemas.filter((s) => !("type" in s && s["type"] === "null") && Object.keys(s).length > 0);
      return nonNull.length === 1 ? nonNull[0] : { oneOf: nonNull };
    }

    case "discriminatedUnion": {
      const opts = (def["options"] ?? def["optionsMap"]) as ZodTypeAny[] | Map<unknown, ZodTypeAny> | undefined;
      const arr = opts instanceof Map ? Array.from(opts.values()) : opts ?? [];
      return { oneOf: (arr as ZodTypeAny[]).map(zodToOpenApi) };
    }

    case "intersection": {
      const left = def["left"] as ZodTypeAny;
      const right = def["right"] as ZodTypeAny;
      return { allOf: [zodToOpenApi(left), zodToOpenApi(right)] };
    }

    case "optional": {
      const inner = def["innerType"] as ZodTypeAny | undefined;
      return inner ? zodToOpenApi(inner) : {};
    }

    case "nullable": {
      const inner = def["innerType"] as ZodTypeAny | undefined;
      if (!inner) return {};
      const innerSchema = zodToOpenApi(inner);
      return { ...innerSchema, nullable: true };
    }

    case "default": {
      const inner = def["innerType"] as ZodTypeAny | undefined;
      const defaultVal = def["defaultValue"];
      const base = inner ? zodToOpenApi(inner) : {};
      const dv = typeof defaultVal === "function" ? (defaultVal as () => unknown)() : defaultVal;
      return dv !== undefined ? { ...base, default: dv } : base;
    }

    case "transform":
    case "preprocess":
    case "pipeline":
    case "branded":
    case "catch":
    case "readonly": {
      const inner = (def["schema"] ?? def["innerType"]) as ZodTypeAny | undefined;
      return inner ? zodToOpenApi(inner) : {};
    }

    case "promise": {
      const inner = def["type"] as ZodTypeAny | undefined;
      return inner ? zodToOpenApi(inner) : {};
    }

    case "function": return {};
    case "nan": return { type: "number" };

    default:
      return {};
  }
}

function buildString(def: Record<string, unknown>): JsonSchema {
  const s: JsonSchema = { type: "string" };
  const checks = def["checks"] as Array<Record<string, unknown>> | undefined;
  if (!checks?.length) return s;
  for (const c of checks) {
    switch (c["kind"]) {
      case "email": s["format"] = "email"; break;
      case "url": s["format"] = "uri"; break;
      case "uuid": s["format"] = "uuid"; break;
      case "cuid": s["format"] = "cuid"; break;
      case "regex": s["pattern"] = (c["regex"] as RegExp)?.source; break;
      case "min": s["minLength"] = c["value"]; break;
      case "max": s["maxLength"] = c["value"]; break;
      case "length": s["minLength"] = c["value"]; s["maxLength"] = c["value"]; break;
      case "startsWith": s["pattern"] = `^${c["value"]}`; break;
      case "endsWith": s["pattern"] = `${c["value"]}$`; break;
      case "includes": s["pattern"] = String(c["value"]); break;
      case "datetime": s["format"] = "date-time"; break;
      case "date": s["format"] = "date"; break;
      case "time": s["format"] = "time"; break;
    }
  }
  return s;
}

function buildNumber(def: Record<string, unknown>): JsonSchema {
  const n: JsonSchema = { type: "number" };
  const checks = def["checks"] as Array<Record<string, unknown>> | undefined;
  if (!checks?.length) return n;
  for (const c of checks) {
    switch (c["kind"]) {
      case "int": n["type"] = "integer"; break;
      case "min":
      case "gte": n["minimum"] = c["value"]; break;
      case "gt": n["exclusiveMinimum"] = c["value"]; break;
      case "max":
      case "lte": n["maximum"] = c["value"]; break;
      case "lt": n["exclusiveMaximum"] = c["value"]; break;
      case "multipleOf": n["multipleOf"] = c["value"]; break;
      case "finite": break;
    }
  }
  return n;
}

void unwrap;
