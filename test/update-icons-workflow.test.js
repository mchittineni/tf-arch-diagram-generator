import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('icon refresh propagates downloader failure through tee and retains its log', { skip: process.platform === 'win32' }, (t) => {
  const workflow = readFileSync(new URL('../.github/workflows/update-icons.yml', import.meta.url), 'utf8');
  const step = workflow.split('      - name: Download the latest icon sets\n')[1].split('\n      - name:')[0];
  const run = step.split('        run: |\n')[1].split('\n').map(line => line.slice(10)).join('\n');
  // GitHub Actions uses bash -e by default, or enables pipefail for explicit bash.
  const shellArgs = step.includes('        shell: bash\n') ? ['--noprofile', '--norc', '-eo', 'pipefail', '-c'] : ['-e', '-c'];
  const dir = mkdtempSync(join(tmpdir(), 'tf-arch-icon-refresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts', 'fetch-icons.mjs'), 'console.log("refresh attempted"); process.exit(Number(process.env.FETCH_EXIT));\n');

  for (const expected of [2, 0]) {
    const result = spawnSync('bash', [...shellArgs, run], {
      cwd: dir,
      env: { ...process.env, CLOUD: 'aws', FETCH_EXIT: String(expected) },
      encoding: 'utf8',
    });
    assert.equal(result.status, expected, result.stderr);
    assert.equal(readFileSync(join(dir, 'icon-update.log'), 'utf8'), 'refresh attempted\n');
  }
});
