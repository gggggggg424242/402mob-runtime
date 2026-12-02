# 402Mob runtime 0.6.0

Public source snapshot of the published buyer/seller runtime. It includes the build-input closure, not the hosted application or its private history.

## Reproduce the release

Running the runtime requires Node.js 24+ on Linux or macOS. To reproduce the archive checksum, use the release toolchain: Node.js 26.13.0 and npm 11.20.0. Older npm can produce different tar/gzip bytes even with identical package files. From this directory:

```sh
npm ci
node scripts/package-agent-runtime.mjs
mkdir -p /tmp/402mob-runtime-check
tar -xzf public/downloads/402mob-runtime-0.6.0.tgz -C /tmp/402mob-runtime-check
node /tmp/402mob-runtime-check/package/checks/recovery.mjs
node --require /tmp/402mob-runtime-check/package/checks/block-network.cjs /tmp/402mob-runtime-check/package/bin/402mob-runtime --schema
```

The packer requires the rebuilt archive to match the published SHA-256: `4798af7eb34457db97d44525519ffbfaffaea9e1c87317da9a5f0d90cb7cd72a`. SOURCE.json contains the recorded first-party input fingerprints. Dependency versions come from package-lock.json. The root package descriptor is preserved for that lockfile; application-oriented scripts that reference excluded files are not supported in this source snapshot. Use the commands above.

The crash check uses actual runtime processes and mocked settlement/receipt services, with no real transfers. See [the current runtime guide](https://evidence.contact/agent-runtime.md) for installation, business workflows and limits.

The immutable 0.5.0 package metadata and SOURCE.json retain the original private repository URL. This public repository supplies its source; it does not rewrite that archive or claim npm provenance attestation. The packaged README also preserves candidate wording from before publication.
