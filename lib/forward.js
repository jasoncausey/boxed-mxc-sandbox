// Unix-socket relays for a sandboxed program. Some clients, such as libpq, cannot go
// through an HTTP proxy, and MXC cannot open one local port without opening them all.
// The sandbox does let the program connect to a Unix socket in a directory it can write
// to, so boxed listens on one there and pipes each connection to a fixed port on this
// machine. The program chooses nothing about where the connection goes.

import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// sockaddr_un.sun_path, less the terminating NUL.
export const MAX_SOCKET_PATH = process.platform === 'darwin' ? 103 : 107;

function connectLocal(port) {
  return new Promise((resolve, reject) => {
    const tryNext = (hosts, failure) => {
      if (!hosts.length) { reject(failure); return; }
      const socket = net.connect({ host: hosts[0], port });
      socket.once('error', (error) => { socket.destroy(); tryNext(hosts.slice(1), error); });
      socket.once('connect', () => { socket.removeAllListeners('error'); resolve(socket); });
    };
    tryNext(['127.0.0.1', '::1']);
  });
}

// Something already at socketPath is replaced only if it is a socket nobody answers on,
// as one left behind by a run that was killed would be.
async function clearStale(socketPath) {
  let stat;
  try { stat = lstatSync(socketPath); } catch { return; }
  if (!stat.isSocket()) throw new Error(`${socketPath} already exists and is not a socket`);
  const live = await new Promise((resolve) => {
    const probe = net.connect(socketPath);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
  if (live) throw new Error(`${socketPath} is in use by another program`);
  unlinkSync(socketPath);
}

// forwards: [{ socketPath, port }]. Resolves once every socket is listening; if one cannot
// be set up, those already started are closed and the promise rejects. log, if given, is
// called when a connection cannot reach its port.
export async function startSocketForwards(forwards, { log = () => {} } = {}) {
  const servers = [];
  const close = () => {
    for (const { server, socketPath, ino } of servers) {
      server.close();
      // Only the socket boxed made: the program may have put something of its own there.
      try { if (lstatSync(socketPath).ino === ino) unlinkSync(socketPath); } catch { /* gone */ }
    }
  };
  try {
    for (const { socketPath, port } of forwards) {
      const len = Buffer.byteLength(socketPath);
      if (len > MAX_SOCKET_PATH) {
        throw new Error(`${socketPath} is ${len} bytes long; a socket path can be at most ${MAX_SOCKET_PATH}`);
      }
      mkdirSync(path.dirname(socketPath), { recursive: true });
      await clearStale(socketPath);
      const clients = new Set();
      const server = net.createServer((client) => {
        clients.add(client);
        client.on('close', () => clients.delete(client));
        client.on('error', () => client.destroy());
        client.pause();
        connectLocal(port).then((upstream) => {
          if (client.destroyed) { upstream.destroy(); return; }
          upstream.on('error', () => upstream.destroy());
          upstream.on('close', () => client.destroy());
          client.on('close', () => upstream.destroy());
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        }, (error) => {
          log(`socket forward ${socketPath}: cannot reach port ${port}: ${error.message}`);
          client.destroy();
        });
      });
      const closeServer = server.close.bind(server);
      server.close = () => { closeServer(); for (const c of clients) c.destroy(); };
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      });
      chmodSync(socketPath, 0o600);
      servers.push({ server, socketPath, ino: lstatSync(socketPath).ino });
    }
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}
