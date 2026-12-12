// utils/ai.js — Single shared AI client for the whole backend.
// All routes import { gemini, capText } from here.
//
// Resilience strategy: every call is tried across a list of models, and
// across every configured API key, before giving up. If a model is
// rate-limited or unavailable, we quietly move to the next model on the same
// key; if a key itself is rejected/suspended, we skip straight to the next
// key. Nothing about the underlying provider, model name, or raw error text
// is ever surfaced to a caller outside this file — every route in the app
// just sees a plain Error with a clean, user-safe message (or a successful
// result), so a provider/model swap here never needs a matching change
// anywhere else, and no response the app sends ever reveals which AI vendor
// or model actually served the request.
'use strict';

const { GoogleGenerativeAI } = require('@google/generative-ai');
require('dotenv').config();

// Tried in this order for every request. Keep the most reliable/cheapest
// model first — later entries are only reached once earlier ones are
// rate-limited or unavailable. An invalid/unreleased model name here is
// NOT harmless in practice: a hard-404 model still costs a full round trip
// on every single AI call in the app before failover moves on, which is
// exactly what silently made every AI feature feel slow/broken here
// (gemini-2.5-flash and bare gemini-3-flash were both dead for this key —
// confirmed via a live generateContent probe against every candidate on
// 2026-10-21, not just GenerativeModel.ListModels, since a model can be
// listed there yet still 404 on an actual call for a given key/account).
// Includes a couple of Google's self-updating "-latest" aliases on
// purpose, specifically so this list doesn't need to be hand-maintained
// forever as concrete dated models get deprecated out from under it again.
const MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash',
  'gemini-3-flash-preview',
  'gemini-flash-latest',
  'gemini-3.8-flash',
  'gemini-pro-latest',
];

const MAX_TRANSIENT_RETRIES = 2; // in-place retries for a genuine transient blip, same model+key
const GENERIC_UNAVAILABLE = 'Our AI assistant is temporarily unavailable. Please try again in a few minutes.';

class AIClient {
  constructor() {
    this._keys = (process.env.GEMINI_API_KEYS || '')
      .split(',').map(k => k.trim()).filter(Boolean);
    this._keyIdx   = 0;
    this._modelIdx = 0;
    this._genAI    = null;
    this._initKey();
  }

  get ready()      { return this._keys.length > 0; }
  get keyCount()   { return this._keys.length; }
  get modelCount() { return MODELS.length; }

  // ── Key / model bookkeeping (internal — never exposed to callers) ──────────
  _initKey() {
    if (!this._keys.length) { this._genAI = null; return; }
    try {
      this._genAI = new GoogleGenerativeAI(this._keys[this._keyIdx]);
    } catch (e) {
      console.error(`[AI] Failed to initialize key ${this._keyIdx + 1}/${this._keys.length}:`, e.message);
      this._genAI = null;
    }
  }

  _advanceModel() {
    this._modelIdx++;
    if (this._modelIdx >= MODELS.length) {
      this._modelIdx = 0;
      this._advanceKey();
    }
  }

  _advanceKey() {
    if (this._keys.length <= 1) return;
    this._keyIdx = (this._keyIdx + 1) % this._keys.length;
    this._initKey();
  }

  // ── Error classification ────────────────────────────────────────────────────
  // Auth/quota-suspension issues are a property of the KEY, not the model —
  // no point trying the other 6 models with a key that's already rejected.
  _isKeyLevelError(err) {
    const s = err?.status;
    const msg = err?.message || '';
    return s === 401 || s === 403 || /CONSUMER_SUSPENDED|PERMISSION_DENIED|API key not valid|API_KEY_INVALID/i.test(msg);
  }
  _isModelUnavailable(err) {
    const s = err?.status;
    const msg = err?.message || '';
    return s === 404 || /not found|not supported|NOT_FOUND/i.test(msg);
  }
  _isRateLimit(err) {
    return err?.status === 429 || /quota|rate.?limit|RESOURCE_EXHAUSTED/i.test(err?.message || '');
  }
  _isTransient(err) {
    const s = err?.status;
    return s === 500 || s === 503 || /unavailable|overloaded|internal server|ECONNRESET|ETIMEDOUT/i.test(err?.message || '');
  }

  _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // ── Core call: tries every (key, model) combination before giving up ───────
  // `promptOrParts` is either a plain string (wrapped as a single text part —
  // every existing caller) or an already-built Gemini `parts` array (used by
  // generateJSONFromFiles to attach inline file data alongside the text
  // prompt). The rotation/retry/error-classification loop below doesn't care
  // which — it just forwards whatever parts it was given.
  async _call(promptOrParts, opts = {}) {
    if (!this.ready) throw new Error(GENERIC_UNAVAILABLE);

    const parts = Array.isArray(promptOrParts) ? promptOrParts : [{ text: promptOrParts }];
    const { jsonMode = false, temperature = 0.7, maxOutputTokens = 8192 } = opts;
    const generationConfig = {
      temperature, topK: 40, topP: 0.95, maxOutputTokens,
      ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
    };

    const totalCombos = this._keys.length * MODELS.length;
    let combosTried = 0;
    let transientRetries = 0;

    while (combosTried < totalCombos) {
      if (!this._genAI) {
        this._advanceKey();
        combosTried += MODELS.length;
        continue;
      }

      const modelName = MODELS[this._modelIdx];
      const keyLabel   = `key ${this._keyIdx + 1}/${this._keys.length}`;

      try {
        const model  = this._genAI.getGenerativeModel({ model: modelName, generationConfig });
        const result = await model.generateContent({ contents: [{ role: 'user', parts }] });
        const text   = result.response.text().trim();
        if (!text) throw new Error('Empty response');
        return text;
      } catch (err) {
        if (this._isKeyLevelError(err)) {
          console.warn(`[AI] ${keyLabel} rejected — rotating key. (${err.message})`);
          this._modelIdx = 0;
          this._advanceKey();
          transientRetries = 0;
          combosTried += MODELS.length;
          continue;
        }

        if (this._isTransient(err) && transientRetries < MAX_TRANSIENT_RETRIES) {
          transientRetries++;
          const wait = 700 * transientRetries;
          console.warn(`[AI] Transient error on ${modelName}/${keyLabel} (retry ${transientRetries}/${MAX_TRANSIENT_RETRIES} in ${wait}ms): ${err.message}`);
          await this._sleep(wait);
          continue; // same combo — doesn't consume budget
        }

        const reason = this._isRateLimit(err) ? 'rate-limited'
          : this._isModelUnavailable(err) ? 'unavailable'
          : 'errored';
        console.warn(`[AI] ${modelName}/${keyLabel} ${reason} — trying next model. (${err.message})`);
        transientRetries = 0;
        this._advanceModel();
        combosTried++;
      }
    }

    console.error('[AI] Exhausted every configured model and key for this request.');
    throw new Error(GENERIC_UNAVAILABLE);
  }

  // ── Shared JSON recovery — used by generateJSON and generateJSONFromFiles ──
  // Throws a clean, generic error if the model response can't be parsed —
  // never echoes raw model output back to callers.
  _parseJSONResponse(raw) {
    // Strip any markdown fences the model might add despite the mime type
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();

    try {
      return JSON.parse(cleaned);
    } catch {
      // Fallback: find the outermost JSON structure
      const startBrace   = cleaned.indexOf('{');
      const startBracket = cleaned.indexOf('[');
      const start = startBrace !== -1 && (startBracket === -1 || startBrace < startBracket)
        ? startBrace : startBracket;

      if (start !== -1) {
        const closer = cleaned[start] === '{' ? '}' : ']';
        const end    = cleaned.lastIndexOf(closer);
        if (end > start) {
          try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (_) {}
        }
      }

      console.error('[AI] Non-JSON output could not be parsed:', cleaned.slice(0, 200));
      throw new Error('The AI returned an unexpected response. Please try again.');
    }
  }

  // ── Public: generate JSON ─────────────────────────────────────────────────────
  // Returns a parsed JS object. Throws a clean, generic error if the model
  // response can't be parsed — never echoes raw model output back to callers.
  async generateJSON(prompt, opts = {}) {
    const raw = await this._call(prompt, { ...opts, jsonMode: true });
    return this._parseJSONResponse(raw);
  }

  // ── Public: generate JSON from a prompt + one or more attached files ───────
  // `files`: [{ data: Buffer, mimeType: string }]. Sends the raw file bytes
  // to the model as inline multimodal input alongside the text prompt — used
  // for "vision mode" PDF uploads where diagrams/charts/images matter, since
  // Gemini reads PDF pages natively (as images internally) rather than
  // needing text pre-extracted. Same rotation/retry/error-handling as every
  // other call — routes never touch the provider directly.
  async generateJSONFromFiles(prompt, files, opts = {}) {
    const parts = [
      ...files.map(f => ({ inlineData: { mimeType: f.mimeType, data: f.data.toString('base64') } })),
      { text: prompt },
    ];
    const raw = await this._call(parts, { ...opts, jsonMode: true });
    return this._parseJSONResponse(raw);
  }

  // ── Public: generate plain text ───────────────────────────────────────────────
  async generateText(prompt, opts = {}) {
    return this._call(prompt, { ...opts, jsonMode: false });
  }

  // ── Public: generate text grounded in real Google Search results ───────────
  // Used by Mausbot's chapter research/writing so citations point at real
  // sources instead of the model's own (possibly fabricated-sounding)
  // recollection. Returns { text, sources, grounded } — `sources` is a plain
  // [{ title, url }] list pulled from the response's own grounding metadata
  // (never asked of the model as JSON, since forcing JSON output and tool
  // use aren't reliably combinable), and `grounded` is false whenever no
  // (key, model) combination could ground the response — callers should
  // always check it and warn the reader rather than assume every chapter
  // actually has verified sources. Deliberately never throws: a grounding
  // failure degrades to a plain ungrounded generateText call so a research
  // feature can never hard-fail just because grounding isn't available for
  // this key/model/region, it just loses its citation guarantee.
  async generateGroundedText(prompt, opts = {}) {
    try {
      return await this._callGrounded(prompt, opts);
    } catch (err) {
      console.warn('[AI] Grounded generation unavailable, falling back to ungrounded:', err.message);
      const text = await this.generateText(prompt, opts);
      return { text, sources: [], grounded: false };
    }
  }

  // Mirrors _call's (key, model) failover loop, but also tries both known
  // Google Search tool shapes per combo — "googleSearch" is the current
  // name, "googleSearchRetrieval" the older one some model generations
  // still expect — since this SDK/model line hasn't been live-verified
  // against either yet. Throws if every combination of (key, model, tool
  // shape) fails; generateGroundedText is what callers should actually use.
  async _callGrounded(prompt, opts = {}) {
    if (!this.ready) throw new Error(GENERIC_UNAVAILABLE);
    const { temperature = 0.6, maxOutputTokens = 8192 } = opts;
    const TOOL_SHAPES = [{ googleSearch: {} }, { googleSearchRetrieval: {} }];

    const totalCombos = this._keys.length * MODELS.length;
    let combosTried = 0;
    // A combo that returns text but no real citable sources isn't proof
    // grounding is unavailable everywhere — keep it as a last-resort
    // fallback, but keep sweeping the remaining (model, tool shape) combos
    // on the chance one of them actually grounds the response. Returning
    // on the very first non-throwing attempt (the old behavior) meant a
    // model that silently skipped the search tool could mask every other
    // combo that would have actually grounded.
    let fallback = null;

    combos: while (combosTried < totalCombos) {
      if (!this._genAI) { this._advanceKey(); combosTried += MODELS.length; continue; }
      const modelName = MODELS[this._modelIdx];
      const keyLabel = `key ${this._keyIdx + 1}/${this._keys.length}`;

      for (const toolShape of TOOL_SHAPES) {
        try {
          const model = this._genAI.getGenerativeModel({
            model: modelName,
            tools: [toolShape],
            generationConfig: { temperature, topK: 40, topP: 0.95, maxOutputTokens },
          });
          const result = await model.generateContent({ contents: [{ role: 'user', parts: [{ text: prompt }] }] });
          const response = result.response;
          const text = (response.text() || '').trim();
          if (!text) throw new Error('Empty response');

          const metadata = response.candidates?.[0]?.groundingMetadata;
          const sources = (metadata?.groundingChunks || [])
            .map(c => ({ title: c.web?.title || c.web?.uri || 'Source', url: c.web?.uri || '' }))
            .filter(s => s.url);

          if (sources.length > 0) return { text, sources, grounded: true };
          if (!fallback) fallback = { text, sources: [], grounded: false };
        } catch (err) {
          if (this._isKeyLevelError(err)) {
            console.warn(`[AI] [grounded] ${keyLabel} rejected — rotating key. (${err.message})`);
            this._modelIdx = 0;
            this._advanceKey();
            combosTried += MODELS.length;
            continue combos; // skip straight to the next (now-rotated) key
          }
          console.warn(`[AI] [grounded] ${modelName}/${keyLabel} (${toolShape.googleSearch ? 'googleSearch' : 'googleSearchRetrieval'}) failed: ${err.message.slice(0, 150)}`);
          // try the next tool shape on the same (key, model) before moving on
        }
      }

      this._advanceModel();
      combosTried++;
    }

    if (fallback) return fallback;
    throw new Error('No (key, model) combination supports search grounding right now.');
  }
}

// ── Singleton ─────────────────────────────────────────────────────────────────
const gemini = new AIClient();
if (gemini.ready) {
  console.log(`[AI] Ready — ${gemini.keyCount} key(s) × ${gemini.modelCount} model(s) configured for automatic failover`);
} else {
  console.warn('[AI] No API keys configured — AI features will be disabled');
}

// ── Token-budget helper ───────────────────────────────────────────────────────
// Clamp user content before embedding in a prompt (input token budget).
function capText(text, maxChars = 30000) {
  if (!text || text.length <= maxChars) return text || '';
  return text.slice(0, maxChars) + '\n[...content truncated to token budget...]';
}

// ── Bound an AI call's worst-case latency ─────────────────────────────────────
// _call()'s own failover loop (rotating through every model × key on a
// rate-limit/transient error) is what makes it resilient, but with few keys
// configured that same loop can legitimately take 30-90+ seconds before
// succeeding or giving up — comfortably past both the frontend's 55s abort
// and Vercel's own function timeout, which kills the request with no clean
// response at all (the frontend then sees a raw network failure, not
// whatever error message the route would have sent). Call sites where a slow
// AI response isn't worth blocking the whole request on — a nice-to-have
// enhancement, or a chat reply the user is actively waiting on — should wrap
// the call here so the ROUTE decides how long is too long and fails
// cleanly, well before the platform decides for it.
function withTimeout(promise, ms, timeoutMessage = 'AI response timed out') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = { gemini, capText, withTimeout };
