import { describe, expect, it } from 'vitest';
import type { IExecuteFunctions, INode, INodeExecutionData } from 'n8n-workflow';

import { AiGuardrailRouter } from '../nodes/AiGuardrailRouter/AiGuardrailRouter.node';

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'confidence'],
  properties: {
    answer: { type: 'string', minLength: 1 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
};

function context(items: INodeExecutionData[], options?: { throwOn?: string; continueOnFail?: boolean }): IExecuteFunctions {
  const parameters: Record<string, unknown> = {
    inputSource: 'field',
    fieldPath: 'modelOutput',
    schema,
    confidenceField: 'confidence',
    passThreshold: 0.8,
    reviewThreshold: 0.5,
    requireConfidence: true,
    piiPolicy: 'review',
    injectionPolicy: 'reject',
  };
  return {
    getInputData: () => items,
    getNodeParameter: (name: string) => {
      if (options?.throwOn === name) throw new Error(`bad parameter ${name}`);
      return parameters[name];
    },
    continueOnFail: () => options?.continueOnFail ?? false,
    getNode: () =>
      ({
        id: 'node',
        name: 'AI Guardrail Router',
        type: 'CUSTOM.aiGuardrailRouter',
        typeVersion: 1,
        position: [0, 0],
        parameters: {},
      }) as INode,
  } as unknown as IExecuteFunctions;
}

describe('AiGuardrailRouter', () => {
  const node = new AiGuardrailRouter();

  it('exposes pass, review, and reject outputs', () => {
    expect(node.description.name).toBe('aiGuardrailRouter');
    expect(node.description.outputNames).toEqual(['Pass', 'Review', 'Reject']);
    expect(node.description.inputs).toEqual(['main']);
    expect(node.description.outputs).toHaveLength(3);
  });

  it('routes a batch onto the three output branches and preserves the input item', async () => {
    const outputs = await node.execute!.call(
      context([
        { json: { externalId: 'a', modelOutput: { answer: 'Reset the cache', confidence: 0.91 } } },
        { json: { externalId: 'b', modelOutput: { answer: 'Check the logs', confidence: 0.62 } } },
        { json: { externalId: 'c', modelOutput: { answer: '', confidence: 0.2 } } },
      ]),
    );

    expect(outputs).toHaveLength(3);
    expect(outputs[0]?.map((item) => item.json.externalId)).toEqual(['a']);
    expect(outputs[1]?.map((item) => item.json.externalId)).toEqual(['b']);
    expect(outputs[2]?.map((item) => item.json.externalId)).toEqual(['c']);
    expect(outputs[0]?.[0]?.json.guardrail).toMatchObject({ route: 'pass', schemaValid: true, confidence: 0.91 });
    expect(outputs[0]?.[0]?.pairedItem).toEqual({ item: 0 });
    expect(outputs[1]?.[0]?.pairedItem).toEqual({ item: 1 });
  });

  it('sends an unexpected parameter failure to reject when continue-on-fail is set', async () => {
    const outputs = await node.execute!.call(
      context([{ json: { modelOutput: { answer: 'ok', confidence: 1 } } }], {
        throwOn: 'schema',
        continueOnFail: true,
      }),
    );
    expect(outputs[2]?.[0]?.json.guardrail).toMatchObject({
      route: 'reject',
      reasons: ['bad parameter schema'],
    });
  });
});
