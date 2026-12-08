"""Record the editor's package dependencies and referencers as an oracle.

Run in a throwaway host project that holds copies of the packages to compare:

    UnrealEditor-Cmd <host.uproject> -run=pythonscript "-script=<this file> <out.json>"
        -unattended -nullrhi -nosplash -nop4

Use forward slashes in both paths. The host needs PythonScriptPlugin and any
plugin whose content the packages use. The result is compared with the offline
list_asset_imports and find_asset_referencers in test-offline-references.mjs.
"""
import json
import sys

import unreal

out_path = sys.argv[-1] if sys.argv[-1].endswith('.json') else 'dependencies-oracle.json'
registry = unreal.AssetRegistryHelpers.get_asset_registry()
registry.scan_paths_synchronous(['/Game'], True)
packages = sorted({str(asset.package_name) for asset in registry.get_assets_by_path('/Game', recursive=True)})


def options(hard, soft):
    return unreal.AssetRegistryDependencyOptions(
        include_soft_package_references=soft, include_hard_package_references=hard,
        include_searchable_names=False, include_soft_management_references=False,
        include_hard_management_references=False)


result = {'engine': unreal.SystemLibrary.get_engine_version(), 'packages': {}}
for package in packages:
    row = {}
    for label, hard, soft in (('hard', True, False), ('soft', False, True)):
        row['dependencies_' + label] = sorted(str(n) for n in (registry.get_dependencies(package, options(hard, soft)) or []))
        row['referencers_' + label] = sorted(str(n) for n in (registry.get_referencers(package, options(hard, soft)) or []))
    result['packages'][package] = row

with open(out_path, 'w') as handle:
    json.dump(result, handle, indent=1, sort_keys=True)
unreal.log('ORACLE_DONE %d packages' % len(packages))
