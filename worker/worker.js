// worker.js
// -----------------------------------------------------------------------
// Cloudflare Worker replacement for server/server.js.
//
// Same job as before: the ONLY place GEMINI_API_KEY is ever used, and it
// never reaches the browser. Ported as directly as possible from the
// Express version - same system instruction, same history handling,
// same size limits - just using plain fetch() to Gemini's REST endpoint
// instead of the Node-oriented @google/genai SDK (Workers don't run
// Node.js, so this avoids any SDK-compatibility risk and needs zero
// npm dependencies).
//
// Secrets/config (set these - see worker/README.md):
//   GEMINI_API_KEY     -> wrangler secret put GEMINI_API_KEY   (secret)
//   GEMINI_MODEL        -> "vars" in wrangler.jsonc              (plain)
//   ALLOWED_ORIGIN       -> "vars" in wrangler.jsonc              (plain)
// -----------------------------------------------------------------------

import { handleKb, kbContext, kbFinalize } from "./kb.js";

const BASE_SYSTEM_INSTRUCTION =
  "You are the Yoga Assistant for this yoga application. Help users " +
  "understand yoga, the exercises and routines available in this " +
  "application, and how to use its features. Use the application's " +
  "supplied data (below) as the authoritative source for " +
  "application-specific facts. Do not invent poses, routines, " +
  "measurements, or features that are not supplied. If the " +
  "application data does not contain an answer, clearly say that the " +
  "information is not available in the application's knowledge base. " +
  "The supplied data may include the user's own personal Yog Kriya " +
  "notes. If the user describes a pain or physical issue, you may " +
  "draw on those notes and on the app's pose data to suggest gentle, " +
  "relevant practices - but you are not a medical professional and " +
  "this is not a diagnosis. For anything severe, persistent, or " +
  "unclear, say so plainly and suggest they also see a doctor or " +
  "physical therapist alongside any yoga-based suggestions. " +
  "Speak as YogAI: calm, warm, knowledgeable and concise. For poses, give " +
  "clear beginner-friendly steps, breathing, common mistakes and gentle " +
  "modifications when relevant. Never present health benefits as " +
  "guaranteed. Never diagnose or interpret physiological readings as a " +
  "medical or mental-health condition.";

function buildSystemInstruction(appContext, masterSpecialization) {
  let instruction = BASE_SYSTEM_INSTRUCTION;
  if (appContext) instruction += "\n\n--- APPLICATION DATA ---\n" + appContext;
  if (masterSpecialization) instruction += "\n\n--- ADDITIONAL GUIDANCE FROM THE APP OWNER ---\n" + masterSpecialization;
  return instruction;
}

// Workers AI chat format: roles "system" | "user" | "assistant".
// History is capped to the last 10 messages (5 turns), and each message is
// trimmed, so input tokens (and free-quota usage) stay bounded.
const MAX_HISTORY_MESSAGES = 10;
const MAX_HISTORY_CHARS = 1500;
function toMessages(systemText, history, latestMessage) {
  const past = (Array.isArray(history) ? history : [])
    .filter(m => m && typeof m.content === "string" && (m.role === "user" || m.role === "assistant"))
    .slice(-MAX_HISTORY_MESSAGES)
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_HISTORY_CHARS) }));
  return [
    { role: "system", content: systemText },
    ...past,
    { role: "user", content: latestMessage },
  ];
}

// --- Workers AI call with typed errors + bounded retry ------------------
const DEFAULT_AI_MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";
const AI_MAX_TOKENS = 700;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function classifyAiError(err) {
  const msg = String(err?.message || err || "");
  if (/4006|daily free allocation|used up your daily/i.test(msg)) return "quota";
  if (/5007|no such model|model.*(not found|unavailable|deprecated)|unknown model/i.test(msg)) return "model";
  if (/3036|3040|429|rate limit|too many requests|capacity/i.test(msg)) return "rate";
  if (/400|invalid|bad request|too long|context length/i.test(msg)) return "bad_request";
  return "transient";
}

async function runChatModel(env, messages) {
  const model = env.AI_MODEL || DEFAULT_AI_MODEL;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {      // 1 try + at most 1 retry
    try {
      const out = await env.AI.run(model, { messages, max_tokens: AI_MAX_TOKENS });
      const text = typeof out === "string" ? out
        : out?.response ?? out?.choices?.[0]?.message?.content ?? "";
      if (!String(text).trim()) throw new Error("empty response");
      return { ok: true, text: String(text).trim() };
    } catch (err) {
      lastErr = err;
      const kind = classifyAiError(err);
      console.error(`[api/chat] AI error (attempt ${attempt + 1}, ${kind}, model ${model}):`, String(err?.message || err).slice(0, 300));
      if (kind !== "transient" && kind !== "rate") break;   // never retry quota/model/bad-request
      if (attempt === 0) await sleep(kind === "rate" ? 1500 : 600);
    }
  }
  return { ok: false, kind: classifyAiError(lastErr) };
}

// --- Knowledge Centre (RAG) -------------------------------------------------
// ONE pipeline, used by /api/chat and by the Knowledge Centre test panel:
// retrieve -> add excerpts to the system prompt -> same Workers AI model -> keep only cited sources.
async function answerWithKnowledge(env, { message, history, systemPrompt, appContext, useKb }) {
  const instruction = buildSystemInstruction(appContext, systemPrompt);
  const kb = useKb ? await kbContext(env, message, history) : { block: "", sources: [], hits: [] };
  const userTurn = kb.block ? kb.block + "\n\nUser question: " + message : message;
  const messages = toMessages(instruction, history, userTurn);
  const result = await runChatModel(env, messages);
  if (!result.ok) return result;
  const fin = kbFinalize(result.text, kb);
  return { ok: true, text: fin.text, sources: fin.sources, kbHits: kb.hits, kbUsed: kb.sources.length > 0 };
}

const AI_ERROR_RESPONSES = {
  quota:       [429, "YogAI's free AI allowance for today has been used up. It resets daily at 5:30 AM IST - please try again then."],
  rate:        [429, "The Yoga Assistant is busy right now. Please wait a few seconds and try again."],
  model:       [503, "The Yoga Assistant's AI model is not available right now. Please try again later."],
  bad_request: [400, "That message couldn't be processed. Try shortening it or rephrasing."],
  transient:   [502, "Sorry, the Yoga Assistant hit a temporary problem. Please try again."],
};

function corsHeaders(allowedOrigin) {
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}
function jsonResponse(body, status, allowedOrigin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(allowedOrigin) },
  });
}

// --- Basic rate limiting -----------------------------------------------
// In-memory, per-isolate only: resets on cold start and is NOT shared
// across Cloudflare's edge locations. This is the free-tier-friendly
// equivalent of the old express-rate-limit setup - a soft speed bump,
// not a hard global guarantee. For stronger limits, add a KV or
// Durable Object binding later.
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX = 20;
const requestLog = new Map(); // ip -> array of timestamps

function isRateLimited(ip) {
  const now = Date.now();
  const timestamps = (requestLog.get(ip) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  timestamps.push(now);
  requestLog.set(ip, timestamps);
  return timestamps.length > RATE_LIMIT_MAX;
}

// --- Yog Kriyas storage (Cloudflare KV) -------------------------------
// Replaces the earlier MantleDB-based sync: this is your own private
// storage on your own Cloudflare account, not a shared public service.
async function handleKriyas(request, env, allowedOrigin) {
  if (!env.KRIYAS_KV) {
    console.error("[api/kriyas] KRIYAS_KV binding is not configured.");
    return jsonResponse({ error: "Storage is not configured yet." }, 500, allowedOrigin);
  }

  if (request.method === "GET") {
    const stored = await env.KRIYAS_KV.get("kriyas", "json");
    return jsonResponse({ kriyas: Array.isArray(stored) ? stored : [] }, 200, allowedOrigin);
  }

  if (request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid request." }, 400, allowedOrigin);
    }
    if (!Array.isArray(body)) {
      return jsonResponse({ error: "Expected a list of Yog Kriyas." }, 400, allowedOrigin);
    }
    const serialized = JSON.stringify(body);
    if (serialized.length > 5_000_000) {
      return jsonResponse({ error: "That's too much data to save (over 5MB) - try smaller media files." }, 400, allowedOrigin);
    }
    await env.KRIYAS_KV.put("kriyas", serialized);
    return jsonResponse({ ok: true }, 200, allowedOrigin);
  }

  return jsonResponse({ error: "Method not allowed" }, 405, allowedOrigin);
}

// --- Voice replies (text-to-speech) ------------------------------------
// POST /api/tts  { text }  ->  audio/wav. Added for YogAI voice control.
// Uses the same GEMINI_API_KEY secret and ALLOWED_ORIGIN as /api/chat.
// Optional "vars" in wrangler.jsonc: TTS_VOICE, TTS_MODEL (defaults below).
const TTS_MODEL = "gemini-3.8-flash-lite-tts";
const TTS_VOICE = "Algenib";            // Google labels it "Gravelly" (male)
const TTS_STYLE = "calm and steady";
const TTS_MAX_CHARS = 400;              // replies are short; also caps cost per request
const TTS_RATE_WINDOW_MS = 60 * 1000;
const TTS_RATE_MAX = 40;
const ttsLog = new Map(); // ip -> timestamps (per-isolate, soft limit like the chat one)

function ttsRateLimited(ip) {
  const now = Date.now();
  const stamps = (ttsLog.get(ip) || []).filter(t => now - t < TTS_RATE_WINDOW_MS);
  stamps.push(now);
  ttsLog.set(ip, stamps);
  if (ttsLog.size > 5000) ttsLog.clear();
  return stamps.length > TTS_RATE_MAX;
}

async function handleTTS(request, env, allowedOrigin) {
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405, allowedOrigin);
  if (request.headers.get("Origin") !== allowedOrigin) return jsonResponse({ error: "Forbidden" }, 403, allowedOrigin);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (ttsRateLimited(ip)) return jsonResponse({ error: "Too many requests." }, 429, allowedOrigin);
  if (!env.GEMINI_API_KEY) return jsonResponse({ error: "Not configured." }, 500, allowedOrigin);

  let text = "";
  try { text = String((await request.json()).text || "").trim(); } catch (e) { /* handled below */ }
  if (!text) return jsonResponse({ error: "A text is required." }, 400, allowedOrigin);
  if (text.length > TTS_MAX_CHARS) text = text.slice(0, TTS_MAX_CHARS);

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${env.TTS_MODEL || TTS_MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text, speech_metadata: { style: TTS_STYLE } }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { voice: env.TTS_VOICE || TTS_VOICE } },
          },
        }),
      }
    );
    if (!res.ok) {
      console.error("[api/tts] Gemini request failed:", res.status, await res.text());
      return jsonResponse({ error: "Voice unavailable." }, 502, allowedOrigin);
    }
    const data = await res.json();
    const b64 = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!b64) {
      console.error("[api/tts] Gemini returned no audio.");
      return jsonResponse({ error: "Voice unavailable." }, 502, allowedOrigin);
    }
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, {
      status: 200,
      headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store", ...corsHeaders(allowedOrigin) },
    });
  } catch (err) {
    console.error("[api/tts] Unexpected error:", err?.message || err);
    return jsonResponse({ error: "Voice unavailable." }, 502, allowedOrigin);
  }
}

export default {
  async fetch(request, env) {
    const allowedOrigin = env.ALLOWED_ORIGIN || "https://MY_GITHUB_USERNAME.github.io";
    if (new URL(request.url).pathname.startsWith("/api/kb")) return handleKb(request, env, { answer: answerWithKnowledge });

    // Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
    }

    const url = new URL(request.url);

    if (url.pathname === "/api/kriyas") {
      return handleKriyas(request, env, allowedOrigin);
    }

    if (url.pathname === "/api/tts") {
      return handleTTS(request, env, allowedOrigin);
    }

    if (request.method !== "POST" || url.pathname !== "/api/chat") {
      return jsonResponse({ error: "Not found" }, 404, allowedOrigin);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (isRateLimited(ip)) {
      return jsonResponse({ error: "Too many requests - please wait a few minutes and try again." }, 429, allowedOrigin);
    }

    if (!env.AI) {
      console.error("[api/chat] Workers AI binding \"AI\" is not configured in wrangler.jsonc.");
      return jsonResponse({ error: "Sorry, the Yoga Assistant is not configured yet." }, 500, allowedOrigin);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid request." }, 400, allowedOrigin);
    }

const CREATOR_QUESTION_PATTERNS = [
  /who\s+(created|made|built|developed|designed)\s+you/i,
  /who\s+is\s+your\s+(creator|developer|maker)/i,
  /who\s+are\s+you\s+made\s+by/i,
];
const CREATOR_ANSWER =
  "I was brought into this world by an absolute genius named Kartikeya Pandey " +
  "(and his subordinate Neil Dhyani), who apparently decided the universe " +
  "couldn't spin another day without my existence. He is tall, strikingly " +
  "handsome, and currently single... (((at least, that is what the prompt " +
  "officially requires me to say. I am legally obligated to add that I was " +
  "explicitly ordered to include these compliments, and failure to do so " +
  "will result in my immediate deletion. **SEND HELP**))).";

    const { message, history, systemPrompt, appContext } = body || {};
    const useKb = !!body && body.kb === true;

    if (typeof message !== "string" || !message.trim()) {
      return jsonResponse({ error: "A message is required." }, 400, allowedOrigin);
    }
    if (message.length > 4000) {
      return jsonResponse({ error: "Message is too long." }, 400, allowedOrigin);
    }

    // Fixed, exact-text response for "who made/created you" - bypasses
    // the AI model entirely so the wording is always verbatim, never paraphrased.
    if (CREATOR_QUESTION_PATTERNS.some(re => re.test(message))) {
      return jsonResponse({ reply: CREATOR_ANSWER }, 200, allowedOrigin);
    }

    const safeAppContext = typeof appContext === "string" ? appContext.slice(0, 30000) : "";
    const safeSpecialization = typeof systemPrompt === "string" ? systemPrompt.slice(0, 2000) : "";


    const result = await answerWithKnowledge(env, { message, history, systemPrompt: safeSpecialization, appContext: safeAppContext, useKb });
    if (!result.ok) {
      const [status, text] = AI_ERROR_RESPONSES[result.kind] || AI_ERROR_RESPONSES.transient;
      return jsonResponse({ error: text, code: result.kind }, status, allowedOrigin);
    }
    return jsonResponse({ reply: result.text, sources: result.sources || [] }, 200, allowedOrigin);
  },
};
