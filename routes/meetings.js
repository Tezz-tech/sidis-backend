// routes/meetings.js — AI Meeting Notes: upload a recording (physical: live
// in-browser mic capture; virtual: a recording the user already made and is
// uploading afterward) and get back a structured summary, key points,
// action items, and decisions. Free for everyone — no subscription gate.
const express = require('express');
const router = express.Router();
const auth = require('../middlewares/auth');
const Meeting = require('../models/Meeting');
const { gemini, withTimeout } = require('../utils/ai');
const { fetchBlobFile } = require('../utils/blobFetch');

// Keeps a single Gemini call comfortably inside Vercel's 60s function
// timeout (see routes/tutor.js for the same class of issue, hit and fixed
// in production). Long recordings are rejected up front with a clear
// message rather than silently failing partway through processing.
const MAX_DURATION_SECONDS = 30 * 60;
const PROCESS_TIMEOUT_MS = 50000;

const NOTES_PROMPT = `You are an assistant that takes notes on a recorded meeting. Listen to the audio and produce a concise, useful set of notes — not a transcript. Return strict JSON in this exact shape:
{
  "summary": "<2-4 sentence overview of what the meeting was about and what was accomplished>",
  "keyPoints": ["<short bullet point>", ...],
  "actionItems": [{"task": "<what needs to be done>", "owner": "<who it's for, or empty string if not stated>"}, ...],
  "decisions": ["<a decision that was made>", ...]
}
Keep keyPoints, actionItems, and decisions focused on what matters — omit small talk and filler. If a category genuinely has nothing to report, return an empty array for it. If no speech is audible, return {"summary": "", "keyPoints": [], "actionItems": [], "decisions": []}.`;

router.post('/create', auth, async (req, res) => {
  try {
    const { title, type, audioUrl, durationSeconds } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'Please give this meeting a title.' });
    if (type !== 'physical' && type !== 'virtual') return res.status(400).json({ error: 'Invalid meeting type.' });
    if (!audioUrl) return res.status(400).json({ error: 'No recording was received. Please try again.' });
    if (durationSeconds != null && durationSeconds > MAX_DURATION_SECONDS) {
      return res.status(400).json({ error: `Recordings longer than ${MAX_DURATION_SECONDS / 60} minutes aren't supported yet — try splitting it into parts.` });
    }

    const file = await fetchBlobFile(audioUrl);

    const parsed = await withTimeout(
      gemini.generateJSONFromFiles(
        NOTES_PROMPT,
        [{ data: file.data, mimeType: file.mimetype || 'audio/webm' }],
        { maxOutputTokens: 2048, temperature: 0.3 }
      ),
      PROCESS_TIMEOUT_MS,
      'Generating notes is taking longer than usual. Please try again.'
    );

    const meeting = await Meeting.create({
      userId: req.user.userId,
      title: String(title).trim(),
      type,
      audioUrl,
      durationSeconds: durationSeconds ?? null,
      summary: typeof parsed?.summary === 'string' ? parsed.summary : '',
      keyPoints: Array.isArray(parsed?.keyPoints) ? parsed.keyPoints.filter(x => typeof x === 'string') : [],
      actionItems: Array.isArray(parsed?.actionItems)
        ? parsed.actionItems.filter(x => x && typeof x.task === 'string').map(x => ({ task: x.task, owner: typeof x.owner === 'string' ? x.owner : '' }))
        : [],
      decisions: Array.isArray(parsed?.decisions) ? parsed.decisions.filter(x => typeof x === 'string') : [],
    });

    res.json({ success: true, meeting });
  } catch (err) {
    console.error('[meetings] create error:', err.message);
    res.status(500).json({ error: err.message || 'Something went wrong generating notes for this recording. Please try again.' });
  }
});

router.get('/', auth, async (req, res) => {
  try {
    const meetings = await Meeting.find({ userId: req.user.userId })
      .select('title type durationSeconds createdAt summary')
      .sort({ createdAt: -1 });
    res.json({ success: true, meetings });
  } catch (err) {
    console.error('[meetings] list error:', err.message);
    res.status(500).json({ error: 'Could not load your meetings. Please try again.' });
  }
});

router.get('/:id', auth, async (req, res) => {
  try {
    const meeting = await Meeting.findOne({ _id: req.params.id, userId: req.user.userId });
    if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });
    res.json({ success: true, meeting });
  } catch (err) {
    console.error('[meetings] get error:', err.message);
    res.status(500).json({ error: 'Could not load this meeting. Please try again.' });
  }
});

router.delete('/:id', auth, async (req, res) => {
  try {
    const result = await Meeting.deleteOne({ _id: req.params.id, userId: req.user.userId });
    if (result.deletedCount === 0) return res.status(404).json({ error: 'Meeting not found.' });
    res.json({ success: true });
  } catch (err) {
    console.error('[meetings] delete error:', err.message);
    res.status(500).json({ error: 'Could not delete this meeting. Please try again.' });
  }
});

module.exports = router;
