// gas toolset: gameplay ability and gameplay effect Blueprints over TCP:55558.
import { z } from 'zod';

const assetPath = z.string().min(7).max(512).regex(/^\/Game\/[^.\s]+$/).describe('Exact /Game package name');
const parentClass = z.string().min(2).max(512).regex(/^\/(?:Script|Game)\//).optional()
  .describe('/Script class, /Game Blueprint, or the class path a read returns, of the same kind; default is the engine base class');
const tag = z.string().min(1).max(256);
const tags = z.array(tag).max(64);
const row = shape => z.object(shape).strict();
const requirements = row({ require: tags.optional(), ignore: tags.optional() });
const effectPath = z.string().min(7).max(512).nullable();
const finite = z.number().finite();

const AbilitySettings = row({
  asset_tags: tags.optional().describe('Tags that identify this ability'),
  cancel_abilities_with_tags: tags.optional(),
  block_abilities_with_tags: tags.optional(),
  activation_owned_tags: tags.optional().describe('Given to the owner while active'),
  activation_required_tags: tags.optional(),
  activation_blocked_tags: tags.optional(),
  source_required_tags: tags.optional(),
  source_blocked_tags: tags.optional(),
  target_required_tags: tags.optional(),
  target_blocked_tags: tags.optional(),
  instancing_policy: z.string().max(128).optional().describe('InstancedPerActor, InstancedPerExecution or NonInstanced'),
  net_execution_policy: z.string().max(128).optional().describe('LocalPredicted, LocalOnly, ServerInitiated or ServerOnly'),
  cost_effect: effectPath.optional().describe('Gameplay effect Blueprint path, or null to clear'),
  cooldown_effect: effectPath.optional().describe('Gameplay effect Blueprint path, or null to clear'),
});

const EffectSettings = row({
  duration_policy: z.enum(['Instant', 'Infinite', 'HasDuration']).optional(),
  duration: finite.positive().optional().describe('Seconds; needs HasDuration'),
  period: finite.min(0).optional().describe('Seconds between executions; 0 for none'),
  modifiers: z.array(row({
    attribute: z.string().min(3).max(512).describe('AttributeSetClass.Attribute, or /Script/Module.AttributeSetClass.Attribute'),
    operation: z.string().min(1).max(128).describe('Engine name: Additive, Multiplicitive, Division or Override, and the newer ones of this engine'),
    magnitude: finite.optional().describe('Give this or set_by_caller'),
    set_by_caller: tag.optional().describe('Tag whose magnitude the caller supplies'),
  })).max(64).optional().describe('Replaces every modifier'),
  cues: z.array(row({ tags, min_level: finite.min(0).optional(), max_level: finite.min(0).optional() })).max(64).optional()
    .describe('Replaces every gameplay cue'),
  asset_tags: tags.optional().describe('Tags that identify this effect'),
  granted_tags: tags.optional().describe('Given to the target while active'),
  blocked_ability_tags: tags.optional(),
  application_requirements: requirements.optional().describe('Target tags needed to apply'),
  ongoing_requirements: requirements.optional().describe('Target tags needed to stay switched on'),
  removal_requirements: requirements.optional().describe('Target tags that remove the effect'),
  stacking_type: z.string().max(128).optional().describe('None, AggregateBySource or AggregateByTarget'),
  stack_limit: z.number().int().min(0).max(1_000_000).optional().describe('0 for no limit'),
});



export const GAMEPLAY_ABILITY_SCHEMAS = {
  get_gameplay_asset: {
    structuredErrors: true,
    description: 'Read a live gameplay ability or gameplay effect Blueprint: tags, policies, cost and cooldown, or duration, modifiers, cues, stacking and components, with the engine validation messages.',
    schema: { asset_path: assetPath },
    isReadOp: true,
  },
  create_gameplay_ability: {
    structuredErrors: true,
    description: 'Create an unsaved gameplay ability Blueprint with tags, policies, cost and cooldown. Refuses an existing asset. Use save_asset for persistence.',
    schema: { asset_path: assetPath, parent_class: parentClass, settings: AbilitySettings.optional() },
    isReadOp: false,
  },
  create_gameplay_effect: {
    structuredErrors: true,
    description: 'Create an unsaved gameplay effect Blueprint with duration, period, modifiers, tags, cues and stacking. Refuses an existing asset. Use save_asset for persistence.',
    schema: { asset_path: assetPath, parent_class: parentClass, settings: EffectSettings.optional() },
    isReadOp: false,
  },
  modify_gameplay_ability: {
    structuredErrors: true,
    description: 'Change the settings of a gameplay ability Blueprint. All settings apply or none do, as one Undo step. Compile and save separately.',
    schema: { asset_path: assetPath, settings: AbilitySettings.describe('Only the settings given here change') },
    isReadOp: false,
  },
  modify_gameplay_effect: {
    structuredErrors: true,
    description: 'Change the settings of a gameplay effect Blueprint. All settings apply or none do, as one Undo step. Lists such as modifiers and cues are replaced whole. Compile and save separately.',
    schema: { asset_path: assetPath, settings: EffectSettings.describe('Only the settings given here change') },
    isReadOp: false,
  },
};

export async function executeGameplayAbilityTool(toolName, args, connectionManager) {
  const def = GAMEPLAY_ABILITY_SCHEMAS[toolName];
  if (!def) throw new Error(`Unknown gameplay ability tool: ${toolName}`);
  // Undo and the asset editor change these Blueprints without passing through the cache.
  return connectionManager.send('tcp-55558', toolName, z.object(def.schema).strict().parse(args),
    { skipCache: true, ...(def.isReadOp ? {} : { timeoutMs: 30_000 }) });
}

export const getGameplayAbilityToolDefs = () => GAMEPLAY_ABILITY_SCHEMAS;
