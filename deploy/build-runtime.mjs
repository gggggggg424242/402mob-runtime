import assert from 'node:assert/strict';
import { builtinModules } from 'node:module';
import { readFileSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import { resolve, join } from 'node:path';

/** The packer and deployment preflight use the same fresh source build. No dist input. */
export async function buildRuntime(root, entry = 'src/runtime/cli.ts') {
  // esbuild canonicalizes /var and /private/var aliases before onLoad callbacks.
  root = realpathSync(root);
  // Loaded only after cheap archive checks. Requires the checkout's locked dev dependencies.
  const { build } = await import('esbuild');
  const bundle = await build({ absWorkingDir: root, entryPoints: [entry], bundle: true, write: false,
    outfile: 'dist/runtime/cli.js', platform: 'node', target: 'node24', format: 'esm',
    preserveSymlinks: true, metafile: true, sourcemap: false, legalComments: 'eof', logLevel: 'silent',
    plugins: [{ name: 'optional-native-websocket', setup(builder) {
      // Keep ws on its built-in JS fallback; never capture native optional peers
      // from an ancestor node_modules outside this checkout's lockfile.
      builder.onResolve({ filter: /^(?:bufferutil|utf-8-validate)$/ }, args => ({path:args.path, namespace:'optional-native'}));
      builder.onLoad({filter:/.*/, namespace:'optional-native'}, () => ({contents:'throw new Error("Optional native WebSocket extension unavailable");',loader:'js'}));
    } }, { name: 'publication-snapshot', setup(builder) {
      // An immutable archive is built before npm verification. Publishing may update
      // hosted metadata, but must not change executable bytes or the tested checksum.
      builder.onLoad({ filter: /[/\\]runtime[/\\]distribution\.ts$/ }, args => {
        if (resolve(args.path) !== resolve(root, 'src/runtime/distribution.ts')) return;
        const contents = publicationSnapshot(readFileSync(args.path, 'utf8'));
        return { contents, loader: 'ts' };
      });
    } }, { name: 'optional-debug-color', setup(builder) {
      // debug's optional terminal-color detector is absent. Disable that cosmetic probe.
      builder.onResolve({ filter: /^supports-color$/ }, () => ({ path: 'supports-color', namespace: 'optional-color' }));
      builder.onLoad({ filter: /.*/, namespace: 'optional-color' }, () => ({ contents: 'module.exports = false;', loader: 'js' }));
    } }],
    banner: { js: "import { createRequire as runtimeCreateRequire } from 'node:module';\nconst require = runtimeCreateRequire(import.meta.url);" } });
  assert.equal(bundle.warnings.length, 0, 'Inspect bundler warnings before releasing');
  const builtins = new Set([...builtinModules, ...builtinModules.map(name => 'node:' + name)]);
  for (const output of Object.values(bundle.metafile.outputs)) for (const item of output.imports) {
    assert.ok(item.external && builtins.has(item.path), `Unbundled dependency: ${item.path}`);
  }
  return bundle;
}

export function publicationSnapshot(contents) {
  for (const [pattern, replacement] of [
    [/npmPublished: (?:true|false)/g, 'npmPublished: false'],
    [/registryInstallSupported: (?:true|false)/g, 'registryInstallSupported: false'],
    [/distribution: '(?:standalone_archive|npm_and_standalone_archive)'/g, "distribution: 'standalone_archive'"],
  ]) {
    assert.equal([...contents.matchAll(pattern)].length, 1, 'Unexpected publication metadata shape');
    contents = contents.replace(pattern, replacement);
  }
  return contents;
}

export function buildRuntimeToolTypes(root){
  const directory=mkdtempSync(join(tmpdir(),'402mob-tool-types-'));
  try{execFileSync(join(root,'node_modules/.bin/tsc'),['-p',join(root,'tsconfig.json'),'--emitDeclarationOnly','--outDir',directory],{cwd:root,stdio:'pipe'});
    return readFileSync(join(directory,'runtime/agent-tools.d.ts'));
  }finally{rmSync(directory,{recursive:true,force:true});}
}
