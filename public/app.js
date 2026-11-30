'use strict';

/* ============================================================
   Hath Free: voice-first job board for appliance repair technicians
   ============================================================ */

const $ = (s) => document.querySelector(s);
const STATUSES = ['Pending', 'In progress', 'Needs revisit', 'Done'];
const STORE_KEY = 'hathfree.v1';
const TZ = 'Asia/Kolkata';
const MAX_RECORD_MS = 28000;
const MIN_RECORD_MS = 600;

const els = {
  board: $('#board'),
  transcript: $('#transcript'),
  assistant: $('#assistant'),
  actions: $('#actions'),
  mic: $('#mic'),
  micLabel: $('#miclabel'),
  chips: $('#statusChips'),
  langs: $('#langs'),
  reset: $('#reset'),
};

let config = { sarvam: false, gemini: false };
let cards = [];
let pending = null; // { stage: 'confirm' | 'ask', ext, said, cardId }
let noCount = 0;
let lastRetry = null;
let micState = 'idle'; // idle | listening | busy
let chromeLang = 'en-IN';

/* ---------------- dates ---------------- */
function todayISO() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function fmtDate(iso, long) {
  const d = new Date(`${iso}T12:00:00Z`);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC', weekday: long ? 'long' : 'short', day: 'numeric', month: long ? 'long' : 'short',
  }).format(d);
}
function fmtStamp(isoTs) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  }).format(new Date(isoTs));
}

/* ---------------- state ---------------- */
function seed() {
  const t = todayISO();
  const ago = (d, h) => new Date(Date.now() - d * 86400000 - h * 3600000).toISOString();
  return [
    {
      id: 'c1', customer: 'Mrs. Rao', appliance: 'Washing machine', status: 'Pending', followUp: addDays(t, 2),
      history: [
        { ts: ago(3, 2), text: 'Job created: machine not draining' },
        { ts: ago(3, 1), text: 'Note: drain pump may need replacing' },
      ],
    },
    {
      id: 'c2', customer: 'Mr. Khan', appliance: 'AC', status: 'In progress', followUp: addDays(t, 1),
      history: [
        { ts: ago(5, 3), text: 'Job created: AC not cooling' },
        { ts: ago(2, 5), text: 'Status changed to In progress' },
        { ts: ago(2, 4), text: 'Note: gas refilled, compressor check pending' },
      ],
    },
    {
      id: 'c3', customer: 'Mrs. Lakshmi', appliance: 'Water purifier', status: 'Needs revisit', followUp: null,
      history: [
        { ts: ago(7, 2), text: 'Job created: low water flow' },
        { ts: ago(6, 1), text: 'Note: filter changed, still slow, pump may be weak' },
        { ts: ago(6, 0), text: 'Status changed to Needs revisit' },
      ],
    },
  ];
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }
  } catch (e) { /* storage blocked: use in-memory */ }
  return seed();
}
function saveState() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(cards)); } catch (e) { /* ignore */ }
}

/* ---------------- rendering ---------------- */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function cardHTML(c) {
  const hist = [...c.history].reverse();
  const line = (h) => `<li><time>${esc(fmtStamp(h.ts))}</time>${esc(h.text)}</li>`;
  const first = hist.slice(0, 3).map(line).join('');
  const rest = hist.slice(3);
  const more = rest.length
    ? `<details><summary>Show ${rest.length} older</summary><ul class="timeline">${rest.map(line).join('')}</ul></details>`
    : '';
  return `<article class="card" id="${esc(c.id)}">
    <div class="card-top">
      <div><h2 class="cust">${esc(c.customer)}</h2><p class="appl">${esc(c.appliance)}</p></div>
      <span class="status ${esc(c.status.replace(/ /g, '-'))}">${esc(c.status)}</span>
    </div>
    <p class="follow">Follow-up: ${c.followUp ? esc(fmtDate(c.followUp)) : '<span>not set</span>'}</p>
    <ul class="timeline">${first}</ul>${more}
  </article>`;
}
function render() {
  els.board.innerHTML = cards.map(cardHTML).join('');
}
function flash(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1500);
}
function highlight(id) {
  document.querySelectorAll('.card.highlight').forEach((n) => n.classList.remove('highlight'));
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add('highlight');
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  setTimeout(() => el.classList.remove('highlight'), 8000);
}

function renderStatusChips() {
  const chip = (text, warn) => `<span class="chip${warn ? ' warn' : ''}">${esc(text)}</span>`;
  els.chips.innerHTML = [
    config.sarvam ? chip('Speech: Sarvam') : chip('Sarvam: key not set, using Chrome', true),
    config.gemini ? chip('AI: Gemini') : chip('Gemini: key not set', true),
  ].join('');
  els.langs.hidden = config.sarvam;
}

/* ---------------- assistant panel ---------------- */
function speak(text) {
  if (!('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-IN';
    u.rate = 0.95;
    const voices = speechSynthesis.getVoices();
    const v = voices.find((x) => x.lang === 'en-IN') || voices.find((x) => x.lang && x.lang.startsWith('en'));
    if (v) u.voice = v;
    speechSynthesis.speak(u);
  } catch (e) { /* ignore */ }
}
function stopSpeaking() {
  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch (e) { /* ignore */ }
}

function say(text, opts = {}) {
  const { buttons = [], err = false, talk = true } = opts;
  els.assistant.textContent = text;
  els.assistant.classList.toggle('err', err);
  els.actions.innerHTML = '';
  buttons.forEach((b) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${b.cls || ''}`;
    btn.textContent = b.label;
    btn.addEventListener('click', b.onClick);
    els.actions.appendChild(btn);
  });
  if (talk) speak(text);
}
function showTranscript(text, live) {
  els.transcript.classList.toggle('live', Boolean(live));
  els.transcript.innerHTML = text ? `You said: <b>${esc(text)}</b>` : '';
}
function setMic(state) {
  micState = state;
  els.mic.className = state === 'idle' ? '' : state;
  els.micLabel.textContent = state === 'listening' ? 'Listening… tap to stop' : state === 'busy' ? 'Working…' : 'Tap to speak';
  els.mic.setAttribute('aria-label', state === 'listening' ? 'Tap to stop' : 'Tap to speak');
}

/* ---------------- name + appliance matching ---------------- */
const TITLES = /\b(mrs|mr|ms|miss|madam|madame|sir|saar|sar|ji|aunty|uncle|anna|akka|amma|sri|shri|smt)\b\.?/gi;
function norm(s) {
  return (s || '').toLowerCase().replace(TITLES, ' ').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
}
function lev(a, b) {
  const m = a.length; const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= n; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
function sim(a, b) {
  const m = Math.max(a.length, b.length);
  return m ? 1 - lev(a, b) / m : 0;
}
function matchCustomer(name) {
  const n = norm(name);
  const names = [...new Set(cards.map((c) => c.customer))];
  const scored = names.map((x) => {
    const nx = norm(x);
    let s = sim(nx, n);
    if (nx === n) s = 1;
    else if (n.length >= 3 && nx.length >= 3 && (nx.includes(n) || n.includes(nx))) s = Math.max(s, 0.9);
    return { name: x, s };
  }).sort((a, b) => b.s - a.s);
  if (scored[0] && scored[0].s >= 0.8) return { match: scored[0].name };
  return { candidates: scored.slice(0, 2).map((x) => x.name) };
}
function normApp(a) {
  const s = (a || '').toLowerCase().trim();
  if (/^(ac|a\.c\.?|air ?con\w*)$/.test(s)) return 'ac';
  if (/fridge|refrigerator|frij/.test(s)) return 'fridge';
  if (/purifier|^ro$|aquaguard/.test(s)) return 'water purifier';
  if (/wash/.test(s)) return 'washing machine';
  return s;
}
function findTarget(customer, appliance) {
  const mine = cards.filter((c) => c.customer === customer);
  if (!mine.length) return { newJob: true };
  if (appliance) {
    const a = normApp(appliance);
    const hit = mine.find((c) => normApp(c.appliance) === a);
    return hit ? { card: hit } : { newJob: true };
  }
  if (mine.length === 1) return { card: mine[0] };
  return { ask: true, options: mine.map((c) => c.appliance) };
}
function mapStatus(s) {
  const t = (s || '').toLowerCase();
  if (!t) return null;
  if (/revisit|re-visit|come back|visit again/.test(t)) return 'Needs revisit';
  if (/progress|ongoing|started|working/.test(t)) return 'In progress';
  if (/done|complete|finish|closed|fixed/.test(t)) return 'Done';
  if (/pending|waiting|not started/.test(t)) return 'Pending';
  return null;
}

/* ---------------- yes / no ---------------- */
const YES = new Set(['yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'correct', 'right', 'save', 'sure', 'haan', 'han', 'haa', 'ha', 'haanji', 'ji', 'sahi', 'theek', 'thik', 'hai', 'houdu', 'haudu', 'sari', 'sare', 'हाँ', 'हां', 'जी', 'सही', 'ठीक', 'है', 'ಹೌದು', 'ಸರಿ', 'ಹಾ']);
const NO = new Set(['no', 'nope', 'nahi', 'nahin', 'cancel', 'illa', 'illa', 'beda', 'wrong', 'नहीं', 'नही', 'रद्द', 'कैंसिल', 'ಇಲ್ಲ', 'ಬೇಡ']);
function classify(text) {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 3) return 'other';
  if (words.every((w) => YES.has(w))) return 'yes';
  if (words.some((w) => NO.has(w)) && words.every((w) => NO.has(w) || YES.has(w) || w === 'please')) return 'no';
  return 'other';
}

/* ---------------- recording ---------------- */
let stream = null;
let recorder = null;
let chunks = [];
let recStart = 0;
let recTimer = null;
let chromeRec = null;
let chromeFinal = '';
let chromeDone = false;
let usingChrome = false;

function chromeSupported() {
  return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

async function toggleMic() {
  if (micState === 'busy') return;
  stopSpeaking();
  if (micState === 'listening') return stopRecording();
  return startRecording();
}

async function startRecording() {
  usingChrome = !config.sarvam;
  if (usingChrome) return startChrome();
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    return say('This browser cannot record audio. Please open in Chrome.', { err: true, talk: false });
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    return say('Microphone is blocked. Please allow the microphone and tap again.', { err: true, talk: false });
  }
  chunks = [];
  const mt = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
  recorder = new MediaRecorder(stream, mt ? { mimeType: mt } : undefined);
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = onRecorded;
  recStart = Date.now();
  recorder.start();
  setMic('listening');
  showTranscript('', true);
  els.transcript.textContent = 'Listening…';
  recTimer = setTimeout(stopRecording, MAX_RECORD_MS);
}

function stopRecording() {
  clearTimeout(recTimer);
  if (usingChrome) {
    if (chromeRec) { try { chromeRec.stop(); } catch (e) { /* ignore */ } }
    return;
  }
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}

async function onRecorded() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  const dur = Date.now() - recStart;
  const blob = new Blob(chunks, { type: (recorder && recorder.mimeType) || 'audio/webm' });
  setMic('idle');
  if (dur < MIN_RECORD_MS || blob.size < 1500) return couldntHear();
  return transcribeSarvam(blob);
}

async function transcribeSarvam(blob) {
  setMic('busy');
  els.transcript.textContent = 'Listening… working on it';
  lastRetry = () => transcribeSarvam(blob);
  try {
    const wav = await blobToWav16k(blob);
    const r = await fetch('/api/stt', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
    if (!r.ok) throw new Error(`stt ${r.status}`);
    const j = await r.json();
    setMic('idle');
    lastRetry = null;
    return handleTranscript(j.transcript || '');
  } catch (e) {
    setMic('idle');
    return apiFail();
  }
}

/* Chrome built-in recognition (no-key fallback) */
function startChrome() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    return say('Sarvam key not set, and this browser has no built-in speech recognition. Please open in Chrome.', { err: true, talk: false });
  }
  chromeFinal = '';
  chromeDone = false;
  const rec = new SR();
  chromeRec = rec;
  rec.lang = chromeLang;
  rec.interimResults = true;
  rec.continuous = true;
  let failed = null;
  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i += 1) {
      const res = e.results[i];
      if (res.isFinal) chromeFinal += `${res[0].transcript} `;
      else interim += res[0].transcript;
    }
    showTranscript(`${chromeFinal}${interim}`.trim(), true);
  };
  rec.onerror = (e) => { failed = e.error; };
  rec.onend = () => {
    if (chromeDone) return;
    chromeDone = true;
    clearTimeout(recTimer);
    setMic('idle');
    if (failed === 'not-allowed' || failed === 'service-not-allowed') {
      return say('Microphone is blocked. Please allow the microphone and tap again.', { err: true, talk: false });
    }
    if (failed && failed !== 'no-speech' && failed !== 'aborted') return apiFail();
    return handleTranscript(chromeFinal.trim());
  };
  try {
    rec.start();
  } catch (e) {
    return apiFail();
  }
  setMic('listening');
  showTranscript('', true);
  els.transcript.textContent = 'Listening…';
  recTimer = setTimeout(stopRecording, MAX_RECORD_MS);
}

/* audio → 16 kHz mono WAV, so any browser format works */
async function blobToWav16k(blob) {
  const buf = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let audio;
  try { audio = await ctx.decodeAudioData(buf); } finally { if (ctx.close) ctx.close(); }
  const rate = 16000;
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * rate)), rate);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  return encodeWav(rendered.getChannelData(0), rate);
}
function encodeWav(samples, rate) {
  const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const w = (o, s) => { for (let i = 0; i < s.length; i += 1) out.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); out.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
  out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
  w(36, 'data'); out.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out.buffer;
}

/* ---------------- conversation ---------------- */
function couldntHear() {
  say("I couldn't hear that clearly. Please say it again.", { err: true });
}
function apiFail() {
  const buttons = lastRetry ? [{ label: 'Retry', cls: 'primary', onClick: () => { const f = lastRetry; if (f) f(); } }] : [];
  say("Couldn't process. Try again", { err: true, buttons });
}
function discard() {
  pending = null;
  noCount = 0;
  say('Cancelled. Nothing saved.');
}

async function handleTranscript(raw) {
  const text = (raw || '').trim();
  showTranscript(text || '');
  if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 2) return couldntHear();

  const kind = classify(text);
  if (pending) {
    if (pending.stage === 'confirm' && kind === 'yes') { noCount = 0; return doSave(); }
    if (kind === 'no') {
      noCount += 1;
      if (noCount >= 2) return discard();
      return say(pending.stage === 'confirm' ? 'Okay. What should I change?' : 'Okay. Please tell me again.', {
        buttons: [{ label: 'Cancel', onClick: discard }],
      });
    }
  }
  noCount = 0;
  return understand(text);
}

function strip(ext) {
  const o = {};
  ['intent', 'customer', 'appliance', 'action', 'date', 'note', 'confidence'].forEach((k) => { o[k] = ext[k]; });
  return o;
}

async function understand(text) {
  if (!config.gemini) {
    return say('Gemini key not set. I can hear you, but I cannot understand commands yet.', { err: true, talk: false });
  }
  setMic('busy');
  lastRetry = () => understand(text);
  try {
    const context = pending ? { previous: strip(pending.ext), said: pending.said } : null;
    const r = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transcript: text,
        customers: cards.map((c) => ({ name: c.customer, appliance: c.appliance })),
        context,
      }),
    });
    if (!r.ok) throw new Error(`extract ${r.status}`);
    const ext = await r.json();
    // Keep an earlier "new customer" choice when the same name comes back after a question.
    if (pending && pending.ext._newCustomer && ext.customer && norm(ext.customer) === norm(pending.ext.customer)) {
      ext._newCustomer = true;
    }
    setMic('idle');
    lastRetry = null;
    return proceed(ext);
  } catch (e) {
    setMic('idle');
    return apiFail();
  }
}

function ask(ext, question, buttons = []) {
  pending = { stage: 'ask', ext, said: question, cardId: null };
  say(question, { buttons });
}

function proceed(ext) {
  if (ext.confidence < 0.4) return couldntHear();
  if (ext.intent === 'unknown') {
    return say('I can set follow-ups, update status, add notes, or tell you the history. Please say it again.', { err: true });
  }
  if (!ext.customer) return ask(ext, 'Which customer?');

  // customer
  if (!ext._newCustomer && !ext._resolved) {
    const m = matchCustomer(ext.customer);
    if (m.match) {
      ext.customer = m.match;
      ext._resolved = true;
    } else {
      const [a, b] = m.candidates;
      const pick = (name) => () => { ext.customer = name; ext._resolved = true; proceed(ext); };
      const buttons = (m.candidates || []).map((n) => ({ label: n, onClick: pick(n) }));
      if (ext.intent === 'ask_history') {
        pending = null;
        const opts = [a, b].filter(Boolean);
        return say(opts.length ? `I have no saved job for ${ext.customer}. Did you mean ${opts.join(' or ')}?` : `I have no saved job for ${ext.customer}.`, { buttons });
      }
      buttons.push({
        label: `New: ${ext.customer}`,
        cls: 'primary',
        onClick: () => { ext._newCustomer = true; proceed(ext); },
      });
      const opts = [a, b].filter(Boolean);
      return ask(ext, opts.length ? `New customer, or did you mean ${opts.join(' or ')}?` : 'New customer?', buttons);
    }
  }

  // which job (card)
  const target = ext._newCustomer ? { newJob: true } : findTarget(ext.customer, ext.appliance);
  if (target.ask) {
    const buttons = target.options.map((o) => ({ label: o, onClick: () => { ext.appliance = o; proceed(ext); } }));
    return ask(ext, `Which appliance: ${target.options.join(' or ')}?`, buttons);
  }
  if (target.newJob && !ext.appliance) return ask(ext, 'Which appliance?');

  if (ext.intent === 'ask_history') {
    if (!target.card) {
      pending = null;
      return say(`I have no saved ${ext.appliance || 'job'} for ${ext.customer}.`);
    }
    pending = null;
    highlight(target.card.id);
    return say(historyAnswer(target.card, ext.action));
  }

  // intent-specific missing details
  if (ext.intent === 'create_followup') {
    if (!ext.date) return ask(ext, 'Which day?');
    if (ext.date < todayISO()) return ask(ext, 'That day has passed. Which day?');
  }
  if (ext.intent === 'update_status') {
    const st = mapStatus(ext.action);
    if (!st) return ask(ext, 'Which status: Pending, In progress, Needs revisit, or Done?', STATUSES.map((s) => ({ label: s, onClick: () => { ext.action = s; proceed(ext); } })));
    ext.action = st;
    if (ext.date && ext.date < todayISO()) ext.date = null;
  }
  if (ext.intent === 'add_note' && !ext.note) return ask(ext, 'What should the note say?');

  const said = `${readBack(ext, target)} Save?`;
  pending = { stage: 'confirm', ext, said, cardId: target.card ? target.card.id : null };
  say(said, {
    buttons: [
      { label: 'Yes, save', cls: 'yes', onClick: () => { noCount = 0; doSave(); } },
      { label: 'No', onClick: () => { noCount += 1; if (noCount >= 2) discard(); else say('Okay. What should I change?', { buttons: [{ label: 'Cancel', onClick: discard }] }); } },
    ],
  });
}

function readBack(ext, target) {
  const who = `${ext.customer}, ${ext.appliance || (target.card && target.card.appliance) || 'job'}`;
  const isNew = target.newJob ? ' New job.' : '';
  if (ext.intent === 'create_followup') {
    return `Follow-up for ${who}, on ${fmtDate(ext.date, true)}${ext.action ? `: ${ext.action}` : ''}.${isNew}`;
  }
  if (ext.intent === 'update_status') {
    const extra = ext.date ? ` Follow-up on ${fmtDate(ext.date, true)}.` : '';
    return `${who}: status to ${ext.action}.${extra}${isNew}`;
  }
  return `Note for ${who}: ${ext.note}.${isNew}`;
}

function historyAnswer(card, focus) {
  const f = (focus || '').toLowerCase();
  const intro = `${card.customer}, ${card.appliance}.`;
  const status = `Status is ${card.status}.`;
  const follow = card.followUp ? `Follow-up is on ${fmtDate(card.followUp, true)}.` : 'No follow-up is set.';
  if (/follow|date|when/.test(f)) return `${intro} ${follow}`;
  if (/status/.test(f)) return `${intro} ${status}`;
  const last = [...card.history].reverse().slice(0, 3);
  const entries = last.length ? ` Latest: ${last.map((h) => h.text.replace(/\.$/, '')).join('. ')}.` : ' Nothing else is saved yet.';
  return `${intro} ${status} ${follow}${entries}`;
}

function doSave() {
  if (!pending || pending.stage !== 'confirm') return;
  const { ext } = pending;
  const now = new Date().toISOString();
  let card = pending.cardId ? cards.find((c) => c.id === pending.cardId) : null;
  if (!card) {
    card = {
      id: `c${Date.now()}`,
      customer: ext.customer,
      appliance: ext.appliance || 'Appliance',
      status: 'Pending',
      followUp: null,
      history: [{ ts: now, text: 'Job created' }],
    };
    cards.push(card);
  }
  if (ext.intent === 'create_followup') {
    card.followUp = ext.date;
    card.history.push({ ts: now, text: `Follow-up set for ${fmtDate(ext.date)}${ext.action ? `: ${ext.action}` : ''}` });
    if (ext.note) card.history.push({ ts: now, text: `Note: ${ext.note}` });
  } else if (ext.intent === 'update_status') {
    card.status = ext.action;
    card.history.push({ ts: now, text: `Status changed to ${ext.action}` });
    if (ext.date) {
      card.followUp = ext.date;
      card.history.push({ ts: now, text: `Follow-up set for ${fmtDate(ext.date)}` });
    }
    if (ext.note) card.history.push({ ts: now, text: `Note: ${ext.note}` });
  } else if (ext.intent === 'add_note') {
    card.history.push({ ts: now, text: `Note: ${ext.note}` });
  }
  saveState();
  render();
  flash(card.id);
  pending = null;
  noCount = 0;
  say('Saved.');
}

/* ---------------- boot ---------------- */
async function boot() {
  cards = loadState();
  render();
  els.transcript.innerHTML = 'Try saying: <b>"Rao madam washing machine follow-up Friday"</b>';
  try {
    const r = await fetch('/api/config');
    if (r.ok) config = await r.json();
  } catch (e) { /* offline: keys unknown */ }
  renderStatusChips();
  setMic('idle');

  els.mic.addEventListener('click', toggleMic);
  els.reset.addEventListener('click', () => {
    cards = seed();
    saveState();
    pending = null;
    noCount = 0;
    render();
    say('Demo reset.', { talk: false });
  });
  els.langs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lang]');
    if (!b) return;
    chromeLang = b.dataset.lang;
    els.langs.querySelectorAll('.lang').forEach((n) => n.classList.toggle('on', n === b));
  });
  if ('speechSynthesis' in window) speechSynthesis.getVoices();
}

boot();
