import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// A value that is empty or still the .env.example placeholder counts as "not set".
function cleanKey(v) {
  const s = (v || '').trim();
  if (!s || /^your[_-]/i.test(s) || /placeholder/i.test(s)) return '';
  return s;
}

const PORT = Number(process.env.PORT) || 3000;
const SARVAM_API_KEY = cleanKey(process.env.SARVAM_API_KEY);
const GEMINI_API_KEY = cleanKey(process.env.GEMINI_API_KEY);
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const TZ = (process.env.APP_TIMEZONE || 'Asia/Kolkata').trim();
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN) || 20;
const DAILY_CAP = Number(process.env.DAILY_CAP) || 500;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

/* ---------- tiny rate limit + daily cap (protects your keys on a public URL) ---------- */
const hits = new Map();
let dayKey = '';
let dayCount = 0;

function limiter(req, res, next) {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) {
    dayKey = today;
    dayCount = 0;
  }
  if (dayCount >= DAILY_CAP) {
    return res.status(429).json({ error: 'daily limit reached' });
  }
  const ip = req.ip || 'unknown';
  const entry = hits.get(ip);
  if (!entry || now > entry.reset) {
    hits.set(ip, { count: 1, reset: now + 60_000 });
  } else {
    entry.count += 1;
    if (entry.count > RATE_LIMIT_PER_MIN) {
      return res.status(429).json({ error: 'too many requests' });
    }
  }
  dayCount += 1;
  next();
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of hits) if (now > e.reset) hits.delete(ip);
}, 60_000).unref();

/* ---------- config + health ---------- */
app.get('/api/config', (_req, res) => {
  res.json({ sarvam: Boolean(SARVAM_API_KEY), gemini: Boolean(GEMINI_API_KEY) });
});

app.get('/healthz', (_req, res) => res.json({ ok: true }));

/* ---------- speech to text: Sarvam Saaras v3 (REST, up to ~30 s of audio) ---------- */
app.post('/api/stt', limiter, express.raw({ type: '*/*', limit: '6mb' }), async (req, res) => {
  if (!SARVAM_API_KEY) return res.status(503).json({ error: 'key not set' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 1000) {
    return res.status(400).json({ error: 'empty audio' });
  }
  try {
    const form = new FormData();
    form.append('file', new Blob([req.body], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', 'saaras:v3');
    form.append('mode', 'codemix');
    form.append('language_code', 'unknown');
    const r = await fetch('https://api.sarvam.ai/speech-to-text', {
      method: 'POST',
      headers: { 'api-subscription-key': SARVAM_API_KEY },
      body: form,
      signal: AbortSignal.timeout(25_000),
    });
    if (!r.ok) {
      console.error('Sarvam STT error', r.status, (await r.text()).slice(0, 300));
      return res.status(502).json({ error: 'speech service failed' });
    }
    const data = await r.json();
    res.json({ transcript: String(data.transcript || ''), language: data.language_code || null });
  } catch (err) {
    console.error('Sarvam STT exception', err.message);
    res.status(502).json({ error: 'speech service failed' });
  }
});

/* ---------- extraction: Gemini with a fixed JSON schema ---------- */
const INTENTS = ['create_followup', 'update_status', 'add_note', 'ask_history', 'unknown'];

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    intent: { type: 'STRING', enum: INTENTS },
    customer: { type: 'STRING', nullable: true },
    appliance: { type: 'STRING', nullable: true },
    action: { type: 'STRING', nullable: true },
    date: { type: 'STRING', nullable: true },
    note: { type: 'STRING', nullable: true },
    confidence: { type: 'NUMBER' },
  },
  required: ['intent', 'customer', 'appliance', 'action', 'date', 'note', 'confidence'],
  propertyOrdering: ['intent', 'customer', 'appliance', 'action', 'date', 'note', 'confidence'],
};

const SYSTEM_PROMPT = `You are the understanding step of a voice assistant for freelance appliance repair technicians in Bengaluru, India.
The technician speaks a mix of Kannada, Hindi and English, often in one sentence. The text comes from speech recognition, so it may be in native script or Roman letters and may contain mistakes. Work out what they meant and return ONLY the JSON object that matches the schema.

INTENT (pick one):
- create_followup: schedule a follow-up visit or call for a customer.
- update_status: change a job's status.
- add_note: save a note about a job.
- ask_history: ask what is saved about a customer's job (status, follow-up date, notes, last visit).
- unknown: anything else, or the text is not about a job.

FIELDS:
- customer: the customer's name with a title, written in English letters, e.g. "Mrs. Rao". Fix phonetic mistakes by matching the known customers list ("Rao madam", "रॉव", "ರಾವ್" -> "Mrs. Rao"). If the name is clearly not in the list, give it as heard (e.g. "Mr. Sharma"). null if no name was said.
- appliance: one of "Washing machine", "AC", "Fridge", "Water purifier" when it fits. Fix phonetic mistakes ("washing mashin", "vaashing machine", "air conditioner", "एसी", "frij", "refrigerator", "RO", "aquaguard", "purifier"). Otherwise the appliance in simple English. null if not said.
- action: for create_followup, a short phrase for what to do at the visit (e.g. "Bring new drain pump"), or null. For update_status it MUST be exactly one of: "Pending", "In progress", "Needs revisit", "Done" (null if unclear). For ask_history, what they want to know: "follow-up date", "status", "last visit" or "everything". For add_note use null.
- date: a real calendar date as YYYY-MM-DD, resolved with the calendar below. Examples: kal / naale = tomorrow, parso = day after tomorrow, "next Tuesday" = the next Tuesday after today. null when no date was said or the date is vague ("soon", "later", "next week" with no day, "kuch din baad", "swalpa dina"). Never guess a day.
- note: for add_note, the note in simple English (translate if needed). For other intents, extra detail if the technician gave any, else null.
- confidence: 0 to 1, how sure you are that you understood correctly. Use below 0.4 when the text is garbled, nearly empty, or not about a job.

RULES: Never invent details that were not said. Keep customer names and notes faithful. If a previous understanding and a question are given, the new text is a correction or an answer: keep the previous fields unless the new text changes them, and return the full merged result.`;

function todayInfo() {
  const now = new Date();
  const iso = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long' }).format(now);
  return { iso, weekday };
}

function calendarLines(startIso, days = 15) {
  const out = [];
  const base = new Date(`${startIso}T00:00:00Z`);
  for (let i = 0; i < days; i += 1) {
    const d = new Date(base.getTime() + i * 86_400_000);
    const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(d);
    const label = i === 0 ? ' (today)' : i === 1 ? ' (tomorrow)' : '';
    out.push(`${wd} ${d.toISOString().slice(0, 10)}${label}`);
  }
  return out.join('\n');
}

function sanitize(raw) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  let conf = Number(raw.confidence);
  if (!Number.isFinite(conf)) conf = 0;
  conf = Math.min(1, Math.max(0, conf));
  const date = str(raw.date);
  return {
    intent: INTENTS.includes(raw.intent) ? raw.intent : 'unknown',
    customer: str(raw.customer),
    appliance: str(raw.appliance),
    action: str(raw.action),
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
    note: str(raw.note),
    confidence: conf,
  };
}

app.post('/api/extract', limiter, express.json({ limit: '50kb' }), async (req, res) => {
  if (!GEMINI_API_KEY) return res.status(503).json({ error: 'key not set' });
  const { transcript, customers, context } = req.body || {};
  if (typeof transcript !== 'string' || !transcript.trim()) {
    return res.status(400).json({ error: 'missing transcript' });
  }
  const known = Array.isArray(customers)
    ? customers
        .slice(0, 50)
        .map((c) => `- ${String(c.name || '').slice(0, 60)} (${String(c.appliance || '').slice(0, 40)})`)
        .join('\n')
    : '';
  const { iso, weekday } = todayInfo();

  let userText = `Today is ${weekday} ${iso} (${TZ}).\nCalendar:\n${calendarLines(iso)}\n\nKnown customers and their appliances:\n${known || '(none)'}\n\n`;
  if (context && context.previous) {
    userText += `Previous understanding: ${JSON.stringify(context.previous).slice(0, 1500)}\n`;
    userText += `What the app said to the technician: ${String(context.said || '').slice(0, 400)}\n`;
    userText += 'The technician now says (a correction or an answer):\n';
  } else {
    userText += 'The technician says:\n';
  }
  userText += `"""${transcript.slice(0, 1000)}"""`;

  const generationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: RESPONSE_SCHEMA,
  };
  if (/2\.5-flash/.test(GEMINI_MODEL)) generationConfig.thinkingConfig = { thinkingBudget: 0 };

  try {
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: userText }] }],
          generationConfig,
        }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!r.ok) {
      console.error('Gemini error', r.status, (await r.text()).slice(0, 400));
      return res.status(502).json({ error: 'ai service failed' });
    }
    const data = await r.json();
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    res.json(sanitize(JSON.parse(text)));
  } catch (err) {
    console.error('Gemini exception', err.message);
    res.status(502).json({ error: 'ai service failed' });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`Hath Free running on http://localhost:${PORT}`);
  console.log(`Sarvam key: ${SARVAM_API_KEY ? 'set' : 'not set (Chrome fallback)'} | Gemini key: ${GEMINI_API_KEY ? 'set' : 'not set'}`);
});
