// routes/speech.js — voice-input transcription fallback for browsers without
// (or with unreliable) native speech recognition — see
// src/hooks/useVoiceInput.js on the frontend. Most browsers (Chrome, Edge,
// Safari, Android Chrome) transcribe speech client-side for free via the Web
// Speech API and never call this at all; this route only exists for the ones
// that don't (Firefox) or lose permission/connection mid-session. Free and
// unlimited, like typing — never counted against the monthly AI-generation
// quota, since this is just an input method, not a generation feature.
const express = require('express');
const router = express.Router();
const auth = require('../middlewares/auth');
const { gemini, withTimeout } = require('../utils/ai');

const TRANSCRIBE_PROMPT = `Transcribe the spoken audio exactly as spoken, in whatever language it was spoken in. Do not translate it. Do not add commentary, labels, or extra punctuation beyond natural sentence punctuation. Return strict JSON: {"text": "<transcription>"}. If no speech is audible, return {"text": ""}.`;

router.post('/transcribe', auth, async (req, res) => {
  try {
    const file = req.files?.audio;
    if (!file) return res.status(400).json({ error: 'No audio was received. Please try recording again.' });

    const parsed = await withTimeout(
      gemini.generateJSONFromFiles(
        TRANSCRIBE_PROMPT,
        [{ data: file.data, mimeType: file.mimetype || 'audio/webm' }],
        { temperature: 0.1 }
      ),
      20000,
      'Voice transcription is taking longer than usual. Please try again or type your message.'
    );

    const text = typeof parsed?.text === 'string' ? parsed.text.trim() : '';
    res.json({ success: true, text });
  } catch (err) {
    console.error('Speech transcription error:', err.message);
    res.status(500).json({ error: err.message || 'Could not transcribe that recording. Please try again or type your message.' });
  }
});

module.exports = router;
