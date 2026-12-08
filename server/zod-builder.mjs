// zod-builder.mjs — Build Zod schemas from tools.yaml param definitions.
//
// Extracted from server.mjs so unit tests can exercise the schema builder
// without triggering server.mjs's top-level main() side-effect.
//
// Wire-protocol note (F-1): number types use z.coerce.number() because
// some MCP client wrappers stringify typed params during transit. Without
// coercion, a caller passing { limit: 5 } would arrive as { limit: "5" } and
// fail Zod validation. Booleans get the same tolerance by meaning, not by JS
// truthiness: z.coerce.boolean() would turn the stringified "false" into true,
// silently inverting every boolean such a client sends as false.
//
// Wire-protocol note (F-1.5): array and object types use z.preprocess + JSON.parse
// for the same reason — some wrappers JSON-stringify typed containers during
// transit (e.g. { property_names: ["AbilityTags"] } arrives as
// { property_names: "[\"AbilityTags\"]" }). Malformed JSON falls through as
// a string so Zod produces a clean "expected array/object, got string" error
// rather than a cryptic SyntaxError leaking from preprocess.

import { z } from 'zod';

// "true"/"1" and "false"/"0"/"" from a stringifying client mean what they say.
// Any other string is left for z.boolean() to reject rather than guessed at.
function booleanFromWire(val) {
  if (typeof val === 'number' && (val === 0 || val === 1)) return val === 1;
  if (typeof val !== 'string') return val;
  const text = val.trim().toLowerCase();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0' || text === '') return false;
  return val;
}

function jsonPreprocessOrPassthrough(val) {
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return val;
  }
}

export function buildZodSchema(params) {
  if (!params || Object.keys(params).length === 0) {
    return {};
  }

  const schema = {};
  for (const [name, def] of Object.entries(params)) {
    let field;
    switch (def.type) {
      case 'string':
        field = z.string();
        break;
      case 'string|integer':
        field = z.union([z.string(), z.number().int().positive()]);
        break;
      case 'integer':
      case 'number':
        field = z.coerce.number();
        break;
      case 'boolean':
        field = z.preprocess(booleanFromWire, z.boolean());
        break;
      case 'array':
        field = z.preprocess(
          jsonPreprocessOrPassthrough,
          z.array(def.items === 'string' ? z.string() : z.any())
        );
        break;
      case 'object':
        field = z.preprocess(
          jsonPreprocessOrPassthrough,
          z.record(z.any())
        );
        break;
      default:
        field = z.any();
    }

    if (def.describe || def.description) {
      field = field.describe(def.describe || def.description || '');
    }

    if (!def.required) {
      field = field.optional();
      if (def.default !== undefined) {
        field = field.default(def.default);
      }
    }

    // A boolean sent as null is not set: the default applies, and a required
    // boolean is still missing. Outside the default so the default sees undefined.
    if (def.type === 'boolean') {
      field = z.preprocess(val => (val === null ? undefined : val), field);
    }

    schema[name] = field;
  }
  return schema;
}
