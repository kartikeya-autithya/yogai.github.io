// server.js
// -----------------------------------------------------------------------
// Minimal Express backend for the Yoga Assistant chatbot.
//
// - Serves the static yoga_app.html frontend (so /api/chat is same-origin
//   and there are no CORS issues to deal with).
// - Exposes POST /api/chat, which is the ONLY place the Gemini API key
//   is ever used. The key lives in server/.env and is never sent to,
//   or readable by, the browser.
// - Uses Google's official @google/genai SDK, as recommended in the
//   current Gemini API docs (ai.google.dev/gemini-api/docs).
// -----------------------------------------------------------------------

require("dotenv").config();

const path = require("path");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { GoogleGenAI } = require("@google/genai");

const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

if (!GEMINI_API_KEY) {
  // Server still starts (so you can see this message and fix it), but
  // /api/chat will refuse requests until a key is provided.
  console.warn(
    "[startup] WARNING: GEMINI_API_KEY is not set in server/.env - " +
    "the Yoga Assistant chat endpoint will not work until you add one."
  );
}

const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

const app = express();

// --- Security / robustness basics -----------------------------------
// Request body size limit: chat messages + short history + app context
// summary comfortably fit well under this; blocks abusive huge payloads.
app.use(express.json({ limit: "256kb" }));

// Basic rate limiting suitable for a small public site: 20 requests per
// 5 minutes per IP. Adjust to taste as real usage patterns emerge.
const chatLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests - please wait a few minutes and try again." },
});

// --- Static frontend ---------------------------------------------------
// Serves yoga_app.html (one level up from /server) so visiting the root
// of the server opens the app directly, same-origin with /api/chat.
const PROJECT_ROOT = path.join(__dirname, "..");
app.use(express.static(PROJECT_ROOT));
app.get("/", (req, res) => {
  res.sendFile(path.join(PROJECT_ROOT, "yoga_app.html"));
});

// --- System instruction ------------------------------------------------
// The base instruction (requirement: don't invent facts not supplied by
// the app). The frontend supplies two more pieces per request:
//   - appContext: a summary built live from the app's own pose/routine
//     data structures (never hand-duplicated here).
//   - systemPrompt: the master's optional "specialization" text.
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
  "physical therapist alongside any yoga-based suggestions.";

function buildSystemInstruction(appContext, masterSpecialization) {
  let instruction = BASE_SYSTEM_INSTRUCTION;
  if (appContext) {
    instruction += "\n\n--- APPLICATION DATA ---\n" + appContext;
  }
  if (masterSpecialization) {
    instruction += "\n\n--- ADDITIONAL GUIDANCE FROM THE APP OWNER ---\n" + masterSpecialization;
  }
  return instruction;
}

// Gemini expects roles "user" and "model" (not "assistant").
function toGeminiContents(history, latestMessage) {
  const contents = (Array.isArray(history) ? history : [])
    .filter(m => m && typeof m.content === "string" && (m.role === "user" || m.role === "assistant"))
    .slice(-20) // cap history length to keep requests bounded
    .map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
  contents.push({ role: "user", parts: [{ text: latestMessage }] });
  return contents;
}

// --- POST /api/chat ------------------------------------------------
app.post("/api/chat", chatLimiter, async (req, res) => {
  try {
    if (!ai) {
      console.error("[api/chat] Rejected request: GEMINI_API_KEY not configured.");
      return res.status(500).json({ error: "Sorry, the Yoga Assistant is temporarily unavailable. Please try again." });
    }

    const { message, history, systemPrompt, appContext } = req.body || {};

    if (typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ error: "A message is required." });
    }
    if (message.length > 4000) {
      return res.status(400).json({ error: "Message is too long." });
    }

    // Trim oversized context defensively even though the client already
    // builds this from a fixed set of app data (belt-and-suspenders).
    const safeAppContext = typeof appContext === "string" ? appContext.slice(0, 8000) : "";
    const safeSpecialization = typeof systemPrompt === "string" ? systemPrompt.slice(0, 2000) : "";

    const contents = toGeminiContents(history, message);
    const systemInstruction = buildSystemInstruction(safeAppContext, safeSpecialization);

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents,
      config: { systemInstruction },
    });

    const reply = response.text;
    if (!reply) {
      console.error("[api/chat] Gemini returned no text content.");
      return res.status(502).json({ error: "Sorry, the Yoga Assistant is temporarily unavailable. Please try again." });
    }

    return res.json({ reply });
  } catch (err) {
    // Log diagnostic info server-side only - never the API key, never
    // the raw error/stack trace to the client.
    console.error("[api/chat] Gemini request failed:", err?.message || err);
    return res.status(502).json({ error: "Sorry, the Yoga Assistant is temporarily unavailable. Please try again." });
  }
});

app.listen(PORT, () => {
  console.log(`Yoga app server running at http://localhost:${PORT}`);
  console.log(`Using Gemini model: ${GEMINI_MODEL}`);
});
