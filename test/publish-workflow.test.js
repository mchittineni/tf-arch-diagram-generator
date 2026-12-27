import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';

// These tests run the real steps from publish.yml in bash, with a fake `gh`.
const skip = process.platform === 'win32' || spawnSync('jq', ['--version']).status !== 0;
const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');

const FAKE_GH = `#!/usr/bin/env bash
if [[ " $* " == *" PUT "* ]]; then printf '%s\\n' "$@" > put.txt; echo "https://example.test/commit"; exit 0; fi
if [ -n "$FAKE_ERROR" ]; then echo '{"message":"error"}'; echo "gh: $FAKE_ERROR" >&2; exit 1; fi
cat response.json
`;

const formula = version => `class TfArch < Formula\n  url "https://registry.npmjs.org/pkg/-/pkg-${version}.tgz"\nend\n`;

function runStep(t, name, { error = '', tapFormula = '', tag = 'v1.4.10', token = 'token' } = {}) {
  const step = workflow.split(`      - name: ${name}\n`)[1].split('\n      - name:')[0];
  assert.match(step, /^ {8}shell: bash$/m, 'the step needs pipefail');
  const script = step.split('        run: |\n')[1].split('\n').map(line => line.slice(10)).join('\n');

  const dir = mkdtempSync(join(tmpdir(), 'tf-arch-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'bin', 'gh'), FAKE_GH);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  writeFileSync(join(dir, 'scripts', 'brew-formula.mjs'), `process.stdout.write(${JSON.stringify(formula(tag.slice(1)))});\n`);
  writeFileSync(join(dir, 'response.json'), JSON.stringify({ sha: 'abc123', content: Buffer.from(tapFormula).toString('base64') }));

  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: join(dir, 'bin') + delimiter + process.env.PATH,
      GH_TOKEN: token,
      TAG: tag,
      TAP_REPO: 'owner/tap',
      FORMULA_PATH: 'Formula/tf-arch.rb',
      FAKE_ERROR: error,
    },
  });
  const put = join(dir, 'put.txt');
  return { status: result.status, output: result.stdout + result.stderr, put: existsSync(put) ? readFileSync(put, 'utf8') : null };
}

const CHECK = 'Check the Homebrew tap token';
const UPDATE = 'Update the Homebrew tap';

test('the tap token is checked before anything is published', () => {
  assert.ok(workflow.indexOf(`- name: ${CHECK}\n`) > 0);
  assert.ok(workflow.indexOf(`- name: ${CHECK}\n`) < workflow.indexOf('npx semantic-release'));
});

test('a rejected tap token stops the job and is named in the message', { skip }, (t) => {
  const { status, output } = runStep(t, CHECK, { error: 'Bad credentials (HTTP 401)' });
  assert.equal(status, 1);
  assert.match(output, /::error::TAP_GITHUB_TOKEN .*Bad credentials/);
});

test('a working or missing tap token lets the release go on', { skip }, (t) => {
  assert.equal(runStep(t, CHECK).status, 0);
  assert.equal(runStep(t, CHECK, { token: '' }).status, 0);
});

test('an older release leaves a newer formula in place', { skip }, (t) => {
  // 1.4.9 sorts after 1.4.10 as text, so this also checks the version order.
  const { status, output, put } = runStep(t, UPDATE, { tapFormula: formula('1.4.10'), tag: 'v1.4.9' });
  assert.equal(status, 0, output);
  assert.match(output, /newer than v1\.4\.9/);
  assert.equal(put, null);
});

test('a newer release updates the formula', { skip }, (t) => {
  const { status, output, put } = runStep(t, UPDATE, { tapFormula: formula('1.4.9') });
  assert.equal(status, 0, output);
  assert.match(put, /^message=tf-arch 1\.4\.10$/m);
  assert.match(put, /^sha=abc123$/m);
  assert.ok(put.includes(`content=${Buffer.from(formula('1.4.10')).toString('base64')}`));
});

test('an up-to-date formula is not written again', { skip }, (t) => {
  const { status, put } = runStep(t, UPDATE, { tapFormula: formula('1.4.10') });
  assert.equal(status, 0);
  assert.equal(put, null);
});

test('only a 404 counts as a missing formula', { skip }, (t) => {
  const missing = runStep(t, UPDATE, { error: 'Not Found (HTTP 404)' });
  assert.equal(missing.status, 0, missing.output);
  assert.match(missing.put, /^message=tf-arch 1\.4\.10$/m);
  assert.doesNotMatch(missing.put, /^sha=/m);

  const rejected = runStep(t, UPDATE, { error: 'Bad credentials (HTTP 401)' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.output, /::error::Could not read .*Bad credentials/);
  assert.equal(rejected.put, null);
});
