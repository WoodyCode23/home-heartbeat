// The watcher's rules, with no network or HTTP in it, so every rule is tested with a fake clock.
//
// A monitor checks in ("beats") about once a minute. If it stays quiet longer than its grace
// time it is marked down and its channels get one message. When it beats again they get one
// more, saying how long it was quiet and, from the start time the client reports, whether the
// home's software restarted or only the connection was lost.
'use strict';
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { validateChannels, ChannelError } = require('./channels');

const LIMITS = {
  graceMin: 120,
  graceMax: 86400,
  graceDefault: 300,
  nameMax: 60,
  alertsPerDay: 20, // per monitor; a flapping connection cannot flood anyone
  testsPerHour: 5,
  staleDays: 60, // monitors silent this long are deleted
  maxAttempts: 6,
};

class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

function cleanName(value, fallback = 'Home') {
  const name = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f*_`~|<>@\\]/g, '') // no control characters, markdown or mentions
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LIMITS.nameMax);
  return name || fallback;
}

function cleanTz(value) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(value) });
    return String(value);
  } catch {
    return 'UTC';
  }
}

function clock(ms, tz) {
  const text = new Date(ms).toLocaleString('en-US', {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return tz === 'UTC' ? `${text} UTC` : text;
}

function span(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}${rest ? ` ${rest} min` : ''}`;
  return `${Math.round(hours / 24)} days`;
}

class Core {
  constructor({ dbPath = ':memory:', now = () => Date.now(), maxMonitors = 5000 } = {}) {
    this.now = now;
    this.maxMonitors = maxMonitors;
    this.bootTime = now();
    this.tests = new Map(); // monitor id -> recent test times
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS monitors (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        tz TEXT NOT NULL,
        grace_s INTEGER NOT NULL,
        channels TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_beat INTEGER,
        state TEXT NOT NULL,
        down_since INTEGER,
        sent_day TEXT,
        sent_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monitor_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        message TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_try INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `);
  }

  _bump(name, by = 1) {
    this.db
      .prepare('INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = value + excluded.value')
      .run(name, by);
  }

  // Totals for the operator: how much the service is used. Numbers only, nothing about any one home.
  stats() {
    const now = this.now();
    const one = (sql, ...args) => this.db.prepare(sql).get(...args).n;
    const counters = Object.fromEntries(
      this.db.prepare('SELECT name, value FROM counters').all().map((row) => [row.name, row.value])
    );
    return {
      homes: this.count(),
      checking_in: one("SELECT COUNT(*) AS n FROM monitors WHERE state = 'up'"),
      unreachable: one("SELECT COUNT(*) AS n FROM monitors WHERE state = 'down'"),
      never_checked_in: one("SELECT COUNT(*) AS n FROM monitors WHERE state = 'new'"),
      new_7d: one('SELECT COUNT(*) AS n FROM monitors WHERE created_at > ?', now - 7 * 86400000),
      places: this.maxMonitors,
      signups_total: counters.signups || 0,
      outages_total: counters.outages || 0,
      messages_sent_total: counters.messages_sent || 0,
      messages_waiting: this.pending(),
    };
  }

  count() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM monitors').get().n;
  }

  register({ name, tz } = {}) {
    if (this.count() >= this.maxMonitors) throw new ApiError(503, 'full', 'No free places right now');
    const id = crypto.randomBytes(9).toString('base64url');
    const token = crypto.randomBytes(32).toString('base64url');
    this.db
      .prepare(
        `INSERT INTO monitors (id, token_hash, name, tz, grace_s, channels, created_at, state)
         VALUES (?, ?, ?, ?, ?, '[]', ?, 'new')`
      )
      .run(id, hash(token), cleanName(name), cleanTz(tz), LIMITS.graceDefault, this.now());
    this._bump('signups');
    return { id, token };
  }

  auth(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const row = this.db.prepare('SELECT * FROM monitors WHERE token_hash = ?').get(hash(token));
    if (!row) return null;
    return { ...row, channels: JSON.parse(row.channels) };
  }

  view(m) {
    const fresh = this.db.prepare('SELECT * FROM monitors WHERE id = ?').get(m.id);
    return {
      id: fresh.id,
      name: fresh.name,
      tz: fresh.tz,
      grace_s: fresh.grace_s,
      channels: JSON.parse(fresh.channels).map((c) =>
        c.type === 'discord' ? { type: 'discord' } : { type: 'ntfy', topic: c.topic }
      ),
      state: fresh.state,
      last_beat: fresh.last_beat,
      down_since: fresh.down_since,
    };
  }

  update(m, patch = {}) {
    const next = { name: m.name, tz: m.tz, grace_s: m.grace_s, channels: m.channels };
    if (patch.name !== undefined) next.name = cleanName(patch.name, m.name);
    if (patch.tz !== undefined) next.tz = cleanTz(patch.tz);
    if (patch.grace_s !== undefined) {
      const grace = Number(patch.grace_s);
      if (!Number.isInteger(grace) || grace < LIMITS.graceMin || grace > LIMITS.graceMax) {
        throw new ApiError(400, 'bad_grace', `grace_s must be ${LIMITS.graceMin} to ${LIMITS.graceMax}`);
      }
      next.grace_s = grace;
    }
    if (patch.channels !== undefined) {
      try {
        next.channels = validateChannels(patch.channels);
      } catch (err) {
        if (err instanceof ChannelError) throw new ApiError(400, 'bad_channel', err.message);
        throw err;
      }
    }
    this.db
      .prepare('UPDATE monitors SET name = ?, tz = ?, grace_s = ?, channels = ? WHERE id = ?')
      .run(next.name, next.tz, next.grace_s, JSON.stringify(next.channels), m.id);
    return this.view(m);
  }

  remove(m) {
    this.db.prepare('DELETE FROM outbox WHERE monitor_id = ?').run(m.id);
    this.db.prepare('DELETE FROM monitors WHERE id = ?').run(m.id);
    this.tests.delete(m.id);
  }

  // started_at: when the client's software started (ms). It tells a restart from a lost connection.
  beat(m, { started_at } = {}) {
    const now = this.now();
    if (m.state === 'down') {
      const started = Number(started_at);
      const restarted = Number.isFinite(started) && started > m.down_since;
      const cause = restarted
        ? `Home Assistant restarted (it started again at ${clock(started, m.tz)}), so it or its power was down.`
        : 'Home Assistant kept running the whole time, so the internet or network connection was out.';
      this._queue(m, {
        kind: 'up',
        title: `${m.name} is back`,
        body: `It was unreachable for ${span(now - m.down_since)} (since ${clock(m.down_since, m.tz)}). ${cause}`,
      });
    }
    this.db
      .prepare("UPDATE monitors SET last_beat = ?, state = 'up', down_since = NULL WHERE id = ?")
      .run(now, m.id);
    return { ok: true, grace_s: m.grace_s };
  }

  test(m) {
    const now = this.now();
    const recent = (this.tests.get(m.id) || []).filter((t) => now - t < 3600000);
    if (recent.length >= LIMITS.testsPerHour) throw new ApiError(429, 'too_many_tests', 'Try again later');
    if (!m.channels.length) throw new ApiError(400, 'no_channels', 'No alert channel is set');
    recent.push(now);
    this.tests.set(m.id, recent);
    this._queue(
      m,
      {
        kind: 'test',
        title: `Test from ${m.name}`,
        body: `Alerts for ${m.name} will arrive here. You will hear if it stays quiet for ${span(m.grace_s * 1000)}.`,
      },
      { countsTowardCap: false }
    );
    return { ok: true, channels: m.channels.length };
  }

  // Marks quiet monitors down. A monitor is never judged on time the service itself was not
  // running: after a restart everyone gets a full grace period first.
  sweep() {
    const now = this.now();
    const rows = this.db.prepare("SELECT * FROM monitors WHERE state = 'up'").all();
    let marked = 0;
    for (const row of rows) {
      const heard = Math.max(row.last_beat, this.bootTime);
      if (now - heard <= row.grace_s * 1000) continue;
      const m = { ...row, channels: JSON.parse(row.channels) };
      this.db
        .prepare("UPDATE monitors SET state = 'down', down_since = ? WHERE id = ?")
        .run(row.last_beat, row.id);
      this._queue(m, {
        kind: 'down',
        title: `${m.name} is unreachable`,
        body:
          `It last checked in at ${clock(row.last_beat, m.tz)}. That means a power cut, the internet, ` +
          'the router, or Home Assistant itself. You will get a message when it is back.',
      });
      this._bump('outages');
      marked += 1;
    }
    return marked;
  }

  purgeStale() {
    const cutoff = this.now() - LIMITS.staleDays * 86400000;
    const stale = this.db
      .prepare('SELECT id FROM monitors WHERE COALESCE(last_beat, created_at) < ?')
      .all(cutoff);
    for (const row of stale) this.remove(row);
    return stale.length;
  }

  _queue(m, message, { countsTowardCap = true } = {}) {
    if (!m.channels.length) return 0;
    const now = this.now();
    if (countsTowardCap) {
      const day = new Date(now).toISOString().slice(0, 10);
      const row = this.db.prepare('SELECT sent_day, sent_count FROM monitors WHERE id = ?').get(m.id);
      const count = row && row.sent_day === day ? row.sent_count : 0;
      if (count >= LIMITS.alertsPerDay) return 0;
      this.db.prepare('UPDATE monitors SET sent_day = ?, sent_count = ? WHERE id = ?').run(day, count + 1, m.id);
    }
    const insert = this.db.prepare('INSERT INTO outbox (monitor_id, channel, message, next_try) VALUES (?, ?, ?, ?)');
    for (const channel of m.channels) insert.run(m.id, JSON.stringify(channel), JSON.stringify(message), now);
    return m.channels.length;
  }

  // Sends what is due. sendFn(channel, message) resolves 'sent' or 'rejected', or throws to retry.
  async deliver(sendFn) {
    const due = this.db.prepare('SELECT * FROM outbox WHERE next_try <= ? ORDER BY id LIMIT 50').all(this.now());
    const done = this.db.prepare('DELETE FROM outbox WHERE id = ?');
    const later = this.db.prepare('UPDATE outbox SET attempts = ?, next_try = ? WHERE id = ?');
    let sent = 0;
    for (const row of due) {
      try {
        const outcome = await sendFn(JSON.parse(row.channel), JSON.parse(row.message));
        done.run(row.id);
        if (outcome === 'sent') sent += 1;
      } catch {
        const attempts = row.attempts + 1;
        if (attempts >= LIMITS.maxAttempts) done.run(row.id);
        else later.run(attempts, this.now() + 15000 * 2 ** attempts, row.id);
      }
    }
    if (sent) this._bump('messages_sent', sent);
    return sent;
  }

  pending() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
  }
}

module.exports = { Core, ApiError, LIMITS, cleanName, span };
