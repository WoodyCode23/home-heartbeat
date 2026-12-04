// HTTP front of the watcher. Runs behind nginx on 127.0.0.1.
//
//   POST   /v1/monitors   {name, tz}            -> {id, token}     (no account; rate limited per address)
//   POST   /v1/beat       {started_at}          -> {ok}            (Authorization: Bearer <token>)
//   GET    /v1/monitor                          -> settings and state
//   PATCH  /v1/monitor    {name, tz, grace_s, channels}
//   POST   /v1/test                             -> sends a test message
//   DELETE /v1/monitor                          -> forgets everything about the monitor
//   GET    /healthz
//   GET    /v1/stats                            -> usage totals for the operator (X-Stats-Key; off unless a key is set)
//
// Nothing here logs tokens, webhook addresses or topics.
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const { Core, ApiError } = require('./core');
const { send } = require('./channels');

const MAX_BODY = 8192;

function createApp({ core, registrationKey = '', statsKey = '', registrationsPerHour = 5, now = () => Date.now() }) {
  const registrations = new Map(); // address -> times

  function allowRegistration(address) {
    const t = now();
    const recent = (registrations.get(address) || []).filter((x) => t - x < 3600000);
    if (recent.length >= registrationsPerHour) return false;
    recent.push(t);
    registrations.set(address, recent);
    if (registrations.size > 20000) registrations.clear();
    return true;
  }

  function same(given, expected) {
    const a = Buffer.from(String(given || ''));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  const keyOk = (given) => !registrationKey || same(given, registrationKey);

  // Returns [status, body].
  function route(method, path, headers, body, address) {
    if (method === 'GET' && path === '/healthz') return [200, { ok: true }];

    if (method === 'GET' && path === '/v1/stats') {
      // Without a key set the address does not exist; with one, only the key holder gets numbers.
      if (!statsKey) throw new ApiError(404, 'not_found', 'No such address');
      if (!same(headers['x-stats-key'], statsKey)) throw new ApiError(403, 'forbidden', 'Wrong or missing key');
      return [200, core.stats()];
    }

    if (method === 'POST' && path === '/v1/monitors') {
      if (!keyOk(headers['x-registration-key'])) {
        throw new ApiError(403, 'closed', 'Sign-ups are not open yet');
      }
      if (!allowRegistration(address)) throw new ApiError(429, 'slow_down', 'Too many sign-ups from this address');
      return [201, core.register(body)];
    }

    const auth = String(headers.authorization || '');
    const monitor = auth.startsWith('Bearer ') ? core.auth(auth.slice(7).trim()) : null;
    if (!monitor) throw new ApiError(401, 'unauthorized', 'Unknown or missing token');

    if (method === 'POST' && path === '/v1/beat') return [200, core.beat(monitor, body)];
    if (method === 'GET' && path === '/v1/monitor') return [200, core.view(monitor)];
    if (method === 'PATCH' && path === '/v1/monitor') return [200, core.update(monitor, body)];
    if (method === 'POST' && path === '/v1/test') return [200, core.test(monitor)];
    if (method === 'DELETE' && path === '/v1/monitor') {
      core.remove(monitor);
      return [200, { ok: true }];
    }
    throw new ApiError(404, 'not_found', 'No such address');
  }

  return function handle(req, res) {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) tooBig = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      let status;
      let payload;
      try {
        if (tooBig) throw new ApiError(413, 'too_large', 'Request too large');
        let body = {};
        if (chunks.length) {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            throw new ApiError(400, 'bad_json', 'Body must be JSON');
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new ApiError(400, 'bad_json', 'Body must be a JSON object');
          }
        }
        const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/';
        const address = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
        [status, payload] = route(req.method, path, req.headers, body, address);
      } catch (err) {
        if (err instanceof ApiError) {
          status = err.status;
          payload = { error: err.code, message: err.message };
        } else {
          console.error('unexpected error:', err && err.message);
          status = 500;
          payload = { error: 'server_error' };
        }
      }
      const text = JSON.stringify(payload);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
      res.end(text);
    });
  };
}

function main() {
  const env = process.env;
  const core = new Core({
    dbPath: env.HEARTBEAT_DB || './heartbeat.db',
    maxMonitors: Number(env.HEARTBEAT_MAX_MONITORS || 5000),
  });
  const app = createApp({
    core,
    registrationKey: env.HEARTBEAT_REGISTRATION_KEY || '',
    statsKey: env.HEARTBEAT_STATS_KEY || '',
  });
  const port = Number(env.HEARTBEAT_PORT || 5180);
  http.createServer(app).listen(port, '127.0.0.1', () => {
    console.log(
      `home-heartbeat on 127.0.0.1:${port}, ${core.count()} monitors, sign-ups ${
        env.HEARTBEAT_REGISTRATION_KEY ? 'need a key' : 'open'
      }`
    );
  });

  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const marked = core.sweep();
      if (marked) console.log(`marked ${marked} monitor(s) unreachable`);
      await core.deliver((channel, message) => send(channel, message));
    } catch (err) {
      console.error('sweep failed:', err && err.message);
    } finally {
      busy = false;
    }
  }, 15000);
  setInterval(() => {
    const removed = core.purgeStale();
    if (removed) console.log(`removed ${removed} stale monitor(s)`);
  }, 6 * 3600000);
}

if (require.main === module) main();
module.exports = { createApp };
