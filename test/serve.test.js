import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { planWithSecrets } from './fixtures/planWithSecrets.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'bin', 'cli.js');
const examplePlan = path.join(root, 'examples', 'aws-eks.plan.json');
const distDir = path.join(root, 'dist');

/**
 * Integration tests for `tf-arch serve`: they exercise the real server over
 * real sockets, covering the hardening added in the security/backend review —
 * host validation, method restriction, traversal/symlink containment,
 * crash resilience and caching.
 */

const PORT = 5710 + (process.pid % 200); // avoid collisions across runners

function startServer(extraArgs = [], port = PORT, plan = examplePlan) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'serve', plan, '--port', String(port), ...extraArgs], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    const onData = (chunk) => {
      output += chunk;
      const address = output.match(/viewer running at (http:\/\/[^\s]+)\s/);
      if (address) resolve({ child, port: Number(new URL(address[1]).port) });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => reject(new Error(`server exited early (${code}): ${output}`)));
    setTimeout(() => reject(new Error(`server did not start: ${output}`)), 10_000).unref();
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000).unref();
  });
}

/** fetch() follows no redirects here and never throws on HTTP errors. */
const get = (pathname, init = {}) => fetch(`http://127.0.0.1:${PORT}${pathname}`, init);

test('tf-arch serve behaves correctly end to end', async (t) => {
  const hasDist = fs.existsSync(path.join(distDir, 'index.html'));
  if (!hasDist) {
    t.skip('dist/ not built — run `npm run build` first');
    return;
  }

  const { child: server } = await startServer();
  t.after(() => stopServer(server));

  await t.test('serves the app and the plan', async () => {
    const index = await get('/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);

    const plan = await get('/plan.json');
    assert.equal(plan.status, 200);
    const payload = await plan.json();
    assert.equal(typeof payload.plan, 'object');
    assert.ok(payload.title);
  });

  await t.test('sends the security headers on every response class', async () => {
    for (const pathname of ['/', '/plan.json', '/definitely-missing']) {
      const res = await get(pathname);
      assert.ok(res.headers.get('content-security-policy'), `${pathname}: CSP missing`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', pathname);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', pathname);
    }
  });

  await t.test('rejects spoofed Host headers (DNS rebinding)', async () => {
    // fetch() silently drops Host overrides (it's a forbidden header), so use
    // a raw request — exactly what a rebinding attacker's browser would send.
    const rawStatus = (host) => new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: PORT, path: '/plan.json', headers: { Host: host } },
        (res) => { res.resume(); resolve(res.statusCode); }
      );
      req.on('error', reject);
      req.end();
    });

    assert.equal(await rawStatus('evil.example'), 403);
    assert.equal(await rawStatus(`attacker.example:${PORT}`), 403);
    assert.equal(await rawStatus(`localhost:${PORT}`), 200);
    assert.equal(await rawStatus(`127.0.0.1:${PORT}`), 200);
  });

  await t.test('allows only GET and HEAD', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await get('/', { method });
      assert.equal(res.status, 405, method);
    }
    const head = await get('/', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0, 'HEAD must carry no body');
  });

  await t.test('answers 400 for a request path that cannot be parsed', async () => {
    // fetch() normalises "//", so send the raw request line the way curl --path-as-is does.
    const rawStatus = (rawPath) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, path: rawPath }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });

    assert.equal(await rawStatus('//'), 400);
    const after = await get('/');
    assert.equal(after.status, 200, 'server must still be alive');
  });

  await t.test('blocks path traversal in every encoding', async () => {
    const attempts = [
      '/../package.json',
      '/../../etc/passwd',
      '/%2e%2e/package.json',
      '/%2e%2e%2fpackage.json',
      '/..%2fpackage.json',
      '/....//package.json',
      '/assets/../../package.json'
    ];
    for (const attempt of attempts) {
      const res = await get(attempt);
      assert.equal(res.status, 404, attempt);
      assert.ok(!(await res.text()).includes('"name"'), `${attempt} leaked file content`);
    }
  });

  await t.test('does not follow symlinks out of dist/', async () => {
    const link = path.join(distDir, 'escape-test.txt');
    fs.symlinkSync('/etc/hosts', link);
    try {
      const res = await get('/escape-test.txt');
      assert.equal(res.status, 404, 'symlink escaping dist/ must not be served');
    } finally {
      fs.unlinkSync(link);
    }
  });

  await t.test('survives an unreadable file and keeps serving', async () => {
    const locked = path.join(distDir, 'locked-test.txt');
    fs.writeFileSync(locked, 'x');
    fs.chmodSync(locked, 0o000);
    try {
      await get('/locked-test.txt').then(r => r.arrayBuffer()).catch(() => {});
      // The regression this guards: the stream error used to crash the process.
      const after = await get('/');
      assert.equal(after.status, 200, 'server must still be alive');
    } finally {
      fs.chmodSync(locked, 0o644);
      fs.unlinkSync(locked);
    }
  });

  await t.test('serves fingerprinted assets with immutable caching and honours ETags', async () => {
    const html = await (await get('/')).text();
    const asset = html.match(/assets\/index-[^"]+\.js/)?.[0];
    assert.ok(asset, 'built index.html should reference a fingerprinted asset');

    const first = await get(`/${asset}`);
    assert.equal(first.status, 200);
    assert.match(first.headers.get('cache-control'), /immutable/);
    const etag = first.headers.get('etag');
    assert.ok(etag, 'asset must carry an ETag');

    const conditional = await get(`/${asset}`, { headers: { 'If-None-Match': etag } });
    assert.equal(conditional.status, 304);

    const index = await get('/');
    assert.equal(index.headers.get('cache-control'), 'no-cache', 'the shell must revalidate');
  });
});

// Probe IPv6 support independently of the CLI: a startup or HTTP regression
// must fail the test, not be mistaken for a machine without IPv6.
async function supportsIPv6() {
  const probe = net.createServer();
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '::1', resolve);
    });
  } catch (err) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(err.code)) return false;
    throw err;
  }
  await new Promise(resolve => probe.close(resolve));
  return true;
}

for (const host of ['::1', '::']) {
  test(`tf-arch serve on IPv6 (${host}) handles requests and retains the HTTP guards`, async (t) => {
    if (!fs.existsSync(path.join(distDir, 'index.html'))) {
      t.skip('dist/ not built');
      return;
    }
    if (!await supportsIPv6()) {
      t.skip('IPv6 loopback unavailable');
      return;
    }

    // Use a free port and connect over loopback even for the wildcard bind.
    const { child, port } = await startServer(['--host', host], 0);
    t.after(() => stopServer(child));
    const request = (pathname, options = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: '::1', port, path: pathname, ...options }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });

    const index = await request('/');
    assert.equal(index.status, 200);
    assert.match(index.headers['content-type'], /text\/html/);
    assert.ok(index.headers['content-security-policy']);

    const plan = await request('/plan.json');
    assert.equal(plan.status, 200);
    assert.deepEqual(JSON.parse(plan.body).plan, JSON.parse(fs.readFileSync(examplePlan, 'utf8')));

    assert.equal((await request('/plan.json', { headers: { Host: 'attacker.example' } })).status, 403);
    assert.equal((await request('/', { method: 'POST' })).status, 405);
    assert.equal((await request('//')).status, 400);
    assert.equal((await request('/..%2fpackage.json')).status, 404);
    assert.equal((await request('/')).status, 200, 'server must still be alive');
  });
}

test('tf-arch serve without a plan answers /plan.json with 404', async (t) => {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    t.skip('dist/ not built');
    return;
  }
  const port = PORT + 1;
  const child = spawn(process.execPath, [cli, 'serve', '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); }));

  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (c) => { out += c; if (out.includes('viewer running')) resolve(); });
    setTimeout(() => reject(new Error('no start')), 10_000).unref();
  });

  const res = await fetch(`http://127.0.0.1:${port}/plan.json`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'no plan supplied' });

  const index = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(index.status, 200, 'demo mode still serves the app');
});

test('tf-arch serve fails clearly when the built assets are missing', () => {
  // Point the loader at a copy of the package without dist/ by renaming; too
  // invasive — instead exercise the branch via a bad port type which reaches
  // the same validation layer? No: test the real branch with a temp HOME copy.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-arch-nodist-'));
  for (const entry of ['bin', 'src', 'package.json']) {
    fs.cpSync(path.join(root, entry), path.join(tmp, entry), { recursive: true });
  }
  try {
    execFileSync(process.execPath, [path.join(tmp, 'bin', 'cli.js'), 'serve'], { encoding: 'utf8' });
    assert.fail('serve should have exited non-zero');
  } catch (err) {
    assert.match(String(err.stderr), /Built assets missing/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tf-arch serve reports a port conflict instead of crashing with a stack', async (t) => {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    t.skip('dist/ not built');
    return;
  }
  const port = PORT + 2;
  const first = spawn(process.execPath, [cli, 'serve', '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => new Promise((resolve) => { first.once('exit', resolve); first.kill('SIGTERM'); }));
  await new Promise((resolve) => {
    let out = '';
    first.stdout.on('data', (c) => { out += c; if (out.includes('viewer running')) resolve(); });
  });

  const second = spawn(process.execPath, [cli, 'serve', '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const result = await new Promise((resolve) => {
    let err = '';
    second.stderr.on('data', (c) => { err += c; });
    second.once('exit', (code) => resolve({ code, err }));
  });
  assert.equal(result.code, 1);
  assert.match(result.err, /already in use/);
  assert.doesNotMatch(result.err, /at Server/, 'no raw stack trace');
});

test('tf-arch serve leaves sensitive values out of /plan.json', async (t) => {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    t.skip('dist/ not built');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-arch-sensitive-'));
  const planFile = path.join(tmpDir, 'db.json');
  fs.writeFileSync(planFile, JSON.stringify(planWithSecrets()));
  const { child, port } = await startServer([], 0, planFile);
  t.after(async () => {
    await stopServer(child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const body = await (await fetch(`http://127.0.0.1:${port}/plan.json`)).text();
  assert.doesNotMatch(body, /Secret-/);
  assert.match(body, /db\.t3\.medium/, 'other values are still there');
});

test('tf-arch serve reloads modified plan files and survives invalid or missing files', async (t) => {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    t.skip('dist/ not built');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-arch-reload-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const planFile = path.join(tmpDir, 'plan.json');
  const makePlan = (names) => JSON.stringify({
    resource_changes: names.map((name) => ({
      address: `aws_s3_bucket.${name}`,
      type: 'aws_s3_bucket',
      name,
      provider_name: 'registry.terraform.io/hashicorp/aws',
      change: { actions: ['create'], after: {} }
    }))
  });

  fs.writeFileSync(planFile, makePlan(['one']));
  const port = PORT + 3;
  const child = spawn(process.execPath, [cli, 'serve', planFile, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => stopServer(child));

  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (c) => { out += c; if (out.includes('viewer running')) resolve(); });
    child.stderr.on('data', (c) => { out += c; });
    child.once('exit', (code) => reject(new Error(`server exited (${code}): ${out}`)));
    setTimeout(() => reject(new Error('server did not start')), 10_000).unref();
  });

  const fetchPlan = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/plan.json`);
    assert.equal(res.status, 200);
    return res.json();
  };

  // Initial load
  const first = await fetchPlan();
  assert.equal(first.plan.resource_changes.length, 1);

  // Replace file with a different plan and bump mtime so signature changes reliably
  fs.writeFileSync(planFile, makePlan(['one', 'two', 'three']));
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(planFile, future, future);
  const second = await fetchPlan();
  assert.equal(second.plan.resource_changes.length, 3);

  // Half-written invalid JSON must keep serving the last good plan without crashing
  fs.writeFileSync(planFile, '{"resource_changes": [');
  const future2 = new Date(Date.now() + 4000);
  fs.utimesSync(planFile, future2, future2);
  const duringHalfWrite = await fetchPlan();
  assert.equal(duringHalfWrite.plan.resource_changes.length, 3);

  // Deleted file must keep serving the last good plan without crashing
  fs.unlinkSync(planFile);
  const duringDelete = await fetchPlan();
  assert.equal(duringDelete.plan.resource_changes.length, 3);

  // Writing a valid plan again picks up the new version
  fs.writeFileSync(planFile, makePlan(['alpha', 'beta']));
  const future3 = new Date(Date.now() + 6000);
  fs.utimesSync(planFile, future3, future3);
  const recovered = await fetchPlan();
  assert.equal(recovered.plan.resource_changes.length, 2);
});
