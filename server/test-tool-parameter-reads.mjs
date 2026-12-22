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

/** Function name to the bodies defined under it and the source each came from. */
function functionBodies(sources) {
  const bodies = new Map();
  const definition = /\b(\w+)\s*\([^;{}]*\)\s*(?:const\s*)?(?:override\s*)?\{/g;
  for (const text of sources) {
    for (const match of text.matchAll(definition)) {
      if (/^(if|for|while|switch|catch|return)$/.test(match[1])) continue;
      const body = braceBody(text, match.index + match[0].length - 1);
      bodies.set(match[1], [...(bodies.get(match[1]) ?? []), { body, source: text }]);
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
      const earlier = commands.get(match[1])?.body ?? '';
      commands.set(match[1], { body: `${earlier}\n${match[2]}`, source: text });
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

/**
 * The plugin functions a piece of code calls or takes the address of. A
 * definition in the same file wins, because files reuse helper names in their
 * anonymous namespaces. A member call is followed only there: elsewhere,
 * `Editor->GetWidth()` usually is an engine method that shares the name.
 */
function calledFunctions({ body, source }, bodies) {
  const called = [];
  for (const match of body.matchAll(/(->|\.|&(?:\w+::)*)?\s*\b([A-Za-z_]\w*)\b(?=\s*(\(|<[^;(){}]*>\s*\()?)/g)) {
    const [, prefix = '', name, call] = match;
    if (!call && !prefix.startsWith('&')) continue;
    const found = bodies.get(name) ?? [];
    const local = found.filter(entry => entry.source === source);
    const member = prefix === '->' || prefix === '.';
    called.push(...(local.length > 0 || member ? local : found));
  }
  return called;
}

function readsParameter(entry, name, bodies) {
  const seen = new Set();
  const pending = [entry];
  while (pending.length > 0) {
    const code = pending.pop();
    if (seen.has(code)) continue;
    seen.add(code);
    if (readsName(code.body, name)) return true;
    pending.push(...calledFunctions(code, bodies));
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
  assert.equal(readsParameter({ body: reply }, 'width', bodies), false, 'a reply field is not a read');
  assert.equal(readsParameter({ body: `${reply} Params->TryGetNumberField(TEXT("width"), W);` }, 'width', bodies), true);
});

/** Command table and function bodies of a set of plugin sources. */
const scan = texts => ({ bodies: functionBodies(texts), commands: registrations(texts) });

const sources = ['Private', 'Public'].flatMap(folder => readdirSync(join(SOURCE, folder))
  .filter(file => /\.(cpp|h)$/.test(file))
  .map(file => withoutComments(readFileSync(join(SOURCE, folder, file), 'utf8'))));
const { bodies, commands } = scan(sources);
const { toolsets } = yaml.load(readFileSync(join(ROOT, 'tools.yaml'), 'utf8'));

// The server sends these under another name, so the plugin reads that one.
const SENT_AS = { 'spawn_blueprint_actor.name': 'actor_name' };

let compared = 0;
for (const [toolset, { tools }] of Object.entries(toolsets)) {
  check(`${toolset}: plugin commands read every declared parameter`, () => {
    const unread = [];
    for (const [name, tool] of Object.entries(tools ?? {})) {
      const entry = commands.get(tool.wire_type ?? name);
      if (!entry || tool.status === 'planned' || toolset === 'offline') continue;
      for (const parameter of Object.keys(tool.params ?? {})) {
        compared += 1;
        const sent = SENT_AS[`${name}.${parameter}`] ?? parameter;
        if (!readsParameter(entry, sent, bodies)) unread.push(`${name}.${parameter}`);
      }
    }
    assert.deepEqual(unread, []);
  });
}
check('a screenshot size nobody reads is noticed, although other handlers read theirs', () => {
  for (const name of ['width', 'height']) {
    const read = new RegExp(`\\w+->TryGetNumberField\\(TEXT\\("${name}"\\)[^;]*;`, 'g');
    const cut = scan(sources.map(text => {
      const at = text.indexOf('void HandleGetViewportScreenshot(');
      return at < 0 ? text : text.slice(0, at) + text.slice(at).replace(read, '');
    }));
    assert.equal(readsParameter(commands.get('get_viewport_screenshot'), name, bodies), true);
    assert.equal(readsParameter(cut.commands.get('get_viewport_screenshot'), name, cut.bodies), false, name);
  }
});
check('the scan covers the plugin surface', () => {
  assert.ok(compared > 200, `only ${compared} parameters compared`);
});

process.exit(t.summary());
