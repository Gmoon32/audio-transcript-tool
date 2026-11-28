import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

if (process.platform === 'win32') {
  const config = new URL('../.desktop-build-root.local', import.meta.url);
  if (existsSync(config)) {
    const buildRoot = readFileSync(config, 'utf8').trim();
    if (!buildRoot || !isAbsolute(buildRoot)) {
      throw new Error('.desktop-build-root.local must contain an absolute Windows path.');
    }
    process.env.CARGO_TARGET_DIR ||= join(buildRoot, 'target');
    process.env.TEMP = join(buildRoot, 'temp');
    process.env.TMP = process.env.TEMP;
    mkdirSync(process.env.TEMP, { recursive: true });
  }

  const metadata = JSON.parse(execFileSync(
    'cargo',
    ['metadata', '--no-deps', '--format-version', '1', '--offline'],
    { encoding: 'utf8' },
  ));
  const debugDir = join(metadata.build_directory ?? metadata.target_directory, 'debug');

  // ort-sys 2.0.0-rc.15 watches DLLs in these legacy paths even when
  // newer Cargo layouts leave the directories out.
  for (const name of ['deps', 'examples']) {
    mkdirSync(join(debugDir, name), { recursive: true });
  }
}

const { default: tauri } = await import('@tauri-apps/cli');
await tauri.run(['dev', ...process.argv.slice(2)], 'npm run dev');
