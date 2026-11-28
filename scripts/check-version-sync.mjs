#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const TAG_RE = /^v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/;

function readNormalized(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function readWorkspacePackageVersion(cargoTomlPath) {
  const lines = readNormalized(cargoTomlPath).split('\n');
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inSection = line === '[workspace.package]';
      continue;
    }
    if (inSection) {
      const match = line.match(/^version\s*=\s*"([^"]+)"/);
      if (match) {
        return match[1];
      }
    }
  }
  throw new Error(`Could not locate [workspace.package] version in ${cargoTomlPath}`);
}

function readCargoLockPackageVersion(cargoLockPath, packageName) {
  const lines = readNormalized(cargoLockPath).split('\n');
  let inPackage = false;
  let currentName = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '[[package]]') {
      inPackage = true;
      currentName = null;
      continue;
    }
    if (!inPackage) {
      continue;
    }
    if (line.startsWith('[')) {
      inPackage = false;
      currentName = null;
      continue;
    }
    const nameMatch = line.match(/^name\s*=\s*"([^"]+)"/);
    if (nameMatch) {
      currentName = nameMatch[1];
      continue;
    }
    if (currentName === packageName) {
      const verMatch = line.match(/^version\s*=\s*"([^"]+)"/);
      if (verMatch) {
        return verMatch[1];
      }
    }
  }
  throw new Error(`Could not locate package "${packageName}" in ${cargoLockPath}`);
}

/**
 * Checks version equality across package.json, package-lock.json, Cargo.toml,
 * src-tauri/tauri.conf.json, Cargo.lock (ielts-speaking-studio & speaking-core),
 * and an optional --tag vX.Y.Z argument. Fully CRLF-safe.
 */
export function checkVersionSync(repoRoot, { tag } = {}) {
  const root = resolve(repoRoot);
  const pkgJson = JSON.parse(readNormalized(join(root, 'package.json')));
  const pkgLock = JSON.parse(readNormalized(join(root, 'package-lock.json')));
  const tauriConf = JSON.parse(readNormalized(join(root, 'src-tauri', 'tauri.conf.json')));

  const entries = [
    { source: 'package.json', version: pkgJson.version },
    { source: 'package-lock.json', version: pkgLock.version },
  ];

  if (pkgLock.packages && pkgLock.packages[''] && typeof pkgLock.packages[''].version === 'string') {
    entries.push({ source: 'package-lock.json (packages[""])', version: pkgLock.packages[''].version });
  }

  entries.push(
    { source: 'Cargo.toml ([workspace.package])', version: readWorkspacePackageVersion(join(root, 'Cargo.toml')) },
    { source: 'src-tauri/tauri.conf.json', version: tauriConf.version },
    { source: 'Cargo.lock (ielts-speaking-studio)', version: readCargoLockPackageVersion(join(root, 'Cargo.lock'), 'ielts-speaking-studio') },
    { source: 'Cargo.lock (speaking-core)', version: readCargoLockPackageVersion(join(root, 'Cargo.lock'), 'speaking-core') },
  );

  let expectedVersion = pkgJson.version;
  if (tag !== undefined && tag !== null && tag !== '') {
    const match = String(tag).trim().match(TAG_RE);
    if (!match) {
      throw new Error(`Invalid SemVer tag "${tag}". Expected format: vX.Y.Z or vX.Y.Z-prerelease`);
    }
    expectedVersion = match[1];
    entries.push({ source: `--tag (${tag})`, version: expectedVersion });
  }

  if (!expectedVersion || !SEMVER_RE.test(expectedVersion)) {
    throw new Error(`Invalid SemVer version "${expectedVersion}"`);
  }

  const mismatches = [];
  for (const entry of entries) {
    if (entry.version !== expectedVersion) {
      mismatches.push(`${entry.source}: expected "${expectedVersion}", found "${entry.version}"`);
    }
  }

  // If tag was passed and package.json differs from tag, also include --tag explicitly in mismatch summary.
  if (tag && pkgJson.version !== expectedVersion && !mismatches.some((m) => m.includes('--tag'))) {
    mismatches.push(`--tag (${tag}): workspace package.json is "${pkgJson.version}", tag requires "${expectedVersion}"`);
  }

  return {
    ok: mismatches.length === 0,
    version: expectedVersion,
    entries,
    mismatches,
  };
}

function parseCliArgs(argv) {
  let tag;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') {
      tag = argv[i + 1];
      if (!tag) {
        throw new Error('Missing value for --tag');
      }
      i += 1;
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    } else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/check-version-sync.mjs [--tag vX.Y.Z]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { tag };
}

const isDirectExecution =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectExecution) {
  try {
    const { tag } = parseCliArgs(process.argv.slice(2));
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const result = checkVersionSync(repoRoot, { tag });

    for (const entry of result.entries) {
      console.log(`  ${entry.source}: ${entry.version}`);
    }

    if (!result.ok) {
      console.error('\nVersion sync check FAILED:');
      for (const mismatch of result.mismatches) {
        console.error(`  - ${mismatch}`);
      }
      process.exit(1);
    }

    console.log(`\nVersion sync OK (${result.version}).`);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
