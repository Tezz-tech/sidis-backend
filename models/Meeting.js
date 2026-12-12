// models/Meeting.js — "Meeting Notes": AI-generated notes from an uploaded
// meeting recording (physical: recorded live in-browser via the device mic;
// virtual: a recording the user already has from their call, uploaded
// afterward). Deliberately stores structured notes, not a full verbatim
// transcript — a word-for-word transcript of a long recording risks the
// same output-truncation failure already hit and fixed in the AI Tutor
// section-generation pipeline (routes/tutor.js), and isn't the actual goal
// here ("take notes", not "transcribe").
const mongoose = require('mongoose');

const ActionItemSchema = new mongoose.Schema({
  task:  { type: String, required: true },
  owner: { type: String, default: '' },
}, { _id: false });

const MeetingSchema = new mongoose.Schema({
  userId:          { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title:           { type: String, required: true, trim: true },
  type:            { type: String, enum: ['physical', 'virtual'], required: true },
  audioUrl:        { type: String, required: true },
  durationSeconds: { type: Number, default: null },
  summary:         { type: String, default: '' },
  keyPoints:       { type: [String], default: [] },
  actionItems:     { type: [ActionItemSchema], default: [] },
  decisions:       { type: [String], default: [] },
}, { timestamps: true });

module.exports = mongoose.model('Meeting', MeetingSchema);
