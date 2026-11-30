import path from 'node:path';

import { validateWorkflowDirectory } from '../src/validator/workflowValidator';

const workflowDir = path.resolve(process.argv[2] ?? path.join(process.cwd(), 'workflows'));
const readmePath = path.resolve(process.argv[3] ?? path.join(process.cwd(), 'README.md'));
const issues = validateWorkflowDirectory(workflowDir, readmePath);

if (issues.length === 0) {
  process.stdout.write(`Validated workflows in ${workflowDir}\n`);
  process.exit(0);
}

for (const item of issues) {
  process.stderr.write(`${item.file} [${item.code}] ${item.message}\n`);
}
process.stderr.write(`${issues.length} workflow validation issue(s)\n`);
process.exit(1);
