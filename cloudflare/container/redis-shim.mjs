/**
 * A stand-in for Redis that lives beside the bot, inside its container.
 *
 * The bot talks to its control plane over Redis, and invocation.v1 (`redisUrl`) names every command it may use:
 * XADD, PUBLISH, SUBSCRIBE, UNSUBSCRIBE, PING and QUIT (XREAD only for voice notes, which we do not run). This speaks
 * those over RESP2 on loopback and carries them over HTTP, so the bot image is used exactly as Vexa publishes it.
 *
 *   bot → XADD / PUBLISH  → POST {CONTROL_URL}/redis   the bot gets its reply once the control plane has answered 2xx,
 *                                                      an error otherwise, so the bot's own outbox does the retrying
 *   bot ← SUBSCRIBE       ← POST :{SHIM_PORT}/publish  the Durable Object calls into the container; the answer is the
 *                                                      number of subscribers that got it, as Redis's PUBLISH answers
 */
import { createServer as createTcpServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const CONTROL_URL = process.env.CONTROL_URL ?? 'http://control.vexa.internal';
const REDIS_PORT = Number(process.env.SHIM_REDIS_PORT ?? 6379);
const SHIM_PORT = Number(process.env.SHIM_PORT ?? 7070);
const MAX_BUFFER = 16 * 1024 * 1024;

const simple = (s) => `+${s}\r\n`;
const error = (s) => `-ERR ${String(s).replace(/[\r\n]+/g, ' ')}\r\n`;
const integer = (n) => `:${n}\r\n`;
const bulk = (s) => (s === null ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`);
const array = (items) => `*${items.length}\r\n${items.join('')}`;

/** Reads one RESP array of bulk strings from `buf` at `at`: the command and where the next starts, or null when it is
 *  not all there yet. Throws on anything a Redis client would not send. */
export function parseCommand(buf, at = 0) {
  const line = (from) => {
    const end = buf.indexOf('\r\n', from);
    return end < 0 ? null : { text: buf.toString('latin1', from, end), next: end + 2 };
  };
  const count = (text, mark) => {
    if (text[0] !== mark || !/^\d+$/.test(text.slice(1))) throw new Error('protocol error');
    return Number(text.slice(1));
  };
  const head = line(at);
  if (!head) return null;
  const n = count(head.text, '*');
  let pos = head.next;
  const args = [];
  for (let i = 0; i < n; i++) {
    const size = line(pos);
    if (!size) return null;
    const len = count(size.text, '$');
    if (buf.length < size.next + len + 2) return null;
    args.push(buf.toString('utf8', size.next, size.next + len));
    pos = size.next + len + 2;
  }
  return { args, next: pos };
}

/** channel → the connections subscribed to it */
const subscribers = new Map();

function deliver(channel, message) {
  const to = subscribers.get(channel) ?? new Set();
  for (const socket of to) socket.write(array([bulk('message'), bulk(channel), bulk(message)]));
  return to.size;
}

async function forward(entry) {
  const res = await fetch(`${CONTROL_URL}/redis`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(entry),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`control plane answered ${res.status}`);
  return res.json();
}

function leave(conn, channel) {
  conn.channels.delete(channel);
  const set = subscribers.get(channel);
  set?.delete(conn.socket);
  if (set?.size === 0) subscribers.delete(channel);
}

async function run(args, conn) {
  const command = (args[0] ?? '').toUpperCase();
  switch (command) {
    case 'PING':
      if (conn.channels.size) return array([bulk('pong'), bulk(args[1] ?? '')]);
      return args[1] ? bulk(args[1]) : simple('PONG');
    case 'AUTH':
    case 'SELECT':
    case 'CLIENT':
      return simple('OK');
    case 'XADD': {
      const [, stream, , ...pairs] = args;
      const fields = {};
      for (let i = 0; i + 1 < pairs.length; i += 2) fields[pairs[i]] = pairs[i + 1];
      const { id } = await forward({ op: 'xadd', stream, fields });
      return bulk(String(id));
    }
    case 'PUBLISH': {
      const { receivers } = await forward({ op: 'publish', channel: args[1], message: args[2] });
      return integer(Number(receivers) || 0);
    }
    case 'SUBSCRIBE':
      return args.slice(1).map((channel) => {
        conn.channels.add(channel);
        if (!subscribers.has(channel)) subscribers.set(channel, new Set());
        subscribers.get(channel).add(conn.socket);
        return array([bulk('subscribe'), bulk(channel), integer(conn.channels.size)]);
      }).join('');
    case 'UNSUBSCRIBE': {
      const channels = args.length > 1 ? args.slice(1) : [...conn.channels];
      if (!channels.length) return array([bulk('unsubscribe'), bulk(null), integer(0)]);
      return channels.map((channel) => {
        leave(conn, channel);
        return array([bulk('unsubscribe'), bulk(channel), integer(conn.channels.size)]);
      }).join('');
    }
    case 'QUIT':
      conn.closing = true;
      return simple('OK');
    default:
      return error(`unknown command '${command}'`);
  }
}

export const redis = createTcpServer((socket) => {
  const conn = { socket, channels: new Set(), closing: false };
  let pending = Buffer.alloc(0);
  // Replies leave in the order the commands came in: a client matches them by position.
  let queue = Promise.resolve();
  const answer = (args) => async () => {
    const reply = await run(args, conn).catch((e) => error(e?.message ?? e));
    if (socket.destroyed) return;
    if (conn.closing) socket.end(reply);
    else socket.write(reply);
  };
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > MAX_BUFFER) {
      socket.destroy();
      return;
    }
    let at = 0;
    try {
      let command = parseCommand(pending, at);
      while (command) {
        queue = queue.then(answer(command.args));
        at = command.next;
        command = parseCommand(pending, at);
      }
    } catch (e) {
      socket.end(error(e.message));
      return;
    }
    pending = pending.subarray(at);
  });
  socket.on('error', () => { /* 'close' follows */ });
  socket.on('close', () => { for (const channel of [...conn.channels]) leave(conn, channel); });
});

export const commands = createHttpServer((req, res) => {
  const answer = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET' && req.url === '/health') {
    answer(200, { ok: true, channels: [...subscribers.keys()] });
    return;
  }
  if (req.method !== 'POST' || req.url !== '/publish') {
    answer(404, { error: 'not found' });
    return;
  }
  const parts = [];
  let size = 0;
  req.on('data', (part) => {
    size += part.length;
    if (size > MAX_BUFFER) req.destroy();
    else parts.push(part);
  });
  req.on('end', () => {
    try {
      const { channel, message } = JSON.parse(Buffer.concat(parts).toString('utf8'));
      answer(200, { receivers: deliver(String(channel), String(message)) });
    } catch {
      answer(400, { error: 'expected {channel, message}' });
    }
  });
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  redis.listen(REDIS_PORT, '127.0.0.1', () => console.log(`[shim] redis on 127.0.0.1:${REDIS_PORT} → ${CONTROL_URL}`));
  commands.listen(SHIM_PORT, '0.0.0.0', () => console.log(`[shim] commands on :${SHIM_PORT}`));
}
