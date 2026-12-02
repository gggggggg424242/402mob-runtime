import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { buildRuntime, buildRuntimeToolTypes } from '../deploy/build-runtime.mjs';
import { runtimeSource } from '../deploy/runtime-source.mjs';

const root = resolve(import.meta.dirname, '..');
const descriptor = JSON.parse(readFileSync(join(root, 'packages/agent-runtime/package.json'), 'utf8'));
assert.equal(Object.keys(descriptor.dependencies ?? {}).length, 0, 'Consumer archive must not fetch registry dependencies');
const directory = mkdtempSync(join(tmpdir(), '402mob-runtime-pack-'));
try {
  const bundle = await buildRuntime(root);
  const agentTools = await buildRuntime(root, 'src/runtime/agent-tools.ts');
  const recovery = await buildRuntime(root, 'src/runtime/recovery-check.ts');
  // Retain full license notices for every third-party package included in the bundle.
  const packages = new Map();
  for (const file of Object.keys({ ...bundle.metafile.inputs, ...recovery.metafile.inputs, ...agentTools.metafile.inputs })) {
    if (!/(^|\/)node_modules\//.test(file)) continue;
    let dir = dirname(join(root, file));
    let found = false;
    while (dirname(dir) !== dir) {
      const file = join(dir, 'package.json');
      if (existsSync(file)) {
        const pkg = JSON.parse(readFileSync(file, 'utf8'));
        if (pkg.name && pkg.version) { packages.set(dir, pkg); found = true; break; }
      }
      dir = dirname(dir);
    }
    assert.ok(found, 'Missing package identity for bundled module');
  }
  const notices = [], bundledDependencies = [];
  for (const [dir, pkg] of [...packages].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
    const licenses = readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && /^(?:licen[cs]e|copying|notice)(?:[.-]|$)/i.test(f.name));
    assert.ok(licenses.length, `Missing license text for ${pkg.name}`);
    bundledDependencies.push({ name: pkg.name, version: pkg.version, license: pkg.license ?? null });
    notices.push(`${pkg.name}@${pkg.version}\n${licenses.map(f => readFileSync(join(dir, f.name), 'utf8')).join('\n')}`);
  }
  const files = ['bin/402mob-runtime', 'dist/runtime/cli.js', 'dist/runtime/agent-tools.js', 'dist/runtime/agent-tools.d.ts', 'THIRD-PARTY-NOTICES.txt', 'checks/recovery.mjs', 'checks/block-network.cjs', 'SOURCE.json'];
  mkdirSync(join(directory, 'checks'));
  mkdirSync(join(directory, 'guides'));
  files.push('guides/prepared-exchange.md');
  copyFileSync(join(root, 'public/prepared-exchange.md'), join(directory, 'guides/prepared-exchange.md'));
  writeFileSync(join(directory, 'checks/recovery.mjs'), recovery.outputFiles[0].contents);
  copyFileSync(join(root, 'packages/agent-runtime/checks/block-network.cjs'), join(directory, 'checks/block-network.cjs'));
  const source = await runtimeSource(root, [bundle, recovery, agentTools]);
  writeFileSync(join(directory, 'SOURCE.json'), JSON.stringify(source, null, 2) + '\n');
  mkdirSync(join(directory, 'dist/runtime'), { recursive: true });
  mkdirSync(join(directory, 'bin'));
  writeFileSync(join(directory, 'dist/runtime/cli.js'), bundle.outputFiles[0].contents);
  writeFileSync(join(directory, 'dist/runtime/agent-tools.js'), agentTools.outputFiles[0].contents);
  writeFileSync(join(directory,'dist/runtime/agent-tools.d.ts'),buildRuntimeToolTypes(root));
  writeFileSync(join(directory, 'bin/402mob-runtime'), "#!/usr/bin/env node\nimport '../dist/runtime/cli.js';\n", { mode: 0o755 });
  writeFileSync(join(directory, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n========================================\n\n'));
  for (const file of ['index.html', 'app.js', 'browser-wallet.js', 'metamask.js', 'style.css', 'favicon.svg']) {
    const path = 'public/wallet/' + file; files.push(path); mkdirSync(dirname(join(directory, path)), { recursive: true });
    copyFileSync(join(root, path), join(directory, path));
  }
  for (const file of ['package.json', 'README.md', 'LICENSE']) copyFileSync(join(root, 'packages/agent-runtime', file), join(directory, file));
  const output = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], { cwd: directory, encoding: 'utf8' }))[0];
  const expected = [...files, 'package.json', 'README.md', 'LICENSE'].sort();
  assert.deepEqual(output.files.map(f => f.path).sort(), expected, 'Unexpected package contents');
  const bytes = readFileSync(join(directory, output.filename)), sha256 = createHash('sha256').update(bytes).digest('hex');
  const download = '/downloads/' + output.filename; mkdirSync(join(root, 'public/downloads'), { recursive: true });
  const receiptPath = join(root, 'packages/agent-runtime/npm-release.json');
  const receipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : null;
  if (receipt?.version === descriptor.version) assert.equal(receipt.sha256, sha256, 'Published version is immutable; bump version before changing bytes');
  copyFileSync(join(directory, output.filename), join(root, 'public', download));
  const npmPublished = receipt?.version === descriptor.version && receipt?.sha256 === sha256;
  const release = { package: descriptor.name, version: descriptor.version, distribution: npmPublished ? 'npm_and_standalone_archive' : 'standalone_archive',
    npmPublished, download: 'https://evidence.contact' + download, sha256, bytes: bytes.length,
    entrypoint: '402mob-runtime', standaloneEntrypoint: 'package/bin/402mob-runtime', registryRequiredForArchive: false,
    node: descriptor.engines.node, platforms: descriptor.os, files: expected, bundledDependencies };
  for (const path of ['packages/agent-runtime/release.json', 'public/agent-runtime-release.json']) {
    writeFileSync(join(root, path), JSON.stringify(release, null, 2) + '\n');
  }
  console.log(JSON.stringify({ download, sha256, bytes: bytes.length, files: expected.length, bundledPackages: bundledDependencies.length }, null, 2));
} finally { rmSync(directory, { recursive: true, force: true }); }
