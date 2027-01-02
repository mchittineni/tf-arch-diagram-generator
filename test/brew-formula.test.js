import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/brew-formula.mjs', import.meta.url));
const TARBALL = 'https://registry.npmjs.org/tf-arch-diagram-generator/-/tf-arch-diagram-generator-9.9.9.tgz';
const BYTES = 'tarball bytes';
const SHA512 = `sha512-${createHash('sha512').update(BYTES).digest('base64')}`;

/**
 * Runs the script against a fake registry, without network access. Each list
 * holds the status codes for one URL in order; the last one repeats.
 */
function run({ metadata = [200], tarball = [200], integrity = SHA512, retries = 4 }) {
  const fakeRegistry = `
    const statuses = ${JSON.stringify({ metadata, tarball })};
    const bodies = {
      metadata: ${JSON.stringify(JSON.stringify({ dist: { tarball: TARBALL, integrity } }))},
      tarball: ${JSON.stringify(BYTES)}
    };
    globalThis.fetch = async (url) => {
      const kind = url === ${JSON.stringify(TARBALL)} ? 'tarball' : 'metadata';
      const status = statuses[kind].length > 1 ? statuses[kind].shift() : statuses[kind][0];
      console.error('GET ' + kind + ' ' + status);
      return new Response(status === 200 ? bodies[kind] : '', { status });
    };`;
  const result = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(fakeRegistry)}`, SCRIPT, 'v9.9.9'
  ], {
    encoding: 'utf8',
    env: { ...process.env, BREW_FORMULA_RETRIES: String(retries), BREW_FORMULA_DELAY_MS: '1' }
  });
  return { ...result, requests: result.stderr.match(/^GET .*/gm) ?? [] };
}

test('the formula waits for a tarball that is listed before it can be downloaded', () => {
  const { status, stdout, stderr, requests } = run({ metadata: [404, 200], tarball: [404, 404, 200] });
  assert.equal(status, 0, stderr);
  assert.deepEqual(requests.filter(r => r.includes('tarball')), ['GET tarball 404', 'GET tarball 404', 'GET tarball 200']);
  assert.ok(stdout.includes(`url "${TARBALL}"`));
  assert.ok(stdout.includes(`sha256 "${createHash('sha256').update(BYTES).digest('hex')}"`));
});

test('a tarball that never appears fails after the last attempt, without a formula', () => {
  const { status, stdout, stderr, requests } = run({ tarball: [404], retries: 3 });
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.equal(requests.filter(r => r.includes('tarball')).length, 3);
  assert.match(stderr, /brew-formula: 404 .*9\.9\.9\.tgz/);
});

test('other registry errors and a wrong checksum fail at once', () => {
  for (const [options, message] of [
    [{ tarball: [500] }, /brew-formula: 500/],
    [{ integrity: 'sha512-wrong' }, /brew-formula: Tarball sha512 mismatch/]
  ]) {
    const { status, stdout, stderr, requests } = run(options);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(requests.length, 2);
    assert.match(stderr, message);
  }
});
