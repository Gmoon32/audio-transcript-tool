import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

if (process.platform === 'win32') {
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
