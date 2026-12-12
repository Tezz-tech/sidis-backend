// models/TopicSet.js — "Topic Set": type any topic, Sidis researches it with
// real Google-grounded search, proposes a course outline split into
// include/exclude, then teaches only what the user kept — step by step,
// sized to how much study time Study Planner says they actually have today.
const mongoose = require('mongoose');

const OutlineItemSchema = new mongoose.Schema({
  heading: { type: String, required: true },
  include: { type: Boolean, default: true },
  // Why the AI suggested excluding it, if it did — empty for anything it
  // judged essential.
  reason:  { type: String, default: '' },
}, { _id: false });

// Cached on first request so revisiting a section (or reloading mid-course)
// never re-generates it — same one-question-per-section check every time.
const CheckQuestionSchema = new mongoose.Schema({
  question:      { type: String, required: true },
  options:       [{ type: String }],
  correctAnswer: { type: Number, required: true },
  explanation:   { type: String, default: '' },
}, { _id: false });

const SectionSchema = new mongoose.Schema({
  heading:       { type: String, required: true },
  explanation:   { type: String, default: '' },
  read:          { type: Boolean, default: false },
  checkQuestion: { type: CheckQuestionSchema, default: null },
}, { _id: true });

const TopicSetSchema = new mongoose.Schema({
  userId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  topic:        { type: String, required: true, trim: true },
  title:        { type: String, default: '' },
  // Grounded research from the outline step, reused as context when
  // generating section explanations so that step doesn't need to re-ground
  // (slower, and the research doesn't change between the two steps anyway).
  researchText: { type: String, default: '' },
  sources:      [{ title: String, url: String }],
  outline:      [OutlineItemSchema],
  sections:     [SectionSchema],
  // Headings the user kept but today's Study Planner time budget couldn't
  // fit — shown back to the user rather than silently dropped.
  skippedForTime: [{ type: String }],
  status: { type: String, enum: ['outlining', 'ready', 'completed'], default: 'outlining' },
}, { timestamps: true });

module.exports = mongoose.model('TopicSet', TopicSetSchema);
