// Every parameter tools.yaml declares for a plugin command must be read by the
// code that command runs. A declared parameter nobody reads is accepted and
// ignored, so the caller gets an answer to a different question.
//
// The scan is textual: it starts at the function registered for the command and
// follows calls to functions defined in the plugin, looking for TEXT("<name>").

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { TestRunner } from './test-helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'plugin', 'UEMCP', 'Source', 'UEMCP');
const t = new TestRunner('Declared tool parameters are read');

/** The text between the brace at `open` and its partner, skipping strings. */
function braceBody(text, open) {
  const token = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[{}]/g;
  token.lastIndex = open;
  let depth = 0;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    if (match[0] === '{') depth += 1;
    if (match[0] === '}' && --depth === 0) return text.slice(open, match.index + 1);
  }
  return '';
}

/** Comments mention functions and hold stray brackets, so they go before any matching. */
const withoutComments = text => text.replace(/"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, part => (part[0] === '"' ? part : ' '));

/** Function name to the bodies defined under it, over-approximating overloads. */
function functionBodies(sources) {
  const bodies = new Map();
  const definition = /\b(\w+)\s*\([^;{}]*\)\s*(?:const\s*)?(?:override\s*)?\{/g;
  for (const text of sources) {
    for (const match of text.matchAll(definition)) {
      if (/^(if|for|while|switch|catch|return)$/.test(match[1])) continue;
      const body = braceBody(text, match.index + match[0].length - 1);
      bodies.set(match[1], [...(bodies.get(match[1]) ?? []), body]);
    }
  }
  return bodies;
}

/** Command name to the source its registration runs: a function reference or a lambda. */
function registrations(sources) {
  const commands = new Map();
  for (const text of sources) {
    for (const match of text.matchAll(/\bRegister\(TEXT\("(\w+)"\),([^;]*);/g)) {
      // A command can be registered once per build configuration.
      commands.set(match[1], `${commands.get(match[1]) ?? ''}\n${match[2]}`);
    }
  }
  return commands;
}

/** A mention of the name that isn't a field the command writes into its reply. */
function readsName(text, name) {
  const mention = `TEXT("${name}")`;
  for (let at = text.indexOf(mention); at >= 0; at = text.indexOf(mention, at + 1)) {
    if (!/\bSet\w*Field\(\s*$/.test(text.slice(0, at))) return true;
  }
  return false;
}

function readsParameter(entry, name, bodies) {
  const seen = new Set();
  const pending = [entry];
  while (pending.length > 0) {
    const text = pending.pop();
    if (readsName(text, name)) return true;
    for (const [, word] of text.matchAll(/\b([A-Za-z_]\w*)\b/g)) {
      if (seen.has(word) || !bodies.has(word)) continue;
      seen.add(word);
      pending.push(...bodies.get(word));
    }
  }
  return false;
}

function check(name, fn) {
  try { fn(); t.assert(true, name); } catch (error) { t.assert(false, name, error.message); }
}

check('the scan follows helpers and lambdas, and notices an unread name', () => {
  const sample = [`
    void Helper(P Params) { if (Ready()) { Params->TryGetStringField(TEXT("deep"), Out); } }
    void HandleOne(P Params, R& Out) { Log(TEXT("}")); Helper(Params); }
    void Setup() { Registry.Register(TEXT("one"), &HandleOne); Registry.Register(TEXT("two"), [](auto& P) { Helper(P); }); }
    void Unrelated(P Params) { Params->TryGetStringField(TEXT("elsewhere"), Out); }`];
  const bodies = functionBodies(sample);
  const commands = registrations(sample);
  assert.equal(readsParameter(commands.get('one'), 'deep', bodies), true);
  assert.equal(readsParameter(commands.get('two'), 'deep', bodies), true);
  assert.equal(readsParameter(commands.get('one'), 'elsewhere', bodies), false);
  const reply = 'Out->SetNumberField(TEXT("width"), Size.X);';
  assert.equal(readsParameter(reply, 'width', bodies), false, 'a reply field is not a read');
  assert.equal(readsParameter(`${reply} Params->TryGetNumberField(TEXT("width"), W);`, 'width', bodies), true);
});

const sources = ['Private', 'Public'].flatMap(folder => readdirSync(join(SOURCE, folder))
  .filter(file => /\.(cpp|h)$/.test(file))
  .map(file => withoutComments(readFileSync(join(SOURCE, folder, file), 'utf8'))));
const bodies = functionBodies(sources);
const commands = registrations(sources);
const { toolsets } = yaml.load(readFileSync(join(ROOT, 'tools.yaml'), 'utf8'));

let compared = 0;
for (const [toolset, { tools }] of Object.entries(toolsets)) {
  check(`${toolset}: plugin commands read every declared parameter`, () => {
    const unread = [];
    for (const [name, tool] of Object.entries(tools ?? {})) {
      const entry = commands.get(tool.wire_type ?? name);
      if (!entry || tool.status === 'planned' || toolset === 'offline') continue;
      for (const parameter of Object.keys(tool.params ?? {})) {
        compared += 1;
        if (!readsParameter(entry, parameter, bodies)) unread.push(`${name}.${parameter}`);
      }
    }
    assert.deepEqual(unread, []);
  });
}
check('the scan covers the plugin surface', () => {
  assert.ok(compared > 200, `only ${compared} parameters compared`);
});

process.exit(t.summary());
