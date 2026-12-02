import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publicationSnapshot } from './build-runtime.mjs';
import { createHash } from 'node:crypto';
// Content fingerprints remain reproducible across commits; no claim of npm attestation.
export async function runtimeSource(root, bundles) {
  const paths = new Set(bundles.flatMap(bundle => Object.keys(bundle.metafile.inputs)).filter(path => !/(^|\/)node_modules\//.test(path) && !path.includes(':')));
  paths.add('public/prepared-exchange.md');
  for (const path of paths) if (path.startsWith('../') || path.startsWith('/')) throw new Error('Build source outside checkout: ' + path);
  for (const path of ['package-lock.json', 'deploy/build-runtime.mjs', 'deploy/runtime-source.mjs', 'scripts/package-agent-runtime.mjs', 'packages/agent-runtime/package.json', 'packages/agent-runtime/checks/block-network.cjs']) paths.add(path);
  return { repository: 'https://github.com/gggggggg424242/402mob', packageDirectory:'packages/agent-runtime',
    kind:'source-file-sha256-inventory', npmProvenanceAttestation:false, publicationFlagsNormalized:['src/runtime/distribution.ts'],
    files:Object.fromEntries([...paths].sort().map(path => [path, createHash('sha256').update(path === 'src/runtime/distribution.ts' ? publicationSnapshot(readFileSync(join(root,path),'utf8')) : readFileSync(join(root,path))).digest('hex')])) };
}
