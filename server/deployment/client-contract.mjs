// client-contract.mjs — the client launch contract: identities, environment
// overlays, version classification, and validators.
// Why: write access is gated behind proving a client's identity (Authenticode
// signer, or fingerprinted npm package) and version against an explicit
// per-client release gate — the one "launch" tuple shape every adapter trusts.
// Depends on: client-ids (canonical ID list), canonical-json (env hashing).
import { win32 } from 'node:path';

import { sha256Canonical } from './canonical-json.mjs';
import { CLIENT_IDS } from './client-ids.mjs';

export { CLIENT_IDS } from './client-ids.mjs';

const frozenVersions = versions => Object.freeze([...versions]);

export const CLIENT_NATIVE_IDENTITIES = Object.freeze({
  claude: Object.freeze({ executable: 'claude.exe', signer_name: 'Anthropic, PBC', args_prefix_length: 0 }),
  vscode: Object.freeze({ executable: 'Code.exe', signer_name: 'Microsoft Corporation', args_prefix_length: 1 }),
});

export const CLIENT_DISCOVERY_FAILURE_CODES = Object.freeze([
  'VERSION_PROBE_FAILED',
  'CLIENT_DISCOVERY_FAILED',
  'AMBIGUOUS_CLIENT_ENVIRONMENT',
  'AMBIGUOUS_CLIENT_INSTALLATION',
  'INSPECTION_LIMIT_EXCEEDED',
]);

export const NPM_RUNTIME_LIMITS = Object.freeze({
  max_packages: 2_048,
  max_entries: 32_768,
  max_files: 16_384,
  max_bytes: 1024 * 1024 * 1024,
});

export const RELEASE_GATES = Object.freeze({
  claude: Object.freeze({ versions: frozenVersions(['2.1.210']) }),
  codex: Object.freeze({ versions: frozenVersions(['0.144.4', '0.180.0']) }),
  gemini: Object.freeze({ versions: frozenVersions(['0.41.2']) }),
  vscode: Object.freeze({ versions: frozenVersions(['1.128.1', '1.150.0']) }),
});

export async function runActiveClientLaunch(context, evidence, callback) {
  if (!context || typeof context !== 'object'
    || !evidence || !CLIENT_IDS.includes(evidence.client_id)
    || !['native', 'protocol'].includes(evidence.kind)
    || typeof callback !== 'function') {
    const error = new Error('active client launch contract is invalid');
    error.code = 'INVALID_CLIENT_LAUNCH';
    throw error;
  }
  if (typeof context.withActiveClientLaunch === 'function') {
    return context.withActiveClientLaunch(evidence, callback);
  }
  await context.beforeActiveClientLaunch?.(evidence);
  return callback(Object.freeze({ assertPinned() {} }), context.launch ?? null);
}

const PACKAGE_IDS = Object.freeze({
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
  vscode: null,
});
const VSCODE_LAUNCH_OVERLAY = Object.freeze({ ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' });
const INHERITED_CLIENT_ENVIRONMENT_NAMES = new Set([
  'APPDATA',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COMSPEC',
  'ELECTRON_RUN_AS_NODE',
  'GEMINI_CLI_HOME',
  'GEMINI_CLI_TRUSTED_FOLDERS_PATH',
  'GEMINI_CLI_TRUST_WORKSPACE',
  'HOME',
  'LOCALAPPDATA',
  'PATH',
  'PATHEXT',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'VSCODE_DEV',
  'WINDIR',
]);
const SENSITIVE_CLIENT_ENVIRONMENT_NAMES = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_CLI_HOME',
  'GEMINI_CLI_TRUSTED_FOLDERS_PATH',
  'GEMINI_CLI_TRUST_WORKSPACE',
]);

export function isSensitiveClientEnvironmentName(name) {
  if (typeof name !== 'string') return false;
  const normalized = name.toUpperCase();
  return normalized.startsWith('UEMCP_')
    || normalized.startsWith('UNREAL_')
    || SENSITIVE_CLIENT_ENVIRONMENT_NAMES.has(normalized);
}

export function expectedClientLaunchOverlay(clientId) {
  if (!CLIENT_IDS.includes(clientId)) invalid('client launch overlay requires a known client ID');
  return clientId === 'vscode'
    ? Object.freeze({ ...VSCODE_LAUNCH_OVERLAY })
    : Object.freeze({});
}

export class ClientContractError extends Error {
  constructor(message, code = 'INVALID_CLIENT_LAUNCH') {
    super(message);
    this.name = 'ClientContractError';
    this.code = code;
  }
}

function invalid(message) {
  throw new ClientContractError(message);
}

export function readWindowsEnvironmentValue(env, name) {
  if (!env || typeof env !== 'object' || Array.isArray(env)
    || typeof name !== 'string' || name.trim() === '') {
    throw new ClientContractError('Windows environment lookup input is invalid', 'INVALID_CLIENT_ENVIRONMENT');
  }
  const normalizedName = name.toUpperCase();
  const matches = Object.entries(env).filter(([key, value]) => (
    key.toUpperCase() === normalizedName && value !== undefined && value !== null
  ));
  if (matches.length > 1) {
    throw new ClientContractError(`${normalizedName} has ambiguous case-variant definitions`, 'AMBIGUOUS_CLIENT_ENVIRONMENT');
  }
  return matches[0]?.[1];
}

export function mergeWindowsEnvironmentOverlay(env, overlay) {
  if (!env || typeof env !== 'object' || Array.isArray(env)
    || !overlay || typeof overlay !== 'object' || Array.isArray(overlay)) {
    throw new ClientContractError('Windows environment overlay input is invalid', 'INVALID_CLIENT_ENVIRONMENT');
  }
  const overlayNames = new Set();
  for (const key of Object.keys(overlay)) {
    const normalized = key.toUpperCase();
    if (overlayNames.has(normalized)) {
      throw new ClientContractError(`${normalized} has ambiguous overlay definitions`, 'AMBIGUOUS_CLIENT_ENVIRONMENT');
    }
    overlayNames.add(normalized);
  }
  return Object.fromEntries([
    ...Object.entries(env).filter(([key]) => !overlayNames.has(key.toUpperCase())),
    ...Object.entries(overlay),
  ]);
}

export function clientProcessEnvironment(env, overlay = {}) {
  const merged = mergeWindowsEnvironmentOverlay(env, overlay);
  return Object.fromEntries(Object.entries(merged).filter(([name]) => (
    INHERITED_CLIENT_ENVIRONMENT_NAMES.has(name.toUpperCase())
      || name.toUpperCase().startsWith('UEMCP_')
      || name.toUpperCase().startsWith('UNREAL_')
  )));
}

export function protocolProcessEnvironment(env, overlay = {}) {
  const parent = clientProcessEnvironment(env);
  return mergeWindowsEnvironmentOverlay(parent, overlay);
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value ?? '');
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export function classifySupportedVersion(clientId, version) {
  const gate = RELEASE_GATES[clientId];
  if (!gate) return 'known_unsupported';
  if (gate.versions.includes(version)) return 'release_gated';
  const parsed = parseVersion(version);
  if (!parsed) return 'known_unsupported';
  const newest = parseVersion(gate.versions.at(-1));
  return compareVersions(parsed, newest) > 0 ? 'unknown_newer' : 'known_unsupported';
}

function exactObject(value, expected) {
  if (!value || Array.isArray(value) || typeof value !== 'object') return false;
  const actualKeys = Object.keys(value).sort();
  const expectedKeys = Object.keys(expected).sort();
  return JSON.stringify(actualKeys) === JSON.stringify(expectedKeys)
    && expectedKeys.every(key => value[key] === expected[key]);
}

function exactKeys(value, required, optional = []) {
  if (!value || Array.isArray(value) || typeof value !== 'object') return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  return required.every(key => Object.hasOwn(value, key))
    && keys.every(key => allowed.has(key));
}

function validFileFingerprint(fingerprint) {
  const keys = [
    'requested_path',
    'canonical_path',
    'real_path',
    'exists',
    'kind',
    'link_kind',
    'link_count',
    'size',
    'sha256',
  ];
  return exactKeys(fingerprint, keys)
    && [fingerprint.requested_path, fingerprint.canonical_path, fingerprint.real_path].every(win32.isAbsolute)
    && fingerprint.exists === true
    && fingerprint.kind === 'file'
    && fingerprint.link_kind === 'none'
    && fingerprint.link_count === 1
    && Number.isSafeInteger(fingerprint.size)
    && fingerprint.size >= 0
    && /^[0-9a-f]{64}$/.test(fingerprint.sha256 ?? '');
}

function validAuthenticodeFingerprint(fingerprint, expectedSigner) {
  return exactKeys(fingerprint, ['status', 'signer_name', 'thumbprint'])
    && fingerprint.status === 'valid'
    && fingerprint.signer_name === expectedSigner
    && (fingerprint.thumbprint === null || /^[0-9A-F]{2,128}$/.test(fingerprint.thumbprint));
}

function pathIdentity(path) {
  return win32.resolve(path).toLowerCase();
}

function fingerprintMatchesPath(fingerprint, path) {
  const expected = pathIdentity(path);
  return [fingerprint.requested_path, fingerprint.canonical_path, fingerprint.real_path]
    .every(value => pathIdentity(value) === expected);
}

function isVsCodeCliTuple(command, cli) {
  const installRoot = win32.dirname(command);
  const relativeCli = win32.relative(installRoot, cli);
  const parts = relativeCli.split(win32.sep);
  return parts.length === 5
    && parts[0] !== ''
    && parts[0] !== '.'
    && parts[0] !== '..'
    && parts.slice(1).map(value => value.toLowerCase()).join('/') === 'resources/app/out/cli.js';
}

function validNpmRuntimeFingerprint(runtime, launch) {
  if (!runtime || Array.isArray(runtime) || typeof runtime !== 'object') return false;
  if (JSON.stringify(Object.keys(runtime).sort()) !== JSON.stringify([
    'entry_count',
    'file_count',
    'manifest_sha256',
    'max_bytes',
    'max_entries',
    'max_files',
    'max_packages',
    'package_count',
    'package_id',
    'resolution_root',
    'root',
    'total_bytes',
  ])) return false;
  if (!win32.isAbsolute(runtime.root)
    || !win32.isAbsolute(runtime.resolution_root)
    || runtime.package_id !== launch.package_id
    || !/^[0-9a-f]{64}$/.test(runtime.manifest_sha256 ?? '')
    || runtime.max_packages !== NPM_RUNTIME_LIMITS.max_packages
    || runtime.max_entries !== NPM_RUNTIME_LIMITS.max_entries
    || runtime.max_files !== NPM_RUNTIME_LIMITS.max_files
    || runtime.max_bytes !== NPM_RUNTIME_LIMITS.max_bytes
    || !Number.isSafeInteger(runtime.package_count)
    || !Number.isSafeInteger(runtime.entry_count)
    || !Number.isSafeInteger(runtime.file_count)
    || !Number.isSafeInteger(runtime.total_bytes)
    || runtime.package_count < 1
    || runtime.package_count > runtime.max_packages
    || runtime.entry_count < runtime.file_count
    || runtime.file_count < 1
    || runtime.total_bytes < 1
    || runtime.entry_count > runtime.max_entries
    || runtime.file_count > runtime.max_files
    || runtime.total_bytes > runtime.max_bytes) return false;
  const relativePackage = win32.relative(runtime.resolution_root, runtime.root);
  const relativeEntry = win32.relative(runtime.root, launch.args_prefix[0]);
  const expectedPackageRoot = win32.resolve(runtime.resolution_root, ...runtime.package_id.split('/'));
  return win32.resolve(runtime.root).toLowerCase() === expectedPackageRoot.toLowerCase()
    && relativePackage !== '..'
    && !relativePackage.startsWith(`..${win32.sep}`)
    && !win32.isAbsolute(relativePackage)
    && relativeEntry !== ''
    && relativeEntry !== '..'
    && !relativeEntry.startsWith(`..${win32.sep}`)
    && !win32.isAbsolute(relativeEntry);
}

export function validateClientLaunchContract(launch) {
  if (!launch || !CLIENT_IDS.includes(launch.client_id)) invalid('client launch ID is invalid');
  if (typeof launch.command !== 'string' || !win32.isAbsolute(launch.command) || !/\.exe$/i.test(launch.command)) {
    invalid('client launch command must be an absolute Windows executable');
  }
  if (!Array.isArray(launch.args_prefix) || launch.args_prefix.some(path => typeof path !== 'string' || !win32.isAbsolute(path))) {
    invalid('client launch argument prefix must contain absolute paths');
  }
  if (!['native', 'npm_package'].includes(launch.source)) invalid('client launch source is invalid');
  if (launch.source === 'npm_package') {
    if (launch.client_id === 'vscode'
      || launch.package_id !== PACKAGE_IDS[launch.client_id]
      || launch.args_prefix.length !== 1
      || win32.basename(launch.command).toLowerCase() !== 'node.exe') {
      invalid('npm client launch tuple is invalid');
    }
    if (!validNpmRuntimeFingerprint(launch.fingerprint?.runtime_tree, launch)) {
      invalid('npm client runtime fingerprint is invalid');
    }
  } else {
    const nativeIdentity = CLIENT_NATIVE_IDENTITIES[launch.client_id];
    if (!nativeIdentity
      || launch.package_id !== null
      || launch.fingerprint?.runtime_tree !== undefined
      || win32.basename(launch.command).toLowerCase() !== nativeIdentity.executable.toLowerCase()
      || launch.args_prefix.length !== nativeIdentity.args_prefix_length) {
      invalid('native client launch tuple is invalid');
    }
  }
  if (typeof launch.version !== 'string' || classifySupportedVersion(launch.client_id, launch.version) !== launch.compatibility) {
    invalid('client launch version classification is invalid');
  }
  if (launch.write_supported !== (launch.compatibility === 'release_gated')) invalid('client write support disagrees with its version gate');
  if (!launch.fingerprint || typeof launch.fingerprint !== 'object') invalid('client launch fingerprint is missing');
  if (launch.fingerprint.env_overlay_sha256 !== sha256Canonical(launch.env_overlay)) {
    invalid('client launch environment fingerprint is invalid');
  }
  if (launch.source === 'native'
    && !validAuthenticodeFingerprint(
      launch.fingerprint.authenticode,
      CLIENT_NATIVE_IDENTITIES[launch.client_id].signer_name,
    )) {
    invalid('native client signer fingerprint is invalid');
  }

  if (launch.client_id === 'vscode') {
    if (launch.source !== 'native' || !/Code\.exe$/i.test(launch.command)
      || launch.args_prefix.length !== 1 || !/cli\.js$/i.test(launch.args_prefix[0])
      || !isVsCodeCliTuple(launch.command, launch.args_prefix[0])
      || !exactObject(launch.env_overlay, expectedClientLaunchOverlay('vscode'))) {
      invalid('VS Code launch tuple is invalid');
    }
  } else if (!exactObject(launch.env_overlay, {})) {
    invalid('non-VS Code client launch cannot alter the environment');
  }
  return launch;
}

export function validatePublicClientLaunchContract(launch) {
  if (!exactKeys(launch, [
    'client_id',
    'command',
    'args_prefix',
    'package_id',
    'source',
    'version',
    'compatibility',
    'fingerprint',
    'write_supported',
  ])) {
    invalid('public client launch has invalid keys');
  }
  if (!launch.fingerprint || Array.isArray(launch.fingerprint) || typeof launch.fingerprint !== 'object') {
    invalid('public client launch fingerprint is invalid');
  }
  const overlay = expectedClientLaunchOverlay(launch.client_id);
  validateClientLaunchContract({
    ...launch,
    env_overlay: overlay,
    fingerprint: {
      ...launch.fingerprint,
      env_overlay_sha256: sha256Canonical(overlay),
    },
  });
  const fingerprintKeys = launch.source === 'npm_package'
    ? ['command', 'args_prefix', 'package_manifest', 'runtime_tree']
    : ['command', 'args_prefix', 'authenticode'];
  const optionalFingerprintKeys = launch.source === 'native' && launch.client_id === 'vscode'
    ? ['discovery_clue']
    : [];
  if (!exactKeys(launch.fingerprint, fingerprintKeys, optionalFingerprintKeys)
    || !validFileFingerprint(launch.fingerprint.command)
    || !fingerprintMatchesPath(launch.fingerprint.command, launch.command)
    || !Array.isArray(launch.fingerprint.args_prefix)
    || launch.fingerprint.args_prefix.length !== launch.args_prefix.length
    || !launch.fingerprint.args_prefix.every((fingerprint, index) => validFileFingerprint(fingerprint)
      && fingerprintMatchesPath(fingerprint, launch.args_prefix[index]))) {
    invalid('public client launch file fingerprints are invalid');
  }
  if (launch.source === 'npm_package') {
    if (!validFileFingerprint(launch.fingerprint.package_manifest)
      || !fingerprintMatchesPath(
        launch.fingerprint.package_manifest,
        win32.join(launch.fingerprint.runtime_tree.root, 'package.json'),
      )) {
      invalid('public npm client manifest fingerprint is invalid');
    }
  } else {
    const nativeIdentity = CLIENT_NATIVE_IDENTITIES[launch.client_id];
    if (!nativeIdentity
      || !validAuthenticodeFingerprint(launch.fingerprint.authenticode, nativeIdentity.signer_name)
      || (Object.hasOwn(launch.fingerprint, 'discovery_clue')
        && (!validFileFingerprint(launch.fingerprint.discovery_clue)
          || !fingerprintMatchesPath(
            launch.fingerprint.discovery_clue,
            win32.join(win32.dirname(launch.command), 'bin', 'code.cmd'),
          )))) {
      invalid('public native client fingerprint is invalid');
    }
  }
  return launch;
}
