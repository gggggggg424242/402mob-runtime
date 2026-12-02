import { z } from 'zod';
import { lookupOutput } from '../resource-lookup-schema.js';
import { resourceResults } from './catalog.js';
import { ledgerPage } from './purchase-ledger.js';
import { requireThat } from './common.js';

export const compactSources = ['lookup_resources', 'list_purchase_transactions', 'buyer_resources'] as const;
export type CompactSource = typeof compactSources[number];
const sources = { lookup_resources: lookupOutput, list_purchase_transactions: ledgerPage, buyer_resources: resourceResults };
type Json = z.infer<ReturnType<typeof z.json>>;

/** CLI presentation only. Full command and transport contracts remain unchanged. */
export const compactPage = z.object({
  protocol: z.literal('402mob.compact-page.v1'),
  source: z.enum(compactSources),
  authorizesPayment: z.literal(false),
  meta: z.record(z.string(), z.json()),
  columns: z.array(z.array(z.string()).min(1).max(2)).max(100)
    .describe('Paths relative to each original item. Each row has one cell per column, in this order.'),
  rows: z.array(z.array(z.json()).max(100)).max(100),
  missing: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])).max(10000)
    .describe('Zero-based [row, column] pairs whose null cells mean absent properties. Other null cells are genuine null values.'),
}).strict();

/** No reads, writes, network, truncation, ranking, or synthesized continuations. */
export function compactResult(source: CompactSource, value: unknown): z.infer<typeof compactPage> {
  requireThat(Object.hasOwn(sources, source), 'compact_output_not_supported');
  const parsed = sources[source].safeParse(value);
  requireThat(parsed.success, 'runtime_response_schema_mismatch');
  // Match the source's JSON representation, including omission of optional undefined fields.
  const { items, ...meta } = JSON.parse(JSON.stringify(parsed.data)) as { items: Record<string, Json>[]; [key: string]: unknown };
  const columns: string[][] = [], index = new Map<string, number>();
  const entries = items.map(item => {
    const cells = new Map<number, Json>();
    const add = (path: string[], value: Json) => {
      const key = JSON.stringify(path);
      let column = index.get(key);
      if (column === undefined) { column = columns.length; columns.push(path); index.set(key, column); }
      cells.set(column, value);
    };
    for (const [key, value] of Object.entries(item)) {
      // The resource-list envelope nests its repeated fields one level deeper.
      if (source === 'buyer_resources' && (key === 'merchant' || key === 'offer')) {
        for (const [child, cell] of Object.entries(value as Record<string, Json>)) add([key, child], cell);
      } else add([key], value);
    }
    return cells;
  });
  const missing: [number, number][] = [];
  const rows = entries.map((cells, row) => columns.map((_, column) => {
    if (!cells.has(column)) { missing.push([row, column]); return null; }
    return cells.get(column)!;
  }));
  return compactPage.parse({ protocol: '402mob.compact-page.v1', source, authorizesPayment: false, meta, columns, rows, missing });
}

/** Reject an unsupported flag before resolving credentials or dispatching any command. */
export function compactSourceForCli(positionals: readonly string[], command?: string): CompactSource {
  if (positionals.length === 1 && positionals[0] === 'command' || positionals.length === 0) {
    requireThat(command === 'lookup_resources' || command === 'list_purchase_transactions', 'compact_output_not_supported');
    return command;
  }
  if (positionals.length === 2 && positionals[0] === 'buyer') {
    if (positionals[1] === 'lookup') return 'lookup_resources';
    if (positionals[1] === 'resources') return 'buyer_resources';
  }
  requireThat(false, 'compact_output_not_supported');
}
