import { AccessToken, TrackSource } from 'livekit-server-sdk';
import type { ServerWebSocket } from 'bun';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { bounded, createsFeedbackLoop, normalizeEffects, original, type Device, type Routes } from './model';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before starting the server`);
  return value;
}

const digest = (value: string) => createHash('sha256').update(value).digest();
const pairCode = digest(required('PAIR_CODE'));
const apiKey = required('LIVEKIT_API_KEY');
const apiSecret = required('LIVEKIT_API_SECRET');
const room = 'lan-audio';
const devices = new Map<string, Client>();
const routes: Routes = Object.create(null);
const assets: Record<string, string> = {
  '/': 'src/index.html', '/app.js': 'public/app.js', '/style.css': 'src/style.css',
  '/pitch.mjs': 'node_modules/signalsmith-stretch/SignalsmithStretch.mjs',
};

type Client = { socket?: ServerWebSocket<Client>; device: Device; key: string; expiry?: Timer };

function snapshot() {
  return { devices: [...devices.values()].filter(client => client.socket).map(client => client.device), routes };
}

function broadcast() {
  const payload = JSON.stringify(snapshot());
  for (const client of devices.values()) client.socket?.send(payload);
}

function expire(client: Client) {
  client.expiry = setTimeout(() => {
    const { id } = client.device;
    devices.delete(id);
    delete routes[id];
    for (const inputs of Object.values(routes)) delete inputs[id];
    broadcast();
  }, 45_000);
}

function token(client: Client) {
  const access = new AccessToken(apiKey, apiSecret, {
    identity: client.device.id, name: client.device.name, ttl: '15m',
  });
  access.addGrant({ room, roomJoin: true, canPublish: true, canPublishSources: [TrackSource.MICROPHONE],
    canSubscribe: true, canPublishData: false });
  return access.toJwt();
}

function parsedObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

const server = Bun.serve<Client>({
  port: Number(process.env.PORT ?? 8787),
  hostname: process.env.BIND_HOST ?? '0.0.0.0',
  maxRequestBodySize: 8192,
  async fetch(request, server) {
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    const publicHost = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    if (origin && ![`https://${publicHost}`, `http://${publicHost}`].includes(origin)) {
      return new Response(null, { status: 403 });
    }

    if (url.pathname === '/api/session' && request.method === 'POST') {
      const data = parsedObject(await request.json().catch(() => null));
      let client = devices.get(String(data.id));
      if (!client || client.key !== data.key) {
        if (typeof data.code !== 'string' || !timingSafeEqual(pairCode, digest(data.code))) {
          return Response.json({ error: '配对码不正确' }, { status: 401 });
        }
        if (devices.size >= 96) return Response.json({ error: '设备数量已达上限' }, { status: 503 });
        const id = randomBytes(12).toString('hex');
        client = { key: randomBytes(24).toString('hex'), device: {
          id, name: typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 40) : '未命名设备',
          source: false, output: false, effects: { ...original },
        } };
        devices.set(id, client);
        expire(client);
      }
      return Response.json({
        id: client.device.id, key: client.key, token: await token(client), rtcUrl: process.env.RTC_URL,
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (url.pathname === '/ws') {
      const client = devices.get(url.searchParams.get('id') ?? '');
      if (!client || client.key !== url.searchParams.get('key')) return new Response(null, { status: 401 });
      if (server.upgrade(request, { data: client })) return;
      return new Response(null, { status: 426 });
    }

    if (url.pathname === '/api/health') return Response.json({ ok: true });
    const asset = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : undefined;
    if (!asset || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return new Response('Not found', { status: 404 });
    }
    const file = Bun.file(new URL(`../${asset}`, import.meta.url));
    return new Response(request.method === 'HEAD' ? null : file, { headers: {
      'Content-Type': file.type || 'text/javascript',
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Permissions-Policy': 'camera=(), microphone=(self)',
    } });
  },
  websocket: {
    idleTimeout: 60,
    sendPings: true,
    maxPayloadLength: 8192,
    open(socket) {
      const client = socket.data;
      const previous = client.socket;
      clearTimeout(client.expiry);
      client.socket = socket;
      previous?.close(4000, 'Replaced');
      broadcast();
    },
    message(socket, raw) {
      const client = socket.data;
      if (client.socket !== socket) return;
      let data: Record<string, unknown>;
      try { data = parsedObject(JSON.parse(String(raw))); } catch { return; }
      if (data.type === 'state') {
        if (typeof data.source === 'boolean') client.device.source = data.source;
        if (typeof data.output === 'boolean') client.device.output = data.output;
        if (typeof data.name === 'string') client.device.name = data.name.trim().slice(0, 40) || client.device.name;
      } else if (data.type === 'effects') {
        const source = devices.get(String(data.id));
        if (!source?.socket) return;
        source.device.effects = normalizeEffects(parsedObject(data.effects));
      } else if (data.type === 'route') {
        const source = devices.get(String(data.source));
        const output = devices.get(String(data.output));
        if (!source?.socket || !output?.socket || source === output) return;
        if (data.volume !== null && createsFeedbackLoop(routes, source.device.id, output.device.id)) {
          socket.send(JSON.stringify({ error: '这条路由会把声音送回原处。请先断开回传路径。', snapshot: snapshot() }));
          return;
        }
        const inputs = routes[output.device.id] ??= Object.create(null);
        if (data.volume === null) delete inputs[source.device.id];
        else inputs[source.device.id] = bounded(data.volume, 0, 100, 80);
      } else {
        return;
      }
      broadcast();
    },
    close(socket) {
      if (socket.data.socket !== socket) return;
      socket.data.socket = undefined;
      expire(socket.data);
      broadcast();
    },
  },
});

console.log(`lan-audio listening on ${server.port}`);
