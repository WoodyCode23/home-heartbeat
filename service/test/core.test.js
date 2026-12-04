'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Core, ApiError, LIMITS, cleanName, span } = require('../src/core');
const { validateChannels, buildRequest, send, ChannelError } = require('../src/channels');
const { createApp } = require('../src/server');

const HOOK = 'https://discord.com/api/webhooks/123456789012345678/' + 'a'.repeat(68);
const T0 = Date.UTC(2026, 10, 16, 19, 0, 0); // 2:00 PM in New York
const MIN = 60000;

function setup(options = {}) {
  let t = T0;
  const core = new Core({ now: () => t, ...options });
  const clockApi = { advance: (ms) => (t += ms), set: (ms) => (t = ms), now: () => t };
  return { core, clock: clockApi };
}

function monitor(core, channels = [{ type: 'discord', url: HOOK }], extra = {}) {
  const { token } = core.register({ name: 'Wood House', tz: 'America/New_York' });
  core.update(core.auth(token), { channels, ...extra });
  return token;
}

async function drain(core) {
  const out = [];
  await core.deliver(async (channel, message) => {
    out.push({ channel, message });
    return 'sent';
  });
  return out;
}

// ---------- channels ----------

test('discord webhook addresses are accepted and normalised to discord.com', () => {
  const [c] = validateChannels([{ type: 'discord', url: HOOK.replace('discord.com', 'discordapp.com') + ' ' }]);
  assert.equal(c.url, HOOK);
});

test('anything that is not a discord webhook is refused', () => {
  for (const url of [
    'http://discord.com/api/webhooks/123456789012345678/' + 'a'.repeat(68),
    'https://evil.example/api/webhooks/123456789012345678/' + 'a'.repeat(68),
    'https://discord.com.evil.example/api/webhooks/123456789012345678/' + 'a'.repeat(68),
    'https://discord.com@127.0.0.1/api/webhooks/123456789012345678/' + 'a'.repeat(68),
    'https://discord.com:8443/api/webhooks/123456789012345678/' + 'a'.repeat(68),
    'https://discord.com/api/users/@me',
    'https://169.254.169.254/latest/meta-data',
    'not a url',
    '',
  ]) {
    assert.throws(() => validateChannels([{ type: 'discord', url }]), ChannelError, url);
  }
});

test('ntfy topics: sensible ones pass, short or odd ones do not', () => {
  assert.deepEqual(validateChannels([{ type: 'ntfy', topic: 'wood-house-7fK2q' }]), [
    { type: 'ntfy', topic: 'wood-house-7fK2q' },
  ]);
  for (const topic of ['test', 'a/b/c/d/e/f', '../../../etc', 'has space1', '']) {
    assert.throws(() => validateChannels([{ type: 'ntfy', topic }]), ChannelError, topic);
  }
});

test('duplicates collapse, too many are refused, unknown types are refused', () => {
  assert.equal(validateChannels([{ type: 'discord', url: HOOK }, { type: 'discord', url: HOOK }]).length, 1);
  const four = [1, 2, 3, 4].map((n) => ({ type: 'ntfy', topic: `topic-number-${n}` }));
  assert.throws(() => validateChannels(four), ChannelError);
  assert.throws(() => validateChannels([{ type: 'email', to: 'a@b.c' }]), ChannelError);
  assert.throws(() => validateChannels('nope'), ChannelError);
});

test('requests go only to fixed hosts, never follow redirects, never ping anyone', () => {
  const message = { kind: 'down', title: 'Wood House is unreachable', body: '@everyone hello' };
  const d = buildRequest({ type: 'discord', url: HOOK }, message);
  assert.equal(new URL(d.url).hostname, 'discord.com');
  assert.equal(d.init.redirect, 'manual');
  assert.deepEqual(JSON.parse(d.init.body).allowed_mentions, { parse: [] });
  const n = buildRequest({ type: 'ntfy', topic: 'wood-house-7fK2q' }, message);
  assert.equal(n.url, 'https://ntfy.sh/wood-house-7fK2q');
  assert.equal(n.init.headers.Priority, '4');
  assert.match(n.init.headers.Title, /^[\x20-\x7E]+$/);
});

test('send: 2xx is sent, a dead webhook is rejected for good, a server error is retried', async () => {
  const reply = (status) => async () => ({ status });
  const message = { kind: 'test', title: 't', body: 'b' };
  const channel = { type: 'discord', url: HOOK };
  assert.equal(await send(channel, message, reply(204)), 'sent');
  assert.equal(await send(channel, message, reply(404)), 'rejected');
  await assert.rejects(send(channel, message, reply(500)));
  await assert.rejects(send(channel, message, reply(302)));
  await assert.rejects(send(channel, message, reply(429)));
});

// ---------- the rules ----------

test('a new monitor that never checks in never alerts', async () => {
  const { core, clock } = setup();
  monitor(core);
  clock.advance(3 * 24 * 60 * MIN);
  assert.equal(core.sweep(), 0);
  assert.deepEqual(await drain(core), []);
});

test('quiet for longer than the grace time: one "unreachable" message, not repeated', async () => {
  const { core, clock } = setup();
  const token = monitor(core);
  core.beat(core.auth(token));
  clock.advance(5 * MIN);
  assert.equal(core.sweep(), 0); // exactly at the limit is still fine
  clock.advance(1000);
  assert.equal(core.sweep(), 1);
  const [one, ...rest] = await drain(core);
  assert.equal(rest.length, 0);
  assert.equal(one.message.kind, 'down');
  assert.equal(one.message.title, 'Wood House is unreachable');
  assert.match(one.message.body, /last checked in at Nov 16, 2:00 PM/);
  clock.advance(60 * MIN);
  assert.equal(core.sweep(), 0);
  assert.deepEqual(await drain(core), []);
  assert.equal(core.view(core.auth(token)).state, 'down');
});

test('back after a lost connection: says how long and that Home Assistant kept running', async () => {
  const { core, clock } = setup();
  const token = monitor(core);
  const started = T0 - 86400000;
  core.beat(core.auth(token), { started_at: started });
  clock.advance(23 * MIN);
  core.sweep();
  await drain(core);
  core.beat(core.auth(token), { started_at: started });
  const [up] = await drain(core);
  assert.equal(up.message.kind, 'up');
  assert.equal(up.message.title, 'Wood House is back');
  assert.match(up.message.body, /unreachable for 23 minutes \(since Nov 16, 2:00 PM\)/);
  assert.match(up.message.body, /kept running the whole time, so the internet or network/);
  assert.equal(core.view(core.auth(token)).state, 'up');
});

test('back after a restart: says Home Assistant restarted and when', async () => {
  const { core, clock } = setup();
  const token = monitor(core);
  core.beat(core.auth(token), { started_at: T0 - 86400000 });
  clock.advance(40 * MIN);
  core.sweep();
  await drain(core);
  core.beat(core.auth(token), { started_at: T0 + 38 * MIN });
  const [up] = await drain(core);
  assert.match(up.message.body, /Home Assistant restarted \(it started again at Nov 16, 2:38 PM\)/);
});

test('a missing or junk start time falls back to "connection was out"', async () => {
  for (const started_at of [undefined, 'soon', null, {}]) {
    const { core, clock } = setup();
    const token = monitor(core);
    core.beat(core.auth(token));
    clock.advance(10 * MIN);
    core.sweep();
    await drain(core);
    core.beat(core.auth(token), { started_at });
    const [up] = await drain(core);
    assert.match(up.message.body, /internet or network connection was out/);
  }
});

test('the grace time is per monitor', () => {
  const { core, clock } = setup();
  const quick = monitor(core, undefined, { grace_s: 120 });
  const slow = monitor(core, undefined, { grace_s: 3600 });
  core.beat(core.auth(quick));
  core.beat(core.auth(slow));
  clock.advance(3 * MIN);
  assert.equal(core.sweep(), 1);
  assert.equal(core.view(core.auth(quick)).state, 'down');
  assert.equal(core.view(core.auth(slow)).state, 'up');
});

test('after the service itself was down, nobody is blamed for that time', async () => {
  const dbPath = require('node:path').join(require('node:os').tmpdir(), `hb-test-${process.pid}-${Date.now()}.db`);
  let t = T0;
  const first = new Core({ dbPath, now: () => t });
  const token = monitor(first);
  first.beat(first.auth(token));
  first.db.close();

  t += 6 * 60 * MIN; // the service was off for six hours
  const second = new Core({ dbPath, now: () => t });
  assert.equal(second.sweep(), 0);
  t += 4 * MIN;
  assert.equal(second.sweep(), 0); // still inside a fresh grace period
  t += 2 * MIN;
  assert.equal(second.sweep(), 1); // now it really has been quiet
  second.db.close();
  for (const suffix of ['', '-wal', '-shm']) require('node:fs').rmSync(dbPath + suffix, { force: true });
});

test('every channel gets the message; no channels means nothing is queued', async () => {
  const { core, clock } = setup();
  const both = monitor(core, [{ type: 'discord', url: HOOK }, { type: 'ntfy', topic: 'wood-house-7fK2q' }]);
  const none = monitor(core, []);
  core.beat(core.auth(both));
  core.beat(core.auth(none));
  clock.advance(6 * MIN);
  assert.equal(core.sweep(), 2);
  const sent = await drain(core);
  assert.deepEqual(sent.map((s) => s.channel.type).sort(), ['discord', 'ntfy']);
});

test('a flapping connection cannot flood: capped per day, and the cap resets the next day', async () => {
  const { core, clock } = setup();
  const token = monitor(core, undefined, { grace_s: 120 });
  core.beat(core.auth(token));
  let delivered = 0;
  for (let i = 0; i < 30; i += 1) {
    clock.advance(3 * MIN);
    core.sweep();
    core.beat(core.auth(token));
    delivered += (await drain(core)).length;
  }
  assert.equal(delivered, LIMITS.alertsPerDay);
  clock.set(T0 + 24 * 60 * MIN);
  core.beat(core.auth(token));
  clock.advance(3 * MIN);
  core.sweep();
  assert.equal((await drain(core)).length, 1);
});

test('delivery: failures are retried later, then given up; a dead webhook is dropped at once', async () => {
  const { core, clock } = setup();
  const token = monitor(core);
  core.beat(core.auth(token));
  clock.advance(6 * MIN);
  core.sweep();
  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw new Error('HTTP 500');
  };
  await core.deliver(failing);
  await core.deliver(failing); // not due yet
  assert.equal(calls, 1);
  for (let i = 0; i < 10; i += 1) {
    clock.advance(60 * MIN);
    await core.deliver(failing);
  }
  assert.equal(calls, LIMITS.maxAttempts);
  assert.equal(core.pending(), 0);

  core.beat(core.auth(token));
  assert.equal(core.pending(), 1);
  await core.deliver(async () => 'rejected');
  assert.equal(core.pending(), 0);
});

test('test messages: need a channel, are rate limited, do not use up the daily cap', async () => {
  const { core } = setup();
  const bare = monitor(core, []);
  assert.throws(() => core.test(core.auth(bare)), (e) => e instanceof ApiError && e.code === 'no_channels');
  const token = monitor(core);
  for (let i = 0; i < LIMITS.testsPerHour; i += 1) core.test(core.auth(token));
  assert.throws(() => core.test(core.auth(token)), (e) => e.status === 429);
  const sent = await drain(core);
  assert.equal(sent.length, LIMITS.testsPerHour);
  assert.match(sent[0].message.body, /stays quiet for 5 minutes/);
});

test('settings are validated; the token is never stored or shown; webhook is never echoed back', () => {
  const { core } = setup();
  const { id, token } = core.register({ name: '  @everyone **Wood**\n House  ', tz: 'Mars/Phobos' });
  const m = core.auth(token);
  assert.equal(m.name, 'everyone Wood House');
  assert.equal(m.tz, 'UTC');
  assert.equal(m.id, id);
  assert.ok(!JSON.stringify(core.db.prepare('SELECT * FROM monitors').all()).includes(token));
  for (const grace_s of [60, 90000, 300.5, 'soon']) {
    assert.throws(() => core.update(m, { grace_s }), (e) => e.code === 'bad_grace');
  }
  assert.throws(() => core.update(m, { channels: [{ type: 'discord', url: 'https://evil.example/x' }] }), (e) => e.code === 'bad_channel');
  const view = core.update(m, { channels: [{ type: 'discord', url: HOOK }], grace_s: 600 });
  assert.deepEqual(view.channels, [{ type: 'discord' }]);
  assert.equal(view.grace_s, 600);
  assert.equal(core.auth('x'.repeat(43)), null);
  assert.equal(core.auth(undefined), null);
});

test('removing a monitor forgets it and its queued messages; stale monitors are purged; places are limited', async () => {
  const { core, clock } = setup({ maxMonitors: 2 });
  const a = monitor(core);
  const b = monitor(core);
  assert.throws(() => core.register({}), (e) => e.status === 503);
  core.beat(core.auth(a));
  clock.advance(6 * MIN);
  core.sweep();
  core.remove(core.auth(a));
  assert.equal(core.auth(a), null);
  assert.deepEqual(await drain(core), []);
  clock.advance((LIMITS.staleDays + 1) * 86400000);
  assert.equal(core.purgeStale(), 1);
  assert.equal(core.auth(b), null);
  assert.equal(core.count(), 0);
});

test('helpers', () => {
  assert.equal(cleanName(''), 'Home');
  assert.equal(cleanName('x'.repeat(200)).length, LIMITS.nameMax);
  assert.equal(span(30000), '1 minute');
  assert.equal(span(125 * MIN), '2 hours 5 min');
  assert.equal(span(72 * 60 * MIN), '3 days');
});

test('usage totals: homes by state, sign-ups, outages and messages sent; nothing about any one home', async () => {
  const { core, clock } = setup();
  const a = monitor(core);
  const b = monitor(core);
  core.register({ name: 'Never set up' });
  core.beat(core.auth(a), {});
  core.beat(core.auth(b), {});
  clock.advance(4 * MIN);
  core.beat(core.auth(a), {});
  clock.advance(2 * MIN);
  assert.equal(core.sweep(), 1); // b went quiet
  assert.equal((await drain(core)).length, 1);
  assert.deepEqual(core.stats(), {
    homes: 3,
    checking_in: 1,
    unreachable: 1,
    never_checked_in: 1,
    new_7d: 3,
    places: 5000,
    signups_total: 3,
    outages_total: 1,
    messages_sent_total: 1,
    messages_waiting: 0,
  });
  core.remove(core.auth(b));
  clock.advance(8 * 24 * 60 * MIN);
  const after = core.stats();
  assert.equal(after.homes, 2);
  assert.equal(after.new_7d, 0);
  assert.equal(after.signups_total, 3); // a total, so leaving does not lower it
  assert.ok(!JSON.stringify(after).includes('Wood House'));
});

// ---------- over HTTP ----------

async function withServer(options, run) {
  const { core } = setup();
  const server = http.createServer(createApp({ core, ...options }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, headers = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    await run(call, core);
  } finally {
    server.close();
  }
}

test('http: sign up, configure, beat, test, read, delete', async () => {
  await withServer({}, async (call, core) => {
    const made = await call('POST', '/v1/monitors', { name: 'Wood House', tz: 'America/New_York' });
    assert.equal(made.status, 201);
    const auth = { Authorization: `Bearer ${made.body.token}` };
    assert.equal((await call('PATCH', '/v1/monitor', { channels: [{ type: 'discord', url: HOOK }] }, auth)).status, 200);
    assert.deepEqual((await call('POST', '/v1/beat', { started_at: T0 }, auth)).body, { ok: true, grace_s: 300 });
    assert.equal((await call('POST', '/v1/test', {}, auth)).body.channels, 1);
    const view = await call('GET', '/v1/monitor', undefined, auth);
    assert.equal(view.body.state, 'up');
    assert.ok(!JSON.stringify(view.body).includes('webhooks'));
    assert.equal((await call('DELETE', '/v1/monitor', undefined, auth)).status, 200);
    assert.equal((await call('GET', '/v1/monitor', undefined, auth)).status, 401);
    assert.equal(core.count(), 0);
  });
});

test('http: bad token, bad json, oversized body, unknown path', async () => {
  await withServer({}, async (call) => {
    assert.equal((await call('POST', '/v1/beat', {})).status, 401);
    assert.equal((await call('POST', '/v1/beat', {}, { Authorization: 'Bearer nope' })).status, 401);
    assert.equal((await call('POST', '/v1/monitors', '{not json')).status, 400);
    assert.equal((await call('POST', '/v1/monitors', '[1,2]')).status, 400);
    assert.equal((await call('POST', '/v1/monitors', { name: 'x'.repeat(9000) })).status, 413);
    const { body } = await call('POST', '/v1/monitors', {});
    assert.equal((await call('GET', '/v1/nothing', undefined, { Authorization: `Bearer ${body.token}` })).status, 404);
    assert.equal((await call('GET', '/healthz')).status, 200);
  });
});

test('http: sign-ups are limited per address, and can be closed behind a key', async () => {
  await withServer({ registrationsPerHour: 2 }, async (call) => {
    assert.equal((await call('POST', '/v1/monitors', {}, { 'X-Real-IP': '203.0.113.5' })).status, 201);
    assert.equal((await call('POST', '/v1/monitors', {}, { 'X-Real-IP': '203.0.113.5' })).status, 201);
    assert.equal((await call('POST', '/v1/monitors', {}, { 'X-Real-IP': '203.0.113.5' })).status, 429);
    assert.equal((await call('POST', '/v1/monitors', {}, { 'X-Real-IP': '203.0.113.6' })).status, 201);
  });
  await withServer({ registrationKey: 'let-me-in' }, async (call) => {
    assert.equal((await call('POST', '/v1/monitors', {})).status, 403);
    assert.equal((await call('POST', '/v1/monitors', {}, { 'X-Registration-Key': 'wrong-key!' })).status, 403);
    assert.equal((await call('POST', '/v1/monitors', {}, { 'X-Registration-Key': 'let-me-in' })).status, 201);
  });
});

test('http: usage totals do not exist without a key, and need the right key when one is set', async () => {
  await withServer({}, async (call) => {
    assert.equal((await call('GET', '/v1/stats')).status, 404);
    assert.equal((await call('GET', '/v1/stats', undefined, { 'X-Stats-Key': '' })).status, 404);
  });
  await withServer({ statsKey: 'operator-only-key' }, async (call) => {
    assert.equal((await call('GET', '/v1/stats')).status, 403);
    assert.equal((await call('GET', '/v1/stats', undefined, { 'X-Stats-Key': 'operator-only-kez' })).status, 403);
    await call('POST', '/v1/monitors', {});
    const ok = await call('GET', '/v1/stats', undefined, { 'X-Stats-Key': 'operator-only-key' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.homes, 1);
    assert.equal(ok.body.signups_total, 1);
  });
});
