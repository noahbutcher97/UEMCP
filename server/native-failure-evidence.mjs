// Local, opt-in first-failure evidence. The editor's own crash context binds a
// report to the spawned PID. A pre-launch inventory excludes PID reuse.
import { createHash } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, readSync, readdirSync, statfsSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const crashName = /^UECC-Windows-[0-9a-f]{32}_\d{4,}$/i;
const streamLimit = 64 * 1024;
const newFile = { flag: 'wx', mode: 0o600 };

function regularPath(path) {
  for (let p = resolve(path); ; p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`linked path: ${p}`);
    if (dirname(p) === p) break;
  }
  return path;
}

function crashDirs(root) {
  regularPath(root);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && crashName.test(entry.name))
    .map(entry => join(root, entry.name));
}

export function configureFailureEvidence(dir, command, reportDir) {
  dir = resolve(dir);
  if (command.args.some(arg => /^-abslog=/i.test(arg))) throw new Error('--failure-evidence-dir owns -abslog; omit the extra override');
  if (resolve(command.args.find(arg => /^-reportexportpath=/i.test(arg)).split('=').slice(1).join('=')) !== resolve(reportDir)) {
    throw new Error('--failure-evidence-dir requires the effective ReportExportPath to match --report-dir');
  }
  command.args.push(`-abslog=${join(dir, 'editor.log')}`);
}

export function prepareFailureEvidence(dir, command) {
  dir = resolve(dir);
  const project = command.args[0];
  const userDirArg = command.args.find(arg => /^-userdir=/i.test(arg));
  const saveBases = [dirname(project)];
  if (userDirArg) saveBases.push(resolve(dirname(project), userDirArg.slice(userDirArg.indexOf('=') + 1)));
  const roots = [...new Set(saveBases.map(base => resolve(base, 'Saved/Crashes')))];
  const previous = new Set(roots.flatMap(crashDirs));
  regularPath(dir);
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir, { mode: 0o700 }); // Exclusive reservation: a retry cannot replace the first receipt.
  return { dir, roots, previous, log: join(dir, 'editor.log') };
}

function saveJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', newFile);
}

export function recordNativeLaunch(capture, { command, reportDir, started, filter, engineRoot, pluginDll }) {
  const buildPath = join(engineRoot, 'Engine/Build/Build.version');
  const engine = existsSync(buildPath) ? JSON.parse(readFileSync(buildPath, 'utf8').replace(/^\uFEFF/, '')) : null;
  saveJson(join(capture.dir, 'launch.json'), {
    schemaVersion: 1, startedAt: new Date(started).toISOString(), command, filter, engine,
    fullCrashDumpRequested: command.args.some(arg => /^-fullcrashdump(?:always)?$/i.test(arg)),
    reportDir, pluginDll, crashRoots: capture.roots,
  });
}

function copyArtifact(source, destination) {
  regularPath(source);
  const stat = lstatSync(source);
  if (!stat.isFile()) throw new Error(`not a regular file: ${source}`);
  const space = statfsSync(dirname(destination), { bigint: true });
  if (space.bavail * space.bsize < BigInt(stat.size)) throw new Error(`insufficient space for ${stat.size} bytes`);
  copyFileSync(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  const fd = openSync(destination, 'r');
  try {
    const hash = createHash('sha256'), buf = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0, count;
    while ((count = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, count));
      bytes += count;
    }
    return { source, file: basename(destination), bytes, sha256: hash.digest('hex') };
  } finally { closeSync(fd); }
}

function tag(xml, name) {
  return xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];
}

function matchedCrash(dir, project, pid) {
  const xmlPath = regularPath(join(dir, 'CrashContext.runtime-xml'));
  const stat = lstatSync(xmlPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4 * 1024 * 1024) return null;
  const input = readFileSync(xmlPath);
  const xml = input.toString(input[0] === 0xff && input[1] === 0xfe ? 'utf16le' : 'utf8');
  if (!Number.isSafeInteger(pid) || pid <= 0 || tag(xml, 'ProcessId') !== String(pid)
    || tag(xml, 'CrashGUID') !== basename(dir) || tag(xml, 'GameName') !== 'UE-' + basename(project, '.uproject')
    || tag(xml, 'ExecutableName')?.toLowerCase() !== 'unrealeditor-cmd'
    || !['Crash', 'Assert', 'GPUCrash', 'OutOfMemory'].includes(tag(xml, 'CrashType'))) return null;
  return { origin: dir, guid: basename(dir), type: tag(xml, 'CrashType'), engineVersion: tag(xml, 'EngineVersion'), dumpMode: tag(xml, 'CrashDumpMode') };
}

function inspectDump(path) {
  const fd = openSync(path, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    function bytes(at, size) {
      if (at + size > fileSize) throw new Error('truncated minidump record');
      const buf = Buffer.alloc(size);
      if (readSync(fd, buf, 0, size, at) !== size) throw new Error('short minidump read');
      return buf;
    }
    const header = bytes(0, 32);
    if (header.toString('ascii', 0, 4) !== 'MDMP') throw new Error('missing minidump signature');
    const flags = header.readBigUInt64LE(24);
    const result = { flags: '0x' + flags.toString(16), fullMemoryFlag: Boolean(flags & 2n), modules: [] };
    const streams = header.readUInt32LE(8);
    if (streams > 1024) throw new Error('invalid minidump stream count');
    const directory = bytes(header.readUInt32LE(12), streams * 12);
    for (let i = 0; i < directory.length; i += 12) {
      if (directory.readUInt32LE(i) !== 4) continue; // MINIDUMP_MODULE_LIST
      const rva = directory.readUInt32LE(i + 8);
      const count = bytes(rva, 4).readUInt32LE();
      if (count > 16384 || 4 + count * 108 > directory.readUInt32LE(i + 4)) throw new Error('invalid minidump module count');
      const modules = bytes(rva + 4, count * 108);
      for (let j = 0; j < modules.length; j += 108) {
        const nameRva = modules.readUInt32LE(j + 20);
        const size = bytes(nameRva, 4).readUInt32LE();
        if (size > 65536) throw new Error('invalid minidump module name size');
        const name = basename(bytes(nameRva + 4, size).toString('utf16le').replaceAll('\\', '/'));
        if (!/^UnrealEditor(?:-Cmd\.exe|-(?:Core|CoreUObject|UEMCP)\.dll)$/i.test(name)) continue;
        const module = { name, timeDateStamp: modules.readUInt32LE(j + 16), imageSize: modules.readUInt32LE(j + 8) };
        if (modules.readUInt32LE(j + 76) >= 24) {
          const cv = bytes(modules.readUInt32LE(j + 80), 24);
          if (cv.toString('ascii', 0, 4) === 'RSDS') {
            // GUID layout stores Data1, Data2 and Data3 little-endian.
            const guid = [cv.readUInt32LE(4).toString(16).padStart(8, '0'), cv.readUInt16LE(8).toString(16).padStart(4, '0'),
              cv.readUInt16LE(10).toString(16).padStart(4, '0'), cv.toString('hex', 12, 14), cv.toString('hex', 14, 20)];
            module.pdbGuid = guid.join('-');
            module.pdbAge = cv.readUInt32LE(20);
          }
        }
        result.modules.push(module);
      }
    }
    return result;
  } finally { closeSync(fd); }
}

export function recordNativeFailure(capture, { result, exitCode, problems, project, pluginDll, reportDir }) {
  const receipt = { schemaVersion: 1, completedAt: new Date().toISOString(), exitCode, problems,
    process: { pid: result.pid ?? null, status: result.status, exitCode: result.exitCode, signal: result.signal ?? null },
    editorLog: existsSync(capture.log) ? basename(capture.log) : null, streams: {}, crashes: [], warnings: [] };
  for (const name of ['stdout', 'stderr']) {
    const bytes = Buffer.from(result[name] ?? '');
    const tail = bytes.subarray(Math.max(0, bytes.length - streamLimit));
    const file = name + '.tail';
    writeFileSync(join(capture.dir, file), tail, newFile);
    receipt.streams[name] = { file, bytes: tail.length, omittedCapturedBytes: bytes.length - tail.length, discardedByRunner: result[name + 'DiscardedBytes'] ?? 0 };
  }
  const preserve = (source, dir, artifacts) => {
    try { artifacts.push(copyArtifact(source, join(dir, basename(source)))); }
    catch (error) { receipt.warnings.push(`Retain original ${source}: ${error.message}`); }
  };
  receipt.reportArtifacts = [];
  for (const name of ['index.json', 'execution-evidence.json']) {
    const path = join(reportDir, name);
    if (existsSync(path)) preserve(path, capture.dir, receipt.reportArtifacts);
  }
  for (const root of capture.roots) {
    try {
      for (const dir of crashDirs(root)) {
        if (capture.previous.has(dir)) continue;
        const crash = matchedCrash(dir, project, result.pid);
        if (!crash) continue;
        const dest = join(capture.dir, crash.guid);
        mkdirSync(dest);
        crash.artifacts = [];
        receipt.crashes.push(crash);
        preserve(join(dir, 'CrashContext.runtime-xml'), dest, crash.artifacts);
        preserve(join(dir, 'UEMinidump.dmp'), dest, crash.artifacts);
        const dump = join(dest, 'UEMinidump.dmp');
        if (crash.artifacts.some(record => record.file === 'UEMinidump.dmp')) {
          try { crash.minidump = inspectDump(dump); }
          catch (error) { receipt.warnings.push(`Preserved dump needs inspection: ${error.message}`); }
        }
        const crashLog = join(dir, basename(project, '.uproject') + '.log');
        if (existsSync(crashLog)) preserve(crashLog, dest, crash.artifacts);
      }
    } catch (error) { receipt.warnings.push(`Crash inventory incomplete at ${root}: ${error.message}`); }
  }
  if (receipt.crashes.length) {
    receipt.pluginArtifacts = [];
    preserve(pluginDll, capture.dir, receipt.pluginArtifacts);
    preserve(pluginDll.replace(/\.dll$/i, '.pdb'), capture.dir, receipt.pluginArtifacts);
  }
  saveJson(join(capture.dir, 'failure.json'), receipt);
}
