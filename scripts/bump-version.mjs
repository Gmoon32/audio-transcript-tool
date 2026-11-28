#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function hasTrailingNewline(text) {
  return text.endsWith('\n');
}

function writePreservingStyle(filePath, normalizedContent, originalRaw) {
  const eol = detectEol(originalRaw);
  const trailing = hasTrailingNewline(originalRaw);
  let out = normalizedContent.replace(/\r\n/g, '\n');
  if (trailing && !out.endsWith('\n')) {
    out += '\n';
  } else if (!trailing && out.endsWith('\n')) {
    out = out.slice(0, -1);
  }
  if (eol === '\r\n') {
    out = out.replace(/\n/g, '\r\n');
  }
  writeFileSync(filePath, out, 'utf8');
}

function updateJsonVersion(filePath, nextVersion, { updateLockRootPackage = false } = {}) {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  parsed.version = nextVersion;
  if (updateLockRootPackage && parsed.packages && parsed.packages['']) {
    parsed.packages[''].version = nextVersion;
  }
  const serialized = JSON.stringify(parsed, null, 2);
  writePreservingStyle(filePath, serialized, raw);
}

function updateCargoWorkspaceVersion(cargoTomlPath, nextVersion) {
  const raw = readFileSync(cargoTomlPath, 'utf8');
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let inSection = false;
  let replaced = false;

  const updatedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inSection = trimmed === '[workspace.package]';
      return line;
    }
    if (inSection && !replaced && /^version\s*=\s*"[^"]+"/.test(trimmed)) {
      replaced = true;
      return line.replace(/(version\s*=\s*")[^"]+(")/, `$1${nextVersion}$2`);
    }
    return line;
  });

  if (!replaced) {
    throw new Error(`Could not locate [workspace.package] version in ${cargoTomlPath}`);
  }

  writePreservingStyle(cargoTomlPath, updatedLines.join('\n'), raw);
}

/**
 * Updates version across package.json, package-lock.json, Cargo.toml ([workspace.package]),
 * and src-tauri/tauri.conf.json while preserving each file's existing line endings.
 */
export function bumpVersion(repoRoot, nextVersion) {
  const version = String(nextVersion ?? '').trim();
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer version "${version}". Expected X.Y.Z or X.Y.Z-prerelease (without leading "v").`);
  }

  const root = resolve(repoRoot);
  const targets = [
    { rel: 'package.json', run: (p) => updateJsonVersion(p, version) },
    { rel: 'package-lock.json', run: (p) => updateJsonVersion(p, version, { updateLockRootPackage: true }) },
    { rel: 'Cargo.toml', run: (p) => updateCargoWorkspaceVersion(p, version) },
    { rel: join('src-tauri', 'tauri.conf.json'), run: (p) => updateJsonVersion(p, version) },
  ];

  const updatedFiles = [];
  for (const target of targets) {
    const fullPath = join(root, target.rel);
    target.run(fullPath);
    updatedFiles.push(target.rel);
  }

  return { version, updatedFiles };
}

const isDirectExecution =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectExecution) {
  try {
    const nextVersion = process.argv[2];
    if (!nextVersion || nextVersion === '-h' || nextVersion === '--help') {
      console.log('Usage: node scripts/bump-version.mjs <semver>');
      console.log('Example: node scripts/bump-version.mjs 0.2.0');
      process.exit(nextVersion ? 0 : 1);
    }

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const result = bumpVersion(repoRoot, nextVersion);

    console.log(`Updated version to ${result.version} in:`);
    for (const file of result.updatedFiles) {
      console.log(`  - ${file}`);
    }
    console.log('\nNext steps:');
    console.log('  1. cargo update --workspace');
    console.log(`  2. node scripts/check-version-sync.mjs --tag v${result.version}`);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
