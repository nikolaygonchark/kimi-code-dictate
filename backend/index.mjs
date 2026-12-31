import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import path from 'node:path';

const N_BARS = 20;

let cdpPort = Number(process.env.KD_CDP_PORT || 9333);
const cdpHttp = () => `http://127.0.0.1:${cdpPort}`;

function pluginRoot() {
  return process.env.KIMI_PLUGIN_ROOT || process.cwd();
}

function dataDir() {
  return process.env.KIMI_PLUGIN_DATA_DIR || path.join(process.cwd(), '.kd-data');
}

function modelsDir() {
  return path.join(dataDir(), 'models');
}

function langFilePath() {
  return path.join(dataDir(), 'lang.json');
}

const catalog = JSON.parse(
  fs.readFileSync(path.join(pluginRoot(), 'backend', 'models-catalog.json'), 'utf8')
);
const itemsByCode = new Map(catalog.items.map((it) => [it.code, it]));
const packsById = new Map(catalog.packs.map((p) => [p.id, p]));

const state = {
  seq: 1,
  ready: false,
  recording: false,
  text: '',
  partial: '',
  levels: Array(N_BARS).fill(0),
  lang: 'ru_en',
  error: null,
  packLoading: false,
};

let widgetMounted = false;
let child = null;
let decoder = new StringDecoder('utf8');
let lineBuf = '';
let stderrTail = [];
let intentionalStop = false;
let myCodes = ['ru_en', 'ru', 'en'];
let installedPacksCache = [];
let lastInstalledCheckAt = 0;
let pendingSelectCode = null;
const downloads = new Map();
const downloadPromises = new Map();

function isPackInstalled(packId) {
  const p = packsById.get(packId);
  if (!p) return false;
  if (p.builtin) return true;
  try {
    const st = fs.statSync(path.join(modelsDir(), p.file));
    return st.size > 5 * 1024 * 1024;
  } catch {
    return false;
  }
}

function refreshInstalledPacks(force = false) {
  const now = Date.now();
  if (!force && now - lastInstalledCheckAt < 2000) return;
  lastInstalledCheckAt = now;
  installedPacksCache = catalog.packs.filter((p) => isPackInstalled(p.id)).map((p) => p.id);
}

refreshInstalledPacks(true);

function loadSavedLang() {
  try {
    const j = JSON.parse(fs.readFileSync(langFilePath(), 'utf8'));
    if (j && typeof j.lang === 'string' && itemsByCode.has(j.lang)) state.lang = j.lang;
    if (j && Array.isArray(j.myCodes)) {
      const valid = j.myCodes.filter((c) => itemsByCode.has(c));
      myCodes = Array.from(new Set(['ru_en', 'ru', 'en', ...valid]));
    } else if (!myCodes.includes(state.lang)) {
      myCodes.push(state.lang);
    }
  } catch {}
}

function saveLangState() {
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(langFilePath(), JSON.stringify({ lang: state.lang, myCodes }), 'utf8');
  } catch {}
}

loadSavedLang();

function packPathForMode(mode) {
  const it = itemsByCode.get(mode);
  if (!it || it.builtin) return null;
  const p = packsById.get(it.pack);
  if (!p || p.builtin) return null;
  return path.join(modelsDir(), p.file);
}

function engineExePath() {
  return path.join(pluginRoot(), 'bin', 'tinyasr-dictate-engine.exe');
}

function downloadsPayload() {
  const out = {};
  for (const [k, v] of downloads.entries()) {
    if (v.status === 'done') continue;
    out[k] = {
      status: v.status,
      pct: v.total > 0 ? Math.min(100, Math.round((v.received / v.total) * 100)) : null,
      error: v.error || null,
    };
  }
  return out;
}

function snapshot() {
  return {
    seq: state.seq,
    ready: state.ready,
    recording: state.recording,
    text: state.text,
    partial: state.partial,
    levels: state.levels.slice(),
    lang: state.lang,
    error: state.error,
    packLoading: state.packLoading,
    myCodes: myCodes.slice(),
    installedPacks: installedPacksCache.slice(),
    downloads: downloadsPayload(),
    widgetMounted,
    cdpPort,
  };
}

function bump() {
  state.seq += 1;
}

function writeEngine(obj) {
  if (!child || child.exitCode !== null || !child.stdin || !child.stdin.writable) return false;
  try {
    child.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

function handleEngineMessage(m) {
  if (!m || typeof m !== 'object') return;
  switch (m.type) {
    case 'ready':
      state.ready = true;
      state.packLoading = false;
      state.error = null;
      bump();
      break;
    case 'pack_loading':
      state.packLoading = true;
      state.error = null;
      bump();
      break;
    case 'pack_ready':
      state.packLoading = false;
      if (typeof m.lang === 'string' && itemsByCode.has(m.lang)) state.lang = m.lang;
      bump();
      break;
    case 'lang':
      if (typeof m.lang === 'string' && itemsByCode.has(m.lang)) {
        state.lang = m.lang;
        bump();
      }
      break;
    case 'recording':
      state.recording = m.active === true;
      if (typeof m.lang === 'string' && itemsByCode.has(m.lang)) state.lang = m.lang;
      bump();
      break;
    case 'text':
      state.text = typeof m.text === 'string' ? m.text : '';
      state.partial = typeof m.partial === 'string' ? m.partial : '';
      bump();
      break;
    case 'levels':
      if (Array.isArray(m.bars) && m.bars.length === N_BARS) {
        state.levels = m.bars;
        bump();
      }
      break;
    case 'error':
      state.packLoading = false;
      state.error = typeof m.message === 'string' ? m.message : 'Ошибка движка распознавания';
      state.recording = false;
      bump();
      break;
    default:
      break;
  }
}

function killChild() {
  const c = child;
  child = null;
  if (c) {
    try { c.stdin?.end(); } catch {}
    try { c.kill(); } catch {}
  }
}

process.on('exit', killChild);
for (const sig of ['SIGINT', 'SIGTERM']) {
  try {
    process.on(sig, () => {
      intentionalStop = true;
      killChild();
      process.exit(0);
    });
  } catch {}
}
try {
  process.on('disconnect', () => {
    intentionalStop = true;
    killChild();
    process.exit(0);
  });
} catch {}

function ensureEngine() {
  if (child && child.exitCode === null && child.signalCode === null) return;

  const exe = engineExePath();
  if (!fs.existsSync(exe)) {
    const msg = `Не найден движок распознавания: ${exe}`;
    state.error = msg;
    bump();
    throw new Error(msg);
  }

  intentionalStop = false;
  state.error = null;
  decoder = new StringDecoder('utf8');
  lineBuf = '';
  stderrTail = [];

  const c = spawn(exe, [], {
    cwd: pluginRoot(),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child = c;

  c.stdout.on('data', (chunk) => {
    if (child !== c) return;
    lineBuf += decoder.write(chunk);
    let idx = lineBuf.indexOf('\n');
    while (idx >= 0) {
      let line = lineBuf.slice(0, idx);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lineBuf = lineBuf.slice(idx + 1);
      idx = lineBuf.indexOf('\n');
      const t = line.trim();
      if (!t) continue;
      try {
        handleEngineMessage(JSON.parse(t));
      } catch {}
    }
    if (lineBuf.length > 4 * 1024 * 1024) lineBuf = '';
  });

  c.stderr.on('data', (chunk) => {
    const s = String(chunk).trim();
    if (s) {
      stderrTail.push(s.slice(0, 300));
      if (stderrTail.length > 5) stderrTail.shift();
    }
  });

  c.on('error', (err) => {
    if (child !== c) return;
    child = null;
    state.ready = false;
    state.recording = false;
    state.packLoading = false;
    state.error = `Не удалось запустить движок: ${err.message}`;
    bump();
  });

  c.on('exit', (code) => {
    if (child !== c) return;
    child = null;
    state.ready = false;
    state.recording = false;
    state.packLoading = false;
    state.levels = Array(N_BARS).fill(0);
    if (!intentionalStop) {
      const tail = stderrTail.length ? `: ${stderrTail[stderrTail.length - 1]}` : '';
      state.error = `Движок распознавания остановился (код ${code})${tail}`;
    }
    bump();
  });
}

function applyModeNow(mode) {
  const it = itemsByCode.get(mode);
  if (!it) return false;
  ensureEngine();
  state.lang = mode;
  if (!myCodes.includes(mode)) myCodes.push(mode);
  saveLangState();
  const packPath = packPathForMode(mode);
  writeEngine({ cmd: 'lang', mode, packPath });
  bump();
  return true;
}

async function downloadPack(packId) {
  const p = packsById.get(packId);
  if (!p) throw new Error('Неизвестный пакет модели: ' + packId);
  if (p.builtin) return;
  refreshInstalledPacks(true);
  if (isPackInstalled(packId)) {
    downloads.delete(packId);
    return;
  }
  if (downloadPromises.has(packId)) return downloadPromises.get(packId);

  const task = (async () => {
    const dir = modelsDir();
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, p.file);
    const part = dest + '.part';
    const url = catalog.source + p.file;
    const info = { status: 'downloading', received: 0, total: Math.round((p.sizeMb || 33) * 1024 * 1024), error: null };
    downloads.set(packId, info);
    bump();

    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(600000) });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const cl = Number(res.headers.get('content-length'));
      if (Number.isFinite(cl) && cl > 0) info.total = cl;

      const ws = fs.createWriteStream(part, { flags: 'w' });
      try {
        for await (const chunk of res.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          info.received += buf.length;
          bump();
          if (!ws.write(buf)) {
            await new Promise((r) => ws.once('drain', r));
          }
        }
      } catch (e) {
        ws.destroy();
        throw e;
      }
      await new Promise((resolve, reject) => {
        ws.end((err) => (err ? reject(err) : resolve()));
      });

      const fd = fs.openSync(part, 'r');
      const head = Buffer.alloc(2);
      fs.readSync(fd, head, 0, 2, 0);
      fs.closeSync(fd);
      if (head[0] !== 0x1f || head[1] !== 0x8b) {
        throw new Error('Сервер вернул файл не в формате gzip');
      }

      if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
      fs.renameSync(part, dest);
      downloads.delete(packId);
      refreshInstalledPacks(true);
      bump();
    } catch (e) {
      try { fs.rmSync(part, { force: true }); } catch {}
      const msg = String(e && e.message || e);
      downloads.set(packId, { status: 'error', received: 0, total: 0, error: msg });
      bump();
      throw e;
    }
  })().finally(() => {
    downloadPromises.delete(packId);
  });

  downloadPromises.set(packId, task);
  task.catch(() => {});
  return task;
}

function selectLanguageInternal(mode) {
  const it = itemsByCode.get(mode);
  if (!it) return { ok: false, error: 'Неизвестный язык: ' + mode };
  if (!myCodes.includes(mode)) {
    myCodes.push(mode);
    saveLangState();
  }
  if (!it.builtin && !isPackInstalled(it.pack)) {
    pendingSelectCode = mode;
    void downloadPack(it.pack).then(() => {
      if (pendingSelectCode === mode && isPackInstalled(it.pack)) {
        pendingSelectCode = null;
        applyModeNow(mode);
      }
    }).catch(() => {
      if (pendingSelectCode === mode) pendingSelectCode = null;
    });
    bump();
    return { ok: true, startedDownload: true, pack: it.pack };
  }
  pendingSelectCode = null;
  applyModeNow(mode);
  return { ok: true, startedDownload: false };
}

function startDictation(lang) {
  ensureEngine();
  const mode = (typeof lang === 'string' && itemsByCode.has(lang)) ? lang : state.lang;
  state.text = '';
  state.partial = '';
  state.error = null;
  state.levels = Array(N_BARS).fill(0);
  state.lang = mode;
  saveLangState();
  writeEngine({ cmd: 'start', lang: mode, packPath: packPathForMode(mode) });
  bump();
}

function stopDictation() {
  writeEngine({ cmd: 'stop' });
  bump();
}

function stopAndClearState() {
  writeEngine({ cmd: 'stop' });
  writeEngine({ cmd: 'clear' });
  state.recording = false;
  state.text = '';
  state.partial = '';
  state.levels = Array(N_BARS).fill(0);
  bump();
}

const cdp = {
  ws: null,
  open: false,
  connecting: false,
  nextId: 1,
  pending: new Map(),
  lastConnectTry: 0,
  bootstrapped: false,
  lastErr: null,
};

function failPending() {
  for (const [, p] of cdp.pending) {
    clearTimeout(p.timer);
    p.resolve(null);
  }
  cdp.pending.clear();
}

function cdpRequest(method, params, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!cdp.ws || !cdp.open) {
      resolve(null);
      return;
    }
    const id = cdp.nextId++;
    const timer = setTimeout(() => {
      cdp.pending.delete(id);
      resolve(null);
    }, timeoutMs);
    cdp.pending.set(id, { resolve, timer });
    try {
      cdp.ws.send(JSON.stringify({ id, method, params }));
    } catch {
      clearTimeout(timer);
      cdp.pending.delete(id);
      resolve(null);
    }
  });
}

function closeCdp() {
  cdp.open = false;
  cdp.bootstrapped = false;
  widgetMounted = false;
  const w = cdp.ws;
  cdp.ws = null;
  failPending();
  if (w) {
    try { w.onclose = null; w.close(); } catch {}
  }
}

async function connectCdp() {
  if (cdp.connecting) return false;
  const now = Date.now();
  if (now - cdp.lastConnectTry < 1500) return false;
  cdp.lastConnectTry = now;
  cdp.connecting = true;

  let target = null;
  try {
    const r = await fetch(`${cdpHttp()}/json/list`, { signal: AbortSignal.timeout(2000) });
    const list = await r.json();
    const candidates = (Array.isArray(list) ? list : []).filter((t) =>
      t && t.type === 'page' && typeof t.url === 'string' &&
      t.url.startsWith('app://renderer/') &&
      !t.url.includes('browser-overlay') &&
      !t.url.includes('/screenshot/')
    );
    target = candidates.find((t) => t.url.includes('/sessions/')) || candidates.find((t) => t.title === 'Kimi Code') || candidates[0] || null;
  } catch (e) {
    cdp.lastErr = String(e && e.message || e);
  }

  if (!target || !target.webSocketDebuggerUrl) {
    cdp.connecting = false;
    return false;
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const ok = await new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(false); }
    }, 3500);
    ws.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    ws.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    };
  });

  cdp.connecting = false;
  if (!ok || cdp.ws) {
    try { ws.close(); } catch {}
    return false;
  }

  cdp.ws = ws;
  cdp.open = true;
  cdp.bootstrapped = false;
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (msg && msg.id && cdp.pending.has(msg.id)) {
      const p = cdp.pending.get(msg.id);
      cdp.pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg);
    }
  };
  ws.onclose = () => {
    if (cdp.ws === ws) closeCdp();
  };
  ws.onerror = () => {
    if (cdp.ws === ws) closeCdp();
  };
  return true;
}

async function evalPage(expression, timeoutMs = 4000) {
  if (!cdp.open && !(await connectCdp())) return null;
  const res = await cdpRequest('Runtime.evaluate', { expression, returnByValue: true }, timeoutMs);
  if (!res || res.error || !res.result || res.result.exceptionDetails) {
    if (!res) closeCdp();
    return null;
  }
  return res.result.result ? res.result.result.value : null;
}

let widgetSrcCache = { mtime: 0, code: '' };

function getWidgetSource() {
  const p = path.join(pluginRoot(), 'backend', 'widget.js');
  try {
    const st = fs.statSync(p);
    if (widgetSrcCache.mtime !== st.mtimeMs || !widgetSrcCache.code) {
      widgetSrcCache = { mtime: st.mtimeMs, code: fs.readFileSync(p, 'utf8') };
      cdp.bootstrapped = false;
    }
  } catch (e) {
    cdp.lastErr = `widget.js: ${e.message}`;
  }
  return widgetSrcCache.code;
}

let catalogJsonCache = '';
function getCatalogJson() {
  if (!catalogJsonCache) {
    catalogJsonCache = JSON.stringify(catalog.items);
  }
  return catalogJsonCache;
}

function buildPayload() {
  refreshInstalledPacks(false);
  return {
    recording: state.recording,
    text: state.text,
    levels: state.recording ? state.levels : null,
    lang: state.lang,
    error: state.error,
    ready: state.ready,
    packLoading: state.packLoading,
    myCodes,
    installedPacks: installedPacksCache,
    downloads: downloadsPayload(),
  };
}

async function handleActions(actions) {
  if (!Array.isArray(actions)) return;
  for (const a of actions) {
    if (!a || typeof a !== 'object') continue;
    try {
      if (a.type === 'toggle') {
        if (state.recording) stopDictation();
        else startDictation(state.lang);
      } else if (a.type === 'externalClear') {
        stopAndClearState();
      } else if (a.type === 'selectLang' && typeof a.code === 'string') {
        selectLanguageInternal(a.code);
      } else if (a.type === 'cycleLang') {
        applyModeNow(state.lang === 'ru_en' ? 'ru' : state.lang === 'ru' ? 'en' : 'ru_en');
      }
    } catch (e) {
      state.error = String(e && e.message || e);
      bump();
    }
  }
}

let loopStopped = false;
let loopTimer = null;
let lastActionAt = 0;

async function tickLoop() {
  if (loopStopped) return;
  try {
    const code = getWidgetSource();
    if (code) {
      if (!cdp.bootstrapped) {
        if (!cdp.open && !(await connectCdp())) {
          scheduleNext(2000);
          return;
        }
        const catJson = getCatalogJson();
        const bootExpr = `(function(){ try { window.__kdCatalog = ${catJson}; return ${code}; } catch (e) { return { ok:false, error: String(e && e.message || e) }; } })()`;
        const bootRes = await evalPage(bootExpr, 5000);
        if (bootRes && bootRes.ok) {
          cdp.bootstrapped = true;
          cdp.lastErr = null;
        } else {
          cdp.lastErr = (bootRes && bootRes.error) || 'widget boot failed';
          cdp.bootstrapped = false;
        }
      }
      if (cdp.bootstrapped) {
        const expr = `(function(){ try { return window.__kdCtl ? window.__kdCtl.tick(${JSON.stringify(buildPayload())}) : null; } catch (e) { return { actions: [], err: String(e && e.message || e) }; } })()`;
        const r = await evalPage(expr, 3000);
        if (r === null) {
          widgetMounted = false;
          cdp.bootstrapped = false;
        } else {
          widgetMounted = r.mounted === true;
          if (r.actions && r.actions.length) {
            lastActionAt = Date.now();
            await handleActions(r.actions);
          }
        }
      } else {
        widgetMounted = false;
      }
    }
  } catch {}

  const delay = state.recording || Date.now() - lastActionAt < 2000 ? 35 : 250;
  scheduleNext(delay);
}

function scheduleNext(ms) {
  if (loopStopped) return;
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(() => { void tickLoop(); }, ms);
}

process.on('exit', () => {
  loopStopped = true;
  if (loopTimer) clearTimeout(loopTimer);
  try { cdp.ws?.close(); } catch {}
});

try { ensureEngine(); } catch {}
scheduleNext(50);

export async function status() {
  return {
    ...snapshot(),
    enginePath: engineExePath(),
    engineExists: fs.existsSync(engineExePath()),
  };
}

export async function configure(args) {
  const p = Number(args?.cdpPort);
  if (Number.isInteger(p) && p >= 1 && p <= 65535 && p !== cdpPort) {
    cdpPort = p;
    closeCdp();
    bump();
  }
  return { ok: true, cdpPort };
}

export async function setLang(args) {
  const r = selectLanguageInternal(typeof args?.lang === 'string' ? args.lang : 'ru_en');
  return r;
}

export async function selectLanguage(args) {
  return selectLanguageInternal(typeof args?.lang === 'string' ? args.lang : 'ru_en');
}

export async function start(args) {
  startDictation(typeof args?.lang === 'string' && itemsByCode.has(args.lang) ? args.lang : state.lang);
  return snapshot();
}

export async function stop() {
  stopDictation();
  return snapshot();
}

export async function toggleRecording(args) {
  if (state.recording) stopDictation();
  else startDictation(typeof args?.lang === 'string' && itemsByCode.has(args.lang) ? args.lang : state.lang);
  return snapshot();
}

export async function stopAndClear() {
  stopAndClearState();
  return snapshot();
}

export async function poll() {
  return snapshot();
}
