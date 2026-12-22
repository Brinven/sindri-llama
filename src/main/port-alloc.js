'use strict';
// Ephemeral backend port allocation (§2.1): bind to 127.0.0.1:0, take what the
// OS grants, release the listener. A short-lived reserved set prevents two
// near-simultaneous spawns from being handed the same port; the residual
// close-to-spawn race is covered by the supervisor's bind-failure retry.

const net = require('node:net');

const reserved = new Map(); // port -> reservedAt ms
const RESERVE_TTL_MS = 30_000;

function pruneReserved() {
  const now = Date.now();
  for (const [port, at] of reserved) {
    if (now - at > RESERVE_TTL_MS) reserved.delete(port);
  }
}

function probeOnce() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function allocatePort() {
  pruneReserved();
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = await probeOnce();
    if (!reserved.has(port)) {
      reserved.set(port, Date.now());
      return port;
    }
  }
  throw new Error('could not allocate an unreserved port after 10 attempts');
}

function releasePort(port) {
  reserved.delete(port);
}

module.exports = { allocatePort, releasePort };
