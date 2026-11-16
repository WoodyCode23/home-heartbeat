// Where alerts go. Only fixed, well-known hosts are ever contacted, so nobody can point the
// service at an arbitrary address (no SSRF), and redirects are never followed.
'use strict';

const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com']);
const DISCORD_PATH = /^\/api(\/v\d+)?\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,200}$/;
const NTFY_TOPIC = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_CHANNELS = 3;

class ChannelError extends Error {}

function normalizeOne(raw) {
  if (!raw || typeof raw !== 'object') throw new ChannelError('channel must be an object');
  if (raw.type === 'discord') {
    let url;
    try {
      url = new URL(String(raw.url || '').trim());
    } catch {
      throw new ChannelError('discord: not a web address');
    }
    if (url.protocol !== 'https:' || !DISCORD_HOSTS.has(url.hostname) || url.port || url.username) {
      throw new ChannelError('discord: must be a https://discord.com/api/webhooks/... address');
    }
    if (!DISCORD_PATH.test(url.pathname)) throw new ChannelError('discord: not a webhook address');
    return { type: 'discord', url: `https://discord.com${url.pathname}` };
  }
  if (raw.type === 'ntfy') {
    const topic = String(raw.topic || '').trim();
    if (!NTFY_TOPIC.test(topic)) {
      throw new ChannelError('ntfy: topic must be 8 to 64 letters, digits, dashes or underscores');
    }
    return { type: 'ntfy', topic };
  }
  throw new ChannelError('unknown channel type');
}

function validateChannels(list) {
  if (!Array.isArray(list)) throw new ChannelError('channels must be a list');
  if (list.length > MAX_CHANNELS) throw new ChannelError(`at most ${MAX_CHANNELS} channels`);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const channel = normalizeOne(raw);
    const key = JSON.stringify(channel);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(channel);
    }
  }
  return out;
}

const EMOJI = { down: '\u{1F534}', up: '\u{1F7E2}', test: '✅' };
const NTFY_TAG = { down: 'red_circle', up: 'green_circle', test: 'white_check_mark' };

// message: { kind: 'down' | 'up' | 'test', title, body }
function buildRequest(channel, message) {
  if (channel.type === 'discord') {
    return {
      url: channel.url,
      init: {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'Home Heartbeat',
          content: `${EMOJI[message.kind]} **${message.title}**\n${message.body}`.slice(0, 1900),
          allowed_mentions: { parse: [] },
        }),
      },
    };
  }
  return {
    url: `https://ntfy.sh/${channel.topic}`,
    init: {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Title: message.title.replace(/[^\x20-\x7E]/g, '?'),
        Tags: NTFY_TAG[message.kind],
        Priority: message.kind === 'down' ? '4' : '3',
      },
      body: message.body.slice(0, 1900),
    },
  };
}

async function send(channel, message, fetchFn = fetch) {
  const { url, init } = buildRequest(channel, message);
  const response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(10000) });
  if (response.status >= 200 && response.status < 300) return 'sent';
  // The webhook or topic is gone or refuses us: retrying will never help.
  if ([400, 401, 403, 404].includes(response.status)) return 'rejected';
  throw new Error(`HTTP ${response.status}`);
}

module.exports = { validateChannels, buildRequest, send, ChannelError, MAX_CHANNELS };
