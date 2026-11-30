#!/usr/bin/env node
/**
 * Assembles and uploads the canonical Tauri v2 desktop updater manifest (`latest.json`)
 * and optional `SHA256SUMS.txt` for a GitHub Draft Release.
 *
 * Platform notes:
 * - Desktop auto-updater platforms included in `latest.json`:
 *     * windows-x86_64 + windows-x86_64-nsis  -> *-setup.exe + .sig
 *     * darwin-aarch64                        -> *_aarch64.app.tar.gz + .sig
 *     * linux-x86_64 + linux-x86_64-appimage  -> *.AppImage + .sig
 * - `darwin-x86_64` is intentionally omitted from required platforms because
 *   `ort-sys 2.0.0-rc.15` does not provide a prebuilt `x86_64-apple-darwin` binary.
 * - Android `.apk` is attached as a direct GitHub Release asset and verified in the
 *   QA summary, NOT placed in `latest.json`, because `tauri-plugin-updater` is desktop-only.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function validateMinisignSignature(rawSignature, label) {
  const sig = String(rawSignature ?? '').trim();
  if (!sig) {
    throw new Error(`Empty Minisign signature for ${label}`);
  }
  let decoded;
  try {
    decoded = Buffer.from(sig, 'base64').toString('utf8');
  } catch {
    throw new Error(`Invalid base64 Minisign signature for ${label}`);
  }
  const lines = decoded.split(/\r?\n/).filter((line) => line.length > 0);
  if (!decoded.startsWith('untrusted comment:') || lines.length < 2) {
    throw new Error(`Invalid Minisign signature payload for ${label} (missing untrusted comment / signature line)`);
  }
  return sig;
}

function findUniqueAsset(assets, predicate, label) {
  const matches = assets.filter(predicate);
  if (matches.length === 0) {
    throw new Error(`Missing required release asset for ${label}`);
  }
  if (matches.length > 1) {
    const names = matches.map((a) => a.name).join(', ');
    throw new Error(`Ambiguous release assets for ${label}: ${names}`);
  }
  return matches[0];
}

function findSignatureForAsset(assets, artifact, label) {
  const expectedSigName = `${artifact.name}.sig`;
  const sig = assets.find((a) => a.name === expectedSigName);
  if (!sig) {
    throw new Error(`Missing required Minisign signature asset "${expectedSigName}" for ${label}`);
  }
  return sig;
}

/**
 * Matches desktop updater artifacts, their companion `.sig` files, Android `.apk`,
 * and manual download bundles from a GitHub Release asset list.
 */
export function matchReleaseAssets(assets) {
  if (!Array.isArray(assets)) {
    throw new Error('Release assets must be an array');
  }

  const windowsArtifact = findUniqueAsset(
    assets,
    (a) => /-setup\.exe$/i.test(a.name),
    'windows-x86_64 (*-setup.exe)',
  );
  const windowsSig = findSignatureForAsset(assets, windowsArtifact, 'windows-x86_64');

  const macosArm64Artifact = findUniqueAsset(
    assets,
    (a) => /(?:^|[_.-])aarch64.*\.app\.tar\.gz$/i.test(a.name),
    'darwin-aarch64 (*_aarch64.app.tar.gz)',
  );
  const macosArm64Sig = findSignatureForAsset(assets, macosArm64Artifact, 'darwin-aarch64');

  const linuxAppImageArtifact = findUniqueAsset(
    assets,
    (a) => /\.AppImage$/i.test(a.name),
    'linux-x86_64 (*.AppImage)',
  );
  const linuxAppImageSig = findSignatureForAsset(assets, linuxAppImageArtifact, 'linux-x86_64');

  // Android APK is a standalone release asset (excluded from desktop latest.json).
  const apkMatches = assets.filter((a) => /\.apk$/i.test(a.name));
  const androidApk =
    apkMatches.find((a) => /android-arm64\.apk$/i.test(a.name)) ?? apkMatches[0] ?? null;

  const manualDownloads = assets.filter((a) => /\.(deb|dmg|apk)$/i.test(a.name));

  return {
    desktop: {
      windows: { artifact: windowsArtifact, signature: windowsSig },
      macosArm64: { artifact: macosArm64Artifact, signature: macosArm64Sig },
      linuxAppImage: { artifact: linuxAppImageArtifact, signature: linuxAppImageSig },
    },
    androidApk,
    manualDownloads,
  };
}

export function decodeNotesBase64(notesB64) {
  if (!notesB64) {
    return '';
  }
  return Buffer.from(String(notesB64), 'base64').toString('utf8').trim();
}

/**
 * Rewrites draft-release `untagged-<hash>` download paths to the canonical tag path.
 * GitHub exposes temporary URLs for assets attached to a draft release; those URLs
 * become stale once the release is published.
 */
export function normalizeReleaseAssetUrl(url, tag) {
  if (!url || typeof url !== 'string' || !tag) {
    return url;
  }
  return url.replace(/\/releases\/download\/untagged-[^/]+\//, `/releases/download/${tag}/`);
}

/**
 * Constructs canonical Tauri v2 `latest.json` using exact GitHub `browser_download_url`
 * values (automatically preserving GitHub's space -> dot filename normalization).
 * Pass `tag` when the release is still a draft so `untagged-<hash>` URLs are normalized.
 */
export function buildLatestManifest({
  version,
  notesB64 = '',
  pubDate = new Date().toISOString(),
  matched,
  signatures,
  tag = '',
}) {
  if (!version || typeof version !== 'string') {
    throw new Error('VERSION is required to build latest.json');
  }

  const getSig = (sigAsset, label) => {
    const raw = signatures instanceof Map ? signatures.get(sigAsset.name) : signatures?.[sigAsset.name];
    return validateMinisignSignature(raw, label);
  };

  const urlFor = (artifact) => normalizeReleaseAssetUrl(artifact.browser_download_url, tag);

  const winEntry = {
    signature: getSig(matched.desktop.windows.signature, 'windows-x86_64'),
    url: urlFor(matched.desktop.windows.artifact),
  };
  const macArm64Entry = {
    signature: getSig(matched.desktop.macosArm64.signature, 'darwin-aarch64'),
    url: urlFor(matched.desktop.macosArm64.artifact),
  };
  const linuxEntry = {
    signature: getSig(matched.desktop.linuxAppImage.signature, 'linux-x86_64'),
    url: urlFor(matched.desktop.linuxAppImage.artifact),
  };

  // Emit both generic and bundle-specific keys so Tauri v2 target lookups match strictly.
  // darwin-x86_64 is omitted because ort-sys 2.0.0-rc.15 has no x86_64-apple-darwin binary.
  // Android APK is intentionally excluded because tauri-plugin-updater is desktop-only.
  return {
    version,
    notes: decodeNotesBase64(notesB64),
    pub_date: pubDate,
    platforms: {
      'windows-x86_64': { ...winEntry },
      'windows-x86_64-nsis': { ...winEntry },
      'darwin-aarch64': { ...macArm64Entry },
      'linux-x86_64': { ...linuxEntry },
      'linux-x86_64-appimage': { ...linuxEntry },
    },
  };
}

export function buildSha256Sums(entries) {
  return `${[...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => `${entry.sha256}  ${entry.name}`)
    .join('\n')}\n`;
}

export function buildQaSummaryMarkdown({ version, manifest, matched, requireAndroidApk = true }) {
  const rows = [
    [
      'Windows x64 (NSIS)',
      '`windows-x86_64`, `windows-x86_64-nsis`',
      matched.desktop.windows.artifact.name,
      'Verified Minisign `.sig`',
    ],
    [
      'macOS Apple Silicon',
      '`darwin-aarch64`',
      matched.desktop.macosArm64.artifact.name,
      'Verified Minisign `.sig`',
    ],
    [
      'Linux x64 (AppImage)',
      '`linux-x86_64`, `linux-x86_64-appimage`',
      matched.desktop.linuxAppImage.artifact.name,
      'Verified Minisign `.sig`',
    ],
    [
      'Android arm64 (APK)',
      '_Direct download only (not in `latest.json`)_',
      matched.androidApk ? matched.androidApk.name : 'MISSING',
      matched.androidApk ? 'Attached to Draft Release' : requireAndroidApk ? 'REQUIRED - MISSING' : 'Optional',
    ],
  ];

  const manualExtra = matched.manualDownloads.filter(
    (a) => !matched.androidApk || a.name !== matched.androidApk.name,
  );
  for (const extra of manualExtra) {
    rows.push(['Manual Installer', '_Direct download only_', extra.name, 'Attached to Draft Release']);
  }

  const lines = [
    `## Release v${version} — Draft QA & Manifest Summary`,
    '',
    `- **Manifest ` + '`pub_date`' + `**: \`${manifest.pub_date}\``,
    `- **Desktop updater keys**: ${Object.keys(manifest.platforms).map((k) => `\`${k}\``).join(', ')}`,
    '- **Note**: `darwin-x86_64` is omitted (`ort-sys 2.0.0-rc.15` lacks prebuilt Intel macOS binaries); Android `.apk` is distributed as a direct release asset (not in desktop `latest.json`).',
    '',
    '| Platform | Updater Keys | Asset | Status |',
    '| --- | --- | --- | --- |',
    ...rows.map((cols) => `| ${cols.join(' | ')} |`),
    '',
  ];
  return lines.join('\n');
}

function githubHeaders(token, accept = 'application/vnd.github+json') {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ielts-listening-studio-release-assembler',
  };
}

async function fetchJson(url, token) {
  const res = await fetch(url, { headers: githubHeaders(token) });
  if (!res.ok) {
    throw new Error(`GitHub API GET ${url} failed (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

async function listAllReleaseAssets(repo, releaseId, token) {
  const all = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/repos/${repo}/releases/${releaseId}/assets?per_page=100&page=${page}`;
    const batch = await fetchJson(url, token);
    all.push(...batch);
    if (batch.length < 100) {
      break;
    }
  }
  return all;
}

async function downloadReleaseAssetBuffer(asset, token) {
  // Using the API asset URL with Accept: application/octet-stream works for Draft Releases.
  const downloadUrl = asset.url || asset.browser_download_url;
  const res = await fetch(downloadUrl, {
    headers: githubHeaders(token, 'application/octet-stream'),
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`Failed to download release asset "${asset.name}" (${res.status}): ${await res.text()}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function replaceReleaseAsset({ repo, releaseUploadUrl, existingAssets, name, content, contentType, token }) {
  const existing = existingAssets.find((a) => a.name === name);
  if (existing) {
    const delUrl = `https://api.github.com/repos/${repo}/releases/assets/${existing.id}`;
    const delRes = await fetch(delUrl, {
      method: 'DELETE',
      headers: githubHeaders(token),
    });
    if (!delRes.ok && delRes.status !== 404) {
      throw new Error(`Failed to delete prior "${name}" (${delRes.status}): ${await delRes.text()}`);
    }
  }

  const baseUploadUrl = releaseUploadUrl.replace(/\{[^}]+\}$/, '');
  const uploadUrl = `${baseUploadUrl}?name=${encodeURIComponent(name)}`;
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      ...githubHeaders(token),
      'Content-Type': contentType,
      'Content-Length': String(Buffer.byteLength(content)),
    },
    body: content,
  });
  if (!uploadRes.ok) {
    throw new Error(`Failed to upload "${name}" (${uploadRes.status}): ${await uploadRes.text()}`);
  }
  return uploadRes.json();
}

async function runCli() {
  const token = process.env.GH_TOKEN;
  const repo = process.env.REPO;
  const releaseId = process.env.RELEASE_ID;
  const version = process.env.VERSION;
  const notesB64 = process.env.NOTES_B64 ?? '';
  const requireAndroidApk = process.env.REQUIRE_ANDROID_APK !== 'false';
  const writeSha256Sums = process.env.WRITE_SHA256SUMS !== 'false';

  for (const [key, val] of Object.entries({ GH_TOKEN: token, REPO: repo, RELEASE_ID: releaseId, VERSION: version })) {
    if (!val) {
      throw new Error(`Missing required environment variable: ${key}`);
    }
  }

  const release = await fetchJson(`https://api.github.com/repos/${repo}/releases/${releaseId}`, token);
  const assets = await listAllReleaseAssets(repo, releaseId, token);
  const matched = matchReleaseAssets(assets);

  if (requireAndroidApk && !matched.androidApk) {
    throw new Error('Missing required Android APK asset (*.apk) on Draft Release.');
  }

  const sigAssets = [
    matched.desktop.windows.signature,
    matched.desktop.macosArm64.signature,
    matched.desktop.linuxAppImage.signature,
  ];
  const signatures = new Map();
  for (const sigAsset of sigAssets) {
    const buf = await downloadReleaseAssetBuffer(sigAsset, token);
    signatures.set(sigAsset.name, buf.toString('utf8'));
  }

  const manifest = buildLatestManifest({
    version,
    notesB64,
    matched,
    signatures,
    tag: release.tag_name,
  });

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync('latest.json', manifestJson, 'utf8');

  await replaceReleaseAsset({
    repo,
    releaseUploadUrl: release.upload_url,
    existingAssets: assets,
    name: 'latest.json',
    content: Buffer.from(manifestJson, 'utf8'),
    contentType: 'application/json',
    token,
  });
  console.log('Uploaded latest.json to Draft Release.');

  if (writeSha256Sums) {
    const checksumTargets = assets.filter(
      (a) =>
        !/\.sig$/i.test(a.name) &&
        a.name !== 'latest.json' &&
        a.name !== 'SHA256SUMS.txt',
    );
    const entries = [];
    for (const asset of checksumTargets) {
      const buf = await downloadReleaseAssetBuffer(asset, token);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      entries.push({ name: asset.name, sha256 });
    }
    const shaContent = buildSha256Sums(entries);
    writeFileSync('SHA256SUMS.txt', shaContent, 'utf8');
    await replaceReleaseAsset({
      repo,
      releaseUploadUrl: release.upload_url,
      existingAssets: assets,
      name: 'SHA256SUMS.txt',
      content: Buffer.from(shaContent, 'utf8'),
      contentType: 'text/plain; charset=utf-8',
      token,
    });
    console.log(`Uploaded SHA256SUMS.txt (${entries.length} artifacts) to Draft Release.`);
  }

  const summary = buildQaSummaryMarkdown({ version, manifest, matched, requireAndroidApk });
  console.log(`\n${summary}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`, 'utf8');
  }
}

const isDirectExecution =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectExecution) {
  runCli().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
