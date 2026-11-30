import { registerDeploymentCodenames } from './project-hygiene.mjs';

const [repoRoot, descriptor, parent] = process.argv.slice(2);
if (!repoRoot || !descriptor) {
  throw new Error('Expected repository root, project descriptor stem and parent folder name');
}
const result = registerDeploymentCodenames(repoRoot, descriptor, parent);
if (result.warnings.length) process.exitCode = 1;
