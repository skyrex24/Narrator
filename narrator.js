/* ===== core.js ===== */
/* Core: helpers, local database, settings, statistics. Everything stays on this device. */
'use strict';
window.NN = window.NN || {};
(() => {
const NN = window.NN;

/* ---------- small helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = n => String(n).padStart(6, '0');
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const hash = s => { let a = 0x811c9dc5, b = 0x1b873593; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 2246822507); } return (a >>> 0).toString(36) + (b >>> 0).toString(36); };
const fmtMB = b => b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB';
const fmtClock = s => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const fmtDur = s => { s = Math.max(0, s || 0); const h = Math.floor(s / 3600), m = Math.round(s % 3600 / 60); return h ? `${h.toLocaleString()} h ${m} min` : `${Math.max(1, m)} min`; };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const CPS = 15; // spoken characters per second at 1x, until the book has measured its own pace
let toastT;
function toast(msg, kind) {
  const t = $('#toast'); if (!t) return;
  t.textContent = msg; t.className = kind || ''; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, kind === 'ok' ? 3200 : 7000);
}
const bus = new EventTarget();
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, {detail}));
const on = (type, fn) => bus.addEventListener(type, e => fn(e.detail));

/* ---------- IndexedDB ---------- */
const DB = {
  db: null,
  open(name = 'nn-reader', ver = 1) { return new Promise((res, rej) => {
    const r = indexedDB.open(name, ver);
    r.onupgradeneeded = () => { const d = r.result; for (const s of ['kv', 'chapters', 'audio', 'files', 'covers', 'notes']) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s); if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', {keyPath: 'id'}); };
    r.onsuccess = () => { this.db = r.result; this.db.onversionchange = () => this.db.close(); res(); };
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('Storage is busy. Close other Narrator tabs and reopen.'));
  }); },
  tx(store, mode, fn) { return new Promise((res, rej) => {
    let t; try { t = this.db.transaction(store, mode); } catch (e) { return rej(e); }
    let out; const r = fn(t.objectStore(store)); if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Storage write was cancelled'));
  }); },
  get(s, k) { return this.tx(s, 'readonly', o => o.get(k)); },
  put(s, v, k) { return this.tx(s, 'readwrite', o => k === undefined ? o.put(v) : o.put(v, k)); },
  del(s, k) { return this.tx(s, 'readwrite', o => o.delete(k)); },
  all(s, range) { return this.tx(s, 'readonly', o => o.getAll(range)); },
  keys(s, range) { return this.tx(s, 'readonly', o => o.getAllKeys(range)); },
  // delete entries in a range (optionally filtered by key); returns bytes freed for audio
  purge(store, range, filter) { return new Promise((res, rej) => {
    const t = this.db.transaction(store, 'readwrite'); let freed = 0;
    const c = t.objectStore(store).openCursor(range);
    c.onsuccess = () => { const cur = c.result; if (!cur) return; if (!filter || filter(cur.key)) { freed += cur.value?.bytes || 0; cur.delete(); } cur.continue(); };
    t.oncomplete = () => res(freed); t.onerror = () => rej(t.error);
  }); },
};
const R = (a, b) => IDBKeyRange.bound(a, b);
const K = {
  ch: (id, ch) => `${id}|${pad(ch)}`,
  chRange: id => R(id + '|', id + '|\uffff'),
  audioCh: (id, ch) => R(`${id}|${pad(ch)}|`, `${id}|${pad(ch)}|\uffff`),
  audioBefore: (id, ch) => R(id + '|', `${id}|${pad(ch)}|`),
  book: id => R(id + '|', id + '|\uffff'),
};

/* ---------- settings ---------- */
const DEF_VS = {stability: 0.5, similarity: 0.75, style: 0, speed: 1, boost: true};
const S = {
  apiKey: '', model: 'eleven_v4', format: 'mp3_44100_64', bufMin: 10, useCtx: true, autoClean: false, keepCh: 3,
  favorites: [], profiles: [], defProfile: null, lastBook: null, migrated: false,
  reading: {theme: 'dark', font: 'Literata', size: 19, lh: 1.65, margin: 'normal', layout: 'paragraph', align: 'left'},
  player: {skip: 15, autoNext: true, rate: 1, follow: true},
};
const saveS = () => DB.put('kv', JSON.parse(JSON.stringify(S)), 'settings').catch(() => {});
const profile = id => S.profiles.find(p => p.id === id) || null;

/* ---------- statistics ---------- */
let ST = {days: {}, genChars: 0, genSec: 0, finished: 0};
let stTimer;
const saveStats = () => { clearTimeout(stTimer); stTimer = setTimeout(() => DB.put('kv', ST, 'stats').catch(() => {}), 1500); };
function addStat(kind, sec) {
  if (!(sec > 0) || sec > 5) return;
  const d = ST.days[today()] ||= {l: 0, r: 0};
  d[kind] += sec; saveStats();
}

async function boot() {
  await DB.open();
  Object.assign(S, await DB.get('kv', 'settings') || {});
  S.reading = {theme: 'dark', font: 'Literata', size: 19, lh: 1.65, margin: 'normal', layout: 'paragraph', align: 'left', ...S.reading};
  S.player = {skip: 15, autoNext: true, rate: 1, follow: true, ...S.player};
  ST = {days: {}, genChars: 0, genSec: 0, finished: 0, ...(await DB.get('kv', 'stats') || {})};
  if (!S.migrated) await migrateV1();
  try { navigator.storage?.persist?.(); } catch {}
}
// carry over the API key and narrator from the first version of Narrator
function migrateV1() { return new Promise(res => {
  S.migrated = true;
  let r; try { r = indexedDB.open('novel-narrator'); } catch { return res(); }
  r.onupgradeneeded = () => { r.transaction.abort(); };
  r.onerror = () => res();
  r.onsuccess = () => {
    const d = r.result;
    if (!d.objectStoreNames.contains('kv')) { d.close(); return res(); }
    const g = d.transaction('kv').objectStore('kv').get('settings');
    g.onsuccess = () => {
      const o = g.result || {};
      if (o.apiKey && !S.apiKey) S.apiKey = o.apiKey;
      if (o.favorites) S.favorites = o.favorites;
      if (o.defVoice && !S.profiles.length) {
        const p = {id: uid('p'), name: o.defVoiceName || 'My narrator', voiceId: o.defVoice, voiceName: o.defVoiceName || '', modelId: o.defModel || 'eleven_v4', vs: {...DEF_VS, ...(o.defVs || {})}, tag: ''};
        S.profiles.push(p); S.defProfile = p.id;
      }
      d.close(); saveS().then(res);
    };
    g.onerror = () => { d.close(); res(); };
  };
}); }

addEventListener('error', e => toast('Something went wrong: ' + (e.message || 'unknown error') + '. Your place is saved.'));
addEventListener('unhandledrejection', e => { if (e.reason?.cancelled) return; toast('Something went wrong: ' + (e.reason?.message || e.reason) + '. Your place is saved.'); });

Object.assign(NN, {$, $$, esc, sleep, pad, uid, hash, fmtMB, fmtClock, fmtDur, today, CPS, toast, emit, on, DB, KR: R, K, S, DEF_VS, saveS, profile, boot, addStat, get ST() { return ST; }, saveStats});
})();

/* ===== text.js ===== */
/* Text: paragraph cleanup, splitting chapters into narration parts, dialogue attribution, word timing. */
'use strict';
(() => {
const NN = window.NN;
const T = {};

T.clean = s => s.replace(/[\u00ad\u200b\ufeff]/g, '').replace(/[ \t\u00a0\u2000-\u200a\u3000]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim();
T.paras = arr => arr.map(T.clean).filter(s => s && /[\p{L}\p{N}]/u.test(s));
T.words = s => { const r = []; const re = /\S+/g; let m; while ((m = re.exec(s))) r.push([m.index, m[0].length]); return r; };
T.countWords = paras => paras.reduce((n, p) => n + (p.match(/\S+/g)?.length || 0), 0);

// Headings that start a new chapter in plain text, PDF and Word files
const HEAD = /^\s*(?:(?:chapter|chap\.|ch\.|part|book|volume|vol\.)\s*[\divxlcdm]+\b|chapter\s+[a-z\-]+\b|(?:prologue|epilogue|interlude|afterword|foreword|preface|introduction)\b|第[\d零一二三四五六七八九十百千]+[章节回])/i;
T.isHeading = s => s.length < 90 && HEAD.test(s);

// Group paragraphs into chapters by detected headings; falls back to even sections
T.chapterize = (paras, fallbackTitle = 'Section') => {
  const out = []; let cur = null;
  for (const p of paras) {
    if (T.isHeading(p)) { cur = {t: p.slice(0, 140), paras: [p]}; out.push(cur); continue; }
    if (!cur) { cur = {t: '', paras: []}; out.push(cur); }
    cur.paras.push(p);
  }
  const real = out.filter(c => c.paras.length);
  if (real.length > 1) { real.forEach((c, i) => { if (!c.t) c.t = i === 0 ? 'Opening' : `${fallbackTitle} ${i + 1}`; }); return T.splitHuge(real); }
  // no headings: sections of about 6,000 words
  return T.splitHuge([{t: `${fallbackTitle} 1`, paras}], 6000, fallbackTitle);
};
// Very long chapters are split so a single chapter never gets unwieldy on a phone
T.splitHuge = (chs, maxWords = 25000, label) => {
  const out = [];
  for (const c of chs) {
    let w = 0, cur = {t: c.t, paras: []}, n = 1;
    for (const p of c.paras) {
      const pw = p.split(/\s+/).length;
      if (w + pw > maxWords && cur.paras.length) { out.push(cur); n++; cur = {t: label ? `${label} ${out.length + 1}` : `${c.t} (part ${n})`, paras: []}; w = 0; }
      cur.paras.push(p); w += pw;
    }
    if (cur.paras.length) out.push(cur);
  }
  return out;
};

// Split one long paragraph at sentence ends, never more than max characters per piece
function splitLong(p, max) {
  const out = []; let s = 0;
  while (p.length - s > max) {
    const win = p.slice(s, s + max); let cut = -1, m;
    const re = /[.!?…。！？]["'”’)\]]*\s/g;
    while ((m = re.exec(win))) cut = m.index + m[0].length;
    if (cut < max * 0.3) { cut = win.lastIndexOf(' '); if (cut < max * 0.3) cut = max; }
    out.push([s, s + cut]); s += cut; while (p[s] === ' ') s++;
  }
  if (s < p.length) out.push([s, p.length]);
  return out.map(([a, b]) => { while (b > a && p[b - 1] === ' ') b--; return [a, b]; }).filter(([a, b]) => b > a);
}
// A "part" is the unit sent to ElevenLabs: a list of [paragraph, start, end] slices
T.plan = (paras, max) => {
  const parts = []; let cur = [], len = 0;
  const flush = () => { if (cur.length) parts.push(cur); cur = []; len = 0; };
  paras.forEach((p, i) => {
    const pieces = p.length <= max ? [[0, p.length]] : splitLong(p, max);
    pieces.forEach(([a, b], k) => {
      const n = b - a;
      if (pieces.length > 1 && k < pieces.length - 1) { flush(); parts.push([[i, a, b]]); return; }
      if (len && len + n + 2 > max) flush();
      cur.push([i, a, b]); len += (len ? 2 : 0) + n;
    });
  });
  flush();
  return parts;
};
T.partText = (paras, slices) => slices.map(([i, a, b]) => paras[i].slice(a, b)).join('\n\n');
// where each slice starts inside the part text
T.sliceOffsets = slices => { let o = 0; return slices.map(([, a, b]) => { const s = o; o += (b - a) + 2; return s; }); };
// convert a character offset in part text to [paragraph, char]
T.locate = (slices, offs, o) => {
  let k = 0; while (k + 1 < offs.length && offs[k + 1] <= o) k++;
  const [i, a, b] = slices[k]; return [i, Math.min(b, a + Math.max(0, o - offs[k]))];
};

const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
T.applyPron = (text, pron) => {
  if (!pron?.length) return text;
  for (const [a, b] of pron) if (a && b) text = text.replace(new RegExp('(^|[^\\p{L}\\p{N}])' + reEsc(a) + '(?=$|[^\\p{L}\\p{N}])', 'gu'), '$1' + b.replace(/\$/g, '$$$$'));
  return text;
};

/* Character voices: split text into narrator / dialogue segments.
   chars = [{names:[...], voiceId}], dialogueVoice = voice for unattributed speech. */
T.segments = (text, narratorVoice, chars, dialogueVoice) => {
  const named = (chars || []).flatMap(c => c.names.map(n => [n, c.voiceId])).filter(([n, v]) => n && v).sort((a, b) => b[0].length - a[0].length);
  const find = s => { for (const [n, v] of named) if (new RegExp('(^|[^\\p{L}])' + reEsc(n) + '(?=$|[^\\p{L}])', 'u').test(s)) return v; return null; };
  const segs = [], add = (t, v) => { if (!t) return; const last = segs[segs.length - 1]; if (last && (last.voice_id === v || !t.trim())) last.text += t; else segs.push({text: t, voice_id: v}); };
  const re = /“[^”]{1,2000}”|"[^"\n]{1,2000}"/g; let m, pos = 0; const quotes = [];
  while ((m = re.exec(text))) quotes.push([m.index, m.index + m[0].length]);
  quotes.forEach(([a, b], qi) => {
    const nextStart = qi + 1 < quotes.length ? quotes[qi + 1][0] : text.length;
    const after = text.slice(b, Math.min(nextStart, b + 100)).split(/\n\n/)[0];
    const prevEnd = qi > 0 ? quotes[qi - 1][1] : 0;
    const before = text.slice(Math.max(prevEnd, a - 100), a).split(/\n\n/).pop();
    const v = find(after) || find(before) || dialogueVoice || narratorVoice;
    add(text.slice(pos, a), narratorVoice); add(text.slice(a, b), v); pos = b;
  });
  add(text.slice(pos), narratorVoice);
  return segs;
};

/* Word timing: turn ElevenLabs character alignment into per-word start times
   for the ORIGINAL text (before pronunciation changes or delivery tags). */
T.timings = (alignment, origText, skip = 0) => {
  if (!alignment?.characters?.length) return null;
  const ch = alignment.characters, st = alignment.character_start_times_seconds;
  const aw = []; let inWord = false;
  for (let i = skip; i < ch.length; i++) {
    const sp = /\s/.test(ch[i]);
    if (!sp && !inWord) aw.push(st[i]);
    inWord = !sp;
  }
  const ow = T.words(origText);
  if (!aw.length || !ow.length) return null;
  const na = aw.length, no = ow.length, wt = [], wo = [], wl = [];
  for (let k = 0; k < no; k++) {
    const j = na === no ? k : Math.round(k * (na - 1) / Math.max(1, no - 1));
    wt.push(Math.round(aw[Math.min(j, na - 1)] * 1000)); wo.push(ow[k][0]); wl.push(ow[k][1]);
  }
  for (let k = 1; k < wt.length; k++) if (wt[k] < wt[k - 1]) wt[k] = wt[k - 1];
  const ends = alignment.character_end_times_seconds;
  return {wt, wo, wl, dur: ends?.length ? ends[ends.length - 1] : 0};
};
// Estimated timing when the voice engine gives none (used for paragraph highlighting only)
T.estimate = (origText, dur) => {
  const ow = T.words(origText), L = origText.length || 1;
  return {wt: ow.map(w => Math.round(dur * 1000 * w[0] / L)), wo: ow.map(w => w[0]), wl: ow.map(w => w[1]), dur};
};
T.wordAt = (wt, ms) => { let lo = 0, hi = wt.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (wt[m] <= ms) { r = m; lo = m + 1; } else hi = m - 1; } return r; };

NN.T = T;
})();

/* ===== api.js ===== */
/* ElevenLabs: requests go straight from this device to ElevenLabs with the user's own key. */
'use strict';
(() => {
const NN = window.NN, {S, sleep} = NN;
const API = 'https://api.elevenlabs.io';
let MODELS = [], VOICES = [];

async function err(r) {
  let msg = r.statusText || 'request failed', code = '';
  try { const j = await r.json(); const d = j.detail ?? j; msg = (typeof d === 'string' ? d : d.message || (Array.isArray(d) ? d.map(x => x.msg).join('; ') : '')) || msg; code = d.status || d.code || ''; } catch {}
  const e = new Error(msg); e.http = r.status; e.code = code;
  if (r.status === 429 || r.status === 408 || r.status >= 500) e.temp = true;
  else {
    e.fatal = true;
    if (code === 'quota_exceeded' || /quota|credits/i.test(msg)) e.message = 'Out of ElevenLabs credits. Top up your plan, then press play again.';
    else if (r.status === 401 && /permission|missing_permissions/i.test(code + msg)) e.message = 'Your API key is missing a permission: ' + msg;
    else if (r.status === 401) e.message = 'ElevenLabs rejected the API key. Check it in Settings.';
    else if (r.status === 404) e.message = 'That voice or model is no longer on your ElevenLabs account. Choose another narrator.';
    else e.message = 'ElevenLabs refused the request: ' + msg;
  }
  return e;
}
async function call(path, {method = 'GET', body, timeout = 150000} = {}) {
  if (!S.apiKey) throw Object.assign(new Error('Add your ElevenLabs API key in Settings first.'), {fatal: true});
  const ctrl = new AbortController(), to = setTimeout(() => ctrl.abort(), timeout);
  try {
    let r;
    try { r = await fetch(API + path, {method, signal: ctrl.signal, headers: {'xi-api-key': S.apiKey, ...(body ? {'Content-Type': 'application/json'} : {})}, body: body ? JSON.stringify(body) : undefined}); }
    catch (e) { throw Object.assign(new Error(e.name === 'AbortError' ? 'request timed out' : 'no connection'), {temp: true, net: true}); }
    if (!r.ok) throw await err(r);
    const ct = r.headers.get('content-type') || '';
    return ct.includes('json') ? await r.json() : await r.blob();
  } finally { clearTimeout(to); }
}
const b64 = (s, type = 'audio/mpeg') => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new Blob([u], {type}); };

const caps = id => {
  const m = MODELS.find(x => x.model_id === id), v4 = /^eleven_v4/.test(id), v3 = /^eleven_v3/.test(id);
  return {known: !!m, name: m?.name || id, max: m?.maximum_text_length_per_request || 0, langs: m?.languages?.length || 0,
    style: !!m?.can_use_style && !v4, boost: !!m?.can_use_speaker_boost, speed: !!m && !v4,
    tags: v3 || v4, dialogue: v3 || v4};
};
const vs = (modelId, v) => { const c = caps(modelId), o = {stability: +v.stability, similarity_boost: +v.similarity}; if (c.style) o.style = +v.style; if (c.boost) o.use_speaker_boost = !!v.boost; if (c.speed) o.speed = +v.speed; return o; };

let ctxOff = false, dlgCtxOff = false;
// one voice, with per-character timing
async function speak(n, text, prev, next) {
  const body = {text, model_id: n.modelId, voice_settings: vs(n.modelId, n.vs)};
  if (S.useCtx && !ctxOff) { if (prev) body.previous_text = prev; if (next) body.next_text = next; }
  try {
    const j = await call(`/v1/text-to-speech/${encodeURIComponent(n.voiceId)}/with-timestamps?output_format=${encodeURIComponent(S.format)}`, {method: 'POST', body});
    if (!j.audio_base64) throw Object.assign(new Error('empty audio received'), {temp: true});
    return {blob: b64(j.audio_base64), alignment: j.alignment || j.normalized_alignment || null};
  } catch (e) {
    if (!ctxOff && (e.http === 400 || e.http === 422) && /previous_text|next_text/i.test(e.message)) { ctxOff = true; return speak(n, text, prev, next); }
    throw e;
  }
}
// several voices in one request (character voices)
async function dialogue(modelId, inputs, prev, next) {
  const body = {inputs, model_id: modelId};
  if (S.useCtx && !dlgCtxOff) { if (prev) body.previous_text = prev.slice(-100); if (next) body.future_text = next.slice(0, 100); }
  try {
    const j = await call(`/v1/text-to-dialogue/with-timestamps?output_format=${encodeURIComponent(S.format)}`, {method: 'POST', body});
    if (!j.audio_base64) throw Object.assign(new Error('empty audio received'), {temp: true});
    return {blob: b64(j.audio_base64), alignment: j.alignment || j.normalized_alignment || null};
  } catch (e) {
    if (!dlgCtxOff && (e.http === 400 || e.http === 422) && /previous_text|future_text/i.test(e.message)) { dlgCtxOff = true; return dialogue(modelId, inputs, prev, next); }
    throw e;
  }
}
async function preview(n, text) {
  const body = {text, model_id: n.modelId, voice_settings: vs(n.modelId, n.vs)};
  return call(`/v1/text-to-speech/${encodeURIComponent(n.voiceId)}?output_format=mp3_44100_64`, {method: 'POST', body, timeout: 60000});
}
async function loadModels() { try { MODELS = (await call('/v1/models')).filter(m => m.can_do_text_to_speech !== false); await NN.DB.put('kv', MODELS, 'models'); } catch (e) { if (!MODELS.length) throw e; } return MODELS; }
async function loadVoices() {
  let list = [];
  try {
    let token = '';
    for (let n = 0; n < 50; n++) {
      const j = await call('/v2/voices?page_size=100' + (token ? '&next_page_token=' + encodeURIComponent(token) : ''));
      list.push(...(j.voices || [])); if (!j.has_more || !j.next_page_token) break; token = j.next_page_token;
    }
  } catch (e) { if (e.http === 401) throw e; list = (await call('/v1/voices')).voices || []; }
  VOICES = list; await NN.DB.put('kv', VOICES, 'voices'); return VOICES;
}
const design = (description, {text, guidance, auto, model = 'eleven_ttv_v4'} = {}) => call('/v1/text-to-voice/design', {method: 'POST', timeout: 120000, body: {voice_description: description, model_id: model, ...(text ? {text} : {auto_generate_text: auto !== false}), ...(guidance != null ? {guidance_scale: +guidance} : {})}});
const createVoice = (name, description, generatedId) => call('/v1/text-to-voice', {method: 'POST', body: {voice_name: name, voice_description: description, generated_voice_id: generatedId}});
const subscription = () => call('/v1/user/subscription');

async function init() { MODELS = await NN.DB.get('kv', 'models') || []; VOICES = await NN.DB.get('kv', 'voices') || []; }

NN.API = {call, speak, dialogue, preview, loadModels, loadVoices, design, createVoice, subscription, caps, vs, b64, init,
  get models() { return MODELS; }, get voices() { return VOICES; }, voice: id => VOICES.find(v => v.voice_id === id)};
})();

/* ===== engine.js ===== */
/* Narration engine: makes audio a few minutes ahead, stores it on the device, plays it part by part. */
'use strict';
(() => {
const NN = window.NN, {T, DB, K, S, API, pad, hash, sleep, emit, toast, CPS} = NN;
const audio = new Audio(); audio.preload = 'auto'; audio.setAttribute('playsinline', '');
document.addEventListener('DOMContentLoaded', () => document.body.appendChild(audio));
const PART = 1500;            // characters per request (Text to Dialogue allows 2,000)
const inflight = new Map();

const E = {
  audio, book: null, ch: 0, part: 0, recs: new Map(), playing: false, token: 0, pumpGen: 0,
  url: null, cur: null, sleep: null, lastSave: 0, lastT: 0, status: '', coverUrl: null,

  /* ----- narrator & keys ----- */
  narrator(b = this.book) { const p = NN.profile(b?.profileId) || NN.profile(S.defProfile); return p && p.voiceId ? p : null; },
  charSetup(b = this.book) {
    const n = this.narrator(b); if (!b?.chars?.on || !n || !API.caps(n.modelId).dialogue) return null;
    const list = (b.chars.list || []).map(c => ({names: c.names.split(',').map(s => s.trim()).filter(Boolean), voiceId: NN.profile(c.profileId)?.voiceId})).filter(c => c.names.length && c.voiceId);
    const dialogue = NN.profile(b.chars.dialogue)?.voiceId || '';
    return list.length || dialogue ? {list, dialogue} : null;
  },
  sig(b = this.book) {
    const n = this.narrator(b); if (!n) return 'none';
    return hash(['v2', n.voiceId, n.modelId, JSON.stringify(API.vs(n.modelId, n.vs)), n.tag || '', S.format, JSON.stringify(this.charSetup(b))].join('|'));
  },
  key(ch, k, text) { return `${this.book.id}|${pad(ch)}|${pad(k)}|${this.sig()}|${hash(text)}`; },

  /* ----- chapters ----- */
  async rec(ch) {
    if (this.recs.has(ch)) return this.recs.get(ch);
    const key = K.ch(this.book.id, ch), r = await DB.get('chapters', key);
    if (!r) throw new Error('This chapter is missing from storage. Try importing the book again.');
    if (!r.plan || r.cs !== PART) { r.plan = T.plan(r.paras, PART); r.cs = PART; DB.put('chapters', r, key).catch(() => {}); }
    r.offs = r.plan.map(T.sliceOffsets);
    if (this.recs.size > 5) for (const k of this.recs.keys()) { if (k !== this.ch) { this.recs.delete(k); break; } }
    this.recs.set(ch, r); return r;
  },
  partOfPara(rec, p) { const k = rec.plan.findIndex(sl => sl.some(s => s[0] === p)); return k < 0 ? 0 : k; },

  /* ----- generation ----- */
  async get(ch, k, cancelled) {
    const b = this.book, r = await this.rec(ch), slices = r.plan[k];
    if (!slices) throw new Error('Part not found.');
    const text = T.partText(r.paras, slices), key = this.key(ch, k, T.applyPron(text, b.pron));
    const hit = await DB.get('audio', key); if (hit?.blob) return {key, a: hit};
    if (inflight.has(key)) return {key, a: await inflight.get(key)};
    const p = this.make(b, r, ch, k, text, key, cancelled).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return {key, a: await p};
  },
  async make(b, r, ch, k, text, key, cancelled) {
    const n = this.narrator(b);
    if (!S.apiKey) throw Object.assign(new Error('Add your ElevenLabs API key in Settings.'), {fatal: true});
    if (!n) throw Object.assign(new Error('Choose a narrator for this book first.'), {fatal: true});
    const sent = T.applyPron(text, b.pron);
    const prevT = k > 0 ? T.applyPron(T.partText(r.paras, r.plan[k - 1]), b.pron).slice(-400) : '';
    const nextT = k + 1 < r.plan.length ? T.applyPron(T.partText(r.paras, r.plan[k + 1]), b.pron).slice(0, 400) : '';
    const cs = this.charSetup(b);
    const segs = cs ? T.segments(sent, n.voiceId, cs.list, cs.dialogue) : null;
    const multi = segs && (segs.length > 1 || segs[0].voice_id !== n.voiceId);
    const tag = n.tag && API.caps(n.modelId).tags && !multi ? `[${n.tag.replace(/[\[\]]/g, '')}] ` : '';
    let wait = 2000, out;
    for (;;) {
      if (cancelled?.()) throw Object.assign(new Error('cancelled'), {cancelled: true});
      try {
        out = multi ? await API.dialogue(n.modelId, segs.slice(0, 40), prevT, nextT) : await API.speak(n, tag + sent, prevT, nextT);
        break;
      } catch (e) {
        if (e.fatal) throw e;
        if (!navigator.onLine) { this.setStatus('Offline. Narration continues when you reconnect.', 'warn'); await new Promise(res => addEventListener('online', res, {once: true})); continue; }
        this.setStatus(`Chapter ${ch + 1}, part ${k + 1}: ${e.message}. Retrying in ${Math.round(wait / 1000)}s…`, 'warn');
        await sleep(wait); wait = Math.min(wait * 2, 60000);
      }
    }
    const tm = T.timings(out.alignment, text, tag.length);
    const a = {blob: out.blob, bytes: out.blob.size, at: Date.now(), exact: !!tm, dur: tm?.dur || 0, wt: tm?.wt, wo: tm?.wo, wl: tm?.wl};
    try { await DB.put('audio', a, key); }
    catch (e) { if (/quota/i.test(e.name + e.message)) throw Object.assign(new Error('Phone storage is full. Delete audio in Settings → Storage or turn on auto-delete.'), {fatal: true}); throw e; }
    b.audioBytes = (b.audioBytes || 0) + a.bytes;
    if (a.dur > 0) { const cps = text.length / a.dur; b.cps = b.cps ? b.cps * 0.9 + cps * 0.1 : cps; NN.ST.genSec += a.dur; }
    NN.ST.genChars += sent.length; NN.saveStats();
    this.saveBook(b);
    return a;
  },

  /* ----- playback ----- */
  async open(id) {
    if (this.book?.id === id) return this.book;
    const b = await DB.get('books', id); if (!b) return null;
    this.stop(); this.book = b; this.recs.clear();
    this.ch = Math.min(b.pos.ch, b.chapters.length - 1); this.part = b.pos.part || 0; this.startT = b.pos.t || 0;
    b.opened = Date.now(); S.lastBook = id; NN.saveS(); this.saveBook(b);
    const r = await this.rec(this.ch); this.part = Math.min(this.part, r.plan.length - 1);
    if (this.coverUrl) URL.revokeObjectURL(this.coverUrl); this.coverUrl = null;
    if (b.hasCover) { const c = await DB.get('covers', id).catch(() => null); if (c) this.coverUrl = URL.createObjectURL(c); }
    emit('book', b); emit('np');
    return b;
  },
  stop() { this.pause(); this.book = null; this.cur = null; try { audio.removeAttribute('src'); audio.load(); } catch {} },
  saveBook(b = this.book) { if (b) DB.put('books', b).catch(() => {}); },
  savePos(force) {
    const b = this.book; if (!b) return; const now = Date.now(); if (!force && now - this.lastSave < 4000) return; this.lastSave = now;
    b.pos = {ch: this.ch, part: this.part, t: audio.currentTime || 0}; this.saveBook();
  },
  setStatus(msg, kind = '') { this.status = msg; this.statusKind = kind; emit('status', {msg, kind}); },
  async play() {
    const b = this.book; if (!b) return;
    if (!this.narrator()) { toast('Choose a narrator for this book first.'); emit('need-narrator'); return; }
    if (!S.apiKey) { toast('Add your ElevenLabs API key in Settings.'); return; }
    this.playing = true; emit('state');
    if (this.cur && audio.src && audio.paused && !audio.ended) { try { await audio.play(); this.pump(); return; } catch {} }
    await this.go(this.ch, this.part, {t: this.startT || 0});
  },
  pause() { if (!this.playing && audio.paused) return; this.playing = false; this.token++; this.pumpGen++; try { audio.pause(); } catch {} this.startT = audio.currentTime || 0; this.savePos(true); emit('state'); },
  toggle() { this.playing ? this.pause() : this.play(); },
  // go to chapter ch, part k. opts: t (seconds), para (start at a paragraph), keepPaused
  async go(ch, k, opts = {}) {
    const tok = ++this.token;
    try {
      if (ch !== this.ch) { this.ch = ch; this.autoClean(); }
      const r = await this.rec(ch);
      this.part = Math.max(0, Math.min(k, r.plan.length - 1)); this.startT = 0;
      this.savePos(true); emit('np');
      if (!this.playing) { this.cur = null; try { audio.removeAttribute('src'); } catch {} if (opts.t) this.startT = opts.t; if (opts.para != null) this.pendingPara = opts.para; return; }
      this.setStatus('Preparing narration…');
      const {key, a} = await this.get(ch, this.part, () => tok !== this.token);
      if (tok !== this.token) return;
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = URL.createObjectURL(a.blob);
      this.cur = {key, a, ch, part: this.part, slices: r.plan[this.part], offs: r.offs[this.part], text: T.partText(r.paras, r.plan[this.part])};
      audio.src = this.url; audio.playbackRate = S.player.rate;
      let t = opts.t || 0;
      const para = opts.para ?? this.pendingPara; this.pendingPara = null;
      if (para != null) { const sl = this.cur.slices.findIndex(s => s[0] === para); if (sl > 0) this.seekOffset = this.cur.offs[sl]; }
      await new Promise(res => { const done = () => { audio.removeEventListener('loadedmetadata', done); res(); }; audio.addEventListener('loadedmetadata', done); setTimeout(done, 4000); });
      if (!a.dur && audio.duration && isFinite(audio.duration)) a.dur = audio.duration;
      if (!a.exact && a.dur) Object.assign(a, T.estimate(this.cur.text, a.dur), {exact: false});
      if (this.seekOffset != null && a.wt) { const i = a.wo.findIndex(o => o >= this.seekOffset); if (i >= 0) t = a.wt[i] / 1000; this.seekOffset = null; }
      if (t) { try { audio.currentTime = Math.min(t, Math.max(0, (audio.duration || t) - 0.3)); } catch {} }
      if (tok !== this.token) return;
      if (this.playing) { await audio.play(); this.setStatus(''); }
      this.media(); emit('np'); this.pump();
    } catch (e) {
      if (e.cancelled || tok !== this.token) return;
      if (e.name === 'AbortError') return;
      this.playing = false; emit('state');
      if (e.name === 'NotAllowedError') { this.setStatus('Tap play to continue.'); return; }
      this.setStatus(e.message, 'bad'); if (e.fatal) toast(e.message);
    }
  },
  async next() {
    const r = await this.rec(this.ch);
    if (this.part + 1 < r.plan.length) return this.go(this.ch, this.part + 1);
    // end of chapter
    if (this.sleep?.mode === 'chapter') { this.sleep = null; emit('sleep'); this.pause(); this.setStatus('Sleep timer: stopped at the end of the chapter.'); if (this.ch + 1 < this.book.chapters.length) await this.go(this.ch + 1, 0); return; }
    if (this.ch + 1 < this.book.chapters.length) {
      if (!S.player.autoNext) { this.pause(); await this.go(this.ch + 1, 0); this.setStatus('Chapter finished. Press play for the next one.'); return; }
      return this.go(this.ch + 1, 0);
    }
    this.playing = false; this.book.finished = true; NN.ST.finished = (NN.ST.finished || 0) + 1; NN.saveStats(); this.saveBook(); emit('state');
    this.setStatus('You reached the end of the book.', 'ok');
  },
  async prevPart() { if (this.part > 0) return this.go(this.ch, this.part - 1); if (this.ch > 0) { const r = await this.rec(this.ch - 1); return this.go(this.ch - 1, r.plan.length - 1); } },
  async seek(d) {
    if (!this.cur) { if (this.playing) return; return; }
    const t = (audio.currentTime || 0) + d;
    if (t < 0) { const back = -t; if (this.part > 0 || this.ch > 0) { await this.prevPart(); const go = () => { try { audio.currentTime = Math.max(0, (audio.duration || 0) - back); } catch {} }; if (audio.readyState >= 1) go(); else audio.addEventListener('loadedmetadata', go, {once: true}); } else audio.currentTime = 0; return; }
    if (audio.duration && t >= audio.duration - 0.2) return this.next();
    audio.currentTime = t;
  },
  // background generation: keep the next N minutes ready, one request at a time
  async pump() {
    const g = ++this.pumpGen, b = this.book; if (!b) return;
    const need = Math.ceil(Math.max(2, +S.bufMin || 10) * 60 / (PART / (b.cps || CPS)));
    let ch = this.ch, k = this.part, ready = 0;
    try {
      for (let i = 0; i < need; i++) {
        if (g !== this.pumpGen || !this.playing || b !== this.book) return;
        let r = await this.rec(ch); k++;
        if (k >= r.plan.length) { ch++; k = 0; if (ch >= b.chapters.length) break; r = await this.rec(ch); }
        await this.get(ch, k, () => g !== this.pumpGen || !this.playing);
        ready++; this.ready = Math.round(ready * PART / (b.cps || CPS) / 60); emit('buffer', this.ready);
      }
      if (g === this.pumpGen && this.playing && this.statusKind === 'warn') this.setStatus('');
    } catch (e) { if (!e.cancelled) { this.setStatus(e.message, 'bad'); if (e.fatal) toast(e.message); } }
  },
  async generateChapter(ch, onStep) {
    const b = this.book, r = await this.rec(ch);
    for (let k = 0; k < r.plan.length; k++) { onStep?.(k, r.plan.length); await this.get(ch, k, () => this.book !== b); }
  },
  async regenerate(ch, parts) {
    const b = this.book, sig = '|' + this.sig() + '|'; let freed = 0;
    for (const k of parts) freed += await DB.purge('audio', NN.KR(`${b.id}|${pad(ch)}|${pad(k)}|`, `${b.id}|${pad(ch)}|${pad(k)}|\uffff`), key => key.includes(sig));
    b.audioBytes = Math.max(0, (b.audioBytes || 0) - freed); this.saveBook();
    if (this.cur && this.ch === ch && parts.includes(this.part)) { const was = this.playing; this.cur = null; if (was) this.go(ch, this.part); }
  },
  async autoClean() {
    if (!S.autoClean || !this.book) return;
    const upto = this.ch - Math.max(0, +S.keepCh || 0); if (upto <= 0) return;
    const freed = await DB.purge('audio', K.audioBefore(this.book.id, upto));
    if (freed) { this.book.audioBytes = Math.max(0, (this.book.audioBytes || 0) - freed); this.saveBook(); }
  },
  setSleep(v) {
    this.sleep = v === 'chapter' ? {mode: 'chapter'} : v ? {mode: 'min', until: Date.now() + v * 60000, mins: v} : null;
    emit('sleep');
  },

  /* ----- position & time estimates ----- */
  cps() { return this.book?.cps || CPS; },
  charsBefore(ch) { return this.book.chapters.slice(0, ch).reduce((s, c) => s + c.n, 0); },
  partStartChars(r, k) { let n = 0; for (let i = 0; i < k; i++) n += r.plan[i].reduce((s, [, a, b]) => s + b - a, 0); return n; },
  progress() {
    const b = this.book; if (!b) return null;
    const r = this.recs.get(this.ch); const cps = this.cps(), rate = S.player.rate || 1;
    const inPart = (this.cur ? audio.currentTime : this.startT) || 0;
    const chDone = (r ? this.partStartChars(r, this.part) : 0) / cps + inPart;
    const chTotal = Math.max(chDone, b.chapters[this.ch].n / cps);
    const bookDone = this.charsBefore(this.ch) / cps + chDone, bookTotal = b.totalChars / cps;
    return {chDone, chTotal, chLeft: (chTotal - chDone) / rate, bookLeft: Math.max(0, bookTotal - bookDone) / rate, pct: bookDone / bookTotal};
  },
  media() {
    if (!('mediaSession' in navigator) || !this.book) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({title: this.book.chapters[this.ch].t, artist: this.narrator()?.name || '', album: this.book.title,
        artwork: this.coverUrl ? [{src: this.coverUrl, sizes: '512x512', type: 'image/jpeg'}] : [{src: 'icon.png', sizes: '512x512', type: 'image/png'}]});
      if (audio.duration && isFinite(audio.duration)) navigator.mediaSession.setPositionState?.({duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: audio.playbackRate});
    } catch {}
  },
};

audio.addEventListener('ended', () => { if (E.playing) E.next(); });
audio.addEventListener('timeupdate', () => {
  const t = audio.currentTime, d = t - E.lastT; E.lastT = t;
  if (E.playing && d > 0 && d < 2) { NN.addStat('l', d / (audio.playbackRate || 1)); if (E.book) E.book.listenSec = (E.book.listenSec || 0) + d; }
  if (E.sleep?.mode === 'min' && Date.now() >= E.sleep.until) { E.sleep = null; emit('sleep'); E.pause(); E.setStatus('Sleep timer ended.'); }
  E.savePos(); emit('tick', t);
});
audio.addEventListener('pause', () => { if (E.playing && !audio.ended && document.visibilityState === 'hidden') { E.playing = false; E.savePos(true); emit('state'); } });
audio.addEventListener('play', () => { if (!E.playing && E.book) { E.playing = true; emit('state'); E.pump(); } });
audio.addEventListener('error', async () => {
  if (!E.cur || !E.book || !audio.getAttribute('src')) return;
  await DB.del('audio', E.cur.key).catch(() => {}); E.cur = null;     // damaged audio: make that part again
  if (E.playing) E.go(E.ch, E.part);
});
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') E.savePos(true); else if (E.playing) E.pump(); });
addEventListener('pagehide', () => E.savePos(true));
addEventListener('online', () => { if (E.playing) E.pump(); });
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession, h = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
  h('play', () => E.play()); h('pause', () => E.pause());
  h('seekbackward', () => E.seek(-S.player.skip)); h('seekforward', () => E.seek(S.player.skip));
  h('previoustrack', () => E.prevPart()); h('nexttrack', () => E.next());
  h('seekto', d => { try { audio.currentTime = d.seekTime; } catch {} });
}

NN.E = E;
})();

/* ===== import.js ===== */
/* Importers: EPUB, PDF, TXT, DOCX → chapters of clean paragraphs, saved one chapter at a time. */
'use strict';
(() => {
const NN = window.NN, {T, DB, K, uid, sleep} = NN;

const loadScript = src => new Promise((res, rej) => {
  if ($s[src]) return $s[src].then(res, rej);
  $s[src] = new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(new Error('Could not load ' + src + '. Check your connection the first time you import this kind of file.')); document.head.appendChild(s); });
  $s[src].then(res, rej);
});
const $s = {};

async function shrinkImage(blob, max = 640) {
  try {
    const url = URL.createObjectURL(blob);
    const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; setTimeout(no, 5000); i.src = url; });
    const k = Math.min(1, max / img.width), c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
    return await new Promise(r => c.toBlob(b => r(b || blob), 'image/jpeg', 0.85));
  } catch { return blob; }
}

/* ---------- EPUB ---------- */
const BLOCK = new Set('p div h1 h2 h3 h4 h5 h6 li blockquote section article tr pre hr ul ol table figure header footer aside dt dd'.split(' '));
function htmlParas(src, isXml) {
  const P = new DOMParser();
  let doc = P.parseFromString(src, isXml ? 'application/xhtml+xml' : 'text/html');
  if (doc.getElementsByTagName('parsererror').length) doc = P.parseFromString(src, 'text/html');
  const body = doc.body || doc.getElementsByTagName('body')[0] || doc.documentElement;
  const out = [], st = [[body, body.firstChild]]; let buf = '';
  const brk = () => { if (buf.trim()) out.push(buf); buf = ''; };
  while (st.length) {
    const top = st[st.length - 1], n = top[1];
    if (!n) { st.pop(); if (top.blk) brk(); continue; }
    top[1] = n.nextSibling;
    if (n.nodeType === 3) { buf += n.nodeValue; continue; }
    if (n.nodeType !== 1) continue;
    const tag = (n.localName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'head' || tag === 'title' || tag === 'rt' || tag === 'sup' && /noteref/.test(n.getAttribute('epub:type') || '')) continue;
    if (tag === 'br') { buf += ' '; continue; }
    const blk = BLOCK.has(tag); if (blk) brk();
    const fr = [n, n.firstChild]; fr.blk = blk; st.push(fr);
  }
  brk();
  return {paras: T.paras(out), heading: body.querySelector?.('h1,h2,h3')?.textContent?.trim() || ''};
}
async function epub(file, add, status) {
  await loadScript('jszip.min.js');
  let zip; try { zip = await JSZip.loadAsync(await file.arrayBuffer()); } catch { throw new Error('This EPUB is damaged or not really an EPUB.'); }
  status('Reading the table of contents…');
  const read = p => { const f = zip.file(p) || zip.file(decodeURIComponent(p)); return f ? f.async('string') : Promise.resolve(null); };
  const X = s => new DOMParser().parseFromString(s, 'application/xml');
  const cont = await read('META-INF/container.xml'); if (!cont) throw new Error('This EPUB is missing its container file.');
  const opfPath = X(cont).getElementsByTagNameNS('*', 'rootfile')[0]?.getAttribute('full-path');
  const opfSrc = opfPath && await read(opfPath); if (!opfSrc) throw new Error('This EPUB is missing its package file.');
  const opf = X(opfSrc), base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const resolve = (href, from = base) => { try { return decodeURIComponent(new URL(href, 'http://e/' + from).pathname.slice(1)); } catch { return href; } };
  const DC = 'http://purl.org/dc/elements/1.1/';
  const meta = {title: opf.getElementsByTagNameNS(DC, 'title')[0]?.textContent?.trim(), author: opf.getElementsByTagNameNS(DC, 'creator')[0]?.textContent?.trim()};
  const items = {};
  for (const it of opf.getElementsByTagNameNS('*', 'item')) items[it.getAttribute('id')] = {href: resolve(it.getAttribute('href')), type: it.getAttribute('media-type') || '', props: it.getAttribute('properties') || ''};
  // cover image
  try {
    const cid = [...opf.getElementsByTagNameNS('*', 'meta')].find(m => m.getAttribute('name') === 'cover')?.getAttribute('content');
    const ci = Object.values(items).find(i => /cover-image/.test(i.props)) || items[cid] || Object.values(items).find(i => /^image\//.test(i.type) && /cover/i.test(i.href));
    if (ci && /^image\//.test(ci.type)) { const f = zip.file(ci.href); if (f) meta.cover = await shrinkImage(new Blob([await f.async('uint8array')], {type: ci.type})); }
  } catch {}
  status('Reading chapters…');
  const spineEl = opf.getElementsByTagNameNS('*', 'spine')[0];
  const spine = [...opf.getElementsByTagNameNS('*', 'itemref')].filter(r => r.getAttribute('linear') !== 'no').map(r => items[r.getAttribute('idref')]).filter(Boolean);
  const toc = {};
  try {
    const nav = Object.values(items).find(i => /\bnav\b/.test(i.props));
    if (nav) {
      const d = new DOMParser().parseFromString(await read(nav.href) || '', 'text/html');
      const nb = nav.href.includes('/') ? nav.href.slice(0, nav.href.lastIndexOf('/') + 1) : '';
      for (const a of d.querySelectorAll('nav a[href]')) { const k = resolve(a.getAttribute('href').split('#')[0], nb); if (!toc[k]) toc[k] = a.textContent.trim(); }
    }
    const ncx = items[spineEl?.getAttribute('toc')] || Object.values(items).find(i => /ncx/.test(i.type));
    if (ncx && !Object.keys(toc).length) {
      const d = X(await read(ncx.href) || '<x/>'), nb = ncx.href.includes('/') ? ncx.href.slice(0, ncx.href.lastIndexOf('/') + 1) : '';
      for (const np of d.getElementsByTagNameNS('*', 'navPoint')) {
        const l = np.getElementsByTagNameNS('*', 'text')[0]?.textContent?.trim(), s = np.getElementsByTagNameNS('*', 'content')[0]?.getAttribute('src');
        if (s && l) { const k = resolve(s.split('#')[0], nb); if (!toc[k]) toc[k] = l; }
      }
    }
  } catch {}
  let n = 0;
  for (let i = 0; i < spine.length; i++) {
    const it = spine[i];
    if (!/html|xml/.test(it.type) && !/\.x?html?$/i.test(it.href)) continue;
    const src = await read(it.href); if (!src) continue;
    const {paras, heading} = htmlParas(src, /xhtml|xml/.test(it.type));
    if (!paras.length) continue;
    await add(toc[it.href] || heading || `Section ${++n}`, paras);
    if (i % 10 === 0) { status(`Reading chapters… ${i + 1} of ${spine.length}`); await sleep(0); }
  }
  return meta;
}

/* ---------- TXT ---------- */
async function txt(file, add, status) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let s = new TextDecoder('utf-8').decode(buf);
  if ((s.match(/\uFFFD/g) || []).length > 20) s = new TextDecoder('windows-1252').decode(buf);
  s = s.replace(/\r\n?/g, '\n');
  status('Finding chapters…');
  // paragraphs by blank lines; if the file has none, every line is a paragraph
  let raw = /\n[ \t]*\n/.test(s) ? s.split(/\n[ \t]*\n+/) : s.split('\n');
  // keep chapter headings that sit on their own line at the start of a block as separate paragraphs
  raw = raw.flatMap(b => { const ls = b.split('\n'); return ls.length > 1 && T.isHeading(ls[0].trim()) ? [ls[0], ls.slice(1).join('\n')] : [b]; });
  const chs = T.chapterize(T.paras(raw), 'Section'); let title = '';
  // a short first line before the first chapter is usually the book's title
  if (chs.length > 1 && chs[0].t === 'Opening' && chs[0].paras.length <= 2 && chs[0].paras[0].length < 90) { title = chs[0].paras[0]; chs.shift(); }
  for (const c of chs) await add(c.t, c.paras);
  return {title: title || file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ')};
}

/* ---------- DOCX ---------- */
async function docx(file, add, status) {
  await loadScript('mammoth.browser.min.js');
  status('Opening Word document…');
  let res; try { res = await mammoth.convertToHtml({arrayBuffer: await file.arrayBuffer()}); } catch { throw new Error('This Word file is damaged or not a .docx file.'); }
  const doc = new DOMParser().parseFromString(res.value, 'text/html');
  const chapters = []; let cur = null; const heads = doc.querySelectorAll('h1,h2').length;
  for (const el of doc.body.children) {
    const t = T.clean(el.textContent || ''); if (!t) continue;
    const isHead = heads >= 2 ? /^H[12]$/.test(el.tagName) : T.isHeading(t);
    if (isHead) { cur = {t: t.slice(0, 140), paras: [t]}; chapters.push(cur); continue; }
    if (!cur) { cur = {t: 'Opening', paras: []}; chapters.push(cur); }
    if (el.tagName === 'UL' || el.tagName === 'OL') for (const li of el.children) cur.paras.push(T.clean(li.textContent)); else cur.paras.push(t);
  }
  let list = chapters.filter(c => c.paras.length).map(c => ({t: c.t, paras: T.paras(c.paras)}));
  list = list.length > 1 ? T.splitHuge(list) : T.chapterize(list.flatMap(c => c.paras), 'Section');
  for (const c of list) await add(c.t, c.paras);
  const title = doc.querySelector('h1')?.textContent?.trim();
  return {title: heads >= 2 ? '' : title};
}

/* ---------- PDF ---------- */
// Rebuild paragraphs from positioned text: new paragraph on large gaps or short lines ending a sentence
T.pdfLines = items => {
  const lines = []; let cur = null;
  for (const it of items) {
    if (!it.str && !it.hasEOL) continue;
    const y = Math.round(it.transform[5]), x = it.transform[4], h = Math.abs(it.transform[3]) || it.height || 10;
    if (!cur || Math.abs(cur.y - y) > h * 0.4) { cur = {y, x, h, s: '', w: 0}; lines.push(cur); }
    cur.s += it.str; cur.w = Math.max(cur.w, x + (it.width || 0) - cur.x);
  }
  return lines.map(l => ({...l, s: l.s.replace(/\s+/g, ' ').trim()})).filter(l => l.s && !/^\d{1,4}$/.test(l.s));
};
T.pdfParas = lines => {
  if (!lines.length) return [];
  const gaps = []; for (let i = 1; i < lines.length; i++) { const g = lines[i - 1].y - lines[i].y; if (g > 0) gaps.push(g); }
  gaps.sort((a, b) => a - b); const lineGap = gaps[Math.floor(gaps.length / 2)] || 14;
  const maxW = Math.max(...lines.map(l => l.w)), minX = Math.min(...lines.map(l => l.x));
  const out = []; let buf = '';
  lines.forEach((l, i) => {
    const prev = lines[i - 1];
    const gap = prev ? prev.y - l.y : 0;
    const newPara = !prev || T.isHeading(prev.s) || T.isHeading(l.s) || gap > lineGap * 1.45 || gap < 0 || (/[.!?…"”’]$/.test(prev.s) && prev.w < maxW * 0.8) || (l.x - minX > 12 && /^[\p{Lu}“"‘']/u.test(l.s));
    if (newPara && buf) { out.push(buf); buf = ''; }
    buf = buf ? (buf.endsWith('-') && /^\p{Ll}/u.test(l.s) ? buf.slice(0, -1) + l.s : buf + ' ' + l.s) : l.s;
  });
  if (buf) out.push(buf);
  return out;
};
async function pdf(file, add, status) {
  await loadScript('pdf.min.js');
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.js';
  let doc; try { doc = await pdfjsLib.getDocument({data: new Uint8Array(await file.arrayBuffer())}).promise; }
  catch (e) { throw new Error(/password/i.test(e.message) ? 'This PDF is password protected.' : 'This PDF is damaged or unreadable.'); }
  const meta = {};
  try { const m = await doc.getMetadata(); meta.title = m.info?.Title?.trim(); meta.author = m.info?.Author?.trim(); } catch {}
  try {
    const pg = await doc.getPage(1), vp = pg.getViewport({scale: 1}), sc = 640 / vp.width, v = pg.getViewport({scale: sc});
    const c = document.createElement('canvas'); c.width = v.width; c.height = v.height;
    await pg.render({canvasContext: c.getContext('2d'), viewport: v}).promise;
    meta.cover = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  } catch {}
  // chapter starts from the PDF's own outline when it has one
  const starts = [];
  try {
    const ol = await doc.getOutline();
    for (const o of ol || []) {
      let dest = o.dest; if (typeof dest === 'string') dest = await doc.getDestination(dest);
      if (dest?.[0]) starts.push({page: await doc.getPageIndex(dest[0]), t: o.title.trim()});
    }
  } catch {}
  starts.sort((a, b) => a.page - b.page);
  const all = [], byPage = [];
  let textChars = 0;
  for (let i = 1; i <= doc.numPages; i++) {
    const pg = await doc.getPage(i); const tc = await pg.getTextContent();
    const ps = T.pdfParas(T.pdfLines(tc.items)); byPage.push(ps); textChars += ps.join('').length;
    pg.cleanup?.();
    if (i % 5 === 0) { status(`Reading page ${i} of ${doc.numPages}…`); await sleep(0); }
  }
  if (textChars < 50) throw new Error('This PDF has no selectable text (it is probably scanned images), so it cannot be narrated.');
  if (starts.length > 1) {
    for (let k = 0; k < starts.length; k++) {
      const a = k === 0 ? 0 : starts[k].page, b = k + 1 < starts.length ? starts[k + 1].page : byPage.length;
      const paras = T.paras(byPage.slice(a, b).flat()); if (paras.length) all.push({t: starts[k].t, paras});
    }
    for (const c of T.splitHuge(all)) await add(c.t, c.paras);
  } else for (const c of T.chapterize(T.paras(byPage.flat()), 'Section')) await add(c.t, c.paras);
  doc.destroy?.();
  return meta;
}

/* ---------- entry point ---------- */
async function importFile(file, status = () => {}) {
  const ext = (file.name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
  const kind = {epub: 'EPUB', pdf: 'PDF', txt: 'TXT', text: 'TXT', md: 'TXT', docx: 'DOCX'}[ext];
  if (!kind) throw new Error(ext === 'doc' ? 'Old .doc files aren\'t supported. Save it as .docx in Word or Pages first.' : `“.${ext}” files aren't supported. Use EPUB, PDF, TXT or DOCX.`);
  if (!file.size) throw new Error('This file is empty.');
  const id = uid('b'), chapters = []; let chars = 0, words = 0;
  const add = async (t, paras) => {
    const idx = chapters.length, n = paras.reduce((s, p) => s + p.length, 0), w = T.countWords(paras);
    chapters.push({t: String(t || `Section ${idx + 1}`).slice(0, 140), n, w}); chars += n; words += w;
    await DB.put('chapters', {paras}, K.ch(id, idx));
  };
  status(`Opening ${file.name}…`);
  let meta;
  try { meta = await ({EPUB: epub, TXT: txt, DOCX: docx, PDF: pdf})[kind](file, add, status); }
  catch (e) { await DB.purge('chapters', K.chRange(id)).catch(() => {}); throw e; }
  if (!chapters.length) throw new Error('No readable text was found in this file.');
  if (meta.cover) await DB.put('covers', meta.cover, id).catch(() => {});
  try { await DB.put('files', file, id); } catch {}
  const book = {
    id, format: kind, title: (meta.title || file.name.replace(/\.[^.]+$/, '')).slice(0, 200), author: meta.author || '',
    chapters, totalChars: chars, totalWords: words, hasCover: !!meta.cover,
    profileId: NN.S.defProfile, chars: {on: false, dialogue: '', list: []}, pron: [], collections: [],
    pos: {ch: 0, part: 0, t: 0}, read: {ch: 0, p: 0}, added: Date.now(), opened: 0, audioBytes: 0, cps: 0, listenSec: 0, finished: false,
  };
  await DB.put('books', book);
  return book;
}

NN.importFile = importFile;
})();

/* ===== ui.js ===== */
/* UI shell, library, book details, settings and statistics. */
'use strict';
(() => {
const NN = window.NN, {$, $$, esc, DB, K, S, T, E, API, fmtMB, fmtDur, uid, toast, on, emit, CPS} = NN;
const U = NN.U = {};

/* ---------- shell ---------- */
U.view = 'library';
U.show = (v, opts = {}) => {
  if (v === 'reader' && !E.book) { toast('Open a book from your library first.'); v = 'library'; }
  if (U.view === 'reader' && v !== 'reader') NN.R?.leave?.();
  U.view = v; document.body.dataset.view = v;
  $$('.view').forEach(s => s.classList.toggle('on', s.id === 'v-' + v));
  $$('nav.tabs button').forEach(b => b.classList.toggle('on', b.dataset.v === v || (v === 'book' && b.dataset.v === 'library')));
  if (v === 'library') U.library();
  if (v === 'book') U.bookPage(opts.id || U.bookId);
  if (v === 'settings') U.settings();
  if (v === 'voices') NN.V.render();
  if (v === 'reader') NN.R.enter(opts);
  if (!opts.keepScroll) scrollTo(0, 0);
};
$$('nav.tabs button').forEach(b => b.onclick = () => U.show(b.dataset.v));

/* ---------- bottom sheet ---------- */
let sheetClose = null;
U.sheet = (html, onClose) => {
  if (sheetClose) { const f = sheetClose; sheetClose = null; f(); }
  $('#sheetBody').innerHTML = html; $('#sheet').scrollTop = 0;
  $('#sheet').classList.add('on'); $('#sheetBg').classList.add('on'); sheetClose = onClose || null;
  return $('#sheetBody');
};
U.closeSheet = () => { $('#sheet').classList.remove('on'); $('#sheetBg').classList.remove('on'); if (sheetClose) { const f = sheetClose; sheetClose = null; f(); } };
U.sheetOpen = () => $('#sheet').classList.contains('on');
$('#sheetBg').onclick = U.closeSheet;
addEventListener('keydown', e => { if (e.key === 'Escape' && U.sheetOpen()) U.closeSheet(); });
U.confirm = (title, text, yes = 'Delete', danger = true) => new Promise(res => {
  let done = false; const fin = v => { if (!done) { done = true; res(v); } };
  const b = U.sheet(`<h2>${esc(title)}</h2><p class="mute" style="margin-bottom:18px">${esc(text)}</p><div class="row"><button class="btn" data-n style="flex:1">Cancel</button><button class="btn ${danger ? '' : 'pri'}" data-y style="flex:1;${danger ? 'color:var(--bad)' : ''}">${esc(yes)}</button></div>`, () => fin(false));
  b.querySelector('[data-n]').onclick = () => { fin(false); U.closeSheet(); };
  b.querySelector('[data-y]').onclick = () => { fin(true); U.closeSheet(); };
});

/* ---------- covers ---------- */
const coverUrls = new Map();
U.coverUrl = async b => {
  if (!b.hasCover) return null;
  if (coverUrls.has(b.id)) return coverUrls.get(b.id);
  const blob = await DB.get('covers', b.id).catch(() => null); if (!blob) return null;
  const u = URL.createObjectURL(blob); coverUrls.set(b.id, u); return u;
};
const hue = s => parseInt(NN.hash(s).slice(0, 4), 36) % 360;
U.cover = (b, url) => url ? `<div class="cover"><img src="${esc(url)}" alt=""></div>`
  : `<div class="cover"><div class="gcover" style="background:linear-gradient(160deg,hsl(${hue(b.title)} 38% 34%),hsl(${(hue(b.title) + 40) % 360} 42% 18%))"><b>${esc(b.title)}</b><span>${esc(b.author || '')}</span></div></div>`;

/* ---------- import ---------- */
$('#fileIn').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const card = $('#importCard'); card.hidden = false; $('#importTitle').textContent = 'Adding ' + f.name;
  try {
    const b = await NN.importFile(f, m => { $('#importStatus').textContent = m; });
    card.hidden = true; toast(`Added “${b.title}”: ${b.chapters.length.toLocaleString()} chapters, about ${fmtDur(b.totalChars / CPS)} of listening.`, 'ok');
    U.show('book', {id: b.id});
  } catch (err) { card.hidden = true; toast('Couldn\'t add that file. ' + err.message); }
});

/* ---------- library ---------- */
let libFilter = 'all';
U.books = [];
const pct = b => { const done = b.chapters.slice(0, b.pos.ch).reduce((s, c) => s + c.n, 0); return b.finished ? 1 : Math.min(1, done / (b.totalChars || 1)); };
U.library = async () => {
  U.books = await DB.all('books');
  const q = $('#libSearch').value.trim().toLowerCase(), sort = $('#libSort').value;
  const cols = [...new Set(U.books.flatMap(b => b.collections || []))].sort();
  $('#colChips').innerHTML = [['all', 'All'], ['listening', 'In progress'], ['unread', 'Not started'], ['finished', 'Finished'], ...cols.map(c => ['c:' + c, c])]
    .map(([k, l]) => `<button class="chip ${libFilter === k ? 'on' : ''}" data-f="${esc(k)}">${esc(l)}</button>`).join('');
  let list = U.books.filter(b => (!q || (b.title + ' ' + b.author).toLowerCase().includes(q)) && (
    libFilter === 'all' || (libFilter === 'listening' && !b.finished && (b.pos.ch > 0 || b.pos.part > 0)) || (libFilter === 'unread' && b.pos.ch === 0 && b.pos.part === 0 && !b.finished)
    || (libFilter === 'finished' && b.finished) || (libFilter.startsWith('c:') && (b.collections || []).includes(libFilter.slice(2)))));
  const by = {recent: (a, b) => (b.opened || b.added) - (a.opened || a.added), added: (a, b) => b.added - a.added, title: (a, b) => a.title.localeCompare(b.title), author: (a, b) => (a.author || '~').localeCompare(b.author || '~'), progress: (a, b) => pct(b) - pct(a)}[sort];
  list.sort(by);
  const urls = await Promise.all(list.map(U.coverUrl));
  $('#books').innerHTML = list.map((b, i) => `<button class="bk" data-id="${esc(b.id)}">${U.cover(b, urls[i])}<div class="t">${esc(b.title)}</div><div class="a">${esc(b.author || b.format)}</div><div class="pbar"><i style="width:${(pct(b) * 100).toFixed(1)}%"></i></div></button>`).join('')
    || `<div class="empty" style="grid-column:1/-1">${U.books.length ? 'No books match.' : 'Your library is empty.<br>Tap <b>Add book</b> to import an EPUB, PDF, TXT or Word file.'}</div>`;
  // continue card
  const last = U.books.filter(b => b.opened && !b.finished).sort((a, b) => b.opened - a.opened)[0];
  const c = $('#continue');
  if (last && !q) {
    const u = await U.coverUrl(last);
    c.hidden = false;
    c.innerHTML = `<div style="width:72px">${U.cover(last, u)}</div><div><div class="mute small">Continue</div><b style="display:block;font-family:Literata,serif;font-size:18px;line-height:1.2">${esc(last.title)}</b><div class="mute small">${esc(last.chapters[last.pos.ch]?.t || '')}</div></div><button class="icon" data-go="${esc(last.id)}" aria-label="Resume listening" style="background:var(--acc);color:#fff;border-radius:50%"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></button>`;
  } else c.hidden = true;
  // setup
  const sc = $('#setupCard');
  const steps = [!S.apiKey && 'add your ElevenLabs API key in <b>Settings</b>', !S.profiles.length && 'create a narrator in <b>Voices</b>', !U.books.length && 'add a book'].filter(Boolean);
  sc.hidden = !steps.length;
  sc.innerHTML = `<b>Getting started</b><div class="mute">To listen: ${steps.join(', then ')}.</div>`;
  // stats
  const st = U.statSummary();
  $('#statStrip').innerHTML = `<div><b>${st.todayMin}</b><span>min today</span></div><div><b>${st.streak}</b><span>day streak</span></div><div><b>${st.totalH}</b><span>hours listened</span></div>`;
};
$('#libSearch').addEventListener('input', U.library);
$('#libSort').addEventListener('change', U.library);
$('#colChips').addEventListener('click', e => { const c = e.target.closest('[data-f]'); if (c) { libFilter = c.dataset.f; U.library(); } });
$('#books').addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) U.show('book', {id: b.dataset.id}); });
$('#continue').addEventListener('click', async e => {
  const g = e.target.closest('[data-go]');
  if (g) { await E.open(g.dataset.go); U.show('reader'); E.play(); }
  else if (!e.target.closest('button')) { const last = U.books.filter(b => b.opened && !b.finished).sort((a, b) => b.opened - a.opened)[0]; if (last) U.show('book', {id: last.id}); }
});

/* ---------- statistics ---------- */
U.statSummary = () => {
  const ST = NN.ST, d = ST.days, t = NN.today();
  const todayMin = Math.round(((d[t]?.l || 0)) / 60);
  let streak = 0; const day = new Date();
  for (let i = 0; i < 3650; i++) { const k = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`; const v = d[k]; if (v && (v.l + v.r) >= 60) streak++; else if (i > 0) break; day.setDate(day.getDate() - 1); }
  const totL = Object.values(d).reduce((s, v) => s + (v.l || 0), 0), totR = Object.values(d).reduce((s, v) => s + (v.r || 0), 0);
  return {todayMin, streak, totalH: (totL / 3600).toFixed(totL < 36000 ? 1 : 0), totL, totR};
};

/* ---------- book details ---------- */
U.bookId = null;
U.bookPage = async id => {
  const b = await DB.get('books', id); if (!b) return U.show('library');
  U.bookId = id; U.book = b;
  if (E.book?.id === id) Object.assign(b, {pos: E.book.pos, audioBytes: E.book.audioBytes, cps: E.book.cps, listenSec: E.book.listenSec});
  const url = await U.coverUrl(b), cps = b.cps || CPS, done = b.chapters.slice(0, b.pos.ch).reduce((s, c) => s + c.n, 0);
  const left = Math.max(0, b.totalChars - done) / cps / (S.player.rate || 1);
  const notes = await DB.all('notes', K.book(id));
  const prof = NN.profile(b.profileId), def = NN.profile(S.defProfile);
  const profOpts = sel => `<option value="">${def ? 'Default (' + esc(def.name) + ')' : 'Choose a narrator'}</option>` + S.profiles.map(p => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  const n = E.narrator(b), dlgOk = n && API.caps(n.modelId).dialogue;
  const started = b.pos.ch > 0 || b.pos.part > 0;
  $('#bookBody').innerHTML = `
  <div class="row between" style="margin:-4px 0 12px"><button class="btn ghost sm" id="bkBack" style="padding-left:0">‹ Library</button><button class="btn ghost sm" id="bkEdit">Edit details</button></div>
  <div id="bookHead"><div>${U.cover(b, url)}</div><div><h1>${esc(b.title)}</h1><div class="mute" style="margin-top:6px">${esc(b.author || 'Unknown author')}</div>
    <div class="metaRow"><span>${b.format}</span><span>${b.chapters.length.toLocaleString()} chapters</span><span>${b.totalWords.toLocaleString()} words</span><span>about ${fmtDur(b.totalChars / cps)}</span></div></div></div>
  <div class="card" style="margin-top:18px">
    <div class="row between"><b>${b.finished ? 'Finished' : started ? `Chapter ${b.pos.ch + 1} of ${b.chapters.length.toLocaleString()}` : 'Not started'}</b><span class="mute">${Math.round(pct(b) * 100)}%</span></div>
    <div class="pbar" style="height:5px"><i style="width:${(pct(b) * 100).toFixed(1)}%"></i></div>
    <div class="mute small" style="margin-top:8px">${b.finished ? '' : `About ${fmtDur(left)} left at ${S.player.rate}×`} · Listened ${fmtDur(b.listenSec || 0)}</div>
    <div class="row" style="margin-top:14px"><button class="btn pri" id="bkListen" style="flex:1">${started ? 'Continue listening' : 'Start listening'}</button><button class="btn" id="bkRead" style="flex:1">Read</button></div>
  </div>

  <div class="sec"><h2>Narrator</h2>
    <select id="bkProf" aria-label="Narrator for this book">${profOpts(b.profileId)}</select>
    <p class="mute small" style="margin-top:8px">${n ? `${esc(n.voiceName || n.name)} · ${esc(API.caps(n.modelId).name)}. ` : ''}Changing the narrator never deletes audio already made; new narration uses the new voice. <button class="btn ghost sm" id="bkVoices" style="padding:0;min-height:0;color:var(--acc)">Manage narrators</button></p>
  </div>

  <div class="sec"><h2>Character voices</h2>
    <div class="switch"><span>Give characters their own voices</span><input type="checkbox" id="chOn" ${b.chars.on ? 'checked' : ''} ${dlgOk ? '' : 'disabled'}></div>
    <p class="mute small">${dlgOk ? 'Speech in quotation marks is read by the character named next to it (for example “…,” Mara said). Unnamed speech uses the dialogue voice. This is automatic guesswork, so some lines may go to the wrong voice.' : 'Needs a narrator using Eleven v3 or Eleven v4.'}</p>
    <div id="chBox" ${b.chars.on && dlgOk ? '' : 'hidden'}>
      <label class="f" for="chDlg">Voice for unnamed dialogue</label>
      <select id="chDlg">${`<option value="">Same as narrator</option>` + S.profiles.map(p => `<option value="${esc(p.id)}" ${p.id === b.chars.dialogue ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      <div id="chList">${(b.chars.list || []).map((c, i) => `<div class="charRow"><input type="text" data-c="${i}" data-k="names" value="${esc(c.names)}" placeholder="Names, e.g. Mara, Captain Lee" aria-label="Character names"><select data-c="${i}" data-k="profileId" aria-label="Voice">${S.profiles.map(p => `<option value="${esc(p.id)}" ${p.id === c.profileId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select><button class="icon" data-rmc="${i}" aria-label="Remove">✕</button></div>`).join('')}</div>
      <div class="row" style="margin-top:10px"><button class="btn sm" id="chAdd" ${S.profiles.length ? '' : 'disabled'}>Add character</button><button class="btn sm pri" id="chSave">Save character voices</button></div>
    </div>
  </div>

  <div class="sec"><h2>Pronunciation</h2>
    <p class="mute small">Spell out how names should sound. Applied before text is sent to the narrator.</p>
    <div id="prList">${(b.pron || []).map((p, i) => `<div class="pronRow"><input type="text" data-p="${i}" data-j="0" value="${esc(p[0])}" placeholder="Word in book" aria-label="Word in book"><input type="text" data-p="${i}" data-j="1" value="${esc(p[1])}" placeholder="Say it as" aria-label="Say it as"><button class="icon" data-rmp="${i}" aria-label="Remove">✕</button></div>`).join('')}</div>
    <div class="row" style="margin-top:10px"><button class="btn sm" id="prAdd">Add word</button><button class="btn sm pri" id="prSave">Save pronunciations</button></div>
  </div>

  <div class="sec"><h2>Collections</h2>
    <div class="row" id="colList">${(b.collections || []).map(c => `<span class="chip">${esc(c)} <button data-rmcol="${esc(c)}" aria-label="Remove from ${esc(c)}" style="border:0;background:none;padding:0 0 0 4px">✕</button></span>`).join('') || '<span class="mute small">Not in any collection.</span>'}</div>
    <div class="row" style="margin-top:10px;flex-wrap:nowrap"><input type="text" id="colIn" list="colOpts" placeholder="Add to collection, e.g. Fantasy"><datalist id="colOpts">${[...new Set(U.books.flatMap(x => x.collections || []))].map(c => `<option value="${esc(c)}">`).join('')}</datalist><button class="btn" id="colAdd">Add</button></div>
  </div>

  <div class="sec"><h2>Bookmarks and notes</h2>
    <div id="bkNotes">${notes.length ? notes.sort((x, y) => x.ch - y.ch || x.p - y.p).map(nt => `<div class="note"><button class="li" data-jump="${nt.ch}:${nt.p}" style="padding:0;display:block"><div class="mute small">${nt.type === 'bm' ? 'Bookmark' : nt.note ? 'Note' : 'Highlight'} · ${esc(b.chapters[nt.ch]?.t || '')}</div><q style="--hc:${({yellow: '#f2c94c', green: '#6fcf97', blue: '#56ccf2', pink: '#f27999'})[nt.color] || 'var(--acc)'}">${esc((nt.text || '').slice(0, 220))}</q>${nt.note ? `<div style="margin-top:6px">${esc(nt.note)}</div>` : ''}</button></div>`).join('') : '<p class="mute small">Tap a paragraph while reading to bookmark it, or select text to highlight it and add a note.</p>'}</div>
  </div>

  <div class="sec"><h2>Contents</h2><div id="bkToc"></div></div>

  <div class="sec"><h2>Storage</h2>
    <div class="row between"><span class="mute">Narration saved on this phone: ${fmtMB(b.audioBytes || 0)}</span><button class="btn sm" id="bkDelAudio">Delete audio</button></div>
    <button class="btn" id="bkDel" style="margin-top:14px;color:var(--bad);width:100%">Delete book</button>
  </div>`;
  renderToc(b);
  const save = async () => { await DB.put('books', b); if (E.book?.id === b.id) Object.assign(E.book, {profileId: b.profileId, chars: b.chars, pron: b.pron, collections: b.collections, title: b.title, author: b.author}); };
  $('#bkBack').onclick = () => U.show('library');
  $('#bkListen').onclick = async () => { await E.open(b.id); U.show('reader'); E.play(); };
  $('#bkRead').onclick = async () => { await E.open(b.id); U.show('reader'); };
  $('#bkVoices').onclick = () => U.show('voices');
  $('#bkProf').onchange = async e => { b.profileId = e.target.value || null; await save(); if (E.book?.id === b.id && E.playing) E.pump(); U.bookPage(id); toast('Narrator saved for this book.', 'ok'); };
  $('#chOn').onchange = async e => { b.chars.on = e.target.checked; await save(); U.bookPage(id); };
  const readChars = () => { $$('#chList [data-c]').forEach(el => { b.chars.list[+el.dataset.c][el.dataset.k] = el.value; }); b.chars.dialogue = $('#chDlg').value; };
  $('#chAdd') && ($('#chAdd').onclick = () => { readChars(); b.chars.list.push({names: '', profileId: S.profiles[0]?.id}); save().then(() => U.bookPage(id)); });
  $('#chList').onclick = e => { const r = e.target.closest('[data-rmc]'); if (r) { readChars(); b.chars.list.splice(+r.dataset.rmc, 1); save().then(() => U.bookPage(id)); } };
  $('#chSave').onclick = async () => { readChars(); b.chars.list = b.chars.list.filter(c => c.names.trim()); await save(); toast('Character voices saved. They apply to narration made from now on.', 'ok'); };
  const readPron = () => { $$('#prList [data-p]').forEach(el => { b.pron[+el.dataset.p][+el.dataset.j] = el.value; }); };
  $('#prAdd').onclick = () => { readPron(); b.pron.push(['', '']); save().then(() => U.bookPage(id)); };
  $('#prList').onclick = e => { const r = e.target.closest('[data-rmp]'); if (r) { readPron(); b.pron.splice(+r.dataset.rmp, 1); save().then(() => U.bookPage(id)); } };
  $('#prSave').onclick = async () => { readPron(); b.pron = b.pron.map(([a, c]) => [a.trim(), c.trim()]).filter(([a, c]) => a && c); await save(); toast('Pronunciations saved.', 'ok'); };
  $('#colAdd').onclick = async () => { const v = $('#colIn').value.trim(); if (!v) return; b.collections = [...new Set([...(b.collections || []), v])]; await save(); U.books = await DB.all('books'); U.bookPage(id); };
  $('#colList').onclick = async e => { const r = e.target.closest('[data-rmcol]'); if (r) { b.collections = b.collections.filter(c => c !== r.dataset.rmcol); await save(); U.bookPage(id); } };
  $('#bkNotes').onclick = async e => { const j = e.target.closest('[data-jump]'); if (j) { const [ch, p] = j.dataset.jump.split(':').map(Number); await E.open(b.id); U.show('reader', {ch, p}); } };
  $('#bkEdit').onclick = () => {
    const s = U.sheet(`<h2>Edit details</h2><label class="f" for="edT">Title</label><input type="text" id="edT" value="${esc(b.title)}"><label class="f" for="edA">Author</label><input type="text" id="edA" value="${esc(b.author)}"><button class="btn pri" id="edSave" style="width:100%;margin-top:18px">Save</button>`);
    s.querySelector('#edSave').onclick = async () => { b.title = $('#edT').value.trim() || b.title; b.author = $('#edA').value.trim(); await save(); U.closeSheet(); U.bookPage(id); };
  };
  $('#bkDelAudio').onclick = async () => {
    if (!await U.confirm('Delete narration audio?', `All audio made for “${b.title}” will be removed from this phone. The book, your place and notes stay. Making it again uses ElevenLabs credits.`, 'Delete audio')) return;
    if (E.book?.id === b.id) { E.pause(); E.cur = null; }
    await DB.purge('audio', K.book(b.id)); b.audioBytes = 0; if (E.book?.id === b.id) E.book.audioBytes = 0; await DB.put('books', b); U.bookPage(id);
  };
  $('#bkDel').onclick = async () => {
    if (!await U.confirm('Delete this book?', `“${b.title}”, its narration, bookmarks and notes will be removed from this phone. This can't be undone.`)) return;
    if (E.book?.id === b.id) E.stop();
    await DB.purge('audio', K.book(b.id)); await DB.purge('chapters', K.chRange(b.id)); await DB.purge('notes', K.book(b.id));
    await DB.del('covers', b.id).catch(() => {}); await DB.del('files', b.id).catch(() => {}); await DB.del('books', b.id);
    if (S.lastBook === b.id) { S.lastBook = null; NN.saveS(); }
    U.show('library');
  };
};
// chapters list: only nearby chapters are drawn so books with thousands of chapters stay quick
function renderToc(b, around) {
  const cur = b.pos.ch, c = around ?? cur, from = Math.max(0, c - 40), to = Math.min(b.chapters.length, c + 60);
  let h = from > 0 ? `<button class="chapRow" data-around="${Math.max(0, from - 100)}">↑ Earlier chapters</button>` : '';
  for (let i = from; i < to; i++) h += `<button class="chapRow ${i === cur ? 'cur' : ''}" data-ch="${i}"><span>${i + 1}. ${esc(b.chapters[i].t)}</span><span class="mute small">${fmtDur(b.chapters[i].n / (b.cps || CPS))}</span></button>`;
  if (to < b.chapters.length) h += `<button class="chapRow" data-around="${to + 40}">↓ Later chapters</button>`;
  const el = $('#bkToc'); el.innerHTML = h;
  el.onclick = async e => {
    const a = e.target.closest('[data-around]'); if (a) return renderToc(b, +a.dataset.around);
    const r = e.target.closest('[data-ch]'); if (r) { await E.open(b.id); U.show('reader', {ch: +r.dataset.ch, p: 0}); }
  };
}

/* ---------- settings ---------- */
U.settings = async () => {
  let est = {}, persisted = false;
  try { est = await navigator.storage?.estimate() || {}; persisted = await navigator.storage?.persisted?.(); } catch {}
  const books = await DB.all('books').catch(() => []);
  const st = U.statSummary(), d = NN.ST.days;
  const days = [...Array(7)].map((_, i) => { const x = new Date(); x.setDate(x.getDate() - 6 + i); const k = `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; return {lbl: x.toLocaleDateString(undefined, {weekday: 'narrow'}), m: ((d[k]?.l || 0) + (d[k]?.r || 0)) / 60}; });
  const max = Math.max(10, ...days.map(x => x.m));
  $('#setBody').innerHTML = `
  <div class="vh"><h1>Settings</h1></div>
  <div class="card stack"><h2>Your statistics</h2>
    <div class="kpis"><div><b>${st.todayMin} min</b><span>today</span></div><div><b>${st.streak} ${st.streak === 1 ? 'day' : 'days'}</b><span>streak</span></div><div><b>${fmtDur(st.totL)}</b><span>listening</span></div><div><b>${fmtDur(st.totR)}</b><span>reading</span></div><div><b>${NN.ST.finished || 0}</b><span>books finished</span></div><div><b>${fmtDur(NN.ST.genSec || 0)}</b><span>narration made (${((NN.ST.genChars || 0) / 1e6).toFixed(2)}M characters)</span></div></div>
    <div class="mute small">Last 7 days, minutes listening and reading</div>
    <div class="bars">${days.map(x => `<div><i style="height:${Math.max(2, x.m / max * 90)}px" title="${Math.round(x.m)} min"></i>${esc(x.lbl)}</div>`).join('')}</div>
  </div>

  <div class="card" style="margin-top:16px"><h2>ElevenLabs</h2>
    <label class="f" for="sKey">API key</label><input type="password" id="sKey" autocomplete="off" value="${esc(S.apiKey)}" placeholder="sk_…">
    <div class="row" style="margin-top:10px"><button class="btn pri" id="sKeySave">Save key</button><button class="btn" id="sKeyTest">Check credits</button></div>
    <p class="mute small" id="sKeyMsg" style="margin-top:10px">Stored only on this phone, never in the app's code or on GitHub.</p>
    <details style="margin-top:8px"><summary class="mute small">Permissions this key needs</summary><p class="mute small" style="margin-top:6px">Text to Speech: Access · Voices: Write (Read is enough if you won't create voices) · Voice Generation: Access (for Create) · Models: Access · User: Access. Leave everything else on No Access, and consider a credit limit on the key.</p></details>
  </div>

  <div class="card" style="margin-top:16px"><h2>Narration</h2>
    <label class="f" for="sModel">Default model for new narrators</label><input type="text" id="sModel" value="${esc(S.model)}">
    <label class="f" for="sFmt">Audio quality</label>
    <select id="sFmt"><option value="mp3_44100_64">Standard · 64 kbps · about 29 MB per hour</option><option value="mp3_44100_128">High · 128 kbps · about 58 MB per hour</option><option value="mp3_22050_32">Saver · 32 kbps · about 14 MB per hour</option></select>
    <label class="f" for="sBuf">Make this many minutes of narration ahead</label><input type="number" id="sBuf" min="2" max="60" value="${S.bufMin}">
    <div class="switch"><span>Send surrounding text for smoother delivery</span><input type="checkbox" id="sCtx" ${S.useCtx ? 'checked' : ''}></div>
  </div>

  <div class="card" style="margin-top:16px"><h2>Listening</h2>
    <label class="f">Skip forward and back by</label>
    <div class="seg" id="sSkip">${[10, 15, 30].map(v => `<button data-v="${v}" class="${S.player.skip === v ? 'on' : ''}">${v} seconds</button>`).join('')}</div>
    <div class="switch" style="margin-top:8px"><span>Continue to the next chapter automatically</span><input type="checkbox" id="sAuto" ${S.player.autoNext ? 'checked' : ''}></div>
    <div class="switch"><span>Text follows the narration</span><input type="checkbox" id="sFollow" ${S.player.follow ? 'checked' : ''}></div>
    <button class="btn" id="sLook" style="width:100%;margin-top:8px">Reading appearance</button>
  </div>

  <div class="card" style="margin-top:16px"><h2>Storage</h2>
    <p>Using ${fmtMB(est.usage || 0)}${est.quota ? ` of about ${fmtMB(est.quota)} available` : ''}.</p>
    <p class="mute small">${persisted ? 'Protected: iOS won\'t clear your books and audio on its own.' : 'Open Narrator from your Home Screen icon so iOS keeps your books and audio.'}</p>
    <div class="switch"><span>Delete audio from finished chapters</span><input type="checkbox" id="sClean" ${S.autoClean ? 'checked' : ''}></div>
    <label class="f" for="sKeep">Keep audio for this many finished chapters</label><input type="number" id="sKeep" min="0" max="500" value="${S.keepCh}">
    <div class="list" style="margin-top:10px">${books.map(b => `<div class="row between" style="padding:10px 0"><span>${esc(b.title)} · ${fmtMB(b.audioBytes || 0)}</span><button class="btn sm" data-clear="${esc(b.id)}">Delete audio</button></div>`).join('')}</div>
  </div>
  <p class="mute small" style="margin-top:16px">Books, notes and narration stay on this phone. Text is sent only to ElevenLabs to make narration.</p>`;
  $('#sFmt').value = S.format;
  const persist = () => { NN.saveS(); };
  $('#sKeySave').onclick = async () => { S.apiKey = $('#sKey').value.trim(); persist(); $('#sKeyMsg').textContent = 'Saved. Loading your voices…'; try { await API.loadModels(); await API.loadVoices(); $('#sKeyMsg').textContent = `Saved. Found ${API.voices.length} voices on your account.`; } catch (e) { $('#sKeyMsg').textContent = 'Saved, but: ' + e.message; } };
  $('#sKeyTest').onclick = async () => { try { const j = await API.subscription(); $('#sKeyMsg').textContent = `Key works. Plan: ${j.tier}. Credits used ${(j.character_count || 0).toLocaleString()} of ${(j.character_limit || 0).toLocaleString()}.`; } catch (e) { $('#sKeyMsg').textContent = 'Check failed: ' + e.message; } };
  $('#sModel').onchange = e => { S.model = e.target.value.trim() || 'eleven_v4'; persist(); };
  $('#sFmt').onchange = e => { S.format = e.target.value; persist(); };
  $('#sBuf').onchange = e => { S.bufMin = Math.min(60, Math.max(2, +e.target.value || 10)); persist(); };
  $('#sCtx').onchange = e => { S.useCtx = e.target.checked; persist(); };
  $('#sSkip').onclick = e => { const b = e.target.closest('[data-v]'); if (b) { S.player.skip = +b.dataset.v; persist(); $$('#sSkip button').forEach(x => x.classList.toggle('on', x === b)); } };
  $('#sAuto').onchange = e => { S.player.autoNext = e.target.checked; persist(); };
  $('#sFollow').onchange = e => { S.player.follow = e.target.checked; persist(); };
  $('#sLook').onclick = () => NN.R.appearance();
  $('#sClean').onchange = e => { S.autoClean = e.target.checked; persist(); E.autoClean(); };
  $('#sKeep').onchange = e => { S.keepCh = Math.max(0, +e.target.value || 0); persist(); };
  $('#setBody').onclick = async e => {
    const c = e.target.closest('[data-clear]'); if (!c) return;
    const b = await DB.get('books', c.dataset.clear); if (!b) return;
    if (!await U.confirm('Delete narration audio?', `Remove all audio for “${b.title}”? The book stays. Making it again uses credits.`, 'Delete audio')) return;
    if (E.book?.id === b.id) { E.pause(); E.cur = null; E.book.audioBytes = 0; }
    await DB.purge('audio', K.book(b.id)); b.audioBytes = 0; await DB.put('books', b); U.settings();
  };
};

on('need-narrator', () => { if (U.view === 'reader' || U.view === 'book') { const id = E.book?.id; if (S.profiles.length) U.show('book', {id}); else U.show('voices'); } });
})();

/* ===== reader.js ===== */
/* Reader: synchronized text, highlights, bookmarks, notes, search, appearance, player and sleep timer. */
'use strict';
(() => {
const NN = window.NN, {$, $$, esc, DB, K, S, T, E, API, U, fmtClock, fmtDur, uid, toast, on, CPS} = NN;
const R = NN.R = {ch: -1, rec: null, follow: true, notes: [], lastWord: -1, lastPara: -1, raf: 0, active: false, lastTouch: 0};
const HL = window.CSS && CSS.highlights && window.Highlight ? CSS.highlights : null;
const page = $('#page'), audio = E.audio;
const SPEEDS = [0.75, 0.9, 1, 1.1, 1.2, 1.25, 1.5, 1.75, 2, 2.5, 3];
const COLORS = {yellow: '#f2c94c', green: '#6fcf97', blue: '#56ccf2', pink: '#f27999'};

/* ---------- appearance ---------- */
const FONTS = {Literata: 'Literata,Georgia,serif', Georgia: 'Georgia,"Times New Roman",serif', Inter: 'Inter,system-ui,sans-serif', Atkinson: '"Atkinson Hyperlegible",system-ui,sans-serif'};
R.applyLook = () => {
  const r = S.reading, root = document.documentElement;
  root.dataset.theme = r.theme;
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(root).getPropertyValue('--bg').trim() || '#14110e';
  root.style.setProperty('--rf', FONTS[r.font] || FONTS.Literata);
  root.style.setProperty('--rs', r.size + 'px'); root.style.setProperty('--rl', r.lh);
  root.style.setProperty('--rm', {narrow: '14px', normal: '22px', wide: '40px'}[r.margin] || '22px');
  page.classList.toggle('cont', r.layout === 'continuous'); page.classList.toggle('just', r.align === 'justify');
};
R.appearance = () => {
  const r = S.reading, seg = (id, opts, cur) => `<div class="seg" id="${id}">${opts.map(([v, l]) => `<button data-v="${v}" class="${String(cur) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const b = U.sheet(`<h2>Reading appearance</h2>
    <label class="f">Theme</label>${seg('aTheme', [['light', 'Light'], ['sepia', 'Sepia'], ['dark', 'Dark']], r.theme)}
    <label class="f">Font</label>${seg('aFont', [['Literata', '<span style="font-family:Literata">Literata</span>'], ['Georgia', '<span style="font-family:Georgia">Georgia</span>'], ['Inter', '<span style="font-family:Inter">Inter</span>'], ['Atkinson', '<span style="font-family:\'Atkinson Hyperlegible\'">Atkinson</span>']], r.font)}
    <label class="f" for="aSize">Text size <span id="aSizeV">${r.size}px</span></label><input type="range" id="aSize" min="14" max="30" step="1" value="${r.size}">
    <label class="f" for="aLh">Line spacing <span id="aLhV">${r.lh}</span></label><input type="range" id="aLh" min="1.3" max="2.1" step="0.05" value="${r.lh}">
    <label class="f">Margins</label>${seg('aMargin', [['narrow', 'Narrow'], ['normal', 'Normal'], ['wide', 'Wide']], r.margin)}
    <label class="f">Layout</label>${seg('aLayout', [['paragraph', 'Spaced paragraphs'], ['continuous', 'Continuous']], r.layout)}
    <label class="f">Alignment</label>${seg('aAlign', [['left', 'Left'], ['justify', 'Justified']], r.align)}
    <div class="switch" style="margin-top:8px"><span>Scroll to follow the narration</span><input type="checkbox" id="aFollow" ${S.player.follow ? 'checked' : ''}></div>`);
  const segs = {aTheme: 'theme', aFont: 'font', aMargin: 'margin', aLayout: 'layout', aAlign: 'align'};
  for (const [id, k] of Object.entries(segs)) b.querySelector('#' + id).onclick = e => { const x = e.target.closest('[data-v]'); if (!x) return; r[k] = x.dataset.v; $$('#' + id + ' button').forEach(y => y.classList.toggle('on', y === x)); R.applyLook(); NN.saveS(); };
  b.querySelector('#aSize').oninput = e => { r.size = +e.target.value; $('#aSizeV').textContent = r.size + 'px'; R.applyLook(); NN.saveS(); };
  b.querySelector('#aLh').oninput = e => { r.lh = +e.target.value; $('#aLhV').textContent = r.lh; R.applyLook(); NN.saveS(); };
  b.querySelector('#aFollow').onchange = e => { S.player.follow = R.follow = e.target.checked; NN.saveS(); $('#follow').hidden = true; };
};

/* ---------- entering and rendering ---------- */
R.enter = async (opts = {}) => {
  const b = E.book; if (!b) return;
  R.active = true; R.follow = S.player.follow;
  b.read ||= {ch: 0, p: 0};
  R.notes = await DB.all('notes', K.book(b.id));
  const ch = opts.ch ?? (E.playing ? E.ch : b.read.ch ?? E.ch), p = opts.p ?? (ch === b.read.ch ? b.read.p : 0);
  // reading somewhere new while paused moves the listening position there too
  if (opts.ch != null && !E.playing && opts.ch !== E.ch) { const r = await E.rec(opts.ch); await E.go(opts.ch, E.partOfPara(r, opts.p || 0), {para: opts.p || 0}); }
  await R.render(ch);
  if (opts.p != null || p) R.scrollToPara(p, 'auto'); else if (E.ch === ch && E.cur) R.sync(true, true); else scrollTo(0, 0);
  if (opts.find) R.flashFind(opts.p, opts.find);
  R.mini(); R.loop();
};
R.leave = () => { R.active = false; cancelAnimationFrame(R.raf); R.saveRead(true); $('#selbar').hidden = true; $('#follow').hidden = true; document.body.classList.remove('full'); };
R.render = async ch => {
  const b = E.book; R.ch = ch; R.rec = await E.rec(ch); R.lastWord = -1; R.lastPara = -1;
  const t = b.chapters[ch].t, paras = R.rec.paras;
  // when the chapter's own first line is its heading, style that line instead of repeating the title
  const p0 = (paras[0] || '').toLowerCase(), tl = t.toLowerCase();
  const firstIsHead = p0.length < 90 && !!p0 && (tl.includes(p0) || p0.includes(tl) || T.isHeading(paras[0]));
  page.innerHTML = (firstIsHead ? '' : `<h2 class="ct">${esc(t)}</h2>`) + paras.map((p, i) => `<p data-i="${i}"${i === 0 && firstIsHead ? ' class="ph"' : ''}>${esc(p)}</p>`).join('')
    + `<div class="nav">${ch > 0 ? `<button class="btn" data-goch="${ch - 1}">‹ Previous chapter</button>` : '<span></span>'}${ch + 1 < b.chapters.length ? `<button class="btn pri" data-goch="${ch + 1}">Next chapter ›</button>` : '<span class="mute">The end</span>'}</div>`;
  $('#rTitle').textContent = `${ch + 1}. ${t}`;
  R.paint();
};
R.paraEl = i => page.querySelector(`p[data-i="${i}"]`);
R.scrollToPara = (i, behavior = 'smooth') => { const el = R.paraEl(i); if (!el) return; const y = el.getBoundingClientRect().top + scrollY - 70; scrollTo({top: Math.max(0, y), behavior}); };
R.goto = async (ch, p, find) => { if (ch !== R.ch) await R.render(ch); R.follow = false; if (E.playing) $('#follow').hidden = false; R.scrollToPara(p, 'auto'); if (find) R.flashFind(p, find); R.saveRead(true); };

/* ---------- highlights & bookmarks ---------- */
const rangeFor = (el, s, e) => { const tn = el?.firstChild; if (!tn) return null; const L = tn.length, r = document.createRange(); r.setStart(tn, Math.min(s, L)); r.setEnd(tn, Math.min(Math.max(s, e), L)); return r; };
R.paint = () => {
  $$('#page p.bm').forEach(p => p.classList.remove('bm'));
  for (const n of R.notes) if (n.type === 'bm' && n.ch === R.ch) R.paraEl(n.p)?.classList.add('bm');
  if (!HL) return;
  for (const c of [...Object.keys(COLORS), 'note']) {
    const rs = R.notes.filter(n => n.type === 'hl' && n.ch === R.ch && (n.color || 'note') === c).map(n => rangeFor(R.paraEl(n.p), n.s, n.e)).filter(Boolean);
    rs.length ? HL.set('hl-' + c, new Highlight(...rs)) : HL.delete('hl-' + c);
  }
};
R.flashFind = (p, {off, len}) => { if (!HL) return; const r = rangeFor(R.paraEl(p), off, off + len); if (r) { HL.set('nn-find', new Highlight(r)); setTimeout(() => HL.delete('nn-find'), 4000); } };
const saveNote = async n => { await DB.put('notes', n, `${E.book.id}|${n.type}|${n.id}`); const i = R.notes.findIndex(x => x.id === n.id); i >= 0 ? R.notes[i] = n : R.notes.push(n); R.paint(); };
const delNote = async n => { await DB.del('notes', `${E.book.id}|${n.type}|${n.id}`); R.notes = R.notes.filter(x => x.id !== n.id); R.paint(); };
R.noteEditor = n => {
  const b = U.sheet(`<h2>${n.note ? 'Edit note' : 'Add note'}</h2><q style="display:block;font-family:var(--rf);border-left:3px solid var(--acc);padding-left:10px;margin-bottom:12px">${esc((n.text || '').slice(0, 300))}</q>
    <textarea id="nText" placeholder="Your note">${esc(n.note || '')}</textarea>
    <div class="row" style="margin-top:12px"><button class="btn pri" id="nSave" style="flex:1">Save</button>${R.notes.some(x => x.id === n.id) ? '<button class="btn" id="nDel" style="color:var(--bad)">Delete</button>' : ''}</div>`);
  b.querySelector('#nSave').onclick = async () => { n.note = $('#nText').value.trim(); await saveNote(n); U.closeSheet(); toast('Saved.', 'ok'); };
  b.querySelector('#nDel') && (b.querySelector('#nDel').onclick = async () => { await delNote(n); U.closeSheet(); });
  setTimeout(() => $('#nText')?.focus(), 250);
};

/* ---------- text selection → highlight ---------- */
const selInfo = () => {
  const sel = getSelection(); if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0); if (!page.contains(r.commonAncestorContainer)) return null;
  const pos = (node, off) => { const p = (node.nodeType === 3 ? node.parentElement : node).closest('p[data-i]'); if (!p) return null; return [+p.dataset.i, node.nodeType === 3 ? off : (off > 0 ? p.textContent.length : 0)]; };
  const a = pos(r.startContainer, r.startOffset), z = pos(r.endContainer, r.endOffset);
  if (!a || !z) return null;
  const out = [];
  for (let i = a[0]; i <= z[0]; i++) { const txt = R.rec.paras[i]; const s = i === a[0] ? a[1] : 0, e = i === z[0] ? z[1] : txt.length; if (e > s) out.push({p: i, s, e, text: txt.slice(s, e)}); }
  return out.length ? out : null;
};
let selT;
document.addEventListener('selectionchange', () => { clearTimeout(selT); selT = setTimeout(() => { if (U.view === 'reader') $('#selbar').hidden = !selInfo(); }, 120); });
$('#selbar').addEventListener('click', async e => {
  const x = e.target.closest('[data-hl]'); if (!x) return;
  const segs = selInfo(); if (!segs) return; const group = uid('g');
  const notes = segs.map(s => ({id: uid('n'), group, type: 'hl', ch: R.ch, p: s.p, s: s.s, e: s.e, text: s.text, color: x.dataset.hl === 'note' ? 'note' : x.dataset.hl, note: '', at: Date.now()}));
  getSelection().removeAllRanges(); $('#selbar').hidden = true;
  if (x.dataset.hl === 'note') { const n = notes[0]; n.text = segs.map(s => s.text).join(' '); n.e = segs[0].e; return R.noteEditor(n); }
  for (const n of notes) await saveNote(n);
});

/* ---------- tapping a paragraph ---------- */
page.addEventListener('click', async e => {
  const g = e.target.closest('[data-goch]');
  if (g) { const ch = +g.dataset.goch; if (E.playing) { R.follow = true; $('#follow').hidden = true; E.go(ch, 0); } else { await E.go(ch, 0); await R.render(ch); scrollTo(0, 0); R.saveRead(true); } return; }
  const sel = getSelection(); if (sel && !sel.isCollapsed) return;
  const p = e.target.closest('p[data-i]'); if (!p) return;
  if (document.body.classList.contains('full')) { document.body.classList.remove('full'); return; }
  R.paraMenu(+p.dataset.i);
});
R.paraMenu = i => {
  const b = E.book, text = R.rec.paras[i], bm = R.notes.find(n => n.type === 'bm' && n.ch === R.ch && n.p === i);
  const hls = R.notes.filter(n => n.type === 'hl' && n.ch === R.ch && n.p === i);
  const s = U.sheet(`<p class="mute small" style="font-family:var(--rf);font-size:15px;margin-bottom:14px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden">${esc(text)}</p>
    <div class="list">
      <button class="li" data-a="play">▶&nbsp; Play from here</button>
      <button class="li" data-a="bm">${bm ? 'Remove bookmark' : 'Bookmark this paragraph'}</button>
      <button class="li" data-a="note">Add a note</button>
      ${hls.map(h => `<button class="li" data-a="hl" data-id="${esc(h.id)}">${h.note ? 'Edit note' : 'Note on highlight'}: “${esc(h.text.slice(0, 40))}…”</button><button class="li" data-a="unhl" data-id="${esc(h.id)}" style="color:var(--bad)">Remove highlight</button>`).join('')}
      <button class="li" data-a="copy">Copy paragraph</button>
      <button class="li" data-a="regen">Regenerate narration for this passage</button>
    </div>`);
  s.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'play') { U.closeSheet(); const k = E.partOfPara(R.rec, i); R.follow = true; $('#follow').hidden = true; E.playing = true; await E.go(R.ch, k, {para: i}); }
    if (a === 'bm') { bm ? await delNote(bm) : await saveNote({id: uid('n'), type: 'bm', ch: R.ch, p: i, text: text.slice(0, 300), note: '', at: Date.now()}); U.closeSheet(); toast(bm ? 'Bookmark removed.' : 'Bookmarked.', 'ok'); }
    if (a === 'note') R.noteEditor({id: uid('n'), type: 'hl', ch: R.ch, p: i, s: 0, e: text.length, text, color: 'note', note: '', at: Date.now()});
    if (a === 'hl') R.noteEditor(R.notes.find(n => n.id === e.target.closest('[data-id]').dataset.id));
    if (a === 'unhl') { const n = R.notes.find(x => x.id === e.target.closest('[data-id]').dataset.id); if (n) await delNote(n); U.closeSheet(); }
    if (a === 'copy') { try { await navigator.clipboard.writeText(text); toast('Copied.', 'ok'); } catch { toast('Copy isn\'t allowed here. Select the text instead.'); } U.closeSheet(); }
    if (a === 'regen') {
      if (!E.narrator()) { U.closeSheet(); return toast('Choose a narrator first.'); }
      const k = E.partOfPara(R.rec, i), ks = [...new Set(R.rec.plan.map((sl, j) => sl.some(x => x[0] === i) ? j : -1).filter(j => j >= 0))];
      if (!await U.confirm('Regenerate this passage?', `The narration for this paragraph${ks.length > 1 || R.rec.plan[k].length > 1 ? ' and the text around it' : ''} will be made again with the current narrator. This uses ElevenLabs credits.`, 'Regenerate', false)) return;
      await E.regenerate(R.ch, ks); toast('This passage will be narrated again when you play it.', 'ok');
      if (!E.playing) { E.playing = true; await E.go(R.ch, ks[0], {para: i}); }
    }
  };
};

/* ---------- live sync ---------- */
R.sync = (force, jump) => {
  if (!R.active) return;
  const c = E.cur;
  if (!c || c.ch !== R.ch || !c.a.wt?.length) { if (R.lastPara >= 0 && (!c || c.ch !== R.ch)) { R.paraEl(R.lastPara)?.classList.remove('cur'); R.lastPara = -1; HL?.delete('nn-word'); } return; }
  const ms = audio.currentTime * 1000; let i = T.wordAt(c.a.wt, ms); if (i < 0) i = 0;
  if (i === R.lastWord && !force) return; R.lastWord = i;
  const [p, co] = T.locate(c.slices, c.offs, c.a.wo[i]);
  if (p !== R.lastPara) { R.paraEl(R.lastPara)?.classList.remove('cur'); R.paraEl(p)?.classList.add('cur'); }
  const el = R.paraEl(p); let rect = null;
  if (HL && c.a.exact) { const r = rangeFor(el, co, co + c.a.wl[i]); if (r) { HL.set('nn-word', new Highlight(r)); rect = r.getBoundingClientRect(); } } else HL?.delete('nn-word');
  const changed = p !== R.lastPara; R.lastPara = p;
  if (R.follow && el && (changed || jump || rect)) {
    const box = rect && rect.height ? rect : el.getBoundingClientRect(), top = box.top, h = innerHeight;
    if (jump || top < h * 0.12 || top > h * 0.62) scrollTo({top: Math.max(0, top + scrollY - h * 0.3), behavior: jump ? 'auto' : 'smooth'});
  }
};
R.loop = () => { cancelAnimationFrame(R.raf); const f = () => { if (!R.active) return; if (E.playing) R.sync(); R.raf = requestAnimationFrame(f); }; R.raf = requestAnimationFrame(f); };
on('tick', () => { if (R.active && !E.playing) R.sync(); R.mini(); R.playerTick(); });
on('np', async () => {
  if (R.active && E.cur && R.follow && E.cur.ch !== R.ch) { await R.render(E.cur.ch); R.sync(true, true); }
  else if (R.active) R.sync(true);
  R.mini(); R.playerRefresh();
});
on('state', () => { R.mini(); R.playerRefresh(); });
on('status', () => { R.mini(); R.playerRefresh(); });
on('sleep', () => R.playerRefresh());
on('book', () => { R.ch = -1; });

// manual scrolling pauses auto-follow until "Back to narration"
const userScroll = () => { R.lastTouch = Date.now(); if (U.view === 'reader' && E.playing && R.follow) { R.follow = false; $('#follow').hidden = false; } };
addEventListener('touchmove', userScroll, {passive: true});
addEventListener('wheel', userScroll, {passive: true});
addEventListener('touchstart', () => { R.lastTouch = Date.now(); }, {passive: true});
$('#follow').onclick = async () => { R.follow = true; $('#follow').hidden = true; if (E.cur && E.cur.ch !== R.ch) await R.render(E.cur.ch); R.lastPara = -1; R.sync(true, true); };
let readT;
R.saveRead = force => {
  if (!E.book || R.ch < 0) return; clearTimeout(readT);
  readT = setTimeout(() => {
    const ps = $$('#page p[data-i]'); const top = 64; let p = 0;
    for (const el of ps) { if (el.getBoundingClientRect().bottom > top) { p = +el.dataset.i; break; } }
    E.book.read = {ch: R.ch, p}; E.saveBook();
  }, force ? 0 : 800);
};
addEventListener('scroll', () => { if (R.active) R.saveRead(); }, {passive: true});
setInterval(() => { if (R.active && document.visibilityState === 'visible' && !E.playing && Date.now() - R.lastTouch < 60000) NN.addStat('r', 5); }, 5000);

/* ---------- top bar ---------- */
$('#rBack').onclick = () => U.show('book', {id: E.book.id});
$('#rAa').onclick = R.appearance;
$('#rFull').onclick = () => { document.body.classList.add('full'); toast('Tap a paragraph or the corner button to show controls.', 'ok'); };
$('#exitFull').onclick = () => document.body.classList.remove('full');
$('#rToc').onclick = () => R.contents('chapters');
$('#rFind').onclick = () => R.search();

/* ---------- contents, bookmarks, notes ---------- */
R.contents = (tab, around) => {
  const b = E.book, cps = b.cps || CPS;
  let body = '';
  if (tab === 'chapters') {
    const c = around ?? R.ch, from = Math.max(0, c - 40), to = Math.min(b.chapters.length, c + 60);
    if (from > 0) body += `<button class="chapRow" data-around="${Math.max(0, from - 100)}">↑ Earlier chapters</button>`;
    for (let i = from; i < to; i++) body += `<button class="chapRow ${i === R.ch ? 'cur' : ''}" data-ch="${i}"><span>${i + 1}. ${esc(b.chapters[i].t)}</span><span class="mute small">${fmtDur(b.chapters[i].n / cps)}</span></button>`;
    if (to < b.chapters.length) body += `<button class="chapRow" data-around="${to + 40}">↓ Later chapters</button>`;
  } else {
    const list = R.notes.filter(n => tab === 'bookmarks' ? n.type === 'bm' : n.type === 'hl').sort((x, y) => x.ch - y.ch || x.p - y.p || x.s - y.s);
    body = list.map(n => `<div class="note"><button class="li" data-jump="${n.ch}:${n.p}" style="display:block;padding:0"><div class="mute small">${esc(b.chapters[n.ch]?.t || '')}</div><q style="--hc:${COLORS[n.color] || 'var(--acc)'}">${esc((n.text || '').slice(0, 200))}</q>${n.note ? `<div style="margin-top:6px">${esc(n.note)}</div>` : ''}</button></div>`).join('')
      || `<p class="empty">${tab === 'bookmarks' ? 'No bookmarks yet. Tap a paragraph to add one.' : 'No highlights yet. Select text to highlight it or add a note.'}</p>`;
  }
  const s = U.sheet(`<div class="seg" style="margin-bottom:12px"><button data-tab="chapters" class="${tab === 'chapters' ? 'on' : ''}">Chapters</button><button data-tab="bookmarks" class="${tab === 'bookmarks' ? 'on' : ''}">Bookmarks</button><button data-tab="notes" class="${tab === 'notes' ? 'on' : ''}">Highlights</button></div><div>${body}</div>`);
  s.onclick = async e => {
    const t = e.target.closest('[data-tab]'); if (t) return R.contents(t.dataset.tab);
    const a = e.target.closest('[data-around]'); if (a) return R.contents('chapters', +a.dataset.around);
    const c = e.target.closest('[data-ch]');
    if (c) { U.closeSheet(); const ch = +c.dataset.ch; if (E.playing) { R.follow = true; E.go(ch, 0); } else { await E.go(ch, 0); await R.render(ch); scrollTo(0, 0); R.saveRead(true); } return; }
    const j = e.target.closest('[data-jump]'); if (j) { U.closeSheet(); const [ch, p] = j.dataset.jump.split(':').map(Number); R.goto(ch, p); }
  };
  if (tab === 'chapters') setTimeout(() => s.querySelector('.cur')?.scrollIntoView({block: 'center'}), 50);
};

/* ---------- search in book ---------- */
let searchGen = 0;
R.search = () => {
  const s = U.sheet(`<h2>Search this book</h2><form id="fForm" class="row" style="flex-wrap:nowrap"><input type="search" id="fQ" placeholder="Word or phrase" enterkeyhint="search"><button class="btn pri">Search</button></form><p class="mute small" id="fStat" style="margin:10px 0"></p><div id="fRes"></div>`, () => { searchGen++; });
  setTimeout(() => $('#fQ')?.focus(), 250);
  s.querySelector('#fForm').onsubmit = async e => {
    e.preventDefault(); const q = $('#fQ').value.trim(); if (q.length < 2) return;
    const g = ++searchGen, b = E.book, ql = q.toLowerCase(), res = []; $('#fRes').innerHTML = '';
    for (let ch = 0; ch < b.chapters.length && res.length < 300; ch++) {
      if (g !== searchGen) return;
      const r = E.recs.get(ch) || await DB.get('chapters', K.ch(b.id, ch)); if (!r) continue;
      r.paras.forEach((p, i) => { let o = p.toLowerCase().indexOf(ql); while (o >= 0 && res.length < 300) { res.push({ch, p: i, off: o, snip: p.slice(Math.max(0, o - 50), o + q.length + 70), at: Math.min(50, o)}); o = p.toLowerCase().indexOf(ql, o + ql.length); } });
      if (ch % 20 === 0) { $('#fStat').textContent = `Searching chapter ${ch + 1} of ${b.chapters.length}… ${res.length} found`; await NN.sleep(0); }
    }
    if (g !== searchGen) return;
    $('#fStat').textContent = res.length ? `${res.length}${res.length >= 300 ? '+' : ''} results` : 'No matches.';
    $('#fRes').innerHTML = res.map((r, k) => `<button class="li" data-k="${k}" style="display:block;border-bottom:1px solid var(--line)"><div class="mute small">${esc(b.chapters[r.ch].t)}</div><div style="font-family:var(--rf)">${r.at === 50 ? '…' : ''}${esc(r.snip.slice(0, r.at))}<mark>${esc(r.snip.slice(r.at, r.at + q.length))}</mark>${esc(r.snip.slice(r.at + q.length))}…</div></button>`).join('');
    $('#fRes').onclick = ev => { const x = ev.target.closest('[data-k]'); if (!x) return; const r = res[+x.dataset.k]; U.closeSheet(); R.goto(r.ch, r.p, {off: r.off, len: q.length}); };
  };
};

/* ---------- mini player ---------- */
let miniCoverFor = '';
R.mini = () => {
  const b = E.book; if (!b) return;
  if (miniCoverFor !== b.id) { miniCoverFor = b.id; U.coverUrl(b).then(u => { $('#miniCover').innerHTML = U.cover(b, u); }); }
  $('#miniT').textContent = b.chapters[E.ch]?.t || b.title;
  const pr = E.progress();
  $('#miniS').textContent = E.status && E.statusKind !== '' ? E.status : E.status || (pr ? `${b.title} · ${fmtDur(pr.chLeft)} left in chapter` : b.title);
  $('#miniS').style.color = E.statusKind === 'bad' ? 'var(--bad)' : E.statusKind === 'warn' ? 'var(--warn)' : '';
  $('#miniPlay').innerHTML = E.playing ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>' : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  $('#miniPlay').setAttribute('aria-label', E.playing ? 'Pause' : 'Play');
  if (pr) $('#miniBar i').style.width = (Math.min(1, pr.chDone / (pr.chTotal || 1)) * 100).toFixed(1) + '%';
};
$('#miniPlay').onclick = () => { if (!E.playing) { R.follow = S.player.follow; $('#follow').hidden = true; } E.toggle(); };
$('#miniBack').onclick = () => E.seek(-S.player.skip);
$('#miniText').onclick = () => R.player();

/* ---------- full player ---------- */
let playerOpen = false;
R.player = async () => {
  const b = E.book; if (!b) return; playerOpen = true;
  const u = await U.coverUrl(b), n = E.narrator();
  const s = U.sheet(`<style>#pl .ctl{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;align-items:center;justify-items:center;margin:14px 0}#pl .ctl .icon svg{width:28px;height:28px}#plPlay{width:72px;height:72px;border-radius:50%;background:var(--acc)!important;color:#fff}#plPlay svg{width:34px!important;height:34px!important}</style>
  <div id="pl">
    <div style="width:150px;margin:6px auto 16px">${U.cover(b, u)}</div>
    <div style="text-align:center"><h2 style="margin:0" id="plCh"></h2><div class="mute" style="margin-top:4px">${esc(b.title)} · ${esc(n?.name || 'No narrator')}</div></div>
    <input type="range" id="plPos" min="0" max="1000" value="0" aria-label="Position in chapter" style="margin-top:16px">
    <div class="row between mute small"><span id="plEl">0:00</span><span id="plRem"></span></div>
    <div class="ctl">
      <button class="icon" id="plPrev" aria-label="Previous chapter"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2v14H6zM20 5v14L9 12z"/></svg></button>
      <button class="icon" id="plBack" aria-label="Back ${S.player.skip} seconds"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 12a8 8 0 1 0 3-6.2M4 4v4h4"/><text x="8.3" y="15.4" font-size="6.5" fill="currentColor" stroke="none" font-family="Inter">${S.player.skip}</text></svg></button>
      <button class="icon" id="plPlay" aria-label="Play"></button>
      <button class="icon" id="plFwd" aria-label="Forward ${S.player.skip} seconds"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20 12a8 8 0 1 1-3-6.2M20 4v4h-4"/><text x="8.3" y="15.4" font-size="6.5" fill="currentColor" stroke="none" font-family="Inter">${S.player.skip}</text></svg></button>
      <button class="icon" id="plNext" aria-label="Next chapter"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 5h2v14h-2zM4 5v14l11-7z"/></svg></button>
    </div>
    <div class="row" style="justify-content:center">
      <select id="plRate" style="width:auto" aria-label="Speed">${SPEEDS.map(v => `<option value="${v}" ${v === S.player.rate ? 'selected' : ''}>${v}×</option>`).join('')}</select>
      <button class="btn" id="plSleep"></button>
      <button class="btn" id="plToc">Chapters</button>
    </div>
    <p id="plStatus" class="small" style="text-align:center;min-height:20px;margin-top:12px"></p>
    <p id="plBook" class="mute small" style="text-align:center"></p>
    <div class="switch"><span>Continue to next chapter</span><input type="checkbox" id="plAuto" ${S.player.autoNext ? 'checked' : ''}></div>
    <div class="row"><button class="btn" id="plGen" style="flex:1">Prepare whole chapter</button><button class="btn" id="plOpen" style="flex:1">Open text</button></div>
  </div>`, () => { playerOpen = false; });
  s.querySelector('#plPlay').onclick = () => E.toggle();
  s.querySelector('#plBack').onclick = () => E.seek(-S.player.skip);
  s.querySelector('#plFwd').onclick = () => E.seek(S.player.skip);
  s.querySelector('#plPrev').onclick = () => { if (E.cur && audio.currentTime > 5 && E.part === 0) audio.currentTime = 0; else if (E.ch > 0) E.go(E.ch - 1, 0); };
  s.querySelector('#plNext').onclick = () => { if (E.ch + 1 < b.chapters.length) E.go(E.ch + 1, 0); };
  s.querySelector('#plRate').onchange = e => { S.player.rate = +e.target.value; audio.playbackRate = S.player.rate; NN.saveS(); R.playerRefresh(); };
  s.querySelector('#plSleep').onclick = R.sleepMenu;
  s.querySelector('#plToc').onclick = () => { if (U.view !== 'reader') U.show('reader'); R.contents('chapters'); };
  s.querySelector('#plOpen').onclick = () => { U.closeSheet(); if (U.view !== 'reader') U.show('reader'); else { R.follow = true; $('#follow').hidden = true; R.sync(true, true); } };
  s.querySelector('#plAuto').onchange = e => { S.player.autoNext = e.target.checked; NN.saveS(); };
  s.querySelector('#plGen').onclick = async e => {
    const btn = e.target; btn.disabled = true;
    try { await E.generateChapter(E.ch, (k, n) => { btn.textContent = `Preparing ${k + 1} of ${n}…`; }); toast('This chapter is ready, even offline.', 'ok'); }
    catch (err) { if (!err.cancelled) toast(err.message); }
    finally { btn.disabled = false; btn.textContent = 'Prepare whole chapter'; }
  };
  // dragging the slider jumps within the chapter
  s.querySelector('#plPos').onchange = async e => {
    const r = await E.rec(E.ch), total = b.chapters[E.ch].n, target = +e.target.value / 1000 * total;
    let acc = 0, k = 0; for (; k < r.plan.length; k++) { const n = r.plan[k].reduce((x, [, a, z]) => x + z - a, 0); if (acc + n > target) break; acc += n; }
    k = Math.min(k, r.plan.length - 1);
    const frac = (target - acc) / Math.max(1, r.plan[k].reduce((x, [, a, z]) => x + z - a, 0));
    if (k === E.part && E.cur && audio.duration) { audio.currentTime = frac * audio.duration; return; }
    const est = frac * r.plan[k].reduce((x, [, a, z]) => x + z - a, 0) / E.cps();
    if (E.playing) E.go(E.ch, k, {t: est}); else { await E.go(E.ch, k); E.startT = est; R.playerRefresh(); }
  };
  R.playerRefresh();
};
R.playerTick = () => {
  if (!playerOpen) return; const pr = E.progress(); if (!pr) return;
  const pos = $('#plPos'); if (pos && document.activeElement !== pos) pos.value = Math.round(Math.min(1, pr.chDone / (pr.chTotal || 1)) * 1000);
  $('#plEl') && ($('#plEl').textContent = fmtClock(pr.chDone));
  $('#plRem') && ($('#plRem').textContent = '−' + fmtClock(pr.chLeft));
  $('#plBook') && ($('#plBook').textContent = `About ${fmtDur(pr.bookLeft)} left in the book · ${Math.round(pr.pct * 100)}%`);
};
R.playerRefresh = () => {
  if (!playerOpen || !$('#pl')) return;
  $('#plCh').textContent = E.book.chapters[E.ch]?.t || '';
  $('#plPlay').innerHTML = E.playing ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>' : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  $('#plSleep').textContent = !E.sleep ? 'Sleep timer' : E.sleep.mode === 'chapter' ? 'Sleep: end of chapter' : `Sleep: ${Math.max(1, Math.ceil((E.sleep.until - Date.now()) / 60000))} min`;
  const st = $('#plStatus'); st.textContent = E.status || (E.ready ? `About ${E.ready} min of narration ready ahead` : '');
  st.style.color = E.statusKind === 'bad' ? 'var(--bad)' : E.statusKind === 'warn' ? 'var(--warn)' : 'var(--mute)';
  R.playerTick();
};
on('buffer', () => R.playerRefresh());
setInterval(() => { if (playerOpen && E.sleep) R.playerRefresh(); }, 15000);
R.sleepMenu = () => {
  const s = U.sheet(`<h2>Sleep timer</h2><div class="list">${[[5, '5 minutes'], [10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], ['chapter', 'End of this chapter'], [0, 'Turn off']].map(([v, l]) => `<button class="li" data-v="${v}">${l}</button>`).join('')}</div>`);
  s.onclick = e => { const x = e.target.closest('[data-v]'); if (!x) return; const v = x.dataset.v; E.setSleep(v === 'chapter' ? 'chapter' : +v || null); toast(v === '0' ? 'Sleep timer off.' : 'Sleep timer set.', 'ok'); R.player(); };
};
})();

/* ===== voices.js ===== */
/* Voices: account voice library, saved narrator profiles, and Voice Design (create a voice from a description). */
'use strict';
(() => {
const NN = window.NN, {$, $$, esc, S, API, U, E, DEF_VS, uid, toast} = NN;
const V = NN.V = {tab: 'profiles'};
const TYPE = {generated: 'Voice Design', cloned: 'Instant clone', professional: 'Professional clone', premade: 'ElevenLabs default', famous: 'Library', high_quality: 'Library'};
let sample;
const play = url => { try { sample?.pause(); sample = new Audio(url); sample.play().catch(() => toast('Couldn\'t play that sample.')); } catch {} };

$('#vTabs').onclick = e => { const b = e.target.closest('[data-t]'); if (b) { V.tab = b.dataset.t; V.render(); } };
V.render = () => {
  $$('#vTabs button').forEach(b => b.classList.toggle('on', b.dataset.t === V.tab));
  ({profiles: V.profiles, library: V.library, create: V.create})[V.tab]();
};
const needKey = () => { if (S.apiKey) return false; $('#vBody').innerHTML = '<div class="card">Add your ElevenLabs API key in <b>Settings</b> first. Your voices will appear here.</div>'; return true; };

/* ---------- narrator profiles ---------- */
V.profiles = () => {
  const list = S.profiles;
  $('#vBody').innerHTML = `<p class="mute" style="margin-bottom:14px">A narrator is a voice plus its settings. Pick one per book, or use different ones for characters.</p>
    <button class="btn pri" id="pNew" style="width:100%">New narrator</button>
    <div style="margin-top:14px">${list.map(p => `<div class="card prof" style="margin-bottom:10px"><div><b style="font-family:Literata,serif;font-size:18px">${esc(p.name)}</b>${p.id === S.defProfile ? ' <span class="tag yes">Default</span>' : ''}<div class="mute small">${esc(p.voiceName || 'Voice ' + p.voiceId)} · ${esc(API.caps(p.modelId).name)}</div></div>
      <div class="row" style="flex-wrap:nowrap"><button class="btn sm" data-edit="${esc(p.id)}">Edit</button></div></div>`).join('') || '<div class="empty">No narrators yet. Tap <b>New narrator</b>, or pick a voice in the Voice library.</div>'}</div>`;
  $('#pNew').onclick = () => V.edit(null);
  $('#vBody').onclick = e => { const x = e.target.closest('[data-edit]'); if (x) V.edit(NN.profile(x.dataset.edit)); };
};

/* ---------- profile editor ---------- */
V.edit = async (p, voiceId) => {
  if (needKey()) return;
  if (!API.voices.length || !API.models.length) { $('#vBody').innerHTML = '<p class="mute">Loading your voices…</p>'; try { await API.loadModels(); await API.loadVoices(); } catch (e) { toast('Couldn\'t load voices: ' + e.message); return V.profiles(); } }
  const isNew = !p;
  const d = p ? JSON.parse(JSON.stringify(p)) : {id: uid('p'), name: '', voiceId: voiceId || '', voiceName: '', modelId: S.model, vs: {...DEF_VS}, tag: ''};
  if (voiceId) { d.voiceId = voiceId; d.voiceName = API.voice(voiceId)?.name || ''; if (!d.name) d.name = d.voiceName.split(' - ')[0]; }
  const voices = [...API.voices].sort((a, b) => (S.favorites.includes(b.voice_id) - S.favorites.includes(a.voice_id)) || a.name.localeCompare(b.name));
  const draw = () => {
    const c = API.caps(d.modelId), v = API.voice(d.voiceId), tuned = v?.high_quality_base_model_ids || [];
    const models = API.models.length ? API.models : [{model_id: d.modelId, name: d.modelId}];
    const sl = (k, l, mn, mx, st, hint) => `<label class="f" for="e-${k}">${l} <span id="ev-${k}">${(+d.vs[k]).toFixed(2)}</span></label><input type="range" id="e-${k}" data-k="${k}" min="${mn}" max="${mx}" step="${st}" value="${d.vs[k]}"><div class="mute small">${hint}</div>`;
    $('#vBody').innerHTML = `<button class="btn ghost sm" id="eBack" style="padding-left:0">‹ Narrators</button>
    <h2 style="margin:10px 0 4px">${isNew ? 'New narrator' : 'Edit narrator'}</h2>
    <label class="f" for="eName">Name</label><input type="text" id="eName" value="${esc(d.name)}" placeholder="e.g. Warm storyteller">
    <label class="f" for="eVoice">Voice</label>
    <select id="eVoice"><option value="">Choose a voice</option>${voices.map(x => `<option value="${esc(x.voice_id)}" ${x.voice_id === d.voiceId ? 'selected' : ''}>${S.favorites.includes(x.voice_id) ? '★ ' : ''}${esc(x.name)} · ${esc(TYPE[x.category] || x.category || '')}${x.labels?.gender ? ' · ' + esc(x.labels.gender) : ''}</option>`).join('')}</select>
    ${v?.preview_url ? `<button class="btn sm" id="eSample" style="margin-top:8px">▶ Voice sample</button>` : ''}
    <label class="f" for="eModel">Model</label>
    <select id="eModel">${models.map(m => `<option value="${esc(m.model_id)}" ${m.model_id === d.modelId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
    <div class="row" style="margin-top:8px">${[['Stability', 1], ['Similarity', 1], ['Style', c.style], ['Speed', c.speed], ['Speaker boost', c.boost], ['Delivery tags', c.tags], ['Character voices', c.dialogue]].map(([l, ok]) => `<span class="tag ${ok ? 'yes' : 'no'}">${l}</span>`).join('')}</div>
    <p class="mute small" style="margin-top:6px">${c.known ? `Up to ${c.max.toLocaleString()} characters per request · ${c.langs} languages.` : ''}${tuned.length ? ` This voice is fine-tuned for ${esc(tuned.join(', '))}.` : ''} Pitch can't be changed through ElevenLabs, so it isn't offered.</p>
    ${sl('stability', 'Stability', 0, 1, 0.05, 'Lower is more expressive and emotional. Higher is steadier, which suits long books.')}
    ${sl('similarity', 'Similarity', 0, 1, 0.05, 'How closely it matches the original voice.')}
    ${c.style ? sl('style', 'Style exaggeration', 0, 1, 0.05, 'Adds dramatic flair. Can make long narration less steady.') : ''}
    ${c.speed ? sl('speed', 'Speaking speed', 0.7, 1.2, 0.05, 'Pace of the voice itself. You can also change playback speed while listening.') : ''}
    ${c.boost ? `<div class="switch"><span>Speaker boost</span><input type="checkbox" id="e-boost" ${d.vs.boost ? 'checked' : ''}></div>` : ''}
    ${c.tags ? `<label class="f" for="eTag">Delivery direction (optional)</label><input type="text" id="eTag" value="${esc(d.tag || '')}" placeholder="e.g. calm, warm storytelling"><div class="mute small">Sent as an audio tag at the start of each passage. Leave empty to let the model read the emotion from the text.</div>` : ''}
    <h3 style="margin-top:22px">Preview</h3>
    <textarea id="ePv" style="margin-top:8px">The storm had passed, but the city still held its breath. "You came back," she whispered. "I never really left," he said.</textarea>
    <div class="row" style="margin-top:8px"><button class="btn" id="ePlay">▶ Play preview</button><span class="mute small" id="ePvSt"></span></div>
    <div class="row" style="margin-top:22px"><button class="btn pri" id="eSave" style="flex:1">Save narrator</button>${isNew ? '' : '<button class="btn" id="eDel" style="color:var(--bad)">Delete</button>'}</div>
    ${isNew ? '' : `<button class="btn" id="eDef" style="width:100%;margin-top:10px" ${d.id === S.defProfile ? 'disabled' : ''}>${d.id === S.defProfile ? 'This is your default narrator' : 'Make default for new books'}</button>`}`;
    const body = $('#vBody');
    body.onclick = null;
    $('#eBack').onclick = V.profiles;
    $('#eName').oninput = e => { d.name = e.target.value; };
    $('#eVoice').onchange = e => { d.voiceId = e.target.value; const vv = API.voice(d.voiceId); d.voiceName = vv?.name || ''; if (!d.name.trim() && vv) d.name = vv.name.split(' - ')[0]; draw(); };
    $('#eSample') && ($('#eSample').onclick = () => play(v.preview_url));
    $('#eModel').onchange = e => { d.modelId = e.target.value; draw(); };
    $$('#vBody input[type=range]').forEach(r => r.oninput = () => { d.vs[r.dataset.k] = +r.value; $('#ev-' + r.dataset.k).textContent = (+r.value).toFixed(2); });
    $('#e-boost') && ($('#e-boost').onchange = e => { d.vs.boost = e.target.checked; });
    $('#eTag') && ($('#eTag').oninput = e => { d.tag = e.target.value; });
    $('#ePlay').onclick = async () => {
      if (!d.voiceId) return toast('Choose a voice first.');
      const btn = $('#ePlay'); btn.disabled = true; $('#ePvSt').textContent = 'Making preview…';
      try {
        let txt = $('#ePv').value.trim().slice(0, 800); if (d.tag && c.tags) txt = `[${d.tag.replace(/[\[\]]/g, '')}] ` + txt;
        const blob = await API.preview(d, txt); play(URL.createObjectURL(blob)); $('#ePvSt').textContent = 'Not saved yet.';
      } catch (e) { $('#ePvSt').textContent = ''; toast('Preview failed: ' + e.message); }
      finally { btn.disabled = false; }
    };
    $('#eSave').onclick = async () => {
      if (!d.voiceId) return toast('Choose a voice first.');
      d.name = d.name.trim() || d.voiceName || 'Narrator';
      const i = S.profiles.findIndex(x => x.id === d.id); i >= 0 ? S.profiles[i] = d : S.profiles.push(d);
      if (!S.defProfile) S.defProfile = d.id;
      await NN.saveS(); if (E.playing) E.pump();
      toast(i >= 0 ? 'Narrator updated. New narration uses these settings; existing audio is kept.' : 'Narrator saved.', 'ok'); V.profiles();
    };
    $('#eDel') && ($('#eDel').onclick = async () => {
      if (!await U.confirm('Delete this narrator?', `“${d.name}” will be removed from Narrator. The voice stays on your ElevenLabs account and audio already made is kept.`)) return;
      S.profiles = S.profiles.filter(x => x.id !== d.id); if (S.defProfile === d.id) S.defProfile = S.profiles[0]?.id || null;
      await NN.saveS(); V.profiles();
    });
    $('#eDef') && ($('#eDef').onclick = async () => { S.defProfile = d.id; await NN.saveS(); toast('Default narrator set. Books without their own narrator use it.', 'ok'); draw(); });
  };
  draw(); scrollTo(0, 0);
};

/* ---------- account voice library ---------- */
let vq = '', vf = '', vg = '';
V.library = async () => {
  if (needKey()) return;
  if (!API.voices.length) { $('#vBody').innerHTML = '<p class="mute">Loading your voices…</p>'; try { await API.loadModels(); await API.loadVoices(); } catch (e) { $('#vBody').innerHTML = `<div class="card">Couldn't load voices: ${esc(e.message)}</div>`; return; } }
  const draw = () => {
    const list = API.voices.filter(v => (!vq || (v.name + ' ' + (v.description || '') + ' ' + Object.values(v.labels || {}).join(' ')).toLowerCase().includes(vq))
      && (!vf || (vf === 'fav' ? S.favorites.includes(v.voice_id) : v.category === vf)) && (!vg || (v.labels?.gender || '').toLowerCase() === vg))
      .sort((a, b) => (S.favorites.includes(b.voice_id) - S.favorites.includes(a.voice_id)) || a.name.localeCompare(b.name));
    $('#vList').innerHTML = list.map(v => `<div class="vrow"><div><b>${esc(v.name)}</b><div class="row" style="gap:6px;margin-top:4px"><span class="tag">${esc(TYPE[v.category] || v.category || 'Voice')}</span><span class="mute small">${esc(Object.values(v.labels || {}).slice(0, 4).join(' · '))}</span></div></div>
      <div class="row" style="flex-wrap:nowrap;gap:4px"><button class="icon" data-fav="${esc(v.voice_id)}" aria-label="Favorite" style="color:${S.favorites.includes(v.voice_id) ? 'var(--warn)' : 'var(--mute)'}">★</button>${v.preview_url ? `<button class="icon" data-play="${esc(v.voice_id)}" aria-label="Play sample">▶</button>` : ''}<button class="btn sm" data-use="${esc(v.voice_id)}">Use</button></div></div>`).join('') || '<p class="empty">No voices match.</p>';
  };
  $('#vBody').innerHTML = `<div class="row" style="flex-wrap:nowrap"><input type="search" id="vq" placeholder="Search voices" value="${esc(vq)}"><button class="btn" id="vReload" aria-label="Reload voices">↻</button></div>
    <div class="scrollx" style="margin-top:10px">${[['', 'All'], ['fav', '★ Favorites'], ['generated', 'Voice Design'], ['cloned', 'Instant clones'], ['professional', 'Professional clones'], ['premade', 'Defaults']].map(([k, l]) => `<button class="chip ${vf === k ? 'on' : ''}" data-vf="${k}">${l}</button>`).join('')}</div>
    <div class="scrollx" style="margin-top:8px">${[['', 'Any voice'], ['female', 'Female'], ['male', 'Male']].map(([k, l]) => `<button class="chip ${vg === k ? 'on' : ''}" data-vg="${k}">${l}</button>`).join('')}</div>
    <p class="mute small" style="margin-top:10px">${API.voices.length} voices on your account. Voices you design or clone on ElevenLabs, or create here, appear in this list.</p>
    <div id="vList"></div>`;
  draw();
  $('#vq').oninput = e => { vq = e.target.value.trim().toLowerCase(); draw(); };
  $('#vReload').onclick = async () => { try { await API.loadVoices(); V.library(); toast('Voices updated.', 'ok'); } catch (e) { toast(e.message); } };
  $('#vBody').onclick = e => {
    const f = e.target.closest('[data-vf]'); if (f) { vf = f.dataset.vf; return V.library(); }
    const g = e.target.closest('[data-vg]'); if (g) { vg = g.dataset.vg; return V.library(); }
    const fav = e.target.closest('[data-fav]'); if (fav) { const id = fav.dataset.fav, i = S.favorites.indexOf(id); i < 0 ? S.favorites.push(id) : S.favorites.splice(i, 1); NN.saveS(); return draw(); }
    const p = e.target.closest('[data-play]'); if (p) return play(API.voice(p.dataset.play).preview_url);
    const u = e.target.closest('[data-use]'); if (u) { V.tab = 'profiles'; $$('#vTabs button').forEach(b => b.classList.toggle('on', b.dataset.t === 'profiles')); V.edit(null, u.dataset.use); }
  };
};

/* ---------- create a voice from a description ---------- */
const IDEAS = ['A warm, middle-aged British woman with a gentle, measured voice, perfect for cozy fantasy audiobooks.', 'A deep, gravelly American man in his fifties, calm and confident, like a seasoned detective telling his story.', 'A bright, youthful voice with a light Irish lilt, playful and quick, suited to adventure stories.', 'An elderly storyteller with a soft, slightly raspy voice, slow and wise, reading by a fireplace.'];
V.create = () => {
  if (needKey()) return;
  $('#vBody').innerHTML = `<p class="mute">Describe the voice you want. ElevenLabs creates three options; save the one you like to your account and it becomes a narrator here.</p>
    <label class="f" for="dDesc">Voice description (20 to 1,000 characters)</label>
    <textarea id="dDesc" maxlength="1000" placeholder="Age, gender, accent, tone, pace, and the kind of story it suits"></textarea>
    <div class="scrollx" style="margin-top:8px">${IDEAS.map((t, i) => `<button class="chip" data-idea="${i}">${esc(t.split(',')[0])}</button>`).join('')}</div>
    <label class="f" for="dText">Sample text (optional, 100 to 1,000 characters)</label>
    <textarea id="dText" maxlength="1000" placeholder="Leave empty and ElevenLabs writes a sample that fits the description"></textarea>
    <label class="f" for="dGuide">How closely to follow the description <span id="dGuideV">5</span></label>
    <input type="range" id="dGuide" min="0" max="20" step="1" value="5">
    <div class="mute small">Higher follows your words more strictly but can sound less natural.</div>
    <button class="btn pri" id="dGo" style="width:100%;margin-top:16px">Create voice options</button>
    <p class="mute small" style="margin-top:8px">Uses ElevenLabs credits. Your API key needs Voice Generation access and Voices write access.</p>
    <div id="dRes" style="margin-top:12px"></div>`;
  $('#vBody').onclick = e => { const i = e.target.closest('[data-idea]'); if (i) $('#dDesc').value = IDEAS[+i.dataset.idea]; };
  $('#dGuide').oninput = e => { $('#dGuideV').textContent = e.target.value; };
  $('#dGo').onclick = async () => {
    const desc = $('#dDesc').value.trim(), txt = $('#dText').value.trim();
    if (desc.length < 20) return toast('Describe the voice in at least 20 characters.');
    if (txt && txt.length < 100) return toast('Sample text needs at least 100 characters, or leave it empty.');
    const btn = $('#dGo'); btn.disabled = true; btn.textContent = 'Creating options… (about 20 seconds)';
    try {
      const j = await API.design(desc, {text: txt || undefined, guidance: +$('#dGuide').value});
      const previews = j.previews || [];
      $('#dRes').innerHTML = `<h3>Choose one</h3>${previews.map((p, i) => `<div class="pv"><button class="icon" data-pp="${i}" aria-label="Play option ${i + 1}">▶</button><div><b>Option ${i + 1}</b><div class="mute small">${p.duration_secs ? Math.round(p.duration_secs) + ' seconds' : ''}</div></div><button class="btn sm" data-save="${i}">Save</button></div>`).join('')}`;
      const urls = previews.map(p => URL.createObjectURL(API.b64(p.audio_base_64, p.media_type || 'audio/mpeg')));
      $('#dRes').onclick = async ev => {
        const pp = ev.target.closest('[data-pp]'); if (pp) return play(urls[+pp.dataset.pp]);
        const sv = ev.target.closest('[data-save]'); if (!sv) return;
        const i = +sv.dataset.save;
        const s = U.sheet(`<h2>Save this voice</h2><label class="f" for="dName">Voice name</label><input type="text" id="dName" placeholder="e.g. Fireside storyteller"><button class="btn pri" id="dSave" style="width:100%;margin-top:16px">Save to my ElevenLabs voices</button>`);
        s.querySelector('#dSave').onclick = async () => {
          const name = $('#dName').value.trim() || 'Designed narrator'; const b = $('#dSave'); b.disabled = true; b.textContent = 'Saving…';
          try {
            const v = await API.createVoice(name, desc, previews[i].generated_voice_id);
            await API.loadVoices().catch(() => {});
            const p = {id: uid('p'), name, voiceId: v.voice_id, voiceName: name, modelId: S.model, vs: {...DEF_VS}, tag: ''};
            S.profiles.push(p); if (!S.defProfile) S.defProfile = p.id; await NN.saveS();
            U.closeSheet(); toast(`“${name}” saved to your ElevenLabs account and added as a narrator.`, 'ok');
            V.tab = 'profiles'; V.render();
          } catch (e) { b.disabled = false; b.textContent = 'Save to my ElevenLabs voices'; toast('Couldn\'t save the voice: ' + e.message); }
        };
      };
    } catch (e) { toast('Couldn\'t create voices: ' + e.message); }
    finally { btn.disabled = false; btn.textContent = 'Create voice options'; }
  };
};
})();

/* ===== app.js ===== */
/* Start-up */
'use strict';
(async () => {
const NN = window.NN, {S, E, U, R, API, toast} = NN;
try { await NN.boot(); }
catch (e) { toast('This browser blocked storage. Open Narrator in Safari (not a private tab).'); return; }
await API.init();
R.applyLook();
U.show('library');
if (S.lastBook) { try { await E.open(S.lastBook); } catch {} }
if (S.apiKey && !API.models.length) API.loadModels().catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();

