// End-to-end check against a live watcher: sign up, test message, go quiet, come back, delete.
// Alerts go to a random throwaway ntfy topic and are read back from it.
//   HB_URL=https://host/heartbeat HB_KEY=<invite key> node deploy/e2e.js
'use strict';
const crypto = require('node:crypto');

const BASE = process.env.HB_URL;
const KEY = process.env.HB_KEY || '';
const topic = `hbtest-${crypto.randomBytes(9).toString('hex')}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let token = null;

async function call(method, path, body, headers = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  if (response.status >= 400) throw new Error(`${method} ${path}: HTTP ${response.status} ${JSON.stringify(json)}`);
  return json;
}

async function inbox() {
  const text = await (await fetch(`https://ntfy.sh/${topic}/json?poll=1&since=10m`)).text();
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((m) => m.event === 'message');
}

async function waitFor(label, match, seconds) {
  for (let waited = 0; waited <= seconds; waited += 5) {
    const found = (await inbox()).find(match);
    if (found) {
      console.log(`PASS ${label} (after ~${waited}s)\n     title: ${found.title}\n     body:  ${found.message}`);
      return found;
    }
    await sleep(5000);
  }
  throw new Error(`FAIL ${label}: no message within ${seconds}s`);
}

(async () => {
  const made = await call('POST', '/v1/monitors', { name: 'E2E Test Home', tz: 'America/New_York' }, KEY ? { 'X-Registration-Key': KEY } : {});
  token = made.token;
  try {
    await call('PATCH', '/v1/monitor', { grace_s: 120, channels: [{ type: 'ntfy', topic }] });
    await call('POST', '/v1/test', {});
    await call('POST', '/v1/beat', { started_at: Date.now() - 86400000 });
    console.log('signed up, configured (grace 2 min), first check-in sent');
    await waitFor('test message', (m) => /^Test from E2E Test Home/.test(m.title), 40);
    console.log('going quiet...');
    await waitFor('unreachable alert', (m) => m.title === 'E2E Test Home is unreachable', 190);
    const view = await call('GET', '/v1/monitor');
    if (view.state !== 'down') throw new Error(`FAIL state should be down, is ${view.state}`);
    await call('POST', '/v1/beat', { started_at: Date.now() - 30000 }); // "restarted 30 s ago"
    const back = await waitFor('back alert', (m) => m.title === 'E2E Test Home is back', 40);
    if (!/Home Assistant restarted/.test(back.message)) throw new Error('FAIL back alert should say it restarted');
    console.log('ALL PASSED');
  } finally {
    await call('DELETE', '/v1/monitor');
    console.log('test monitor deleted');
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
