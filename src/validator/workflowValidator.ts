import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export interface ValidationIssue {
  file: string;
  code:
    | 'parse'
    | 'schema'
    | 'duplicate_id'
    | 'duplicate_name'
    | 'connection_source'
    | 'connection_target'
    | 'duplicate_connection'
    | 'secret'
    | 'error_handling'
    | 'retry'
    | 'sticky_note'
    | 'documentation';
  message: string;
}

interface WorkflowNode {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  typeVersion?: unknown;
  position?: unknown;
  parameters?: unknown;
  onError?: unknown;
  retryOnFail?: unknown;
  maxTries?: unknown;
  waitBetweenTries?: unknown;
}

interface ConnectionEndpoint {
  node?: unknown;
  type?: unknown;
  index?: unknown;
}

const RISKY_NODE_TYPES = new Set([
  'n8n-nodes-base.httpRequest',
  'n8n-nodes-base.postgres',
  'n8n-nodes-base.slack',
  'n8n-nodes-base.extractFromFile',
  'n8n-nodes-base.respondToWebhook',
  'CUSTOM.aiGuardrailRouter',
  'n8n-nodes-ai-guardrail-router.aiGuardrailRouter',
]);

const RETRY_NODE_TYPES = new Set([
  'n8n-nodes-base.httpRequest',
  'n8n-nodes-base.postgres',
  'n8n-nodes-base.slack',
  'n8n-nodes-base.extractFromFile',
]);

const ERROR_SINK = /dead letter|error sink|fallback/i;
const WORKFLOW_PATH_SOURCE = 'workflows\\/([a-z0-9][a-z0-9-]*\\.json)';

const SECRET_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: 'openai_api_key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { code: 'aws_access_key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { code: 'slack_token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { code: 'github_token', pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { code: 'private_key', pattern: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/ },
  { code: 'bearer_token', pattern: /Bearer\s+[A-Za-z0-9\-._~+/]{20,}={0,2}/ },
];

const SECRET_ASSIGNMENT =
  /"(api[_-]?key|apikey|api[_-]?secret|client[_-]?secret|secret|password|access[_-]?token|auth[_-]?token|private[_-]?key)"\s*:\s*"([^"\\]*)"/gi;

export function validateWorkflowDocument(fileName: string, raw: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid JSON';
    return [issue(fileName, 'parse', message)];
  }

  issues.push(...findSecrets(fileName, raw));

  if (!isRecord(parsed)) {
    return [...issues, issue(fileName, 'schema', 'Workflow root must be an object')];
  }

  const name = parsed.name;
  const nodes = parsed.nodes;
  const connections = parsed.connections;
  const settings = parsed.settings;

  if (typeof name !== 'string' || name.trim() === '') {
    issues.push(issue(fileName, 'schema', 'Workflow name must be a non-empty string'));
  }
  if (!Array.isArray(nodes) || nodes.length === 0) {
    issues.push(issue(fileName, 'schema', 'Workflow nodes must be a non-empty array'));
  }
  if (!isRecord(connections)) {
    issues.push(issue(fileName, 'schema', 'Workflow connections must be an object'));
  }
  if (!isRecord(settings) || settings.executionOrder !== 'v1') {
    issues.push(issue(fileName, 'schema', 'Workflow settings.executionOrder must be "v1"'));
  }

  if (!Array.isArray(nodes) || !isRecord(connections)) return issues;

  const typedNodes = nodes.filter(isRecord) as WorkflowNode[];
  if (typedNodes.length !== nodes.length) {
    issues.push(issue(fileName, 'schema', 'Every node must be an object'));
  }

  issues.push(...validateNodes(fileName, typedNodes));
  issues.push(...validateConnections(fileName, typedNodes, connections));
  issues.push(...validateErrorHandling(fileName, typedNodes, connections));
  issues.push(...validateStickyNotes(fileName, typedNodes));
  return issues;
}

export function validateWorkflowSet(
  files: Array<{ fileName: string; raw: string }>,
  readme: string,
): ValidationIssue[] {
  const issues = files.flatMap((file) => validateWorkflowDocument(file.fileName, file.raw));
  const documented = files.map((file) => {
    let name = '';
    try {
      const parsed = JSON.parse(file.raw) as { name?: unknown };
      name = typeof parsed.name === 'string' ? parsed.name : '';
    } catch {
      name = '';
    }
    return { fileName: file.fileName, name };
  });
  issues.push(...checkDocumentationSync(documented, readme));
  return issues;
}

export function checkDocumentationSync(
  workflows: Array<{ fileName: string; name: string }>,
  readme: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const known = new Set(workflows.map((workflow) => path.basename(workflow.fileName)));

  for (const workflow of workflows) {
    const base = path.basename(workflow.fileName);
    if (!readme.includes(base)) {
      issues.push(issue('README.md', 'documentation', `README is missing workflow file ${base}`));
    }
    if (!workflow.name || !readme.includes(workflow.name)) {
      issues.push(
        issue(
          'README.md',
          'documentation',
          `README is missing workflow name "${workflow.name || '(unnamed)'}" from ${base}`,
        ),
      );
    }
  }

  for (const match of readme.matchAll(new RegExp(WORKFLOW_PATH_SOURCE, 'gi'))) {
    const fileName = match[1];
    if (fileName && !known.has(fileName)) {
      issues.push(issue('README.md', 'documentation', `README lists ${fileName}, which is not in the workflow set`));
    }
  }

  return issues;
}

export function validateWorkflowDirectory(workflowDir: string, readmePath: string): ValidationIssue[] {
  const files = readdirSync(workflowDir)
    .filter((fileName) => fileName.endsWith('.json'))
    .sort()
    .map((fileName) => {
      const fullPath = path.join(workflowDir, fileName);
      return { fileName, raw: readFileSync(fullPath, 'utf8') };
    });
  const readme = statSync(readmePath).isFile() ? readFileSync(readmePath, 'utf8') : '';
  return validateWorkflowSet(files, readme);
}

function validateNodes(fileName: string, nodes: WorkflowNode[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();

  for (const node of nodes) {
    const label = typeof node.name === 'string' ? node.name : '(unnamed node)';
    if (typeof node.id !== 'string' || node.id.trim() === '') {
      issues.push(issue(fileName, 'schema', `Node "${label}" is missing an id`));
    } else if (ids.has(node.id)) {
      issues.push(issue(fileName, 'duplicate_id', `Duplicate node id ${node.id}`));
    } else {
      ids.add(node.id);
    }

    if (typeof node.name !== 'string' || node.name.trim() === '') {
      issues.push(issue(fileName, 'schema', 'A node is missing a name'));
    } else if (names.has(node.name)) {
      issues.push(issue(fileName, 'duplicate_name', `Duplicate node name "${node.name}"`));
    } else {
      names.add(node.name);
    }

    if (typeof node.type !== 'string' || node.type.trim() === '') {
      issues.push(issue(fileName, 'schema', `Node "${label}" is missing a type`));
    }
    if (typeof node.typeVersion !== 'number' || !Number.isFinite(node.typeVersion)) {
      issues.push(issue(fileName, 'schema', `Node "${label}" is missing a numeric typeVersion`));
    }
    if (!isPosition(node.position)) {
      issues.push(issue(fileName, 'schema', `Node "${label}" position must be [x, y]`));
    }
    if (!isRecord(node.parameters)) {
      issues.push(issue(fileName, 'schema', `Node "${label}" parameters must be an object`));
    }
    if (
      node.onError !== undefined &&
      node.onError !== 'stopWorkflow' &&
      node.onError !== 'continueRegularOutput' &&
      node.onError !== 'continueErrorOutput'
    ) {
      issues.push(issue(fileName, 'schema', `Node "${label}" has an invalid onError value`));
    }
  }

  return issues;
}

function validateConnections(
  fileName: string,
  nodes: WorkflowNode[],
  connections: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const names = new Set(nodes.map((node) => node.name).filter((name): name is string => typeof name === 'string'));

  for (const [source, outputs] of Object.entries(connections)) {
    if (!names.has(source)) {
      issues.push(issue(fileName, 'connection_source', `Connection source "${source}" does not exist`));
    }
    if (!isRecord(outputs)) {
      issues.push(issue(fileName, 'schema', `Connections for "${source}" must be an object`));
      continue;
    }
    for (const [outputType, branches] of Object.entries(outputs)) {
      if (!Array.isArray(branches)) {
        issues.push(issue(fileName, 'schema', `Output "${outputType}" on "${source}" must be an array`));
        continue;
      }
      branches.forEach((branch, branchIndex) => {
        if (!Array.isArray(branch)) {
          issues.push(issue(fileName, 'schema', `Output branch ${branchIndex} on "${source}" must be an array`));
          return;
        }
        const seen = new Set<string>();
        for (const endpoint of branch) {
          if (!isRecord(endpoint)) {
            issues.push(issue(fileName, 'schema', `Connection from "${source}" must be an object`));
            continue;
          }
          const target = endpoint as ConnectionEndpoint;
          if (typeof target.node !== 'string' || !names.has(target.node)) {
            issues.push(
              issue(
                fileName,
                'connection_target',
                `Connection from "${source}" points at missing node "${String(target.node)}"`,
              ),
            );
            continue;
          }
          if (typeof target.type !== 'string' || target.type.trim() === '') {
            issues.push(issue(fileName, 'schema', `Connection from "${source}" to "${target.node}" is missing a type`));
          }
          if (typeof target.index !== 'number' || !Number.isInteger(target.index) || target.index < 0) {
            issues.push(issue(fileName, 'schema', `Connection from "${source}" to "${target.node}" has an invalid index`));
          }
          const key = `${target.node}:${String(target.type)}:${String(target.index)}`;
          if (seen.has(key)) {
            issues.push(
              issue(fileName, 'duplicate_connection', `Duplicate connection from "${source}" to "${target.node}"`),
            );
          }
          seen.add(key);
        }
      });
    }
  }

  return issues;
}

function validateErrorHandling(
  fileName: string,
  nodes: WorkflowNode[],
  connections: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const node of nodes) {
    if (typeof node.type !== 'string' || typeof node.name !== 'string') continue;
    if (!RISKY_NODE_TYPES.has(node.type)) continue;

    if (node.onError !== 'continueErrorOutput') {
      issues.push(
        issue(
          fileName,
          'error_handling',
          `Node "${node.name}" must set onError to continueErrorOutput so failures leave on an error branch`,
        ),
      );
    } else {
      const branches = mainBranches(connections, node.name);
      const errorBranch = branches.length > 0 ? branches[branches.length - 1] : undefined;
      if (!errorBranch || errorBranch.length === 0) {
        issues.push(issue(fileName, 'error_handling', `Node "${node.name}" is missing an error-output connection`));
      } else {
        const sinks = errorBranch.filter((endpoint) => typeof endpoint.node === 'string' && ERROR_SINK.test(endpoint.node));
        if (sinks.length !== errorBranch.length) {
          issues.push(
            issue(
              fileName,
              'error_handling',
              `Node "${node.name}" error output must connect only to a Dead Letter, Error Sink, or Fallback node`,
            ),
          );
        }
      }
    }

    if (RETRY_NODE_TYPES.has(node.type)) {
      if (node.retryOnFail !== true || typeof node.maxTries !== 'number' || node.maxTries < 2) {
        issues.push(
          issue(fileName, 'retry', `Node "${node.name}" must set retryOnFail and maxTries of at least 2`),
        );
      }
      if (typeof node.waitBetweenTries !== 'number' || node.waitBetweenTries < 0) {
        issues.push(issue(fileName, 'retry', `Node "${node.name}" must set waitBetweenTries`));
      }
    }
  }

  return issues;
}

function validateStickyNotes(fileName: string, nodes: WorkflowNode[]): ValidationIssue[] {
  const notes = nodes.filter((node) => node.type === 'n8n-nodes-base.stickyNote');
  const documented = notes.some((node) => {
    if (!isRecord(node.parameters)) return false;
    return typeof node.parameters.content === 'string' && node.parameters.content.trim().length >= 40;
  });
  if (!documented) {
    return [
      issue(fileName, 'sticky_note', 'Workflow needs a sticky note with at least 40 characters of operator documentation'),
    ];
  }
  return [];
}

function findSecrets(fileName: string, raw: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const secret of SECRET_PATTERNS) {
    if (secret.pattern.test(raw)) {
      issues.push(issue(fileName, 'secret', `Possible hardcoded secret matched ${secret.code}`));
    }
  }
  for (const match of raw.matchAll(SECRET_ASSIGNMENT)) {
    const key = match[1] ?? 'secret';
    const value = match[2] ?? '';
    if (!isPlaceholderSecret(value)) {
      issues.push(issue(fileName, 'secret', `Possible hardcoded secret in "${key}"`));
    }
  }
  return issues;
}

function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.includes('={{') || trimmed.startsWith('{{')) return true;
  return /^(your[_-]|replace[_-]|set[_-]|changeme|change-me|todo\b|<|x{3,}$|sample$|example$|placeholder\b)/i.test(
    trimmed,
  );
}

function mainBranches(connections: Record<string, unknown>, nodeName: string): ConnectionEndpoint[][] {
  const outputs = connections[nodeName];
  if (!isRecord(outputs) || !Array.isArray(outputs.main)) return [];
  return outputs.main.map((branch) => (Array.isArray(branch) ? branch.filter(isRecord) : []));
}

function isPosition(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function issue(file: string, code: ValidationIssue['code'], message: string): ValidationIssue {
  return { file, code, message };
}
