import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  checkDocumentationSync,
  validateWorkflowDirectory,
  validateWorkflowDocument,
  validateWorkflowSet,
} from '../src/validator/workflowValidator';

const root = path.resolve(__dirname, '..');

interface WorkflowNodeFixture {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: number[];
  parameters: Record<string, unknown>;
  onError?: string;
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
}

interface WorkflowFixture {
  name: string;
  nodes: WorkflowNodeFixture[];
  connections: Record<string, { main: Array<Array<{ node: string; type: string; index: number }>> }>;
  settings: { executionOrder: string };
}

function node(name: string, extra: Record<string, unknown> = {}): WorkflowNodeFixture {
  return {
    id: `id-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name,
    type: 'n8n-nodes-base.noOp',
    typeVersion: 1,
    position: [0, 0],
    parameters: {},
    ...extra,
  };
}

function validWorkflow(name = 'Example Workflow'): WorkflowFixture {
  return {
    name,
    nodes: [
      node('Overview', {
        type: 'n8n-nodes-base.stickyNote',
        parameters: {
          content: 'This sticky note documents the operator path, credentials, and failure behavior for the example.',
        },
      }),
      node('Fetch', {
        type: 'n8n-nodes-base.httpRequest',
        typeVersion: 4.2,
        onError: 'continueErrorOutput',
        retryOnFail: true,
        maxTries: 3,
        waitBetweenTries: 1000,
      }),
      node('Dead Letter Log'),
      node('Done'),
    ],
    connections: {
      Fetch: {
        main: [
          [{ node: 'Done', type: 'main', index: 0 }],
          [{ node: 'Dead Letter Log', type: 'main', index: 0 }],
        ],
      },
    },
    settings: { executionOrder: 'v1' },
  };
}

describe('validateWorkflowDocument', () => {
  it('accepts a workflow with unique nodes, an error branch, retries, and a sticky note', () => {
    expect(validateWorkflowDocument('example.json', JSON.stringify(validWorkflow()))).toEqual([]);
  });

  it('rejects duplicate ids, duplicate names, and dangling connections', () => {
    const workflow = validWorkflow();
    const fetchNode = workflow.nodes[1];
    const deadLetter = workflow.nodes[2];
    if (!fetchNode || !deadLetter) throw new Error('missing nodes');
    workflow.nodes[2] = { ...deadLetter, id: fetchNode.id, name: 'Fetch' };
    workflow.connections = {
      Missing: { main: [[{ node: 'Nope', type: 'main', index: 0 }]] },
      Fetch: {
        main: [
          [
            { node: 'Done', type: 'main', index: 0 },
            { node: 'Done', type: 'main', index: 0 },
          ],
          [{ node: 'Dead Letter Log', type: 'main', index: 0 }],
        ],
      },
    };
    const codes = validateWorkflowDocument('example.json', JSON.stringify(workflow)).map((item) => item.code);
    expect(codes).toEqual(
      expect.arrayContaining(['duplicate_id', 'duplicate_name', 'connection_source', 'connection_target', 'duplicate_connection']),
    );
  });

  it('rejects hardcoded secrets and allows placeholders', () => {
    const leaked = validWorkflow();
    leaked.nodes.push(node('Notes', { parameters: { apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz' } }));
    const secretIssues = validateWorkflowDocument('example.json', JSON.stringify(leaked));
    expect(secretIssues.some((item) => item.code === 'secret')).toBe(true);
    expect(secretIssues.every((item) => !item.message.includes('sk-proj'))).toBe(true);

    const placeholder = validWorkflow();
    placeholder.nodes.push(node('Config', { parameters: { password: 'SET_IN_N8N', token: '={{ $json.token }}' } }));
    expect(validateWorkflowDocument('example.json', JSON.stringify(placeholder)).some((item) => item.code === 'secret')).toBe(
      false,
    );
  });

  it('requires error branches and retries on external calls', () => {
    const workflow = validWorkflow();
    const fetch = workflow.nodes[1];
    if (!fetch) throw new Error('missing fetch node');
    delete fetch.onError;
    delete fetch.retryOnFail;
    delete fetch.maxTries;
    delete fetch.waitBetweenTries;
    const codes = validateWorkflowDocument('example.json', JSON.stringify(workflow)).map((item) => item.code);
    expect(codes).toEqual(expect.arrayContaining(['error_handling', 'retry']));
  });

  it('rejects an error branch that does not land on a sink', () => {
    const workflow = validWorkflow();
    const fetchOutputs = workflow.connections.Fetch?.main;
    if (!fetchOutputs) throw new Error('missing Fetch outputs');
    fetchOutputs[1] = [{ node: 'Done', type: 'main', index: 0 }];
    const issues = validateWorkflowDocument('example.json', JSON.stringify(workflow));
    expect(issues.map((item) => item.code)).toContain('error_handling');
  });

  it('requires a real sticky note and v1 execution order', () => {
    const workflow = validWorkflow();
    workflow.nodes[0] = node('Overview', { type: 'n8n-nodes-base.stickyNote', parameters: { content: 'too short' } });
    workflow.settings.executionOrder = 'v0';
    const codes = validateWorkflowDocument('example.json', JSON.stringify(workflow)).map((item) => item.code);
    expect(codes).toEqual(expect.arrayContaining(['sticky_note', 'schema']));
  });

  it('rejects invalid JSON', () => {
    expect(validateWorkflowDocument('broken.json', '{').map((item) => item.code)).toEqual(['parse']);
  });
});

describe('documentation sync', () => {
  it('requires every workflow file and name to appear in the README, and no stale files', () => {
    const issues = checkDocumentationSync(
      [{ fileName: '01-example.json', name: 'Example Workflow' }],
      'See workflows/02-missing.json for details.',
    );
    expect(issues.map((item) => item.message).join(' ')).toContain('01-example.json');
    expect(issues.map((item) => item.message).join(' ')).toContain('Example Workflow');
    expect(issues.map((item) => item.message).join(' ')).toContain('02-missing.json');
  });

  it('accepts a README that names the shipped file', () => {
    const raw = JSON.stringify(validWorkflow('Example Workflow'));
    const issues = validateWorkflowSet([{ fileName: '01-example.json', raw }], 'workflows/01-example.json runs Example Workflow.');
    expect(issues).toEqual([]);
  });
});

describe('repository workflows', () => {
  it('validates the shipped workflow catalog against the README', () => {
    const issues = validateWorkflowDirectory(path.join(root, 'workflows'), path.join(root, 'README.md'));
    expect(issues).toEqual([]);
  });

  it('ships the four catalog workflows with guardrails on the LLM paths', () => {
    const files = [
      '01-rag-support-assistant.json',
      '02-ai-lead-enrichment-triage.json',
      '03-document-to-crm-pipeline.json',
      '04-ai-workflow-eval-monitor.json',
    ];
    const names = files.map((fileName) => {
      const workflow = JSON.parse(readFileSync(path.join(root, 'workflows', fileName), 'utf8')) as {
        name: string;
        nodes: Array<{ type: string }>;
      };
      return { name: workflow.name, types: workflow.nodes.map((item) => item.type) };
    });
    expect(names.map((item) => item.name)).toEqual([
      'RAG Support Assistant',
      'AI Lead Enrichment Triage',
      'Document to CRM Pipeline',
      'AI Workflow Eval Monitor',
    ]);
    for (const item of names.slice(0, 3)) {
      expect(item.types).toContain('CUSTOM.aiGuardrailRouter');
    }
    expect(names[3]?.types).not.toContain('CUSTOM.aiGuardrailRouter');
  });
});
