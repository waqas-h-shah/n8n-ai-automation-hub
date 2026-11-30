import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const source = path.join('nodes', 'AiGuardrailRouter', 'aiGuardrail.svg');
const targetDir = path.join('dist', 'nodes', 'AiGuardrailRouter');
mkdirSync(targetDir, { recursive: true });
copyFileSync(source, path.join(targetDir, 'aiGuardrail.svg'));
