/** Discovery metadata only; routes never confer payment authority. */
export function businessRouteReferences(origin = 'https://evidence.contact') {
  const url = (path: string) => new URL(path, origin).href;
  return { manifest: url('/business-routes.json'), graph: url('/business-routes.graph.json'),
    guide: url('/business-routes.md'), schema: url('/business-routes.schema.json'),
    execution: 'descriptive_only' as const, paymentAuthority: false as const };
}
