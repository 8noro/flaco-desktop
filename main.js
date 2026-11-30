'use strict';
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, ipcMain, session, safeStorage, protocol, net } = require('electron');
const { Config } = require('./config');
const { PresenceManager } = require('./presence');
const { DownloadManager } = require('./downloads');
const { KeyVault } = require('./dl-crypto');
const { createHandler, SCHEME, ORIGIN } = require('./offline-protocol');
const { Bridge } = require('./bridge');
const { syncPlays } = require('./sync');
const { LocalApi } = require('./localapi');
const { READ_FULL_JS, QUEUE_JS, buildControl, ApiError } = require('./page-control');

const ICON = path.join(__dirname, 'icon.png');
const UI = (f) => path.join(__dirname, 'ui', f);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// flaco-dl:// (pantalla sin conexión + audio descargado, descifrado al vuelo): hay que declararlo antes de que la app esté lista.
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

// Audio sin gestos previos, teclas multimedia (MPRIS en Linux) y Wayland nativo.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService');
if (process.platform === 'linux') app.setDesktopName('flaco-desktop.desktop');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

let cfg, win = null, tray = null, settingsWin = null, presence = null, dl = null, dlVault = null;
let pageState = null, quitting = false, cleaned = false, boundsT = null, bridge = null, syncing = false, lastKeepSync = 0;
let lastOnline = null, offFails = 0, lastTheme = '', api = null, lastDoorAt = 0, apiCache = null, apiCacheAt = 0;
// Hay dos servidores: FLACo! ('main', cfg.url) y _FLACo! ('ug', cfg.ugUrl). La ventana muestra uno por vez; todo lo que depende del
// servidor (descargas, sincronización, pantalla sin conexión, presencia) usa el que está a la vista: curServer.
let curServer = 'main';
const dbgUrl = (u) => String(u).replace(/([?&]t=)[^&]+/, '$1<ticket>');
const dbgUg = (...a) => console.log('ug-dbg:', ...a);
const trimUrl = (u) => String(u || '').replace(/\/+$/, '');
const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
const baseOf = (srv) => trimUrl(srv === 'ug' && cfg.get().ugUrl ? cfg.get().ugUrl : cfg.get().url);
const base = () => baseOf(curServer);
const serverOf = (u) => { const o = originOf(u), c = cfg.get(); return o && c.ugUrl && o === originOf(c.ugUrl) && o !== originOf(c.url) ? 'ug' : 'main'; };

// ---- ¿hay conexión con el servidor? ----
// OJO: no alcanza con did-fail-load. La web instala un service worker que, sin red, sirve la página guardada: la ventana «carga bien»
// aunque no haya internet y la pantalla sin conexión nunca salía. Por eso se pregunta desde el proceso principal (que no pasa por el
// service worker): cualquier respuesta que no sea 5xx cuenta como conexión (el túnel caído contesta 530).
async function probe(ms = 5000, baseUrl = null) {
  try { if (net && typeof net.isOnline === 'function' && !net.isOnline()) return false; } catch { /* sigue */ }
  try {
    const ses = session.defaultSession, f = typeof ses.fetch === 'function' ? ses.fetch.bind(ses) : net.fetch.bind(net);
    const r = await f((baseUrl || base()) + '/healthz', { cache: 'no-store', signal: AbortSignal.timeout(ms) });
    if (r.body) r.body.cancel().catch(() => {});
    return r.status < 500;
  } catch { return false; }
}
const onWeb = () => !!win && !win.isDestroyed() && !isOfflinePage(win.webContents.getURL()) && sameOrigin(win.webContents.getURL());
// Cada 5 s, con la web abierta: si el servidor no contesta (2 veces seguidas; 6 si está sonando algo, para no cortar la música por un bache), pasa a la pantalla sin conexión.
async function watchdog() {
  if (!onWeb() || win.webContents.isLoading()) { offFails = 0; return; }
  const ok = await probe(4000);
  if (ok) { offFails = 0; if (lastOnline === false) syncSoon(); lastOnline = true; return; }
  offFails++;
  const playing = !!(pageState && pageState.playing);
  if (offFails >= (playing ? 6 : 2) && onWeb()) { offFails = 0; lastOnline = false; showOffline({ e: 'sin conexión con el servidor' }); }
}

// ---- lo que suena: se lee del estado de la propia pagina (const S, A(), toggle/next/prev de la UI web) ----
const { READ_JS } = require('./page-state');

const isOfflinePage = (u) => typeof u === 'string' && u.startsWith(ORIGIN + '/app/');

// Pantalla local con lo descargado. `manual`: la abrió el usuario (no por falta de conexión).
function showOffline(opts = {}) {
  if (!win || win.isDestroyed()) { createWindow(opts); return; }
  const q = new URLSearchParams({ u: base(), e: opts.e || '', th: curServer === 'ug' ? 'abyss' : (lastTheme || cfg.get().lastTheme || 'dark') });
  if (opts.manual) q.set('m', '1');
  win.loadURL(`${ORIGIN}/app/offline.html?${q}`);
  if (opts.manual) showWin();
}

// «Del servidor»: FLACo! o _FLACo! (si se conoce su dirección).
function sameOrigin(u) {
  const o = originOf(u), c = cfg.get();
  return !!o && (o === originOf(c.url) || (!!c.ugUrl && o === originOf(c.ugUrl)));
}

// La ventana cambió de servidor (p. ej. la grieta de FLACo! cayó en _FLACo!): las descargas, la sincronización y la presencia pasan al nuevo.
async function setServer(srv) {
  if (srv === curServer) return;
  const before = originOf(base());
  curServer = srv; lastTheme = ''; offFails = 0; lastOnline = null; apiCache = null;
  trayKey = ''; rebuildTray();
  if (originOf(base()) !== before) await makeDownloads().catch((e) => console.error('No pude cambiar las descargas:', e.message));
  if (presence) presence.forceRecheck();
}
function goServer(srv) {
  if (srv === 'ug' && !cfg.get().ugUrl) { openSettings(); return false; }
  showWin();
  setServer(srv).finally(() => { if (win && !win.isDestroyed()) win.loadURL(baseOf(srv)); });
  return true;
}
// FLACo! sabe dónde queda _FLACo! (solo lo dice a quien tiene sesión): se guarda para poder abrirla dentro de esta ventana.
async function learnDoor() {
  if (curServer !== 'main' || Date.now() - lastDoorAt < 10 * 60 * 1000) return;
  lastDoorAt = Date.now();
  try {
    const ses = session.defaultSession, f = typeof ses.fetch === 'function' ? ses.fetch.bind(ses) : net.fetch.bind(net);
    const r = await f(base() + '/api/ug-door', { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!r.ok) return;
    const j = await r.json();
    const x = new URL(String(j && j.url || ''));
    if (!/^https?:$/.test(x.protocol) || x.origin === originOf(cfg.get().url)) return;
    const u = trimUrl(x.origin + x.pathname);
    if (u !== cfg.get().ugUrl) { cfg.set({ ugUrl: u }); trayKey = ''; rebuildTray(); }
  } catch { /* sin sesión o sin conexión: se intenta más tarde */ }
}

async function readPageState() {
  if (!win || win.isDestroyed()) return null;
  const wc = win.webContents;
  const offline = isOfflinePage(wc.getURL());
  if (wc.isLoading() || (!offline && !sameOrigin(wc.getURL()))) return null;
  try {
    const r = await Promise.race([wc.executeJavaScript(READ_JS, false), sleep(1500).then(() => null)]);
    // En la pantalla sin conexión se lee igual (bandeja), pero no se publica en Discord.
    if (r && !offline && curServer === 'main' && r.theme && r.theme !== lastTheme) { lastTheme = r.theme; if (r.theme !== cfg.get().lastTheme) cfg.set({ lastTheme: r.theme }); }
    if (r) r.base = base();
    // _FLACo! es el sótano: por defecto no se publica en Discord (cfg.presenceUg lo habilita).
    const hide = offline || (curServer === 'ug' && !cfg.get().presenceUg);
    return r ? Object.assign(r, { at: Date.now() }, hide ? { share: false } : {}) : null;
  } catch { return null; }
}

function control(fn) {
  if (!['toggle', 'next', 'prev'].includes(fn) || !win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`typeof ${fn}==='function'&&${fn}()`, false).catch(() => {});
}

// ---- ventana principal: la misma UI de la web ----
function createWindow(launch = {}) {
  const c = cfg.get();
  const b = c.bounds || {};
  const opts = {
    width: b.width || 1280, height: b.height || 800, minWidth: 420, minHeight: 500,
    show: false, title: 'FLACo!', icon: ICON, backgroundColor: '#101014', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false },
  };
  if (Number.isFinite(b.x) && Number.isFinite(b.y)) { opts.x = b.x; opts.y = b.y; }
  win = new BrowserWindow(opts);
  win.once('ready-to-show', () => {
    if (c.maximized) win.maximize();
    if (!c.startMinimized) win.show();
  });
  win.on('close', (e) => {
    if (!quitting && cfg.get().closeToTray && tray) { e.preventDefault(); win.hide(); rebuildTray(); }
  });
  win.on('closed', () => { win = null; });
  const saveBounds = () => {
    clearTimeout(boundsT);
    boundsT = setTimeout(() => {
      if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
      const max = win.isMaximized();
      cfg.set(max ? { maximized: true } : { maximized: false, bounds: win.getBounds() });
    }, 600);
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('maximize', saveBounds);
  win.on('unmaximize', saveBounds);
  win.on('show', rebuildTray);
  win.on('hide', rebuildTray);

  const wc = win.webContents;
  wc.on('did-start-navigation', (_e, url, inPlace, isMain) => { if (isMain && /uflaco|caida|^https?:/.test(url) && serverOf(url) === 'ug') dbgUg('start', dbgUrl(url), inPlace ? '(in-place)' : ''); });
  wc.on('will-redirect', (_e, url, inPlace, isMain) => { if (isMain) dbgUg('redirect ->', dbgUrl(url)); });
  wc.on('did-fail-load', (_e, code, desc, _url, isMain) => {
    if (!isMain || code === -3) return; // -3 = carga cancelada (navegación normal)
    showOffline({ e: desc || '' });
  });
  // El servidor o el túnel caídos suelen contestar una página de error 5xx (p. ej. 530 de Cloudflare): tampoco sirve, se muestra lo descargado.
  wc.on('did-navigate', (_e, url, code) => {
    if (sameOrigin(url)) setServer(serverOf(url));
    if (sameOrigin(url) && serverOf(url) === 'ug') {
      // Diagnóstico de la entrada a _FLACo! (se ve al correr `flaco-desktop` desde una terminal)
      let x; try { x = new URL(url); } catch { x = null; }
      session.defaultSession.cookies.get({ url }).then((cs) => console.log(`_FLACo!: ${dbgUrl(url)} -> HTTP ${code} · sesión (ug_sid): ${cs.some((c) => c.name === 'ug_sid') ? 'sí' : 'NO'}`)).catch(() => {});
    }
    if (code >= 500 && sameOrigin(url)) showOffline({ e: 'HTTP ' + code });
  });
  // Con la web ya parseada se inyecta window.flacoDesktop (solo en páginas del servidor): ver bridge.js.
  wc.on('dom-ready', () => { if (bridge && sameOrigin(wc.getURL())) bridge.tick(true); });
  wc.on('did-finish-load', () => { if (onWeb()) learnDoor(); if (onWeb()) probe(4000).then((ok) => { if (!ok && onWeb()) { lastOnline = false; showOffline({ e: 'sin conexión con el servidor' }); } }); });
  if (launch.manual) showOffline(launch);
  else probe(3000).then((ok) => { if (!win || win.isDestroyed()) return; if (ok) { lastOnline = true; win.loadURL(base()); } else { lastOnline = false; showOffline({ e: 'sin conexión con el servidor' }); } });
}

function showWin() {
  if (!win) createWindow();
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}
function toggleWin() { if (win && win.isVisible() && win.isFocused()) win.hide(); else showWin(); }

// Reglas para TODAS las ventanas web: nada de navegar fuera del servidor ni abrir enlaces externos dentro de la app.
app.on('web-contents-created', (_e, wc) => {
  if (wc.getType() !== 'window') return;
  wc.setWindowOpenHandler(({ url }) => {
    if (sameOrigin(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 1100, height: 800, autoHideMenuBar: true, icon: ICON } };
    }
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (url === 'flaco-ajustes:' || url.startsWith('flaco-ajustes:')) { e.preventDefault(); openSettings(); return; }
    // La grieta de FLACo! navega a _FLACo! (/?caida=1&t=<ticket>): si todavía no se conocía esa dirección, se aprende y se entra EN esta ventana
    // (antes se abría en el navegador, y el ticket —que vale una sola vez— se gastaba allá).
    try {
      const y = new URL(url);
      if (y.searchParams.get('caida') === '1' && sameOrigin(wc.getURL()) && y.origin !== originOf(wc.getURL())) console.log(`grieta: voy a ${y.origin} · ticket: ${y.searchParams.get('t') ? 'sí' : 'NO'} · origen ya conocido: ${sameOrigin(url) ? 'sí' : 'no'}`);
    } catch { /* url rara */ }
    if (!sameOrigin(url) && sameOrigin(wc.getURL())) {
      try {
        const x = new URL(url);
        if (/^https?:$/.test(x.protocol) && x.pathname === '/' && x.searchParams.get('caida') === '1') {
          cfg.set({ ugUrl: trimUrl(x.origin) });
          if (win && !win.isDestroyed()) win.setBackgroundColor('#000000'); // sin destello gris entre la caída y _FLACo!
        }
      } catch { /* url rara */ }
    }
    if (sameOrigin(url)) return;
    if ((wc.getURL().startsWith('file:') || isOfflinePage(wc.getURL())) && /^https?:/i.test(url)) return;
    e.preventDefault();
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
  });
  wc.on('context-menu', (_ev, p) => {
    if (!p.isEditable) return;
    Menu.buildFromTemplate([{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' }]).popup();
  });
});

// ---- bandeja ----
let trayKey = '';
function rebuildTray() {
  if (!tray) return;
  const s = pageState;
  const np = s && s.id ? `${s.playing ? '▶' : '⏸'} ${s.title} — ${s.artist}` : 'Nada sonando';
  const vis = !!(win && win.isVisible());
  const st = presence ? presence.getStatus() : { text: '' };
  const ds = dlSummary();
  const dlText = !ds ? '' : ds.fatal ? 'Descargas: problema con el almacenamiento'
    : ds.counts.queued || ds.counts.errors ? `Descargas: ${ds.counts.queued} en cola${ds.counts.errors ? ` · ${ds.counts.errors} con error` : ''}${ds.paused ? ' (en pausa)' : ''}` : '';
  const key = [np, vis, st.text, dlText, curServer, cfg.get().ugUrl].join('|');
  if (key === trayKey) return;
  trayKey = key;
  tray.setToolTip(s && s.id ? `FLACo! · ${s.title} — ${s.artist}` : 'FLACo!');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: np.slice(0, 80), enabled: false },
    { label: s && s.playing ? 'Pausar' : 'Reproducir', click: () => control('toggle') },
    { label: 'Anterior', click: () => control('prev') },
    { label: 'Siguiente', click: () => control('next') },
    { type: 'separator' },
    { label: vis ? 'Ocultar ventana' : 'Mostrar FLACo!', click: toggleWin },
    { label: 'Descargas sin conexión', click: () => showOffline({ manual: true }) },
    ...(cfg.get().ugUrl ? [curServer === 'ug' ? { label: 'Ir a FLACo!', click: () => goServer('main') } : { label: 'Ir a _FLACo!', click: () => goServer('ug') }] : []),
    { label: 'Ajustes del cliente…', click: openSettings },
    { label: 'Discord: ' + st.text, enabled: false },
    ...(dlText ? [{ type: 'separator' }, { label: dlText, enabled: false },
      { label: ds.paused ? 'Reanudar descargas' : 'Pausar descargas', enabled: !ds.fatal, click: () => { if (dl) { if (ds.paused) dl.resumeAll(); else dl.pauseAll(); } } }] : []),
    { type: 'separator' },
    { label: 'Salir', click: quit },
  ]));
}

function buildTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 24, height: 24 }));
    tray.on('click', toggleWin);
    rebuildTray();
  } catch (e) { tray = null; console.error('Sin bandeja:', e.message); }
}

// ---- ajustes del cliente ----
function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 560, height: 700, title: 'Ajustes del cliente · FLACo!', icon: ICON, autoHideMenuBar: true,
    parent: win && !win.isDestroyed() && win.isVisible() ? win : undefined, backgroundColor: '#101014',
    webPreferences: { preload: UI('settings-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  settingsWin.setMenu(null);
  settingsWin.loadFile(UI('settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
}

const fromSettings = (e) => !!settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;
// Resumen liviano de las descargas (la lista completa de descargados puede ser enorme).
function dlSummary() {
  if (!dl) return null;
  const s = dl.getState();
  return { ready: s.ready, fatal: s.fatal, paused: s.paused, authBlocked: s.authBlocked, storage: s.storage, bytes: s.bytes,
    counts: s.counts, jobs: s.jobs.slice(0, 60) };
}
const snapshot = () => ({ cfg: cfg.get(), presence: presence.getStatus(), version: app.getVersion(), dl: dlSummary(), server: curServer, api: api ? api.getStatus() : null });

// ---- descargas offline (tanda 1: gestor + almacenamiento cifrado) ----
// Una carpeta por servidor (si cambias la URL, las descargas del otro servidor quedan aparte) y una sola clave maestra.
const dlOrigin = () => originOf(base());
async function makeDownloads() {
  if (dl) { const old = dl; dl = null; await old.shutdown().catch(() => {}); }
  const root = path.join(app.getPath('userData'), 'downloads');
  if (!dlVault) dlVault = new KeyVault({ dir: root, safeStorage, log: (...a) => console.log('llavero:', ...a) });
  const sub = crypto.createHash('sha1').update(dlOrigin()).digest('hex').slice(0, 12);
  const ses = session.defaultSession, srv = curServer;
  dl = new DownloadManager({
    dir: path.join(root, sub), vault: dlVault,
    // La sesión de la ventana: ya trae las cookies de tu cuenta, no hace falta API key.
    fetch: (u, o) => (typeof ses.fetch === 'function' ? ses.fetch(u, { ...o, credentials: 'include' }) : require('electron').net.fetch(u, { ...o, credentials: 'include' })),
    getBase: () => baseOf(srv),
    getQuality: () => cfg.get().dlQuality,
    getConcurrency: () => cfg.get().dlConcurrency,
    getExpireDays: () => cfg.get().dlExpireDays,
    log: (...a) => console.log('descargas:', ...a),
  });
  dl.on('state', () => { rebuildTray(); if (bridge) bridge.markDirty(); });
  dl.on('auth', () => console.log('descargas: hace falta iniciar sesión en la ventana; la cola queda en pausa hasta que reanudes'));
  await dl.init();
}

const cleanIds = (a) => (Array.isArray(a) ? a : []).slice(0, 5000).map((x) => Math.trunc(Number(x))).filter((x) => x > 0 && x < 2 ** 31);
ipcMain.handle('dl:do', async (e, act, arg) => {
  if (!fromSettings(e) || !dl) return { error: 'No disponible' };
  try {
    switch (act) {
      case 'enqueue': return Object.assign({ ok: true }, dl.enqueue(cleanIds(arg && arg.ids), { top: !!(arg && arg.top) }));
      case 'pauseAll': dl.pauseAll(); return { ok: true };
      case 'resumeAll': dl.resumeAll(); return { ok: true };
      case 'retryAll': dl.retryAll(); return { ok: true };
      case 'pause': return { ok: dl.pause(Math.trunc(Number(arg))) };
      case 'resume': return { ok: dl.resume(Math.trunc(Number(arg))) };
      case 'prioritize': return { ok: dl.prioritize(Math.trunc(Number(arg))) };
      case 'cancel': return { ok: await dl.cancel(Math.trunc(Number(arg))) };
      case 'remove': await dl.remove(cleanIds(arg)); return { ok: true };
      case 'clearAll': await dl.clearAll(); return { ok: true };
      case 'reset': await dl.resetStorage(); return { ok: true };
      case 'estimate': return Object.assign({ ok: true }, await dl.estimate(cleanIds(arg && arg.ids), arg && arg.q));
      default: return { error: 'Acción desconocida' };
    }
  } catch (err) { return { error: err.message || String(err) }; }
});

ipcMain.handle('api:token', (e, act) => {
  if (!fromSettings(e) || !api) return null;
  if (act === 'regenerate') api.regenerate();
  return { token: api.getToken(), status: api.getStatus() };
});
ipcMain.handle('cfg:get', (e) => (fromSettings(e) ? snapshot() : null));
ipcMain.handle('cfg:set', async (e, p) => {
  if (!fromSettings(e) || !p || typeof p !== 'object') return { error: 'No permitido' };
  const patch = {};
  if (typeof p.url === 'string') {
    let u = p.url.trim();
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    try { const x = new URL(u); patch.url = (x.origin + x.pathname).replace(/\/+$/, ''); } catch { return { error: 'La URL del servidor no es válida' }; }
  }
  if (typeof p.discordAppId === 'string') {
    const id = p.discordAppId.trim();
    if (id && !/^\d{5,25}$/.test(id)) return { error: 'El Application ID son solo números' };
    patch.discordAppId = id;
  }
  if (typeof p.ugUrl === 'string') {
    let u = p.ugUrl.trim();
    if (!u) patch.ugUrl = '';
    else {
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      try { const x = new URL(u); patch.ugUrl = (x.origin + x.pathname).replace(/\/+$/, ''); } catch { return { error: 'La URL de _FLACo! no es válida' }; }
      if (originOf(patch.ugUrl) === originOf(patch.url || cfg.get().url)) return { error: 'La dirección de _FLACo! tiene que ser distinta de la de FLACo!' };
    }
  }
  if (typeof p.presenceUg === 'boolean') patch.presenceUg = p.presenceUg;
  if (typeof p.apiEnabled === 'boolean') patch.apiEnabled = p.apiEnabled;
  if (p.apiPort != null) {
    const n = Math.trunc(Number(p.apiPort));
    if (!(n >= 1024 && n <= 65535)) return { error: 'El puerto de la API va de 1024 a 65535' };
    patch.apiPort = n;
  }
  if (['auto', 'on', 'off'].includes(p.presence)) patch.presence = p.presence;
  if (typeof p.closeToTray === 'boolean') patch.closeToTray = p.closeToTray;
  if (typeof p.startMinimized === 'boolean') patch.startMinimized = p.startMinimized;
  if (typeof p.dlQuality === 'string') {
    if (!/^(source|flac16|(mp3|aac|opus)_[a-z0-9]{1,4})$/.test(p.dlQuality)) return { error: 'Calidad de descarga no válida' };
    patch.dlQuality = p.dlQuality;
  }
  if (p.dlConcurrency != null) {
    const n = Math.trunc(Number(p.dlConcurrency));
    if (!(n >= 1 && n <= 4)) return { error: 'Las descargas simultáneas van de 1 a 4' };
    patch.dlConcurrency = n;
  }
  if (typeof p.dlAsk === 'boolean') patch.dlAsk = p.dlAsk;
  if (p.dlExpireDays != null) {
    const n = Math.trunc(Number(p.dlExpireDays));
    if (!(n >= 0 && n <= 3650)) return { error: 'La caducidad va de 0 (nunca) a 3650 días' };
    patch.dlExpireDays = n;
  }
  const urlChanged = patch.url && patch.url !== cfg.get().url;
  const ugChanged = 'ugUrl' in patch && patch.ugUrl !== cfg.get().ugUrl;
  const apiChanged = ('apiEnabled' in patch && patch.apiEnabled !== cfg.get().apiEnabled) || ('apiPort' in patch && patch.apiPort !== cfg.get().apiPort);
  const oldOrigin = dlOrigin();
  if (urlChanged) curServer = 'main';
  cfg.set(patch);
  if ((urlChanged || (ugChanged && curServer === 'ug')) && win && !win.isDestroyed()) win.loadURL(base());
  if (ugChanged && !cfg.get().ugUrl && curServer === 'ug') curServer = 'main';
  if (apiChanged && api) await api.start();
  if (dlOrigin() !== oldOrigin) await makeDownloads();
  else if (dl) dl.kick();
  if (bridge) bridge.markDirty();
  presence.forceRecheck();
  trayKey = '';
  rebuildTray();
  return { ok: true, state: snapshot() };
});

async function syncNow() {
  if (syncing || !dl || !dl.ready) return;
  syncing = true;
  try {
    if (!(await probe(4000))) { lastOnline = false; return; }
    lastOnline = true; dl.touchOnline();
    const ses = session.defaultSession;
    const f = (u, o) => (typeof ses.fetch === 'function' ? ses.fetch(u, { ...o, credentials: 'include' }) : net.fetch(u, { ...o, credentials: 'include' }));
    const me = (bridge && bridge.me) || dl.idx.user || '';
    await syncPlays(dl, { fetch: f, base: base(), me, log: (...a) => console.log(...a) });
    if (Date.now() - lastKeepSync > 10 * 60 * 1000) { lastKeepSync = Date.now(); await dl.syncKeep(); }
  } catch (e) { console.error('sincronización:', e.message); } finally { syncing = false; }
}
function syncSoon() { setTimeout(() => { syncNow().catch(() => {}); }, 1500); }

// ---- API local (ver localapi.js y API.md) ----
async function pageEval(js) {
  if (!win || win.isDestroyed()) throw new ApiError('La ventana no está abierta', 503);
  const wc = win.webContents;
  if (wc.isLoading()) throw new ApiError('La página todavía está cargando', 503);
  if (!sameOrigin(wc.getURL()) && !isOfflinePage(wc.getURL())) throw new ApiError('El reproductor no está cargado', 503);
  return Promise.race([wc.executeJavaScript(js, false), sleep(8000).then(() => { throw new ApiError('El reproductor no contestó', 504); })]);
}
async function apiState() {
  if (apiCache && Date.now() - apiCacheAt < 400) return apiCache;
  let r = null;
  try { r = await pageEval(READ_FULL_JS); } catch { /* sin ventana / cargando */ }
  const st = r ? { ready: true, ...r } : { ready: false, playing: false, id: 0 };
  const c = cfg.get(), onOff = win && !win.isDestroyed() && isOfflinePage(win.webContents.getURL());
  const b = base();
  apiCache = Object.assign(st, {
    server: curServer, server_url: b, offline: !!onOff, online: lastOnline !== false,
    cover: r && r.album_id && !onOff ? `${b}/api/cover/album/${r.album_id}?s=512` : '',
    at: Date.now(), window: { visible: !!(win && !win.isDestroyed() && win.isVisible()) }, app: { version: app.getVersion(), ug_known: !!c.ugUrl },
  });
  apiCacheAt = Date.now();
  return apiCache;
}
async function apiSearch(q) {
  const ses = session.defaultSession, f = typeof ses.fetch === 'function' ? ses.fetch.bind(ses) : net.fetch.bind(net);
  let r;
  try { r = await f(`${base()}/api/search?q=${encodeURIComponent(q)}`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(8000) }); } catch { throw new ApiError('Sin conexión con el servidor', 502); }
  if (r.status === 401 || r.status === 403) throw new ApiError('Hace falta iniciar sesión en la ventana de FLACo!', 401);
  if (!r.ok) throw new ApiError('El servidor contestó ' + r.status, 502);
  const j = await r.json();
  return {
    artists: (j.artists || []).slice(0, 8).map((a) => ({ id: a.id, name: a.name })),
    albums: (j.albums || []).slice(0, 24).map((a) => ({ id: a.id, name: a.name, artist: a.artist, artist_id: a.artist_id, year: a.year })),
    tracks: (j.tracks || []).slice(0, 40).map((t) => ({ id: t.id, title: t.title, artist: t.artist, album: t.album, album_id: t.album_id, dur: t.dur })),
  };
}
const apiHandlers = {
  state: apiState,
  queue: async () => pageEval(QUEUE_JS),
  search: apiSearch,
  run: async (op, args) => {
    const js = buildControl(op, args);
    const out = await pageEval(js);
    apiCache = null;
    return out;
  },
  window: async (action) => {
    if (!['show', 'hide', 'toggle'].includes(action)) throw new ApiError('action: show, hide o toggle');
    if (action === 'show') showWin(); else if (action === 'hide') { if (win && !win.isDestroyed()) win.hide(); } else toggleWin();
    return { visible: !!(win && !win.isDestroyed() && win.isVisible()) };
  },
  server: async (which) => {
    if (!['main', 'ug'].includes(which)) throw new ApiError('server: main o ug');
    if (which === 'ug' && !cfg.get().ugUrl) throw new ApiError('Todavía no se conoce la dirección de _FLACo! (Ajustes del cliente)', 409);
    goServer(which);
    return { server: which };
  },
};

// ---- salir ----
function quit() { app.quit(); }
app.on('before-quit', (e) => {
  quitting = true;
  if (bridge) bridge.stop();
  if (api) api.stop().catch(() => {});
  if (cleaned) return;
  e.preventDefault();
  cleaned = true;
  Promise.race([Promise.allSettled([presence.stop(), dl ? dl.shutdown() : null]), sleep(3000)]).catch(() => {}).finally(() => app.quit());
});
app.on('window-all-closed', () => { if (!tray || !cfg.get().closeToTray) app.quit(); });
app.on('second-instance', showWin);
app.on('activate', showWin);

app.whenReady().then(() => {
  cfg = new Config(app.getPath('userData'));
  const ses = session.defaultSession;
  // Que el sitio vea un Chrome normal (sin «Electron/» ni el nombre de la app).
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|flaco-desktop)\/\S+/g, ''));
  ses.webRequest.onHeadersReceived((d, cb) => {
    try {
      const h = d.responseHeaders || {};
      const sc = h['set-cookie'] || h['Set-Cookie'];
      if (sc && d.resourceType === 'mainFrame' && serverOf(d.url) === 'ug') dbgUg(`HTTP ${d.statusCode} ${dbgUrl(d.url)} set-cookie:`, sc.map((c) => c.replace(/=[^;]*/, '=<valor>')).join(' | '));
      else if (d.resourceType === 'mainFrame' && serverOf(d.url) === 'ug') dbgUg(`HTTP ${d.statusCode} ${dbgUrl(d.url)} (sin set-cookie)`, h.location ? 'location: ' + dbgUrl(String(h.location[0] || h.location)) : '');
    } catch { /* diagnóstico: nunca debe romper la carga */ }
    cb({});
  });
  const allowed = ['fullscreen', 'clipboard-sanitized-write', 'notifications'];
  ses.setPermissionRequestHandler((wc, perm, cb) => cb(allowed.includes(perm) && sameOrigin(wc.getURL())));
  ses.setPermissionCheckHandler((wc, perm) => allowed.includes(perm) && (!wc || sameOrigin(wc.getURL())));

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Archivo', submenu: [
      { label: 'Descargas sin conexión', accelerator: 'CmdOrCtrl+Shift+O', click: () => showOffline({ manual: true }) },
      { label: 'Ajustes del cliente…', accelerator: 'CmdOrCtrl+,', click: openSettings },
      { type: 'separator' },
      { label: 'Ir a FLACo!', accelerator: 'CmdOrCtrl+Alt+1', click: () => goServer('main') },
      { label: 'Ir a _FLACo!', accelerator: 'CmdOrCtrl+Alt+2', click: () => goServer('ug') },
      { type: 'separator' },
      { label: 'Salir', accelerator: 'CmdOrCtrl+Q', click: quit },
    ] },
    { label: 'Ver', submenu: [
      { role: 'reload' }, { role: 'forceReload' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'toggleDevTools' },
    ] },
  ]));

  presence = new PresenceManager({ getConfig: () => cfg.get(), readState: readPageState, log: (...a) => console.log(...a) });
  presence.on('status', () => rebuildTray());

  protocol.handle(SCHEME, createHandler({ getDl: () => dl, uiDir: path.join(__dirname, 'ui'), probe: () => probe(4000) }));
  bridge = new Bridge({
    getWc: () => (win && !win.isDestroyed() ? win.webContents : null), getDl: () => dl, getCfg: () => cfg.get(), isServerUrl: sameOrigin,
    version: app.getVersion(), openDownloads: openSettings, log: (...a) => console.log('puente:', ...a),
  });
  bridge.start();
  api = new LocalApi({ dir: app.getPath('userData'), getConfig: () => cfg.get(), version: app.getVersion(), handlers: apiHandlers, log: (...a) => console.log(...a) });
  api.on('status', () => {});
  api.start().catch((e) => console.error('API local:', e.message));
  // Sincronización: cuenta las reproducciones/vistas hechas sin conexión y (cada 10 min) baja lo nuevo de lo «mantener descargado».
  // Corre siempre que el servidor conteste, aunque estés en la pantalla sin conexión (usa la cuenta con la que se abrió la web por última vez).
  setInterval(() => { syncNow().catch(() => {}); }, 20000);
  setInterval(() => { watchdog().catch(() => {}); }, 5000);
  makeDownloads().catch((e) => console.error('No pude iniciar las descargas:', e.message)); // no bloquea la ventana
  createWindow();
  buildTray();
  presence.start();
  setInterval(async () => { pageState = await readPageState(); rebuildTray(); }, 3000);
});
