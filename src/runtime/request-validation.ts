import { z } from 'zod';
import { RuntimeFault, canonical, amount } from './common.js';

const pathPart = z.union([z.string().regex(/^(?:[A-Za-z_][A-Za-z0-9_]{0,63}|\*)$/), z.number().int().min(0).max(1000000)]);
export const validationIssue = z.object({
  path: z.array(pathPart).max(16),
  code: z.enum(['invalid_type', 'invalid_format', 'invalid_decimal', 'invalid_value', 'too_small', 'too_big', 'unrecognized_keys', 'invalid_union', 'constraint_failed']),
  expected: z.enum(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null', 'uuid', 'url', 'datetime', 'email', 'positive_usdc_decimal_up_to_6_places', 'schema_value', 'schema_format', 'schema_constraint', 'declared_fields_only', 'one_schema_variant']).optional(),
  minimum: z.number().finite().min(-1000000000).max(1000000000).optional(),
  maximum: z.number().finite().min(-1000000000).max(1000000000).optional(),
  inclusive: z.boolean().optional(),
}).strict();
export const requestValidation = z.object({
  protocol: z.literal('402mob.request-validation.v1'), scope: z.literal('request_arguments'),
  issues: z.array(validationIssue).min(1).max(16), truncated: z.boolean(),
  preserveTask: z.literal(true), automaticRetry: z.literal(false),
}).strict();
export type RequestValidation = z.infer<typeof requestValidation>;
export class RequestValidationFault extends RuntimeFault {
  constructor(readonly validation: RequestValidation) { super('schema_mismatch'); }
}

type Schema = Record<string, any>;
function expanded(nodes: Schema[], root: Schema): Schema[] {
  const out: Schema[] = [], seen = new Set<Schema>();
  const visit = (node: Schema, depth: number) => {
    if (!node || typeof node !== 'object' || seen.has(node) || depth > 24 || out.length >= 256) return;
    seen.add(node); out.push(node);
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
      let ref: any = root;
      for (const key of node.$ref.slice(2).split('/')) ref = ref?.[key.replace(/~1/g, '/').replace(/~0/g, '~')];
      visit(ref, depth + 1);
    }
    for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(node[key])) for (const child of node[key]) visit(child, depth + 1);
  };
  for (const node of nodes) visit(node, 0);
  return out;
}
/** Only schema-declared property names survive. Dynamic record keys and unknown paths are redacted. */
function safePath(path: PropertyKey[], root: Schema): Array<string | number> {
  let nodes = expanded([root], root); const result: Array<string | number> = [];
  for (const part of path.slice(0, 16)) {
    let children: Schema[] = [];
    if (typeof part === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(part)) {
      children = nodes.flatMap(n => n.properties && Object.hasOwn(n.properties, part) ? [n.properties[part]] : []);
    }
    if (children.length) result.push(part as string);
    else if (typeof part === 'number' && Number.isSafeInteger(part) && part >= 0 && part <= 1000000 && nodes.some(n => n.items || n.prefixItems)) {
      result.push(part); children = nodes.flatMap(n => n.prefixItems?.[part] ? [n.prefixItems[part]] : n.items && typeof n.items === 'object' ? [n.items] : []);
    } else {
      result.push('*'); children = nodes.flatMap(n => n.additionalProperties && typeof n.additionalProperties === 'object' ? [n.additionalProperties] : []);
      // Unknown/free-form nested fields cannot become a channel for input values.
      if (!children.length) break;
    }
    nodes = expanded(children, root);
  }
  return result;
}
const amountPattern = '/' + (z.toJSONSchema(amount) as Schema).pattern + '/';
function project(issue: z.core.$ZodIssue, root: Schema): z.infer<typeof validationIssue> {
  const raw = issue as z.core.$ZodIssue & { expected?: string; format?: string; pattern?: string; minimum?: unknown; maximum?: unknown; inclusive?: boolean };
  const base = { path: safePath(issue.path, root) };
  const types = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];
  let code: z.infer<typeof validationIssue>['code'] = 'constraint_failed', expected = 'schema_constraint';
  if (issue.code === 'invalid_type') { code = 'invalid_type'; expected = types.includes(raw.expected ?? '') ? raw.expected! : 'schema_value'; }
  else if (issue.code === 'invalid_format') {
    code = raw.pattern === amountPattern ? 'invalid_decimal' : 'invalid_format';
    expected = code === 'invalid_decimal' ? 'positive_usdc_decimal_up_to_6_places' : ['uuid', 'url', 'datetime', 'email'].includes(raw.format ?? '') ? raw.format! : 'schema_format';
  } else if (issue.code === 'invalid_value') { code = 'invalid_value'; expected = 'schema_value'; }
  else if (issue.code === 'unrecognized_keys') { code = 'unrecognized_keys'; expected = 'declared_fields_only'; }
  else if (issue.code === 'invalid_union') { code = 'invalid_union'; expected = 'one_schema_variant'; }
  else if (issue.code === 'too_small' || issue.code === 'too_big') { code = issue.code; }
  const bounds: Record<string, number | boolean> = {};
  for (const key of ['minimum', 'maximum'] as const) if (typeof raw[key] === 'number' && Number.isFinite(raw[key]) && Math.abs(raw[key]) <= 1000000000) bounds[key] = raw[key];
  if (Object.keys(bounds).length && typeof raw.inclusive === 'boolean') bounds.inclusive = raw.inclusive;
  return validationIssue.parse({ ...base, code, expected, ...bounds });
}
/** Call only at the caller-input boundary, never on saved state or command output. */
export function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const root = z.toJSONSchema(schema, { io: 'input' }) as Schema, issues: z.infer<typeof validationIssue>[] = [], seen = new Set<string>();
  for (const issue of parsed.error.issues.slice(0, 64)) {
    const safe = project(issue, root), key = canonical(safe);
    if (!seen.has(key) && issues.length < 16) { seen.add(key); issues.push(safe); }
  }
  throw new RequestValidationFault(requestValidation.parse({ protocol: '402mob.request-validation.v1', scope: 'request_arguments', issues,
    truncated: parsed.error.issues.length > 16 || parsed.error.issues.some(i => i.path.length > 16), preserveTask: true, automaticRetry: false }));
}
/** Remote details require both a matching error envelope and a caller-known request schema. */
export function parsePeerValidation(status: number, code: string | undefined, value: unknown, schema?: z.ZodType): RequestValidation | undefined {
  if (status !== 400 || code !== 'schema_mismatch' || !schema) return undefined;
  const parsed = requestValidation.safeParse(value); if (!parsed.success) return undefined;
  const root = z.toJSONSchema(schema, { io: 'input' }) as Schema;
  return { ...parsed.data, issues: parsed.data.issues.map(i => ({ ...i, path: safePath(i.path, root) })) };
}
