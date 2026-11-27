/** Checksum metadata is separate so the package does not contain its own hash. */
export const runtimeDistribution = {
  package: '402mob-runtime',
  version: '0.5.0',
  distribution: 'standalone_archive',
  npmPublished: false,
  download: 'https://evidence.contact/downloads/402mob-runtime-0.5.0.tgz',
  release: 'https://evidence.contact/agent-runtime-release.json',
  guide: 'https://evidence.contact/agent-runtime.md#install-the-runtime',
  command: '402mob-runtime',
  registryInstallSupported: false,
  npm: { spec: '402mob-runtime@0.5.0', registry: 'https://registry.npmjs.org',
    command: 'npm exec --yes --package=402mob-runtime@0.5.0 -- 402mob-runtime' },
  archive: { dependenciesBundled: true, requiresNpm: false, requiresRegistry: false,
    entrypoint: 'package/bin/402mob-runtime', guide: 'https://evidence.contact/agent-runtime.md#option-2-direct-download-without-npm' },
} as const;
