// Tests for boxed.socketForwards: lib/forward.js directly, and boxed with a stand-in for
// the MXC executor that connects to the socket the way a sandboxed program would.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';

import { MAX_SOCKET_PATH, startSocketForwards } from '../lib/forward.js';

const boxed = fileURLToPath(new URL('../bin/boxed.js', import.meta.url));
// Real path, because boxed resolves the current directory (/var is /private/var on macOS).
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'boxed-fwd-')));
after(() => rmSync(dir, { recursive: true, force: true }));

let echo;
let echoPort;
before(async () => {
  echo = net.createServer((socket) => socket.pipe(socket));
  await new Promise((resolve) => echo.listen(0, '127.0.0.1', resolve));
  echoPort = echo.address().port;
});
after(() => echo.close());

let counter = 0;
const socketPath = () => path.join(dir, `s${counter++}.sock`);

function roundTrip(p, text) {
  return new Promise((resolve, reject) => {
    const client = net.connect(p);
    let got = '';
    client.on('error', reject);
    client.on('data', (chunk) => { got += chunk; if (got.length >= text.length) client.end(); });
    client.on('close', () => resolve(got));
    client.write(text);
  });
}

// A socket file with nothing listening, as a killed run leaves behind.
function staleSocket(p) {
  spawnSync(process.execPath, ['-e',
    `require('net').createServer().listen(${JSON.stringify(p)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  assert.ok(existsSync(p));
}

describe('startSocketForwards', () => {
  test('relays a connection to the local port, and removes the socket on close', async () => {
    const p = socketPath();
    const relays = await startSocketForwards([{ socketPath: p, port: echoPort }]);
    assert.equal(await roundTrip(p, 'hello'), 'hello');
    relays.close();
    assert.ok(!existsSync(p));
  });

  test('closes a connection whose port has nothing listening, and logs it', async () => {
    const closed = net.createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise((resolve) => closed.close(resolve));
    const p = socketPath();
    const logged = [];
    const relays = await startSocketForwards([{ socketPath: p, port }], { log: (m) => logged.push(m) });
    assert.equal(await roundTrip(p, 'x'), '');
    relays.close();
    assert.match(logged.join('\n'), new RegExp(`cannot reach port ${port}`));
  });

  test('replaces a stale socket', async () => {
    const p = socketPath();
    staleSocket(p);
    const relays = await startSocketForwards([{ socketPath: p, port: echoPort }]);
    assert.equal(await roundTrip(p, 'again'), 'again');
    relays.close();
  });

  test('refuses a socket in use and anything that is not a socket', async () => {
    const live = socketPath();
    const other = net.createServer().listen(live);
    await new Promise((resolve) => other.once('listening', resolve));
    await assert.rejects(startSocketForwards([{ socketPath: live, port: echoPort }]), /in use/);
    other.close();

    const file = socketPath();
    writeFileSync(file, 'data');
    await assert.rejects(startSocketForwards([{ socketPath: file, port: echoPort }]), /not a socket/);
    assert.ok(existsSync(file));
  });

  test('refuses a path too long for a socket, closing any already started', async () => {
    const first = socketPath();
    const long = path.join(dir, 'x'.repeat(MAX_SOCKET_PATH));
    await assert.rejects(startSocketForwards([
      { socketPath: first, port: echoPort }, { socketPath: long, port: echoPort },
    ]), /at most/);
    assert.ok(!existsSync(first));
  });
});

function writeConfig(config) {
  const file = path.join(dir, `config-${counter++}.json`);
  writeFileSync(file, JSON.stringify(config));
  return file;
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [boxed, ...args], {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CACHE_HOME: path.join(dir, 'cache'), ...env },
  });
}

// For runs that use the echo server, which spawnSync would block.
function runAsync(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [boxed, ...args], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CACHE_HOME: path.join(dir, 'cache'), ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('boxed.socketForwards in a config', () => {
  test('--show-config lists each socket and its port', () => {
    // A short name: the test's run directory, under the macOS temp directory, is already long.
    const file = writeConfig({ boxed: { socketForwards: { '${TMPDIR}/s': 5432 } } });
    const output = execFileSync(process.execPath, [boxed, '--show-config', '--config', file], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CACHE_HOME: path.join(dir, 'cache') },
    });
    assert.match(output, /sockets +\$TMPDIR\/s -> local port 5432/);
  });

  test('rejects entries the program could not use', () => {
    const cases = [
      [{ '${TMPDIR}/a.sock': 'x' }, /must map to a port number/],
      [{ '${TMPDIR}/a.sock': 70000 }, /must map to a port number/],
      [{ 'relative.sock': 5432 }, /not an absolute path/],
      [{ '${NOPE}/a.sock': 5432 }, /\$\{NOPE\} has no value/],
      [{ [`\${TMPDIR}/${'x'.repeat(MAX_SOCKET_PATH)}`]: 5432 }, /at most/],
      [{ [path.join(os.homedir(), 'a.sock')]: 5432 }, /not in a read-write path/],
    ];
    for (const [socketForwards, message] of cases) {
      const result = run(['--show-config', '--config', writeConfig({ boxed: { socketForwards } })]);
      assert.equal(result.status, 2, JSON.stringify(socketForwards));
      assert.match(result.stderr, message);
    }
  });

  test('rejects a socket under a read-only path inside a read-write one', () => {
    const result = run(['--show-config', '--config', writeConfig({
      filesystem: { readwritePaths: ['${CWD}'], readonlyPaths: ['${CWD}/ro'] },
      boxed: { socketForwards: { '${CWD}/ro/a.sock': 5432 } },
    })]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not in a read-write path/);
  });

  test('rejects a socket in a denied path', () => {
    const result = run(['--show-config', '--config', writeConfig({
      filesystem: { readwritePaths: ['${CWD}'], deniedPaths: ['${CWD}/no'] },
      boxed: { socketForwards: { '${CWD}/no/a.sock': 5432 } },
    })]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /is inside .*\/no, which is denied/);
  });

  test('the program reaches the port through the socket while it runs', async () => {
    const sock = path.join(dir, 'run.sock');
    // Stands in for MXC: talks to the socket as the sandboxed program would.
    const executor = path.join(dir, 'executor');
    writeFileSync(executor, `#!/bin/sh\nexec "${process.execPath}" -e '
      const c = require("net").connect(${JSON.stringify(sock)});
      let got = ""; c.on("data", (d) => { got += d; c.end(); });
      c.on("close", () => { console.log("got:" + got); });
      c.on("error", (e) => { console.log("error:" + e.message); process.exit(1); });
      c.write("through");'\n`);
    chmodSync(executor, 0o755);
    const file = writeConfig({
      filesystem: { readwritePaths: ['${CWD}'] },
      boxed: { socketForwards: { '${CWD}/run.sock': echoPort } },
    });
    const result = await runAsync(['--config', file], { BOXED_MXC_EXEC: executor });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /got:through/);
    assert.ok(!existsSync(sock), 'socket left behind');
  });

  test('--print-config and --dry-run do not create the socket', () => {
    const file = writeConfig({
      filesystem: { readwritePaths: ['${CWD}'] },
      boxed: { socketForwards: { '${CWD}/never.sock': echoPort } },
    });
    const executor = path.join(dir, 'executor-check');
    writeFileSync(executor, `#!/bin/sh\ntest ! -e ${JSON.stringify(path.join(dir, 'never.sock'))}\n`);
    chmodSync(executor, 0o755);
    assert.equal(run(['--print-config', '--config', file]).status, 0);
    assert.equal(run(['--dry-run', '--config', file], { BOXED_MXC_EXEC: executor }).status, 0);
  });
});

describe('--forward-socket', () => {
  test('adds a socket for the run, relative to the current directory', async () => {
    const sock = path.join(dir, 'flag.sock');
    const executor = path.join(dir, 'executor-flag');
    writeFileSync(executor, `#!/bin/sh\nexec "${process.execPath}" -e '
      const c = require("net").connect(${JSON.stringify(sock)});
      let got = ""; c.on("data", (d) => { got += d; c.end(); });
      c.on("close", () => { console.log("got:" + got); });
      c.on("error", (e) => { console.log("error:" + e.message); process.exit(1); });
      c.write("flagged");'\n`);
    chmodSync(executor, 0o755);
    const file = writeConfig({ filesystem: { readwritePaths: ['${CWD}'] } });
    const result = await runAsync(['--forward-socket', `flag.sock:${echoPort}`, '--config', file],
      { BOXED_MXC_EXEC: executor });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /got:flagged/);
    assert.ok(!existsSync(sock), 'socket left behind');
  });

  test('expands ${TMPDIR} and shows alongside the config\'s entries', () => {
    const file = writeConfig({ boxed: { socketForwards: { '${TMPDIR}/a': 5432 } } });
    const result = run(['--show-config', '--forward-socket=${TMPDIR}/b:6543', '--config', file]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /sockets +\$TMPDIR\/a -> local port 5432\n +\$TMPDIR\/b -> local port 6543/);
  });

  test('accepts the same socket and port twice, but not a second port', () => {
    const file = writeConfig({ boxed: { socketForwards: { '${TMPDIR}/a': 5432 } } });
    const same = run(['--show-config', '--forward-socket', '${TMPDIR}/a:5432', '--config', file]);
    assert.equal(same.status, 0, same.stderr);
    assert.equal(same.stdout.match(/local port 5432/g).length, 1);
    const clash = run(['--show-config', '--forward-socket', '${TMPDIR}/a:6543', '--config', file]);
    assert.equal(clash.status, 2);
    assert.match(clash.stderr, /--forward-socket \$\{TMPDIR\}\/a: .* is already forwarded to port 5432/);
  });

  test('rejects a value without a valid port, or a path the program cannot use', () => {
    const file = writeConfig({});
    for (const [value, message] of [
      ['nope.sock', /is not PATH:PORT/], [':5432', /is not PATH:PORT/], ['a.sock:0', /is not PATH:PORT/],
      ['a.sock:70000', /is not PATH:PORT/], ['a.sock:5432', /not in a read-write path/],
    ]) {
      const result = run(['--show-config', '--forward-socket', value, '--config', file]);
      assert.equal(result.status, 2, value);
      assert.match(result.stderr, message, value);
    }
  });
});
