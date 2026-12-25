import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export interface VersionInfo {
  appVersion: string;
  e2eVersion: string;
}

const require = createRequire(import.meta.url);

function findPackageVersion(entryPath: string, expectedName: string): string {
  let dir = dirname(entryPath);
  while (true) {
    const pkgPath = join(dir, 'package.json');
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === expectedName && typeof pkg.version === 'string') {
        return pkg.version;
      }
    } catch {
      // Continue walking up to the package root.
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not locate package.json for "${expectedName}"`);
    }
    dir = parent;
  }
}

/**
 * Reads the application's own version and the installed `e2e` package version.
 */
export function getVersions(): VersionInfo {
  const ownPkg = require('../package.json') as { version: string };
  // e2e's package.json exports map omits ./package.json, so resolve the main entry and walk up.
  const e2eEntry = require.resolve('e2e');
  const e2eVersion = findPackageVersion(e2eEntry, 'e2e');

  return {
    appVersion: ownPkg.version,
    e2eVersion,
  };
}
