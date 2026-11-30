# Hath Free

A voice-first job assistant for freelance appliance repair technicians in Bengaluru (washing machines, ACs, fridges, water purifiers). Technicians mix Kannada, Hindi and English in one sentence, work with dirty hands and noisy backgrounds, and use a phone. They tap one big mic button and talk.

Prototype for the Scalar X Wispr Flow Hackathon, Round 2.

## Run it

```bash
docker compose up --build
```

Open http://localhost:3000. The app opens with no `.env` and no keys. Features that need a key show "key not set".

To turn everything on:

```bash
cp .env.example .env     # then paste your keys
docker compose up --build
```

Without Docker: `npm install && npm start` (Node 18+).

## Keys

| Variable | What it does | Without it |
| --- | --- | --- |
| `SARVAM_API_KEY` | Speech-to-text (Sarvam Saaras v3, handles Kannada-Hindi-English mixing) | Falls back to Chrome's built-in recognition (Chrome only, one language at a time, chips shown) |
| `GEMINI_API_KEY` | Understands the command and returns fixed-schema JSON | Shows "Gemini key not set" |

Keys stay on the server. The browser only calls `/api/stt` and `/api/extract`. A small rate limit and daily cap (`RATE_LIMIT_PER_MIN`, `DAILY_CAP`) protect your keys on a public URL.

## How it works

1. Tap the mic, speak, tap again to stop (recording stops by itself at 28 seconds).
2. Sarvam turns the audio into text. With the Chrome fallback, the live transcript shows while you speak.
3. Gemini returns JSON: `intent, customer, appliance, action, date, note, confidence`. Dates are resolved to a real date in Asia/Kolkata.
4. The app reads the result back (text and speech) and asks "Save?". Say "yes" or "haan" to confirm, or speak a correction.
5. On confirm, the card updates (status chip, follow-up date, new timeline line) and the app says "Saved."
6. History questions are answered only from saved data, and the matching card is highlighted.

Four intents: create follow-up, update status, add note, ask history.

## Notes for the mic

- The microphone needs HTTPS on a public URL (localhost works without it).
- Demo data (Mrs. Rao, Mr. Khan, Mrs. Lakshmi) is stored in the browser. "Reset demo" restores it.

## Stack

Node + Express (serves the app and proxies Sarvam and Gemini), plain HTML/CSS/JS, browser text-to-speech.
