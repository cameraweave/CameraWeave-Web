import http from 'node:http';
import https from 'node:https';
import {WebSocketServer} from 'ws';
import {getMultipartBoundary, parseMultipartStream} from '@mjackson/multipart-parser/node';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {randomBytes, randomUUID, scryptSync, timingSafeEqual} from 'node:crypto';
import {readFile, mkdir, writeFile, rename} from 'node:fs/promises';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const fail = (status, message) => Object.assign(new Error(message), {status});
export function cameraURL(value, hosts) {
  let u;
  try { u = new URL(value); } catch { throw fail(400, 'Paste the complete viewing link from CameraWeave.'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash ||
      !/^\/watch\/[A-Za-z0-9_-]{5,128}\/?$/.test(u.pathname)) throw fail(400, 'Use a complete http(s) camera viewing link.');
  if (!hosts.has(u.hostname.toLowerCase())) throw fail(400, 'This camera host is not allowed. Add it to CAMERA_HOSTS on your server and restart.');
  u.pathname = u.pathname.replace(/\/?$/, '/');
  return u.href;
}
export function blockedAddress(ip) {
  // Never allow cloud instance metadata, unspecified, multicast or link-local destinations.
  if (ip.includes(':')) {
    const s = ip.toLowerCase();
    if (s.startsWith('::ffff:')) return true;
    return s === '::' || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb') || s.startsWith('ff');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 169 && b === 254 || a >= 224 || ip === '100.100.100.200';
}
const validVideoNumber = value => Number.isSafeInteger(value) && value > 0;
const validLens = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
function advertisedRates(rates) {
  return [...new Set(rates.filter(validVideoNumber))].sort((a, b) => a - b);
}
const peerID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function pick(object, fields) {
  return Object.fromEntries(fields.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));
}
const validZoom = value => Number.isFinite(value) && value > 0 && value < 1000;
function capabilities(value) {
  const frameRatesByQuality = {};
  for (const [quality, rates] of Object.entries(value?.frameRatesByQuality ?? {})) {
    if (String(Number(quality)) === quality && validVideoNumber(Number(quality)) && Array.isArray(rates)) {
      frameRatesByQuality[quality] = advertisedRates(rates);
    }
  }
  const result = {frameRatesByQuality};
  // Zoom steps of a phone camera's own lenses, e.g. 0.5, 1, 2.
  if (Array.isArray(value?.zoomSteps)) {
    const steps = value.zoomSteps.filter(validZoom).slice(0, 8);
    if (steps.length > 1) result.zoomSteps = steps;
  }
  if (value?.camera) result.camera = pick(value.camera, ['name', 'width', 'height', 'maximumFPS']);
  return result;
}
function cameraStatus(data) {
  const status = pick(data, ['streaming', 'quality', 'fps', 'remoteControlsAllowed', 'session', 'viewers',
    'frames', 'frameAge', 'browserVideo', 'nativeStreamAvailable', 'lens']);
  if (Array.isArray(data.supportedFPS)) status.supportedFPS = advertisedRates(data.supportedFPS);
  if (data.capabilities) status.capabilities = capabilities(data.capabilities);
  if (data.lenses) status.lenses = Object.fromEntries(Object.entries(data.lenses)
    .filter(([key, value]) => validLens(key) && value?.frameRatesByQuality)
    .map(([key, value]) => [key, capabilities(value)]));
  // The camera device's battery for the viewer's small battery icon (computers without one omit it).
  if (data.battery && Number.isInteger(data.battery.level) && data.battery.level >= 0 && data.battery.level <= 100) {
    status.battery = {level: data.battery.level, charging: data.battery.charging === true};
  }
  if (validZoom(data.zoom)) status.zoom = data.zoom;
  if (data.exposure) status.exposure = pick(data.exposure, ['iso','selectedISO','minimum','maximum','seconds','automatic','supported']);
  if (data.audio && typeof data.audio.listen === 'boolean' && typeof data.audio.talk === 'boolean') {
    status.audio = {listen: data.audio.listen, talk: data.audio.talk, talking: data.audio.talking === true,
      listeners: Number.isInteger(data.audio.listeners) && data.audio.listeners >= 0 ? data.audio.listeners : 0};
    const range = data.audio.volumeRange;
    if (Number.isFinite(data.audio.volume) && Array.isArray(range) && range.length === 2 &&
        range.every(Number.isFinite) && range[0] > 0 && range[0] < range[1] && range[1] <= 10) {
      status.audio.volume = data.audio.volume;
      status.audio.volumeRange = [range[0], range[1]];
    }
  }
  return status;
}
async function readLimited(stream, limit, error) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw error;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function body(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json')) throw fail(415, 'JSON required.');
  const bytes = await readLimited(req, 8192, fail(413, 'Request too large.'));
  try { return JSON.parse(bytes.toString()); } catch { throw fail(400, 'Invalid JSON.'); }
}
export async function createApp(options) {
  const origin = new URL(options.publicURL).origin;
  const hosts = new Set(options.cameraHosts.map(h => h.trim().toLowerCase()).filter(Boolean));
  if (!options.password || options.password.length < 16 || options.password === 'replace-with-a-new-random-password') throw Error('Set ADMIN_PASSWORD to a unique password of at least 16 characters.');
  if (!['http:', 'https:'].includes(new URL(origin).protocol)) throw Error('PUBLIC_URL must use HTTP or HTTPS.');
  const salt = randomBytes(32), passwordHash = scryptSync(options.password, salt, 32);
  const file = resolve(options.dataDir, 'cameras.json');
  await mkdir(dirname(file), {recursive: true, mode: 0o700});
  let cameras = [];
  try {
    cameras = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(cameras) || cameras.length > 100 || cameras.some(c => typeof c.id !== 'string' || typeof c.name !== 'string' || typeof c.url !== 'string')) throw Error('Invalid camera storage');
  } catch (e) { if (e.code !== 'ENOENT') throw Error('Cannot read camera storage. Fix or restore it before starting.'); }
  let writes = Promise.resolve();
  const mutate = operation => {
    const next = writes.then(async () => {
      const updated = operation(cameras);
      const tmp = file + '.tmp';
      await writeFile(tmp, JSON.stringify(updated), {mode: 0o600}); await rename(tmp, file); cameras = updated;
    });
    writes = next.catch(() => {}); return next;
  };
  const sessions = new Map(), attempts = new Map();
  const json = (res, status, data) => { res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(data)); };
  function session(req) {
    const token = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('camweave='))?.slice(9);
    const s = sessions.get(token);
    if (!s || s.expires < Date.now()) throw fail(401, 'Please sign in.');
    return [token, s];
  }
  async function upstream(camera, endpoint, query, method, signal, offer) {
    const u = new URL(endpoint, cameraURL(camera.url, hosts));
    u.search = new URLSearchParams(query || {}).toString();
    const hostname = u.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(hostname) ? [{address: hostname, family: isIP(hostname)}] : await lookup(hostname, {all: true});
    if (!addresses.length || addresses.some(a => blockedAddress(a.address))) throw fail(400, 'Camera address is not permitted.');
    const target = addresses[0];
    return await new Promise((resolveResponse, reject) => {
      const request = (u.protocol === 'https:' ? https : http).request(u, {
        method, signal, headers: offer ? {'Content-Type': 'application/sdp', 'Content-Length': offer.length} : {'X-Camera-Control': '1'},
        lookup: (_h, opts, cb) => opts.all ? cb(null, [target]) : cb(null, target.address, target.family)
      }, resolveResponse);
      request.setTimeout(offer ? 15000 : 12000, () => request.destroy(Error('Camera timed out')));
      request.once('error', reject); request.end(offer);
    });
  }
  async function releaseCameraPeer(camera, id, endpoint = 'webrtc') {
    const response = await upstream(camera, endpoint, {peer: id}, 'DELETE', AbortSignal.timeout(5000));
    response.resume();
  }
  function closePeer(auth, peer) {
    if (!auth.peers.delete(peer)) return;
    peer.controller.abort();
    if (peer.id) return releaseCameraPeer(peer.camera, peer.id, peer.endpoint).catch(() => {});
  }
  function closeSession(auth) {
    for (const stream of auth.streams.keys()) stream.abort();
    for (const peer of auth.peers) closePeer(auth, peer);
  }
  // Video (webrtc) and live audio (audio) sessions both connect the browser straight to the camera;
  // this server only relays the offer and answer, and remembers the session to release it.
  async function negotiate(req, res, camera, auth, endpoint = 'webrtc') {
    if (req.headers['content-type'] !== 'application/sdp') throw fail(415, 'Expected a WebRTC offer.');
    const offer = await readLimited(req, 16384, fail(413, 'WebRTC offer too large.'));
    if (!offer.length) throw fail(400, 'Empty WebRTC offer.');
    if (auth.expires <= Date.now()) throw fail(401, 'Please sign in.');
    const peer = {key: randomUUID(), camera, endpoint, controller: new AbortController(), lastSeen: Date.now()};
    auth.peers.add(peer);
    const cancelled = () => { if (!res.writableFinished) closePeer(auth, peer); };
    res.once('close', cancelled);
    try {
      const signal = AbortSignal.any([peer.controller.signal, AbortSignal.timeout(15000)]);
      const incoming = await upstream(camera, endpoint, null, 'POST', signal, offer);
      if (incoming.statusCode !== 200) {
        incoming.resume();
        if (endpoint === 'audio') {
          if (incoming.statusCode === 403) throw fail(403, 'Audio is off on this camera.');
          if (incoming.statusCode === 503) throw fail(503, 'Camera audio is busy. Try again later.');
          if (incoming.statusCode === 400 || incoming.statusCode === 404) throw fail(502, 'Update the camera app to use audio.');
          throw fail(502, 'Camera could not start audio.');
        }
        if (incoming.statusCode === 415) throw fail(415, 'HEVC is not supported.');
        if (incoming.statusCode === 503) throw fail(503, 'Camera is offline or has no free video sessions.');
        throw fail(502, 'Camera could not negotiate WebRTC.');
      }
      const answer = JSON.parse((await readLimited(incoming, 65536, fail(502, 'Camera answer too large.'))).toString());
      if (!peerID.test(answer.id)) throw fail(502, 'Invalid camera session.');
      peer.id = answer.id;
      if (typeof answer.sdp !== 'string' || !answer.sdp) throw fail(502, 'Invalid camera answer.');
      json(res, 200, {id: peer.key, sdp: answer.sdp});
    } catch (error) {
      closePeer(auth, peer);
      throw error;
    }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (req.headers.host !== new URL(origin).host) throw fail(403, 'Use the configured PUBLIC_URL.');
      const url = new URL(req.url, origin), path = url.pathname;
      if (!['GET', 'POST', 'DELETE'].includes(req.method)) throw fail(405, 'Method not allowed.');
      if (req.method !== 'GET' && (req.headers.origin !== origin || req.headers['x-camweave-control'] !== '1')) throw fail(403, 'Same-origin request required.');
      if (req.method === 'GET' && ['/', '/app.js', '/feed.js', '/style.css', '/favicon.svg'].includes(path)) {
        const asset = path === '/' ? 'index.html' : path.slice(1);
        res.setHeader('Content-Type', asset.endsWith('.html') ? 'text/html; charset=utf-8' : asset.endsWith('.js') ? 'text/javascript; charset=utf-8' : asset.endsWith('.svg') ? 'image/svg+xml' : 'text/css; charset=utf-8');
        return res.end(await readFile(resolve(root, 'public', asset)));
      }
      if (path === '/api/login' && req.method === 'POST') {
        const key = req.socket.remoteAddress, now = Date.now();
        const attempt = attempts.get(key) || {count: 0, until: now + 60000};
        if (attempt.until < now) { attempt.count = 0; attempt.until = now + 60000; }
        attempt.count++; attempts.set(key, attempt);
        if (attempt.count > 5) throw fail(429, 'Too many attempts. Wait a minute.');
        const input = await body(req);
        if (typeof input.password !== 'string' || input.password.length > 1024 || !timingSafeEqual(scryptSync(input.password, salt, 32), passwordHash)) throw fail(401, 'Incorrect password.');
        const token = randomBytes(32).toString('hex');
        if (sessions.size >= 32) throw fail(429, 'Too many sessions. Try again later.');
        sessions.set(token, {expires: now + 12 * 3600000, streams: new Map(), peers: new Set()});
        res.setHeader('Set-Cookie', `camweave=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${origin.startsWith('https:') ? '; Secure' : ''}`);
        return json(res, 200, {ok: true});
      }
      const [token, auth] = session(req);
      if (path === '/api/logout' && req.method === 'POST') {
        auth.expires = 0; closeSession(auth); sessions.delete(token);
        res.setHeader('Set-Cookie', 'camweave=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'); return json(res, 200, {ok: true});
      }
      if (path === '/api/cameras' && req.method === 'GET') return json(res, 200, cameras.map(({id, name, url}) => ({id, name, host: new URL(url).host})));
      if (path === '/api/cameras' && req.method === 'POST') {
        const input = await body(req);
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 60) throw fail(400, 'Use a camera name of 1–60 characters.');
        const url = cameraURL(input.url, hosts), id = randomUUID();
        await mutate(current => {
          if (current.length >= 100) throw fail(400, 'Up to 100 saved cameras are supported.');
          if (current.some(c => c.url === url)) throw fail(409, 'This camera is already saved.');
          return [...current, {id, name: input.name.trim(), url}];
        }); return json(res, 201, {id});
      }
      const match = path.match(/^\/api\/cameras\/([a-f0-9-]+)(?:\/(status|stream|settings|exposure|zoom|volume|webrtc|audio|talk))?$/);
      if (!match) throw fail(404, 'Not found.');
      const camera = cameras.find(c => c.id === match[1]); if (!camera) throw fail(404, 'Camera not found.');
      if (!match[2] && req.method === 'DELETE') {
        await mutate(current => current.filter(c => c.id !== camera.id));
        for (const s of sessions.values()) {
          for (const peer of s.peers) if (peer.camera.id === camera.id) closePeer(s, peer);
          for (const [controller, id] of s.streams) if (id === camera.id) controller.abort();
        }
        return json(res, 200, {ok: true});
      }
      const endpoint = match[2];
      if (['webrtc', 'audio'].includes(endpoint) && req.method === 'POST') return await negotiate(req, res, camera, auth, endpoint);
      if (endpoint === 'talk') {
        if (req.method !== 'POST') throw fail(405, 'Method not allowed.');
        const input = await body(req);
        const peer = [...auth.peers].find(p => p.key === input.peer && p.endpoint === 'audio' && p.camera.id === camera.id);
        if (!peer?.id) throw fail(410, 'Audio session ended.');
        if (typeof input.on !== 'boolean') throw fail(400, 'Invalid talk command.');
        peer.lastSeen = Date.now();
        const incoming = await upstream(camera, 'talk', {peer: peer.id, on: input.on ? '1' : '0'}, 'POST', AbortSignal.timeout(5000));
        incoming.resume();
        if (incoming.statusCode === 202) return json(res, 202, {accepted: true});
        if (incoming.statusCode === 409) throw fail(409, 'Another viewer is talking.');
        if (incoming.statusCode === 403) throw fail(403, 'Talk-back is off on this camera.');
        if (incoming.statusCode === 404) { closePeer(auth, peer); throw fail(410, 'Audio session ended.'); }
        throw fail(502, 'Camera refused the request. Check its viewing link and connection.');
      }
      if ((endpoint === 'status' && url.searchParams.has('peer')) || (['webrtc', 'audio'].includes(endpoint) && req.method === 'DELETE')) {
        const peer = [...auth.peers].find(p => p.key === url.searchParams.get('peer') && p.camera.id === camera.id &&
          (endpoint === 'status' || p.endpoint === endpoint));
        if (!peer) throw fail(410, endpoint === 'audio' ? 'Audio session ended.' : 'Video session ended.');
        if (endpoint !== 'status') {
          await closePeer(auth, peer);
          res.writeHead(204); return res.end();
        }
        peer.lastSeen = Date.now();
      }
      if (!(req.method === 'GET' && ['status', 'stream'].includes(endpoint) || req.method === 'POST' && ['settings', 'exposure', 'zoom', 'volume'].includes(endpoint))) throw fail(405, 'Method not allowed.');
      let query;
      if (req.method === 'POST') {
        const input = await body(req);
        if (endpoint === 'settings') {
          if (!validVideoNumber(input.quality) || !validVideoNumber(input.fps)) throw fail(400, 'Invalid quality or frame rate.');
          query = {quality: input.quality, fps: input.fps};
          if (input.lens !== undefined) {
            if (!validLens(input.lens)) throw fail(400, 'Invalid camera lens.');
            query.lens = input.lens;
          }
        } else if (endpoint === 'zoom') {
          // The camera accepts only its own listed steps, for its current session and lens.
          if (!validZoom(input.value) || typeof input.session !== 'string' || !input.session || input.session.length > 100 ||
              input.lens !== undefined && !validLens(input.lens)) throw fail(400, 'Invalid zoom.');
          query = {session: input.session, value: String(input.value)};
          if (input.lens !== undefined) query.lens = input.lens;
        } else if (endpoint === 'volume') {
          // Talk-back volume on the camera's speaker; the camera checks its own range.
          if (!Number.isFinite(input.level) || input.level <= 0 || input.level > 10) throw fail(400, 'Invalid volume.');
          query = {level: String(Math.round(input.level * 100) / 100)};
        } else {
          if (!['auto', 'manual'].includes(input.mode) || input.mode === 'manual' && (!Number.isFinite(input.iso) || input.iso <= 0 || input.iso > 10000000)) throw fail(400, 'Invalid ISO.');
          query = input.mode === 'auto' ? {mode: 'auto'} : {mode: 'manual', iso: input.iso};
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), endpoint === 'stream' ? 60000 : 12000);
      if (endpoint === 'stream') auth.streams.set(controller, camera.id);
      res.once('close', () => controller.abort());
      try {
        const incoming = await upstream(camera, endpoint, query, req.method, controller.signal);
        if (incoming.statusCode !== (req.method === 'POST' ? 202 : 200)) {
          incoming.destroy();
          if (req.method === 'POST' && incoming.statusCode === 403) throw fail(403, 'Remote controls disabled by camera.');
          if (endpoint === 'settings' && incoming.statusCode === 400) throw fail(400, 'Camera does not support these settings.');
          if (endpoint === 'zoom' && incoming.statusCode === 400) throw fail(400, 'Camera does not support this zoom.');
          if (endpoint === 'zoom' && incoming.statusCode === 409) throw fail(409, 'Camera settings changed. Try again.');
          throw fail(502, 'Camera refused the request. Check its viewing link and connection.');
        }
        if (endpoint === 'stream') {
          const type = incoming.headers['content-type'] || '';
          if (!type.toLowerCase().startsWith('multipart/x-mixed-replace')) { incoming.destroy(); throw fail(502, 'Camera did not return a video stream.'); }
          res.writeHead(200, {'Content-Type': type});
          await new Promise(done => { incoming.once('error', () => { res.destroy(); done(); }); incoming.once('end', done); res.once('close', done); incoming.pipe(res); });
        } else {
          const bytes = await readLimited(incoming, 65536, fail(502, 'Camera response too large.'));
          if (endpoint === 'status') json(res, 200, cameraStatus(JSON.parse(bytes.toString())));
          else json(res, 202, {accepted: true});
        }
      } finally { clearTimeout(timer); auth.streams.delete(controller); controller.abort(); }
    } catch (e) {
      if (res.headersSent) res.destroy();
      else json(res, e.status || 502, {error: e.status ? e.message : 'Cannot reach the camera or save changes. Check the server network and storage.'});
    }
  });
  // Long-lived HTTP/1.1 image requests share a small browser connection pool
  // with controls and status. Use a socket per visible legacy MJPEG preview.
  const previews = new WebSocketServer({noServer: true, clientTracking: false, maxPayload: 1024});
  server.on('upgrade', (req, socket, head) => {
    try {
      if (req.headers.host !== new URL(origin).host || req.headers.origin !== origin) return socket.destroy();
      const [, auth] = session(req);
      const match = /^\/api\/cameras\/([a-f0-9-]+)\/preview$/.exec(req.url);
      const camera = match && cameras.find(entry => entry.id === match[1]);
      if (!camera) return socket.destroy();
      previews.handleUpgrade(req, socket, head, ws => servePreview(ws, camera, auth));
    } catch { socket.destroy(); }
  });
  async function servePreview(ws, camera, auth) {
    const controller = new AbortController();
    auth.streams.set(controller, camera.id);
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      ws.ping();
    }, 30000);
    ws.once('close', () => controller.abort());
    ws.on('error', () => controller.abort());
    try {
      const incoming = await upstream(camera, 'stream', null, 'GET', controller.signal);
      const type = incoming.headers['content-type'] || '';
      const boundary = getMultipartBoundary(type);
      if (incoming.statusCode !== 200 || !type.toLowerCase().startsWith('multipart/x-mixed-replace;') || !boundary) return;
      let nextFrame = 0;
      for await (const frame of parseMultipartStream(incoming, {boundary, maxFileSize: 8 * 1024 * 1024})) {
        const now = performance.now();
        if (now < nextFrame || ws.bufferedAmount || ws.readyState !== ws.OPEN) continue;
        if (frame.mediaType !== 'image/jpeg') continue;
        ws.send(frame.bytes);
        nextFrame = now + 1000 / 3;
      }
    } catch { /* The visible tile retries on its next status poll. */ }
    finally {
      clearInterval(heartbeat);
      auth.streams.delete(controller);
      controller.abort();
      ws.terminate();
    }
  }
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  const cleanup = setInterval(() => {
    for (const [key, value] of sessions) {
      if (value.expires < Date.now()) { closeSession(value); sessions.delete(key); }
      else for (const peer of value.peers) if (Date.now() - peer.lastSeen > 60000) closePeer(value, peer);
    }
    for (const [key, value] of attempts) if (value.until < Date.now()) attempts.delete(key);
  }, 30000); cleanup.unref();
  server.on('close', () => { clearInterval(cleanup); sessions.forEach(closeSession); });
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8080), host = process.env.HOST || '127.0.0.1';
  const publicURL = process.env.PUBLIC_URL || `http://127.0.0.1:${port}`;
  createApp({password: process.env.ADMIN_PASSWORD, publicURL, cameraHosts: (process.env.CAMERA_HOSTS || '').split(','), dataDir: process.env.DATA_DIR || './data'})
    .then(server => server.listen(port, host, () => console.log(`CameraWeave Web listening at ${publicURL}. Camera links are stored only on this server.`)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
