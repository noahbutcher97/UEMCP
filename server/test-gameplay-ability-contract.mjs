import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { z } from 'zod';
import { TestRunner } from './test-helpers.mjs';
import { executeGameplayAbilityTool, getGameplayAbilityToolDefs } from './gameplay-ability-tools.mjs';
import { getToolRequirement } from './tool-requirements.mjs';

const t = new TestRunner('Gameplay ability authoring contracts');
const data = yaml.load(readFileSync(new URL('../tools.yaml', import.meta.url), 'utf8'));
const defs = getGameplayAbilityToolDefs();
const ability = {
  asset_path: '/Game/Test/GA_Dash', parent_class: '/Script/GameplayAbilities.GameplayAbility',
  settings: { asset_tags: ['Ability.Dash'], instancing_policy: 'InstancedPerActor', cooldown_effect: '/Game/Test/GE_Cooldown', cost_effect: null },
};
const effect = {
  asset_path: '/Game/Test/GE_Burn',
  settings: {
    duration_policy: 'HasDuration', duration: 4, period: 0.5, stacking_type: 'AggregateByTarget', stack_limit: 3,
    modifiers: [{ attribute: 'TestSet.Health', operation: 'Additive', magnitude: -5 }, { attribute: 'TestSet.Health', operation: 'Additive', set_by_caller: 'Data.Damage' }],
    cues: [{ tags: ['GameplayCue.Burn'], max_level: 2 }], granted_tags: ['State.Burning'],
    ongoing_requirements: { ignore: ['State.Wet'] },
  },
};
for (const [name, args, requirement, timeoutMs] of [
  ['get_gameplay_asset', { asset_path: '/Game/Test/GE_Burn' }, 'live_read', undefined],
  ['create_gameplay_ability', ability, 'live_mutation', 30_000],
  ['create_gameplay_effect', effect, 'live_mutation', 30_000],
  ['modify_gameplay_ability', { asset_path: ability.asset_path, settings: ability.settings }, 'live_mutation', 30_000],
  ['modify_gameplay_effect', { asset_path: effect.asset_path, settings: effect.settings }, 'live_mutation', 30_000],
]) {
  try {
    const sent = [];
    await executeGameplayAbilityTool(name, args, { send: async (...params) => { sent.push(params); return { ok: true }; } });
    assert.deepEqual(sent[0].slice(0, 3), ['tcp-55558', name, args]);
    assert.equal(sent[0][3].timeoutMs, timeoutMs);
    assert.equal(sent[0][3].skipCache, true);
    assert.equal(getToolRequirement(name, 'gas', data.toolsets.gas.tools[name]), requirement);
    assert.equal(defs[name].description, data.toolsets.gas.tools[name].description);
    t.assert(true, `${name} keeps its arguments, transport, timeout, requirement class and description`);
  } catch (error) { t.assert(false, name, error.stack); }
}
const accepts = (name, args) => z.object(defs[name].schema).strict().safeParse(args).success;
const withSettings = settings => ({ asset_path: effect.asset_path, settings });
for (const [label, name, args] of [
  ['an engine asset', 'modify_gameplay_effect', { ...effect, asset_path: '/Engine/GE' }],
  ['missing settings', 'modify_gameplay_effect', { asset_path: effect.asset_path }],
  ['an unknown setting', 'modify_gameplay_effect', withSettings({ damage: 5 })],
  ['an ability setting on an effect', 'modify_gameplay_effect', withSettings({ cost_effect: null })],
  ['a zero duration', 'modify_gameplay_effect', withSettings({ duration: 0 })],
  ['a non-finite period', 'modify_gameplay_effect', withSettings({ period: Infinity })],
  ['a fractional stack limit', 'modify_gameplay_effect', withSettings({ stack_limit: 1.5 })],
  ['a modifier without an operation', 'modify_gameplay_effect', withSettings({ modifiers: [{ attribute: 'A.B', magnitude: 1 }] })],
  ['more than 64 modifiers', 'modify_gameplay_effect', withSettings({ modifiers: Array(65).fill(effect.settings.modifiers[0]) })],
  ['an unknown modifier field', 'modify_gameplay_effect', withSettings({ modifiers: [{ ...effect.settings.modifiers[0], curve: 'X' }] })],
  ['a relative parent class', 'create_gameplay_ability', { ...ability, parent_class: 'GameplayAbility' }],
]) t.assert(!accepts(name, args), `${name} refuses ${label}`);
try {
  await assert.rejects(() => executeGameplayAbilityTool('create_gameplay_effect', effect, {
    send: async () => { throw Object.assign(new Error('Enable the plugin'), { code: 'GAMEPLAY_ABILITIES_DISABLED' }); },
  }), error => error.code === 'GAMEPLAY_ABILITIES_DISABLED');
  t.assert(true, 'a native refusal keeps its code');
} catch (error) { t.assert(false, 'a native refusal keeps its code', error.stack); }
process.exit(t.summary());
