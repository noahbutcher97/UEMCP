import { readExportProperties } from './uasset-parser.mjs';
import { supportsInstancedStructLayout } from './uasset-structs.mjs';
import { chooserPackagePath, rootChooserPath } from './chooser-table-references.mjs';

const hardResult = '/Script/Chooser.AssetChooser';
const softResult = '/Script/Chooser.SoftAssetChooser';
const boolCells = new Map([
  ['EBoolColumnCellValue::MatchFalse', { comparison: 'MatchFalse', value: false }],
  ['EBoolColumnCellValue::MatchTrue', { comparison: 'MatchTrue', value: true }],
  ['EBoolColumnCellValue::MatchAny', { comparison: 'MatchAny', value: null }],
]);
const nameComparisons = new Map(['MatchEqual', 'MatchNotEqual', 'MatchAny'].map(
  name => ['ENameColumnCellValueComparison::' + name, name],
));

function nameCell(cell) {
  if (!cell || typeof cell !== 'object' || cell.unsupported || Array.isArray(cell)) return null;
  const comparison = cell.Comparison === undefined ? 'MatchEqual' : nameComparisons.get(cell.Comparison);
  const value = cell.Value === undefined ? 'None' : cell.Value;
  return comparison && typeof value === 'string' ? { comparison, value } : null;
}

const columnLayouts = new Map([
  ['/Script/Chooser.ChooserNameColumn', {
    input: '/Script/Chooser.NameContextProperty', values: 'RowValues', decode: nameCell,
  }],
  ['/Script/Chooser.BoolColumn', {
    input: '/Script/Chooser.BoolContextProperty', values: 'RowValuesWithAny', decode: cell => boolCells.get(cell),
  }],
]);
const fortniteMain = '86181d60844f64acded316aad6c7ea0d';
// Chooser stores its row migration version as a property. The serializer
// for soft result paths also uses FortniteMain's package custom version.
const tableVersions = new Map([[268, 3], [273, 4]]);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

/** Read the owned root and only those nested objects declared by this root. */
export function openChooserPackage(ctx, asset_path) {
  const mainVersion = ctx.summary.customVersions.find(row => row.key === fortniteMain)?.version;
  const tableVersion = tableVersions.get(mainVersion);
  if (!supportsInstancedStructLayout(ctx.summary) || tableVersion === undefined) {
    fail('UNSUPPORTED_CHOOSER_LAYOUT', 'Expected a supported editor package with row data');
  }
  const root = ctx.exports.find(item => item.bIsAsset && item.outerIndex === 0 &&
    item.objectName === asset_path.split('/').at(-1) && ctx.resolve(item.classIndex)?.packagePath === '/Script/Chooser.ChooserTable');
  if (!root) fail('NOT_CHOOSER_TABLE', 'Expected a Chooser table at the exact supplied package path');
  const rootIndex = ctx.exports.indexOf(root) + 1;
  const rootPath = rootChooserPath(asset_path);
  function fields(entry) {
    const stream = readExportProperties(ctx.buf, entry, ctx.names, ctx);
    if (!stream.terminated || stream.truncated) fail('UNSUPPORTED_CHOOSER_LAYOUT', 'Incomplete Chooser property stream');
    return stream.properties;
  }
  const main = fields(root);
  const byPath = new Map([[rootPath, rootIndex]]);
  const byIndex = new Map([[rootIndex, rootPath]]);
  const members = main.NestedObjects ?? [];
  if (!Array.isArray(members) || members.length > 2048) fail('UNSUPPORTED_CHOOSER_LAYOUT', 'Invalid or excessive nested Chooser membership');
  for (const member of members) {
    const index = member?.packageIndex;
    const entry = ctx.exports[index - 1];
    if (!entry || index === rootIndex || byIndex.has(index) ||
        ctx.resolve(entry.classIndex)?.packagePath !== '/Script/Chooser.ChooserTable') continue;
    const names = [];
    let owner = index;
    while (owner > 0 && owner !== rootIndex && names.length < 8) {
      const part = ctx.exports[owner - 1];
      if (!part || !/^[\p{L}\p{N}_-]+$/u.test(part.objectName)) break;
      names.unshift(part.objectName);
      owner = part.outerIndex;
    }
    if (owner !== rootIndex) continue;
    const path = rootPath + ':' + names.join('.');
    if (byPath.has(path)) fail('UNSUPPORTED_CHOOSER_LAYOUT', 'Duplicate nested Chooser identity');
    byIndex.set(index, path);
    byPath.set(path, index);
  }
  function tableReference(type, ref) {
    if (ref === undefined || ref?.kind === 'null') return null;
    const index = ref?.packageIndex;
    if (type === '/Script/Chooser.NestedChooser') return index !== rootIndex ? byIndex.get(index) : undefined;
    if (index === rootIndex) return rootPath;
    const imported = ctx.imports[-index - 1];
    const path = ref?.packagePath;
    if (imported?.className !== 'ChooserTable' || imported.classPackage !== '/Script/Chooser' ||
        !chooserPackagePath(path) || path.includes(':')) return undefined;
    return path;
  }
  return (objectPath = rootPath) => {
    const index = byPath.get(objectPath);
    if (!index) fail('INVALID_CHOOSER_REFERENCE', 'Nested table does not belong to this root');
    const p = index === rootIndex ? main : fields(ctx.exports[index - 1]);
    if (index !== rootIndex && p.RootChooser?.packageIndex !== rootIndex)
      fail('INVALID_CHOOSER_REFERENCE', 'Nested table declares a different root');
    return assembleTable(p, tableVersion, asset_path, objectPath, tableReference);
  };
}

export function assembleRawChooser(ctx, { asset_path }) {
  return openChooserPackage(ctx, asset_path)();
}

function assembleTable(p, tableVersion, asset_path, object_path, tableReference) {
  if ((p.Version !== undefined && (!Number.isInteger(p.Version) || p.Version < 0 || p.Version > tableVersion)) ||
      [p.Results, p.Columns, p.Results_DEPRECATED, p.Columns_DEPRECATED].some(value =>
        value !== undefined && (!Array.isArray(value) || value.length > 0))) {
    fail('UNSUPPORTED_CHOOSER_LAYOUT', 'Chooser package needs an unqualified table version or legacy row conversion');
  }
  const issues = [];
  const array = (name, limit) => {
    const value = p[name] ?? [];
    if (!Array.isArray(value)) fail('UNSUPPORTED_CHOOSER_LAYOUT', 'Unsupported Chooser layout for ' + name);
    if (value.length > limit) fail('CHOOSER_TOO_LARGE', 'Chooser inspection limit exceeded for ' + name);
    return value;
  };
  const results = array('ResultsStructs', 2048);
  const sourceColumns = array('ColumnsStructs', 64);
  const disabled = array('DisabledRows', 2048);
  if (!disabled.every(value => typeof value === 'boolean')) fail('UNSUPPORTED_CHOOSER_LAYOUT', 'Invalid disabled row data');
  if (results.length * sourceColumns.length > 8192) fail('CHOOSER_TOO_LARGE', 'Chooser cell count exceeds inspection limit');
  function result(instance, position) {
    if (instance === undefined || (instance?.type === null && !instance.unsupported)) return null;
    const type = instance?.type ?? null;
    if (instance?.value && (type === '/Script/Chooser.NestedChooser' || type === '/Script/Chooser.EvaluateChooser')) {
      const table_path = tableReference(type, instance.value.Chooser);
      if (table_path !== undefined) return { type, table_path };
      issues.push({ reason: 'invalid_chooser_reference', ...position });
      return { type };
    }
    if ((type !== hardResult && type !== softResult) || !instance?.value) {
      issues.push({ reason: 'unsupported_result_type_or_layout', ...position });
      return { type };
    }
    const ref = instance.value.Asset;
    if (ref == null || (type === softResult && ref.assetPath === null && !ref.unsupported)) return { type, asset_path: null };
    const path = type === hardResult ? ref.packagePath : ref.assetPath;
    if (typeof path !== 'string' || ref.unsupported) {
      issues.push({ reason: 'unresolved_result_path', ...position });
      return { type };
    }
    return { type, asset_path: type === softResult && ref.subPath ? path + ':' + ref.subPath : path };
  }
  const rows = results.map((instance, row_index) => ({
    row_index, disabled: disabled[row_index] ?? false, cells: [], result: result(instance, { row_index }),
  }));
  const columns = sourceColumns.map((instance, column_index) => {
    const type = instance?.type ?? '';
    const fields = instance?.value;
    const desc = { column_index, type };
    if (fields && typeof (fields.bDisabled ?? false) === 'boolean') desc.disabled = fields.bDisabled ?? false;
    else if (fields) issues.push({ reason: 'missing_column_disabled_state', column_index });
    const layout = columnLayouts.get(type);
    if (!layout || !fields) {
      issues.push({ reason: 'unsupported_column_type_or_layout', column_index });
      return desc;
    }
    desc.on_unresolved_input = 'pass_all_rows';
    const input = fields.InputValue;
    const binding = input?.value?.Binding;
    if (input?.type === layout.input && binding && !binding.unsupported &&
        Number.isInteger(binding.ContextIndex ?? 0) && typeof (binding.IsBoundToRoot ?? false) === 'boolean' &&
        Array.isArray(binding.PropertyBindingChain ?? []) && (binding.PropertyBindingChain?.length ?? 0) <= 32 &&
        (binding.PropertyBindingChain ?? []).every(name => typeof name === 'string')) {
      desc.context_index = binding.ContextIndex ?? 0;
      desc.bound_to_root = binding.IsBoundToRoot ?? false;
      desc.property_chain = binding.PropertyBindingChain ?? [];
    } else issues.push({ reason: 'unsupported_or_oversized_input_binding', column_index });
    if (layout.values === 'RowValuesWithAny' && [fields.RowValues_DEPRECATED, fields.RowValues].some(
      value => value !== undefined && (!Array.isArray(value) || value.length > 0))) {
      issues.push({ reason: 'unsupported_legacy_bool_cells', column_index });
      return desc;
    }
    const cells = fields[layout.values] ?? [];
    if (!Array.isArray(cells) || cells.length !== rows.length) issues.push({ reason: 'cell_count_mismatch', column_index });
    if (Array.isArray(cells)) {
      for (let r = 0; r < Math.min(rows.length, cells.length); r++) {
        const cell = layout.decode(cells[r]);
        if (cell) rows[r].cells.push({ column_index, ...cell });
        else issues.push({ reason: 'unsupported_cell_layout', column_index, row_index: r });
      }
    }
    return desc;
  });
  const fallback = result(p.FallbackResult, { fallback: true });
  const payload = { schema_version: 1, asset_path, object_path, columns, rows, fallback, complete: issues.length === 0, issues };
  if (Buffer.byteLength(JSON.stringify(payload)) > 1024 * 1024) fail('CHOOSER_TOO_LARGE', 'Chooser inspection output exceeds size limit');
  return payload;
}
