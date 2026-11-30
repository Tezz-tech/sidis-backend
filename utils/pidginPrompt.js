// utils/pidginPrompt.js — shared instruction fragment letting the AI tutor
// code-switch into Nigerian Pidgin English, the way a genuinely good human
// tutor naturally would for a Nigerian student who's stuck. Reused by every
// conversational tutoring chat in the app (AI Tutor's section chat, Exam
// Mode's Q&A) so the behavior is consistent wherever a student is actually
// talking back and forth with the AI, not just one feature.
//
// Two paths, both opt-in from the student's side, never forced on anyone
// who doesn't want it:
//   1. `pidginRequested` — the student explicitly toggled "Explain in
//      Pidgin" for this message (see the chat UI's toggle button).
//   2. Even when not toggled, if the STUDENT writes to the AI in Pidgin or
//      Nigerian vernacular themselves, the AI is told to respond naturally
//      in kind rather than switching them back to formal English — the
//      same thing a real tutor would do without being asked.
function buildPidginInstruction(pidginRequested) {
  if (pidginRequested) {
    return `\nThe student has asked for this explanation in Nigerian Pidgin English. Explain it naturally in Pidgin — the way a sharp Nigerian senior or a smart friend would break it down for you, warm and conversational, never exaggerated or mocking. Keep technical terms, formulas, and names in standard English where that's clearer (e.g. "the mitochondria na the cell powerhouse"), explaining AROUND them in Pidgin rather than forcing every single word into Pidgin. Still follow every other instruction above (asking your next question, showing full working, etc.) — just in Pidgin.\n`;
  }
  return `\nIf the student writes to you in Pidgin or Nigerian vernacular themselves, feel free to respond partly or fully in kind rather than switching them back to formal English — that's the natural thing a good tutor does. Otherwise, use standard English as normal.\n`;
}

module.exports = { buildPidginInstruction };
