import { createHash } from 'node:crypto';
import { parsePropertyReadBuffer, savedAssetReadError } from './offline-core.mjs';
import { readInspectionSource } from './saved-inspection-snapshot.mjs';
import { Cursor, parseSummary, PKG_FILTER_EDITOR_ONLY, PKG_UNVERSIONED_PROPERTIES } from './uasset-parser.mjs';
import { followChooserTables } from './chooser-table-references.mjs';

function editorSummary(bytes, path) {
  const summary = parseSummary(new Cursor(bytes));
  if (summary.packageFlags & (0x200 | PKG_UNVERSIONED_PROPERTIES | PKG_FILTER_EDITOR_ONLY)) {
    throw new Error('Direct inspection requires a versioned editor package with editor data.');
  }
  if (summary.packageName && summary.packageName !== 'None' && summary.packageName !== path) {
    throw new Error('Saved package identity differs from the requested asset path.');
  }
  return summary;
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

const ORDINARY_PACKAGE_ROUTE = ". This tool reads only Control Rig graphs and Chooser tables. To list any package's imports and dependencies, use list_asset_imports.";

/**
 * A caller who points this tool at an ordinary asset usually wants its
 * dependencies. Say where those are, keeping the error code; a real rig whose
 * model version is unsupported keeps its message unchanged.
 */
function routeOrdinaryPackage(error, ctx, kind) {
  const ordinaryRig = kind === 'rigvm' && error.code === 'UNSUPPORTED_RIGVM_LAYOUT'
    && !ctx.imports.some(entry => entry.objectName === '/Script/RigVMDeveloper' || entry.classPackage === '/Script/RigVMDeveloper');
  if (ordinaryRig || error.code === 'NOT_CHOOSER_TABLE') error.message += ORDINARY_PACKAGE_ROUTE;
  return error;
}

export async function readPackageInspection(projectRoot, args, checkAttachment = () => {}) {
  if (args.max_pins !== undefined && (args.kind !== 'rigvm' || !Number.isInteger(args.max_pins) ||
      args.max_pins < 1 || args.max_pins > 4096)) throw new Error('max_pins requires rigvm and an integer from 1 to 4096.');
  if (args.graph_path !== undefined && args.kind !== 'rigvm') throw new Error('graph_path requires rigvm.');
  let bytes;
  try {
    bytes = await readInspectionSource(projectRoot, args);
  } catch (error) {
    throw savedAssetReadError(error, args.asset_path);
  }
  checkAttachment();
  const summary = editorSummary(bytes, args.asset_path);
  const ctx = parsePropertyReadBuffer(bytes);
  const source_sha256 = digest(bytes);
  let payload;
  if (args.kind === 'rigvm') {
    const { inspectRawRigVM } = await import('./rigvm-package.mjs');
    try { payload = inspectRawRigVM(ctx, args); }
    catch (error) { throw routeOrdinaryPackage(error, ctx, args.kind); }
  } else {
    const { openChooserPackage } = await import('./raw-chooser-inspection.mjs');
    let root;
    try { root = openChooserPackage(ctx, args.asset_path); }
    catch (error) { throw routeOrdinaryPackage(error, ctx, args.kind); }
    const packages = new Map([[args.asset_path, root]]);
    const hashes = new Map([[args.asset_path, source_sha256]]);
    let remaining = 64 * 1024 * 1024 - bytes.length;
    payload = await followChooserTables(root(), async (asset_path, objectPath) => {
      checkAttachment();
      try {
        if (!packages.has(asset_path)) {
          const data = await readInspectionSource(projectRoot, { kind: 'chooser', asset_path }, remaining);
          remaining -= data.length;
          editorSummary(data, asset_path);
          packages.set(asset_path, openChooserPackage(parsePropertyReadBuffer(data), asset_path));
          hashes.set(asset_path, digest(data));
        }
        return packages.get(asset_path)(objectPath);
      } catch (cause) {
        const chooserReferenceIssue = cause.code === 'ENOENT' ? 'missing_chooser_package' : 'unavailable_chooser_reference';
        throw Object.assign(new Error(chooserReferenceIssue, { cause }), { chooserReferenceIssue });
      }
    });
    if (hashes.size > 1) {
      payload.source_packages = [];
      for (const [asset_path, hash] of hashes) {
        checkAttachment();
        if (digest(await readInspectionSource(projectRoot, { kind: 'chooser', asset_path })) !== hash) {
          throw new Error('A contributing Chooser package changed during inspection. Retry the read.');
        }
        payload.source_packages.push({ asset_path, source_sha256: hash });
      }
    }
  }
  checkAttachment();
  return {
    ...payload,
    origin: 'raw_package',
    source_sha256,
    package_version: summary.fileVersionUE5,
  };
}
