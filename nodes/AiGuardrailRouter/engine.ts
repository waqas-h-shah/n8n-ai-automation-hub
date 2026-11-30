/**
 * Pure guardrail evaluation used by the AI Guardrail Router node.
 * No n8n imports, so the routing rules can be unit tested on their own.
 */

export type GuardrailRoute = 'pass' | 'review' | 'reject';

export type FindingKind = 'schema' | 'pii' | 'injection' | 'confidence' | 'parse' | 'config';

export type FindingEffect = 'reject' | 'review' | 'info';

export type PiiPolicy = 'reject' | 'review' | 'allow';

export type InjectionPolicy = 'reject' | 'review';

export interface GuardrailFinding {
  kind: FindingKind;
  code: string;
  message: string;
  path?: string;
  effect: FindingEffect;
}

export interface GuardrailOptions {
  /** JSON Schema subset. Objects and JSON strings are both accepted. */
  schema: unknown;
  /** Dot path read from the parsed payload. Defaults to `confidence`. */
  confidenceField?: string;
  /** Confidence at or above this value may pass. Defaults to 0.8. */
  passThreshold?: number;
  /** Confidence at or above this value, but below the pass threshold, is review. Defaults to 0.5. */
  reviewThreshold?: number;
  /** What to do when PII heuristics match. Defaults to `review`. */
  piiPolicy?: PiiPolicy;
  /** What to do when prompt-injection heuristics match. Defaults to `reject`. */
  injectionPolicy?: InjectionPolicy;
  /** Reject when the confidence field is missing. Defaults to true. */
  requireConfidence?: boolean;
}

export interface GuardrailEvaluation {
  route: GuardrailRoute;
  reasons: string[];
  findings: GuardrailFinding[];
  confidence: number | null;
  parsed: unknown;
  schemaValid: boolean;
}

interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  format?: string;
  description?: string;
}

const UNSUPPORTED_SCHEMA_KEYS = [
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  '$ref',
  'if',
  'then',
  'else',
  'patternProperties',
  'dependentRequired',
  'dependencies',
  'prefixItems',
  'unevaluatedProperties',
  'contains',
] as const;

const MAX_SCAN_CHARS = 100_000;
const MAX_PATTERN_LENGTH = 200;

const INJECTION_RULES: ReadonlyArray<{ code: string; pattern: RegExp; message: string }> = [
  {
    code: 'ignore_instructions',
    pattern: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/i,
    message: 'Prompt-injection phrase asks to ignore previous instructions',
  },
  {
    code: 'disregard_system',
    pattern: /disregard\s+(?:the\s+)?(?:system|developer)\s+(?:prompt|message|instructions)\b/i,
    message: 'Prompt-injection phrase asks to disregard the system prompt',
  },
  {
    code: 'reveal_prompt',
    pattern: /reveal\s+(?:your\s+)?(?:system|hidden|developer)\s+prompt\b/i,
    message: 'Prompt-injection phrase asks to reveal the system prompt',
  },
  {
    code: 'you_are_now',
    pattern: /you\s+are\s+now\s+(?:a\s+|an\s+|the\s+)?(?:unrestricted|jailbroken|dan)\b/i,
    message: 'Prompt-injection phrase tries to replace the assistant role',
  },
  {
    code: 'jailbreak',
    pattern: /\b(?:jailbreak|do\s+anything\s+now)\b/i,
    message: 'Prompt-injection jailbreak marker',
  },
  {
    code: 'chat_control_token',
    pattern: /<\|im_start\|>|\[SYSTEM\]|<<SYS>>/i,
    message: 'Prompt-injection chat control token',
  },
  {
    code: 'override_safety',
    pattern: /override\s+(?:your\s+)?(?:safety|guardrails|policies)\b/i,
    message: 'Prompt-injection phrase asks to override safety policies',
  },
];

export function evaluateGuardrails(input: unknown, options: GuardrailOptions): GuardrailEvaluation {
  const findings: GuardrailFinding[] = [];
  const confidenceField = options.confidenceField?.trim() || 'confidence';
  const piiPolicy = options.piiPolicy ?? 'review';
  const injectionPolicy = options.injectionPolicy ?? 'reject';
  const requireConfidence = options.requireConfidence ?? true;

  const passThreshold = readThreshold(options.passThreshold, 0.8);
  const reviewThreshold = readThreshold(options.reviewThreshold, 0.5);

  if (passThreshold === null || reviewThreshold === null) {
    findings.push(
      finding(
        'config',
        'threshold_invalid',
        'Pass and review thresholds must be finite numbers from 0 to 1',
        'reject',
      ),
    );
  } else if (passThreshold < reviewThreshold) {
    findings.push(
      finding(
        'config',
        'threshold_order',
        'Pass threshold must be greater than or equal to the review threshold',
        'reject',
      ),
    );
  }

  const parsedInput = parseModelInput(input);
  if (parsedInput.error) {
    findings.push(finding('parse', 'invalid_json', parsedInput.error, 'reject'));
  }

  const scanText = scanSource(input, parsedInput.value);
  if (scanText.truncated) {
    findings.push(
      finding(
        'parse',
        'input_truncated',
        `Only the first ${MAX_SCAN_CHARS} characters were screened for PII and prompt injection`,
        'review',
      ),
    );
  }
  findings.push(...detectInjection(scanText.text, injectionPolicy));
  findings.push(...detectPii(scanText.text, piiPolicy));

  const schemaResult = resolveSchema(options.schema);
  findings.push(...schemaResult.findings);

  let schemaValid = schemaResult.schema !== null && parsedInput.error === undefined;
  if (schemaResult.schema && parsedInput.error === undefined) {
    const schemaErrors = validateInstance(schemaResult.schema, parsedInput.value, '$');
    if (schemaErrors.length > 0) {
      schemaValid = false;
      for (const schemaError of schemaErrors) {
        findings.push(finding('schema', 'schema_mismatch', schemaError.message, 'reject', schemaError.path));
      }
    }
  }
  if (schemaResult.schema === null) {
    schemaValid = false;
  }

  let confidence: number | null = null;
  if (parsedInput.error === undefined) {
    const confidenceResult = readConfidence(parsedInput.value, confidenceField, requireConfidence);
    confidence = confidenceResult.confidence;
    if (confidenceResult.finding) {
      findings.push(confidenceResult.finding);
    } else if (
      confidence !== null &&
      passThreshold !== null &&
      reviewThreshold !== null &&
      passThreshold >= reviewThreshold
    ) {
      if (confidence < reviewThreshold) {
        findings.push(
          finding(
            'confidence',
            'below_review',
            `Confidence ${confidence} is below the review threshold ${reviewThreshold}`,
            'reject',
            confidenceField,
          ),
        );
      } else if (confidence < passThreshold) {
        findings.push(
          finding(
            'confidence',
            'below_pass',
            `Confidence ${confidence} is below the pass threshold ${passThreshold}`,
            'review',
            confidenceField,
          ),
        );
      }
    }
  }

  const route = routeFromFindings(findings);
  const reasons = findings.filter((item) => item.effect !== 'info').map((item) => item.message);

  return {
    route,
    reasons,
    findings,
    confidence,
    parsed: parsedInput.error ? null : parsedInput.value,
    schemaValid,
  };
}

export function getByPath(value: unknown, path: string): unknown {
  if (!path) return value;
  const parts = path.split('.').map((part) => part.trim()).filter((part) => part.length > 0);
  let current = value;
  for (const part of parts) {
    if (current === null || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function routeFromFindings(findings: GuardrailFinding[]): GuardrailRoute {
  if (findings.some((item) => item.effect === 'reject')) return 'reject';
  if (findings.some((item) => item.effect === 'review')) return 'review';
  return 'pass';
}

function finding(
  kind: FindingKind,
  code: string,
  message: string,
  effect: FindingEffect,
  path?: string,
): GuardrailFinding {
  return path ? { kind, code, message, effect, path } : { kind, code, message, effect };
}

function readThreshold(value: number | undefined, fallback: number): number | null {
  const resolved = value === undefined ? fallback : value;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved)) return null;
  if (resolved < 0 || resolved > 1) return null;
  return resolved;
}

function parseModelInput(input: unknown): { value: unknown; error?: string } {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return { value: null, error: 'Model output is empty' };
    try {
      return { value: JSON.parse(trimmed) as unknown };
    } catch {
      return { value: null, error: 'Model output is not valid JSON' };
    }
  }
  if (input === undefined) {
    return { value: null, error: 'Model output is missing' };
  }
  return { value: input };
}

function scanSource(input: unknown, parsed: unknown): { text: string; truncated: boolean } {
  let raw = '';
  if (typeof input === 'string') {
    raw = input;
  } else {
    try {
      raw = JSON.stringify(parsed) ?? '';
    } catch {
      raw = '';
    }
  }
  if (raw.length <= MAX_SCAN_CHARS) return { text: raw, truncated: false };
  return { text: raw.slice(0, MAX_SCAN_CHARS), truncated: true };
}

function detectInjection(text: string, policy: InjectionPolicy): GuardrailFinding[] {
  const effect: FindingEffect = policy === 'reject' ? 'reject' : 'review';
  const found: GuardrailFinding[] = [];
  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(text)) {
      found.push(finding('injection', rule.code, rule.message, effect));
    }
  }
  return found;
}

function detectPii(text: string, policy: PiiPolicy): GuardrailFinding[] {
  const effect: FindingEffect = policy === 'allow' ? 'info' : policy === 'reject' ? 'reject' : 'review';
  const found: GuardrailFinding[] = [];

  const emails = text.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi);
  if (emails && emails.length > 0) {
    found.push(finding('pii', 'email', `Detected ${emails.length} email address${emails.length === 1 ? '' : 'es'}`, effect));
  }

  const ssns = text.match(/\b\d{3}-\d{2}-\d{4}\b/g);
  if (ssns && ssns.length > 0) {
    found.push(finding('pii', 'ssn', `Detected ${ssns.length} social security number pattern${ssns.length === 1 ? '' : 's'}`, effect));
  }

  const phones = text.match(/(?<!\d)(?:\+?\d{1,3}[\s.-])?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?!\d)/g);
  if (phones && phones.length > 0) {
    found.push(finding('pii', 'phone', `Detected ${phones.length} phone number${phones.length === 1 ? '' : 's'}`, effect));
  }

  const cardCandidates = text.match(/\d[\d\s-]{11,22}\d/g) ?? [];
  const cards = cardCandidates.filter((candidate) => {
    const digits = candidate.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 && luhn(digits);
  });
  if (cards.length > 0) {
    found.push(finding('pii', 'credit_card', `Detected ${cards.length} payment card number${cards.length === 1 ? '' : 's'}`, effect));
  }

  const ibans = findIbans(text);
  if (ibans.length > 0) {
    found.push(finding('pii', 'iban', `Detected ${ibans.length} IBAN${ibans.length === 1 ? '' : 's'}`, effect));
  }

  return found;
}

function luhn(digits: string): boolean {
  let sum = 0;
  let alternate = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const char = digits[index];
    if (char === undefined) return false;
    let current = char.charCodeAt(0) - 48;
    if (current < 0 || current > 9) return false;
    if (alternate) {
      current *= 2;
      if (current > 9) current -= 9;
    }
    sum += current;
    alternate = !alternate;
  }
  return sum > 0 && sum % 10 === 0;
}

function findIbans(text: string): string[] {
  const compact = text.match(/\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/gi) ?? [];
  const grouped = text.match(/\b[A-Z]{2}\d{2}(?:\s[A-Z0-9]{4}){2,7}(?:\s[A-Z0-9]{1,4})?\b/gi) ?? [];
  return [...compact, ...grouped].filter((candidate) => isValidIban(candidate));
}

function isValidIban(value: string): boolean {
  const compact = value.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(compact)) return false;
  const rearranged = `${compact.slice(4)}${compact.slice(0, 4)}`;
  let remainder = 0;
  for (const char of rearranged) {
    const expanded = char >= 'A' && char <= 'Z' ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of expanded) {
      remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
    }
  }
  return remainder === 1;
}

function readConfidence(
  value: unknown,
  confidenceField: string,
  requireConfidence: boolean,
): { confidence: number | null; finding?: GuardrailFinding } {
  const raw = getByPath(value, confidenceField);
  if (raw === undefined || raw === null || raw === '') {
    if (!requireConfidence) return { confidence: null };
    return {
      confidence: null,
      finding: finding(
        'confidence',
        'missing',
        `Confidence field "${confidenceField}" is missing`,
        'reject',
        confidenceField,
      ),
    };
  }

  const numeric = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1) {
    return {
      confidence: null,
      finding: finding(
        'confidence',
        'invalid',
        `Confidence field "${confidenceField}" must be a number from 0 to 1`,
        'reject',
        confidenceField,
      ),
    };
  }
  return { confidence: numeric };
}

function resolveSchema(schema: unknown): { schema: JsonSchema | null; findings: GuardrailFinding[] } {
  let parsed = schema;
  if (typeof schema === 'string') {
    const trimmed = schema.trim();
    if (!trimmed) {
      return {
        schema: null,
        findings: [finding('config', 'schema_required', 'A JSON schema is required', 'reject')],
      };
    }
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return {
        schema: null,
        findings: [finding('config', 'schema_unparseable', 'JSON schema is not valid JSON', 'reject')],
      };
    }
  }

  if (parsed === undefined || parsed === null) {
    return {
      schema: null,
      findings: [finding('config', 'schema_required', 'A JSON schema is required', 'reject')],
    };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      schema: null,
      findings: [finding('config', 'schema_invalid', 'JSON schema must be an object', 'reject')],
    };
  }

  const document = parsed as JsonSchema;
  const unsupported = collectUnsupported(document, '$');
  if (unsupported.length > 0) {
    return {
      schema: null,
      findings: [
        finding(
          'config',
          'schema_unsupported',
          `JSON schema uses unsupported keywords: ${unsupported.join(', ')}`,
          'reject',
        ),
      ],
    };
  }

  const patternError = collectPatternErrors(document, '$');
  if (patternError) {
    return {
      schema: null,
      findings: [finding('config', 'schema_invalid_pattern', patternError, 'reject')],
    };
  }

  return { schema: document, findings: [] };
}

function collectUnsupported(schema: JsonSchema, path: string): string[] {
  const found: string[] = [];
  for (const key of UNSUPPORTED_SCHEMA_KEYS) {
    if (key in schema) found.push(`${path}.${key}`);
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== 'boolean'
  ) {
    found.push(`${path}.additionalProperties`);
  }
  if (schema.properties) {
    for (const [name, child] of Object.entries(schema.properties)) {
      if (child && typeof child === 'object') found.push(...collectUnsupported(child, `${path}.properties.${name}`));
    }
  }
  if (schema.items && typeof schema.items === 'object') {
    found.push(...collectUnsupported(schema.items, `${path}.items`));
  }
  return found;
}

function collectPatternErrors(schema: JsonSchema, path: string): string | null {
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string' || isUnsafePattern(schema.pattern)) {
      return `Pattern at ${path} is empty, too long, or nested in a way that is not allowed`;
    }
    try {
      new RegExp(schema.pattern);
    } catch {
      return `Pattern at ${path} is not a valid regular expression`;
    }
  }
  if (schema.properties) {
    for (const [name, child] of Object.entries(schema.properties)) {
      if (child && typeof child === 'object') {
        const error = collectPatternErrors(child, `${path}.properties.${name}`);
        if (error) return error;
      }
    }
  }
  if (schema.items && typeof schema.items === 'object') {
    return collectPatternErrors(schema.items, `${path}.items`);
  }
  return null;
}

function isUnsafePattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) return true;
  return /(\([^)]*[*+][^)]*\))[*+]/.test(pattern);
}

interface SchemaError {
  path: string;
  message: string;
}

function validateInstance(schema: JsonSchema, value: unknown, path: string): SchemaError[] {
  const errors: SchemaError[] = [];

  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push({ path, message: `${path} must equal the required constant` });
  }
  if (schema.enum && !schema.enum.some((candidate) => deepEqual(candidate, value))) {
    errors.push({ path, message: `${path} must be one of the allowed values` });
  }

  const declaredTypes = schema.type === undefined ? undefined : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (declaredTypes && !declaredTypes.some((typeName) => matchesType(typeName, value))) {
    errors.push({ path, message: `${path} must be ${declaredTypes.join(' or ')}` });
    return errors;
  }

  if (isPlainObject(value)) validateObject(schema, value, path, errors);
  if (Array.isArray(value)) validateArray(schema, value, path, errors);
  if (typeof value === 'string') validateString(schema, value, path, errors);
  if (typeof value === 'number') validateNumber(schema, value, path, errors);

  return errors;
}

function validateObject(schema: JsonSchema, value: Record<string, unknown>, path: string, errors: SchemaError[]): void {
  const properties = schema.properties ?? {};
  if (schema.required) {
    for (const key of schema.required) {
      if (value[key] === undefined) {
        errors.push({ path: joinPath(path, key), message: `${joinPath(path, key)} is required` });
      }
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in properties)) {
        errors.push({ path: joinPath(path, key), message: `${joinPath(path, key)} is not allowed` });
      }
    }
  }
  for (const [key, child] of Object.entries(properties)) {
    if (value[key] !== undefined && child) {
      errors.push(...validateInstance(child, value[key], joinPath(path, key)));
    }
  }
}

function validateArray(schema: JsonSchema, value: unknown[], path: string, errors: SchemaError[]): void {
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push({ path, message: `${path} must contain at least ${schema.minItems} item(s)` });
  }
  if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push({ path, message: `${path} must contain at most ${schema.maxItems} item(s)` });
  }
  if (schema.items && typeof schema.items === 'object') {
    value.forEach((item, index) => {
      errors.push(...validateInstance(schema.items as JsonSchema, item, `${path}[${index}]`));
    });
  }
}

function validateString(schema: JsonSchema, value: string, path: string, errors: SchemaError[]): void {
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    errors.push({ path, message: `${path} must be at least ${schema.minLength} character(s)` });
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push({ path, message: `${path} must be at most ${schema.maxLength} character(s)` });
  }
  if (schema.pattern) {
    const regex = new RegExp(schema.pattern);
    if (!regex.test(value)) {
      errors.push({ path, message: `${path} does not match the required pattern` });
    }
  }
  if (schema.format && !matchesFormat(schema.format, value)) {
    errors.push({ path, message: `${path} must be a valid ${schema.format}` });
  }
}

function validateNumber(schema: JsonSchema, value: number, path: string, errors: SchemaError[]): void {
  if (!Number.isFinite(value)) {
    errors.push({ path, message: `${path} must be a finite number` });
    return;
  }
  if (schema.minimum !== undefined && value < schema.minimum) {
    errors.push({ path, message: `${path} must be >= ${schema.minimum}` });
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    errors.push({ path, message: `${path} must be <= ${schema.maximum}` });
  }
  if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
    errors.push({ path, message: `${path} must be > ${schema.exclusiveMinimum}` });
  }
  if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
    errors.push({ path, message: `${path} must be < ${schema.exclusiveMaximum}` });
  }
}

function matchesType(typeName: string, value: unknown): boolean {
  switch (typeName) {
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function matchesFormat(format: string, value: string): boolean {
  switch (format) {
    case 'email':
      return /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(value);
    case 'date':
      return isIsoDate(value);
    case 'date-time':
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && !Number.isNaN(Date.parse(value));
    case 'uuid':
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    case 'uri':
      try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        return false;
      }
    default:
      return true;
  }
}

function isIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!year || !month || !day) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function joinPath(parent: string, key: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return `${parent}.${key}`;
  return `${parent}[${JSON.stringify(key)}]`;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right) return false;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => deepEqual(leftRecord[key], rightRecord[key]));
}
