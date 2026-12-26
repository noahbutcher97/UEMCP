/**
 * Reads the real Claude Code user state (`.claude.json`) for the installed client contract.
 *
 * Every open Claude session writes this file, for example its plugin usage counters, so a whole-file hash changes
 * while nothing touches the registration. The digest here covers what an installer could change: MCP servers and their
 * approvals, for the user and for each project. It also covers any trace of the isolated test root, because a client
 * that escaped its isolated home records the folder it ran in. The other sections are hashed apart, so a caller can
 * name what else changed.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';

const MCP_FIELDS = Object.freeze([
  'mcpServers',
  'mcpContextUris',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers',
  'enableAllProjectMcpServers',
]);
const READ_ATTEMPTS = 20;
const RETRY_MS = 50;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function isEmpty(value) {
  if (value === undefined || value === null || value === false) return true;
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

// Empty fields are left out: opening a new folder in Claude adds a project entry with every field empty.
function protectedFields(record, fields) {
  return fields.filter(field => !isEmpty(record[field])).map(field => [field, record[field]]);
}

/** The text and parsed document, retrying while another process replaces the file. */
async function readState(path) {
  for (let attempt = 1; ; attempt += 1) {
    let text = null;
    try {
      text = await fs.readFile(path, 'utf8');
      return { text, document: JSON.parse(text) };
    } catch (error) {
      if (attempt >= READ_ATTEMPTS) {
        if (text !== null) return { text, document: null };
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
        throw error;
      }
      if (text === null && !['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error?.code)) {
        if (error?.code === 'ENOTDIR') return null;
        throw error;
      }
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, RETRY_MS));
  }
}

/**
 * @param {string} path the real `.claude.json`
 * @param {string} isolationMarker text that occurs only in the isolated test root's path
 * @returns {Promise<{digest: string, sections: Record<string, string>}>} digest covers the protected fields. A file that
 * isn't a JSON object is hashed whole, so it can't pass unnoticed.
 */
export async function readClaudeUserStateGuard(path, isolationMarker) {
  if (typeof isolationMarker !== 'string' || isolationMarker.length < 8) throw new Error('isolation marker is too short to be unique');
  const state = await readState(path);
  if (!state) return { digest: 'absent', sections: {} };
  const leaked = state.text.toLowerCase().includes(isolationMarker.toLowerCase());
  if (!isRecord(state.document)) return { digest: `unparsed:${sha256(state.text)}:${leaked}`, sections: {} };
  const projects = isRecord(state.document.projects) ? state.document.projects : {};
  const rows = {
    user: protectedFields(state.document, MCP_FIELDS),
    projects: Object.keys(projects).sort()
      .map(name => [name, isRecord(projects[name]) ? protectedFields(projects[name], MCP_FIELDS) : [['invalid', projects[name]]]])
      .filter(([, fields]) => fields.length > 0),
    leaked,
  };
  return {
    digest: `claude-user-state:${sha256(JSON.stringify(rows))}`,
    sections: Object.fromEntries(Object.entries(state.document).map(([name, value]) => [name, sha256(JSON.stringify(value))])),
  };
}

/** Names of the top-level sections that differ. Never their values. */
export function changedClaudeSections(before, after) {
  return [...new Set([...Object.keys(before.sections), ...Object.keys(after.sections)])]
    .filter(name => before.sections[name] !== after.sections[name])
    .sort();
}
