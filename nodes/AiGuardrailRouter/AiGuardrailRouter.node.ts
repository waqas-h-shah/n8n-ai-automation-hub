import type {
  IDataObject,
  IExecuteFunctions,
  INodeExecutionData,
  INodeType,
  INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { evaluateGuardrails, getByPath, type GuardrailOptions, type InjectionPolicy, type PiiPolicy } from './engine';

const DEFAULT_SCHEMA = `{
  "type": "object",
  "additionalProperties": false,
  "required": ["answer", "confidence"],
  "properties": {
    "answer": { "type": "string", "minLength": 1 },
    "confidence": { "type": "number", "minimum": 0, "maximum": 1 }
  }
}`;

const PASS_INDEX = 0;
const REVIEW_INDEX = 1;
const REJECT_INDEX = 2;

export class AiGuardrailRouter implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'AI Guardrail Router',
    name: 'aiGuardrailRouter',
    icon: 'file:aiGuardrail.svg',
    iconColor: 'blue',
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["piiPolicy"]}} PII, {{$parameter["injectionPolicy"]}} injection',
    description:
      'Validate LLM JSON against a schema, screen for PII and prompt injection, and route by confidence',
    defaults: {
      name: 'AI Guardrail Router',
    },
    documentationUrl: 'https://github.com/waqas-h-shah/n8n-ai-automation-hub#ai-guardrail-router',
    inputs: [NodeConnectionTypes.Main],
    outputs: [
      { type: NodeConnectionTypes.Main, displayName: 'Pass' },
      { type: NodeConnectionTypes.Main, displayName: 'Review' },
      { type: NodeConnectionTypes.Main, displayName: 'Reject' },
    ],
    outputNames: ['Pass', 'Review', 'Reject'],
    properties: [
      {
        displayName:
          'Items leave on Pass, Review, or Reject. Pass means the schema is valid, heuristics are clear, and confidence is at or above the pass threshold. The input JSON is preserved and a guardrail object is added.',
        name: 'notice',
        type: 'notice',
        default: '',
      },
      {
        displayName: 'Input Source',
        name: 'inputSource',
        type: 'options',
        options: [
          { name: 'JSON Field', value: 'field' },
          { name: 'Whole Item JSON', value: 'item' },
        ],
        default: 'field',
        description: 'Where to read the model output from',
      },
      {
        displayName: 'Field Path',
        name: 'fieldPath',
        type: 'string',
        default: 'modelOutput',
        required: true,
        displayOptions: {
          show: {
            inputSource: ['field'],
          },
        },
        description: 'Dot path to the model output, for example choices.0.message.content',
      },
      {
        displayName: 'JSON Schema',
        name: 'schema',
        type: 'json',
        default: DEFAULT_SCHEMA,
        required: true,
        description:
          'Subset of JSON Schema: type, properties, required, additionalProperties (boolean), items, enum, const, numeric bounds, string length, pattern, and format (email, date, date-time, uuid, uri)',
      },
      {
        displayName: 'Confidence Field',
        name: 'confidenceField',
        type: 'string',
        default: 'confidence',
        description: 'Dot path, relative to the parsed model output, that holds a 0-1 confidence score',
      },
      {
        displayName: 'Pass Threshold',
        name: 'passThreshold',
        type: 'number',
        typeOptions: { minValue: 0, maxValue: 1, numberPrecision: 2 },
        default: 0.8,
        description: 'Confidence at or above this value can take the Pass output',
      },
      {
        displayName: 'Review Threshold',
        name: 'reviewThreshold',
        type: 'number',
        typeOptions: { minValue: 0, maxValue: 1, numberPrecision: 2 },
        default: 0.5,
        description: 'Confidence at or above this value, and below the pass threshold, takes the Review output',
      },
      {
        displayName: 'Require Confidence',
        name: 'requireConfidence',
        type: 'boolean',
        default: true,
        description: 'Whether a missing confidence field rejects the item',
      },
      {
        displayName: 'PII Policy',
        name: 'piiPolicy',
        type: 'options',
        options: [
          { name: 'Review', value: 'review' },
          { name: 'Reject', value: 'reject' },
          { name: 'Allow', value: 'allow' },
        ],
        default: 'review',
        description: 'How to route email, phone, SSN, payment card, and IBAN matches',
      },
      {
        displayName: 'Injection Policy',
        name: 'injectionPolicy',
        type: 'options',
        options: [
          { name: 'Reject', value: 'reject' },
          { name: 'Review', value: 'review' },
        ],
        default: 'reject',
        description: 'How to route prompt-injection phrases and chat control tokens',
      },
    ],
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const outputs: INodeExecutionData[][] = [[], [], []];

    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
      const item = items[itemIndex];
      if (!item) continue;

      try {
        const evaluation = evaluateGuardrails(readPayload(this, itemIndex, item.json), readOptions(this, itemIndex));
        const routed: INodeExecutionData = {
          json: {
            ...item.json,
            guardrail: {
              route: evaluation.route,
              reasons: evaluation.reasons,
              findings: evaluation.findings,
              confidence: evaluation.confidence,
              schemaValid: evaluation.schemaValid,
              parsed: evaluation.parsed,
            },
          },
          pairedItem: { item: itemIndex },
        };
        const index = evaluation.route === 'pass' ? PASS_INDEX : evaluation.route === 'review' ? REVIEW_INDEX : REJECT_INDEX;
        outputs[index]?.push(routed);
      } catch (error) {
        if (this.continueOnFail()) {
          const message = error instanceof Error ? error.message : 'Guardrail router failed';
          outputs[REJECT_INDEX]?.push({
            json: {
              ...item.json,
              guardrail: {
                route: 'reject',
                reasons: [message],
                findings: [{ kind: 'config', code: 'execution_error', message, effect: 'reject' }],
                confidence: null,
                schemaValid: false,
                parsed: null,
              },
            },
            pairedItem: { item: itemIndex },
          });
          continue;
        }
        if (error instanceof NodeOperationError) throw error;
        throw new NodeOperationError(this.getNode(), error instanceof Error ? error : new Error(String(error)), {
          itemIndex,
        });
      }
    }

    return outputs;
  }
}

function readPayload(context: IExecuteFunctions, itemIndex: number, itemJson: IDataObject): unknown {
  const source = context.getNodeParameter('inputSource', itemIndex) as string;
  if (source === 'item') return itemJson;
  const fieldPath = context.getNodeParameter('fieldPath', itemIndex) as string;
  return getByPath(itemJson, fieldPath);
}

function readOptions(context: IExecuteFunctions, itemIndex: number): GuardrailOptions {
  return {
    schema: context.getNodeParameter('schema', itemIndex),
    confidenceField: context.getNodeParameter('confidenceField', itemIndex) as string,
    passThreshold: readNumber(context.getNodeParameter('passThreshold', itemIndex)),
    reviewThreshold: readNumber(context.getNodeParameter('reviewThreshold', itemIndex)),
    requireConfidence: readBoolean(context.getNodeParameter('requireConfidence', itemIndex), true),
    piiPolicy: readPiiPolicy(context.getNodeParameter('piiPolicy', itemIndex)),
    injectionPolicy: readInjectionPolicy(context.getNodeParameter('injectionPolicy', itemIndex)),
  };
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function readPiiPolicy(value: unknown): PiiPolicy {
  if (value === 'reject' || value === 'review' || value === 'allow') return value;
  return 'review';
}

function readInjectionPolicy(value: unknown): InjectionPolicy {
  if (value === 'reject' || value === 'review') return value;
  return 'reject';
}
