'use strict';
// API local de FLACo! Desktop: deja que otras apps de la PC (polybar, Stream Deck, scripts, overlays, Home Assistant...) lean y controlen el reproductor.
//
// Seguridad (cualquier página web abierta en tu navegador puede intentar hablarle a 127.0.0.1):
//   · solo escucha en 127.0.0.1 (y ::1), nunca en la red;
//   · TODO pedido necesita el token (Authorization: Bearer <token>, X-Flaco-Token o ?token=);
//   · se valida la cabecera Host (anti DNS-rebinding) y se rechaza cualquier pedido con Origin que no esté en la lista `apiOrigins`;
//   · el token vive en un archivo 0600 de tu carpeta de datos; api.json (0600) deja puerto y token para scripts.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { ApiError } = require('./page-control');

const MAX_BODY = 16 * 1024;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const newToken = () => crypto.randomBytes(32).toString('base64url');

function writeSecret(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* Windows */ }
  fs.renameSync(tmp, file);
}

const sigOf = (st) => [st.ready, st.id, st.playing, st.shuffle, st.repeat, Math.round((st.vol || 0) * 100), st.liked, st.server, st.idx, st.online].join('|');

class LocalApi extends EventEmitter {
  // handlers: { state(), queue(), run(op, args), search(q), window(action), server(which), cover?(…) } — todos async, los da main.js
  constructor({ dir, getConfig, version, handlers, log = () => {} }) {
    super();
    Object.assign(this, { dir, getConfig, version, h: handlers, log });
    this.tokenFile = path.join(dir, 'api-token');
    this.infoFile = path.join(dir, 'api.json');
    this.servers = [];
    this.port = 0;
    this.error = '';
    this.token = this._loadToken();
    this.fails = []; this.lockedUntil = 0;
    this.sse = new Set(); this.sseTimer = null; this.lastSig = '';
  }

  _loadToken() {
    try { const t = fs.readFileSync(this.tokenFile, 'utf8').trim(); if (/^[\w-]{32,}$/.test(t)) return t; } catch { /* primera vez */ }
    const t = newToken();
    try { writeSecret(this.tokenFile, t + '\n'); } catch (e) { this.log('api: no pude guardar el token:', e.message); }
    return t;
  }

  regenerate() {
    this.token = newToken();
    try { writeSecret(this.tokenFile, this.token + '\n'); } catch (e) { this.log('api: no pude guardar el token:', e.message); }
    this._writeInfo();
    for (const r of this.sse) { try { r.end(); } catch { /* ignorar */ } }
    this.sse.clear();
    return this.token;
  }

  _writeInfo() {
    try {
      if (!this.servers.length) { fs.rmSync(this.infoFile, { force: true }); return; }
      writeSecret(this.infoFile, JSON.stringify({ url: `http://127.0.0.1:${this.port}`, port: this.port, token: this.token, version: this.version, pid: process.pid }, null, 2) + '\n');
    } catch (e) { this.log('api: no pude escribir api.json:', e.message); }
  }

  getStatus() {
    return { listening: this.servers.length > 0, port: this.port, url: this.servers.length ? `http://127.0.0.1:${this.port}` : '', error: this.error, infoFile: this.infoFile };
  }
  getToken() { return this.token; }

  async start() {
    await this.stop();
    const c = this.getConfig();
    this.error = '';
    if (!c.apiEnabled) { this._writeInfo(); this.emit('status'); return; }
    const port = Math.trunc(Number(c.apiPort)) || 7391;
    this.port = port;
    const mk = () => http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
    const listen = (host, must) => new Promise((resolve) => {
      const s = mk();
      s.once('error', (e) => { if (must) this.error = e.code === 'EADDRINUSE' ? `El puerto ${port} está ocupado por otro programa` : e.message; resolve(false); });
      s.listen(port, host, () => { s.on('error', () => {}); this.servers.push(s); resolve(true); });
    });
    const ok = await listen('127.0.0.1', true);
    if (ok) await listen('::1', false); // si no hay IPv6, no pasa nada
    this._writeInfo();
    if (ok) this.log(`api local: http://127.0.0.1:${port}`);
    this.emit('status');
  }

  async stop() {
    clearInterval(this.sseTimer); this.sseTimer = null;
    for (const r of this.sse) { try { r.end(); } catch { /* ignorar */ } }
    this.sse.clear();
    const list = this.servers; this.servers = [];
    await Promise.all(list.map((s) => new Promise((r) => { try { s.closeAllConnections && s.closeAllConnections(); s.close(() => r()); } catch { r(); } })));
  }

  _json(res, status, obj, extra = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(body) }, extra));
    res.end(body);
  }
  _fail(res, e) {
    if (res.headersSent) { try { res.end(); } catch { /* ignorar */ } return; }
    const status = e instanceof ApiError ? e.status : 500;
    this._json(res, status, { ok: false, error: (e && e.message) || 'Error' });
  }

  _authOk(req, url) {
    let t = '';
    const h = String(req.headers.authorization || '');
    if (/^bearer\s+/i.test(h)) t = h.replace(/^bearer\s+/i, '').trim();
    else if (req.headers['x-flaco-token']) t = String(req.headers['x-flaco-token']).trim();
    else if (url.searchParams.get('token')) t = url.searchParams.get('token');
    return !!t && crypto.timingSafeEqual(sha(t), sha(this.token));
  }

  async _body(req) {
    if (req.method !== 'POST') return {};
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > MAX_BODY) throw new ApiError('Cuerpo demasiado grande', 413); chunks.push(c); }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try { const o = JSON.parse(raw); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { throw new ApiError('El cuerpo tiene que ser JSON'); }
  }

  async _handle(req, res) {
    const hostOk = new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\])(:${this.port})?$`, 'i').test(String(req.headers.host || ''));
    if (!hostOk) return this._json(res, 403, { ok: false, error: 'Host no permitido' });
    const origin = req.headers.origin;
    const cors = {};
    if (origin) {
      const allowed = Array.isArray(this.getConfig().apiOrigins) && this.getConfig().apiOrigins.includes(origin);
      if (!allowed) return this._json(res, 403, { ok: false, error: 'Origen no permitido (agregalo a apiOrigins en config.json si es tuyo)' });
      Object.assign(cors, { 'access-control-allow-origin': origin, vary: 'Origin' });
      if (req.method === 'OPTIONS') { res.writeHead(204, Object.assign(cors, { 'access-control-allow-headers': 'authorization, content-type, x-flaco-token', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '600' })); return res.end(); }
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const now = Date.now();
    if (now < this.lockedUntil) return this._json(res, 429, { ok: false, error: 'Demasiados intentos con token inválido; esperá un minuto' }, cors);
    if (!this._authOk(req, url)) {
      this.fails = this.fails.filter((t) => now - t < 60000); this.fails.push(now);
      if (this.fails.length >= 10) { this.lockedUntil = now + 60000; this.fails = []; }
      return this._json(res, 401, { ok: false, error: 'Falta el token o no es válido (Authorization: Bearer <token>)' }, Object.assign({ 'www-authenticate': 'Bearer' }, cors));
    }
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const q = Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'token'));
    const reply = (o, st = 200) => this._json(res, st, Object.assign({ ok: true }, o), cors);

    if (req.method === 'GET') {
      if (p === '/' || p === '/v1' || p === '/v1/ping') return reply({ app: 'flaco-desktop', version: this.version, api: 1 });
      if (p === '/v1/status') return reply(await this.h.state());
      if (p === '/v1/queue') return reply(await this.h.queue());
      if (p === '/v1/search') { if (!String(q.q || '').trim()) throw new ApiError('Falta q'); return reply(await this.h.search(String(q.q).slice(0, 120))); }
      if (p === '/v1/events') return this._sseOpen(req, res, cors);
      throw new ApiError('No existe', 404);
    }
    if (req.method !== 'POST') throw new ApiError('Método no permitido', 405);
    const args = Object.assign({}, q, await this._body(req));
    const m = /^\/v1\/(.+)$/.exec(p);
    if (!m) throw new ApiError('No existe', 404);
    const op = m[1];
    if (op === 'window') return reply(await this.h.window(String(args.action || 'toggle')));
    if (op === 'server') return reply(await this.h.server(String(args.server || '')));
    const out = await this.h.run(op, args);
    if (out && out.error) throw new ApiError(out.error, 409);
    return reply(out || {});
  }

  // Server-Sent Events: manda el estado completo al conectarse y cada vez que cambia algo (tema, play/pausa, volumen, aleatorio, repetir, me gusta...).
  _sseOpen(req, res, cors) {
    res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' }, cors));
    res.write('retry: 3000\n\n');
    this.sse.add(res);
    req.on('close', () => { this.sse.delete(res); if (!this.sse.size) { clearInterval(this.sseTimer); this.sseTimer = null; } });
    this._push(res, true);
    if (!this.sseTimer) this.sseTimer = setInterval(() => this._pump(), 1000);
  }
  async _pump() {
    if (!this.sse.size) return;
    let st;
    try { st = await this.h.state(); } catch { return; }
    const sig = sigOf(st);
    const changed = sig !== this.lastSig;
    this.lastSig = sig;
    this.beat = ((this.beat || 0) + 1) % 10;
    for (const r of this.sse) {
      try {
        if (changed || this.beat === 0) r.write(`event: ${changed ? 'status' : 'sync'}\ndata: ${JSON.stringify({ ok: true, ...st })}\n\n`);
        else if (this.beat % 5 === 0) r.write(': ping\n\n');
      } catch { this.sse.delete(r); }
    }
  }
  async _push(res, first) {
    try { const st = await this.h.state(); this.lastSig = sigOf(st); res.write(`event: status\ndata: ${JSON.stringify({ ok: true, ...st })}\n\n`); } catch { /* ignorar */ }
  }
}

module.exports = { LocalApi };
