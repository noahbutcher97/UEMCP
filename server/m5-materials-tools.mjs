// M5 materials toolset — material creation on TCP:55558.
//
// Ships 2 not-shipped tools per docs/handoffs/m5-animation-materials.md:
//   create_material, create_material_instance
//
// set_material_parameter is RC-routed per D101 (ii) — see rc-tools.mjs
// (DELEGATE_EXECS) for that handler. The 2 shipped reads
// (list_material_parameters via rc-tools.mjs FULL-RC, get_material_graph
// via menhance-tcp-tools.mjs FULL-TCP under M-enhance D77) are NOT
// duplicated here.

import { z } from 'zod';

// ── Wire-type map (populated by initM5MaterialsTools from tools.yaml) ──
let M5_MATERIALS_WIRE_MAP = {};

export function initM5MaterialsTools(toolsData) {
  M5_MATERIALS_WIRE_MAP = {};
  const toolset = toolsData?.toolsets?.materials;
  if (!toolset?.tools) return;
  for (const [name, def] of Object.entries(toolset.tools)) {
    if (def.wire_type) {
      M5_MATERIALS_WIRE_MAP[name] = def.wire_type;
    }
  }
}

// Kinds and settings match MaterialExpressionSettings.cpp, which says which setting belongs to which kind.
const EXPRESSION_KINDS = [
  'Constant', 'Constant2Vector', 'Constant3Vector', 'Constant4Vector',
  'Add', 'Subtract', 'Multiply', 'Divide', 'Min', 'Max', 'LinearInterpolate', 'Clamp', 'Power',
  'Saturate', 'OneMinus', 'Abs', 'Frac', 'Floor', 'Normalize', 'DotProduct', 'CrossProduct', 'AppendVector', 'ComponentMask',
  'Sine', 'Time', 'VertexColor', 'Fresnel', 'Panner', 'TextureCoordinate',
  'ScalarParameter', 'VectorParameter', 'StaticSwitchParameter',
  'TextureObject', 'TextureSample', 'TextureSampleParameter2D',
  'FunctionInput', 'FunctionOutput', 'FunctionCall',
];
const MATERIAL_PROPERTIES = [
  'EmissiveColor', 'BaseColor', 'Roughness', 'Metallic', 'Specular', 'Normal', 'Opacity', 'OpacityMask',
  'AmbientOcclusion', 'WorldPositionOffset', 'SubsurfaceColor',
];
const float = z.number().finite().min(-3.402823466e38).max(3.402823466e38);
const channel = z.union([z.boolean(), float]).optional();
const revision = z.string().regex(/^[a-fA-F0-9]{40}$/);
const position = z.array(z.number().finite().min(-1e6).max(1e6)).length(2).optional().describe('[x, y] in the material editor');
const settings = z.object({
  name: z.string().min(1).max(128).optional().describe('Parameters, FunctionInput and FunctionOutput; required when creating them'),
  value: z.union([z.boolean(), float, z.array(float).min(3).max(4)]).optional()
    .describe('Constant and ScalarParameter: number. Constant3Vector: [r,g,b]. Constant4Vector and VectorParameter: [r,g,b,a]. StaticSwitchParameter: boolean'),
  const_a: float.optional(), const_b: float.optional(), const_alpha: float.optional().describe('LinearInterpolate'),
  r: channel.describe('Constant2Vector: number. ComponentMask: boolean'), g: channel, b: channel, a: channel,
  min: float.optional().describe('Clamp, ScalarParameter'), max: float.optional(),
  exponent: float.optional().describe('Power, Fresnel'), base_reflect_fraction: float.optional().describe('Fresnel'),
  period: float.optional().describe('Sine'), speed_x: float.optional().describe('Panner'), speed_y: float.optional(),
  coordinate_index: z.number().int().min(0).max(7).optional().describe('TextureCoordinate'), u_tiling: float.optional(), v_tiling: float.optional(),
  texture: z.string().min(1).optional().describe('Texture asset path'),
  sampler_type: z.string().min(1).optional().describe('Color, Normal, Masks, LinearColor and so on; follows the texture when omitted'),
  group: z.string().min(1).max(128).optional(), sort_priority: z.number().int().optional(),
  input_type: z.string().min(1).optional().describe('FunctionInput: Scalar (default), Vector2, Vector3, Vector4, Texture2D, StaticBool and so on'),
  preview_value: z.array(float).length(4).optional().describe('FunctionInput'), use_preview_as_default: z.boolean().optional().describe('FunctionInput: makes the input optional'),
  description: z.string().max(1024).optional(),
}).strict();

// ── Schemas ────────────────────────────────────────────────────
export const M5_MATERIALS_SCHEMAS = {

  create_material_function: {
    description: 'Create an unsaved regular material function. UEMCP 1.0.24+. Rejects existing destinations. Asset allocation is not undoable; subsequent expression edits are transactional.',
    schema: { asset_path: z.string().regex(/^\/Game\/(?:[A-Za-z0-9_]+\/)*[A-Za-z0-9_]+$/) },
    isReadOp: false,
  },
  create_material_expression: {
    description: 'Add a node to a closed material or material function: constants, maths, texture samples, parameters, typed function inputs and outputs, and function calls. Read get_material_graph with representation:source for expected_revision and pins. Undoable; no compile/save.',
    schema: {
      asset_path: z.string().min(1), expected_revision: z.string().regex(/^[a-fA-F0-9]{40}$/),
      kind: z.enum(EXPRESSION_KINDS), settings: settings.optional(), position,
      function_path: z.string().min(1).optional().describe('FunctionCall: the material function to call'),
      name: z.string().min(1).max(128).optional().describe('Same as settings.name'),
      value: float.optional().describe('Same as settings.value'),
      const_a: float.optional(), const_b: float.optional(),
    }, isReadOp: false,
  },
  set_material_expression: {
    description: 'Change the settings or position of one node in a closed material or material function. Renaming a function input or output keeps callers connected; changing input_type needs allow_interface_change when the function has callers. Undoable; no compile/save.',
    schema: {
      asset_path: z.string().min(1), expected_revision: revision, expression_id: z.string().uuid(),
      settings: settings.optional(), position, allow_interface_change: z.boolean().optional(),
    }, isReadOp: false,
  },
  delete_material_expression: {
    description: 'Delete one node and its connections from a closed material or material function. A function input or output with callers needs allow_interface_change. Undoable; no compile/save.',
    schema: {
      asset_path: z.string().min(1), expected_revision: revision, expression_id: z.string().uuid(), allow_interface_change: z.boolean().optional(),
    }, isReadOp: false,
  },
  disconnect_material_input: {
    description: 'Remove the connection into one node input (to_expression_id and input_name) or one material property. Undoable; no compile/save.',
    schema: {
      asset_path: z.string().min(1), expected_revision: revision,
      to_expression_id: z.string().uuid().optional(), input_name: z.string().min(1).optional(), property: z.enum(MATERIAL_PROPERTIES).optional(),
    }, isReadOp: false,
  },
  connect_material_expressions: {
    description: 'Connect same-owner expression GUIDs with explicit output index and input name from source readback. Names use FName matching. Existing connection requires replace:true. Undoable; no compile/save.',
    schema: {
      asset_path: z.string().min(1), expected_revision: z.string().regex(/^[a-fA-F0-9]{40}$/),
      from_expression_id: z.string().uuid(), output_index: z.number().int().min(0),
      to_expression_id: z.string().uuid(), input_name: z.string().min(1), replace: z.boolean().optional(),
    }, isReadOp: false,
  },
  connect_material_property: {
    description: 'Connect an expression to an active Surface material property. Explicit replacement; Undoable, no compile/save. Requires fresh source expected_revision.',
    schema: {
      asset_path: z.string().min(1), expected_revision: z.string().regex(/^[a-fA-F0-9]{40}$/),
      from_expression_id: z.string().uuid(), output_index: z.number().int().min(0),
      property: z.enum(MATERIAL_PROPERTIES), replace: z.boolean().optional(),
    }, isReadOp: false,
  },
  update_material_graph: {
    description: 'Propagate function changes or request material compilation. No save. Not an Undo boundary: propagation can affect dependents. Close material/function editors first. Poll get_material_compile_status on consumer; consumer_required is not compilation success.',
    schema: { asset_path: z.string().min(1), expected_revision: z.string().regex(/^[a-fA-F0-9]{40}$/) }, isReadOp: false,
  },
  get_material_compile_status: {
    description: 'Uncached current consumer material compilation state: not_requested, stale, pending, complete, error, unavailable. Reports feature level, shader platform and errors. Functions require a consumer; absence of errors alone is not success.',
    schema: { asset_path: z.string().min(1) }, isReadOp: true,
  },

  create_material: {
    description: 'Create a UMaterial asset with specified domain and blend mode. Domain: Surface|DeferredDecal|LightFunction|Volume|PostProcess|UI|RuntimeVirtualTexture. BlendMode: Opaque|Masked|Translucent|Additive|Modulate|AlphaComposite|AlphaHoldout. Unknown values return UNKNOWN_DOMAIN / UNKNOWN_BLEND_MODE.',
    schema: {
      name:       z.string().describe('New material asset name'),
      path:       z.string().optional().describe('Package path (default /Game/Materials)'),
      domain:     z.string().optional().describe('Material domain (default Surface)'),
      blend_mode: z.string().optional().describe('Blend mode (default Opaque)'),
    },
    isReadOp: false,
  },

  create_material_instance: {
    description: 'Create a UMaterialInstanceConstant from a parent UMaterial or UMaterialInstanceConstant. Parent path accepts either bare /Game/... or doubled object-path form.',
    schema: {
      name:        z.string().describe('New MIC asset name'),
      parent_path: z.string().describe('Parent material/MIC path'),
      path:        z.string().optional().describe('Package path (default /Game/Materials)'),
    },
    isReadOp: false,
  },
};

/**
 * Execute an M5 materials tool against TCP:55558.
 * set_material_parameter is NOT here — it's an RC delegate in rc-tools.mjs.
 */
export async function executeM5MaterialsTool(toolName, args, connectionManager) {
  const def = M5_MATERIALS_SCHEMAS[toolName];
  if (!def) {
    return {
      status: 'error',
      code: 'not_implemented',
      error: `M5 tool '${toolName}' not yet shipped (stub from M5-PREP)`,
    };
  }

  const validated = z.object(def.schema).parse(args);
  const typeString = M5_MATERIALS_WIRE_MAP[toolName] || toolName;

  try {
    return await connectionManager.send('tcp-55558', typeString, validated,
      { skipCache: true, ...(toolName === 'update_material_graph' ? { timeoutMs: 30000 } : {}) });
  } catch (error) {
    // The MCP registration boundary renders Error.message. Preserve native
    // rejection codes there as well as on the Error object for recovery.
    if (typeof error.code === 'string') error.message = `[${error.code}] ${error.message}`;
    throw error;
  }
}

export function getM5MaterialsToolDefs() {
  return M5_MATERIALS_SCHEMAS;
}
