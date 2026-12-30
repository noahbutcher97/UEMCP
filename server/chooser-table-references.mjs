// Unreal prints the first subobject after a colon and deeper outers after dots.
const segment = '[\\p{L}\\p{N}_-]+';
const nestedSegment = segment + '(?: +' + segment + ')*';
export const validNestedSegment = new RegExp('^' + nestedSegment + '$', 'u');
const objectName = new RegExp('^(/Game/(?:' + segment + '/)*(' + segment + '))\\.(' + segment +
  ')(?::' + nestedSegment + '(?:\\.' + nestedSegment + ')*)?$', 'u');
const nested = '/Script/Chooser.NestedChooser';
const external = '/Script/Chooser.EvaluateChooser';

export function chooserPackagePath(path) {
  if (typeof path !== 'string' || path.length > 512) return null;
  const match = path.match(objectName);
  return match && match[0] === path && match[2] === match[3] ? match[1] : null;
}

export function rootChooserPath(assetPath) {
  return assetPath + '.' + assetPath.split('/').at(-1);
}

export async function readLiveChooser(send, params) {
  const reply = await send(params);
  const root = reply?.result;
  if (!Array.isArray(root?.rows)) return reply;
  // ConnectionManager freezes transport data. Traversal annotates a caller-owned copy.
  const graph = await followChooserTables(structuredClone(root), async (asset_path, object_path) => {
    let response;
    try {
      response = await send({ ...params, asset_path, object_path });
    } catch (error) {
      if (!['ASSET_NOT_FOUND', 'INVALID_CHOOSER_REFERENCE', 'UNSUPPORTED_CHOOSER_LAYOUT'].includes(error.code)) throw error;
      throw Object.assign(error, { chooserReferenceIssue: 'unavailable_chooser_reference' });
    }
    if (response?.status !== 'success' || !Array.isArray(response.result?.rows)) {
      throw new Error('The editor could not verify the referenced table');
    }
    return structuredClone(response.result);
  });
  return { ...reply, result: graph };
}

// The live and saved callers use identical traversal, ownership and output limits.
export async function followChooserTables(root, readTable) {
  const rootPath = rootChooserPath(root.asset_path);
  const visited = new Map([[rootPath, null]]);
  const active = new Set();
  const referenced = [];
  const graphIssues = [];
  let totalBytes = Buffer.byteLength(JSON.stringify(root));
  let linkCount = 0;

  async function visit(parent, parentPath) {
    active.add(parentPath);
    const links = parent.rows.map(row => [row.result, { row_index: row.row_index }]);
    links.push([parent.fallback, { fallback: true }]);
    for (const [result, position] of links) {
      if (result?.type !== nested && result?.type !== external) continue;
      const path = result.table_path;
      if (path === null || path === undefined) continue;
      linkCount++;
      const issue = reason => {
        result.traversal = reason;
        graphIssues.push({ reason, table_path: parentPath, target: path, ...position });
      };
      const targetPackage = chooserPackagePath(path);
      if (!targetPackage || (result.type === nested ? targetPackage !== parent.asset_path || !path.includes(':') : path.includes(':'))) {
        issue('invalid_chooser_reference');
      } else if (active.has(path)) {
        issue('chooser_reference_cycle');
      } else if (visited.has(path)) {
        const priorIssue = visited.get(path);
        if (priorIssue) issue(priorIssue);
        else result.traversal = 'shared';
      } else if (active.size >= 8 || visited.size >= 32 || linkCount > 2048) {
        issue('chooser_traversal_limit');
      } else {
        let child;
        visited.set(path, 'chooser_target_identity_mismatch');
        try {
          child = await readTable(targetPackage, path);
        } catch (error) {
          if (!error.chooserReferenceIssue) throw error;
          issue(error.chooserReferenceIssue);
          visited.set(path, error.chooserReferenceIssue);
          continue;
        }
        if (child.asset_path !== targetPackage || child.object_path !== path) {
          issue('chooser_target_identity_mismatch');
          continue;
        }
        totalBytes += Buffer.byteLength(JSON.stringify(child));
        if (totalBytes > 1024 * 1024) throw new Error('Chooser graph exceeds the inspection output limit');
        result.traversal = 'resolved';
        visited.set(path, null);
        referenced.push(child);
        await visit(child, path);
      }
    }
    active.delete(parentPath);
  }
  await visit(root, rootPath);
  if (referenced.length || graphIssues.length) {
    root.referenced_tables = referenced;
    root.issues.push(...graphIssues);
    root.complete = root.complete && graphIssues.length === 0 && referenced.every(table => table.complete);
    if (Buffer.byteLength(JSON.stringify(root)) > 1024 * 1024) throw new Error('Chooser graph exceeds the inspection output limit');
  }
  return root;
}
