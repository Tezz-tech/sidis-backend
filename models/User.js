const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  fullName:   { type: String, required: true },
  email:      { type: String, required: true, unique: true },
  password:   { type: String, required: true },
  phoneNumber:{ type: String, required: true },
  isAdmin:    { type: Boolean, default: false },
  createdAt:  { type: Date,   default: Date.now },

  // ── Phone OTP verification ─────────────────────────────
  // Termii generates/tracks the actual OTP — we only ever hold its pinId
  // (a handle, not a secret) plus a timestamp for the resend cooldown. Reset
  // to false whenever phoneNumber changes (see PATCH /auth/profile) so a
  // stale verification never silently carries over to a new number.
  phoneVerified:   { type: Boolean, default: false },
  phoneOtpPinId:   { type: String,  default: null },
  phoneOtpSentAt:  { type: Date,    default: null },

  // ── Password reset ────────────────────────────────────
  // Only the SHA-256 hash of the reset token is stored — never the raw
  // token — so a database leak alone can't be used to reset anyone's
  // password (the raw token only ever exists in the emailed link).
  resetPasswordTokenHash: { type: String, default: null },
  resetPasswordExpires:   { type: Date,   default: null },

  // ── Core stats (pre-existing) ─────────────────────────
  quizzesTaken:      { type: Number, default: 0 },
  totalScore:        { type: Number, default: 0 },
  averageScore:      { type: Number, default: 0 },
  accuracy:          { type: Number, default: 0 },
  hoursPracticed:    { type: Number, default: 0 },
  rank:              { type: Number, default: 0 },
  currentStreak:     { type: Number, default: 0 },
  bestStreak:        { type: Number, default: 0 },
  weeklyImprovement: { type: Number, default: 0 },
  lastQuizDate:      { type: Date,   default: null },
  // Gates currentStreak/bestStreak advancement — separate from lastQuizDate
  // (which push.js's daily reminder still reads to mean "took a quiz today")
  // because the streak itself now advances from simply opening the app
  // (see utils/userStats.js's recordDailyVisit), not only from a quiz.
  lastStreakCreditDate: { type: Date, default: null },
  lastLogin:         { type: Date,   default: null },
  lastActive:        { type: Date,   default: Date.now },
  isActive:          { type: Boolean, default: true },
  activeSessionId:   { type: String, default: null },

  // ── Gamification ──────────────────────────────────────
  xp:    { type: Number, default: 0 },
  level: { type: Number, default: 1 },

  // Plain array of badge-ID strings — safe for all Mongoose 8.x versions
  badges: { type: [String], default: [] },

  // Power-up quantities — stored as a plain Mixed object to avoid
  // subdocument casting errors on legacy user documents
  powerUps: {
    type: mongoose.Schema.Types.Mixed,
    default: () => ({ timeFreeze: 0, fiftyFifty: 0, hint: 0, doubleXP: 0 }),
  },

  // Active wager — also Mixed to avoid ObjectId cast issues on null
  activeWager: {
    type: mongoose.Schema.Types.Mixed,
    default: () => ({ quizId: null, wagerAmount: 0 }),
  },

  totalWagersWon: { type: Number,  default: 0 },
  doubleXPActive: { type: Boolean, default: false },
  lastDailyBonus: { type: Date,    default: null },

  // ── Study Buddy ───────────────────────────────────────
  studyBuddyName: { type: String, default: 'Siddy' },
  // AI tutor chat daily rate limit (free/exam_mode tiers only — paid tiers are unlimited)
  tutorChatCount:     { type: Number, default: 0 },
  tutorChatCountDate: { type: Date,   default: null },

  // ── Discount Randomizer ───────────────────────────────
  discounts:    { type: mongoose.Schema.Types.Mixed, default: () => [] },
  spinCount:    { type: Number, default: 0 },

  // ── Premium tool free trial ────────────────────────────
  // Lifetime count (never reset) of trial uses spent across Study Planner,
  // Study Catch-Up, Question Forecaster — see utils/subscription.js's
  // checkAndConsumePremiumTrial. Study Journey and Sidis IQ use the
  // time-boxed trial below instead; Exam Mode isn't in either pool — it's
  // free outright.
  premiumTrialUsed: { type: Number, default: 0 },

  // Study Journey & Sidis IQ share one lifetime 2-hour (admin-configurable)
  // window instead of counting discrete uses — set once, on whichever of
  // the two a free user opens first. See
  // utils/subscription.js's checkAndConsumeTimeBoxedTrial.
  timeBoxedTrialStartedAt: { type: Date, default: null },

  // ── Ads Remover ───────────────────────────────────────
  adsRemovedUntil: { type: Date, default: null },

  // ── Referrals ──────────────────────────────────────────
  // This user's own shareable code (generated at signup, or lazily on
  // first GET /api/referrals/mine for accounts that predate this field).
  referralCode: { type: String, default: null, unique: true, sparse: true },
  // Who referred this user in, if anyone — set once at signup, never
  // changed afterwards. The actual pending/converted tracking lives in its
  // own Referral document (see models/Referral.js), not here.
  referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },

  // ── First-time signup survey ───────────────────────────
  // Captured once, right after signup, to route a first-timer to the right
  // part of the app instead of dropping them on a blank dashboard.
  role:            { type: String, enum: ['student', 'teacher', 'professional', null], default: null },
  studentLevel:    { type: String, enum: ['university', 'secondary', null], default: null },
  studyGoal:       { type: String, enum: ['exam_prep', 'general_study', null], default: null },
  surveyCompleted: { type: Boolean, default: false },

  // ── Streak rewards ─────────────────────────────────────
  // The highest streak length already rewarded, so a 7/14/21-day milestone
  // only ever pays out once per streak count reached (see utils/userStats.js).
  lastStreakRewardStreak: { type: Number, default: 0 },

  // ── Sidis IQ subject interests ─────────────────────────
  // The subjects the student said they want to focus on/be recommended for
  // Sidis IQ. Previously lived ONLY in browser localStorage, which meant the
  // server-side adaptive learning engine (daily cron, weak-topic insights)
  // had no way to know it and could act on/surface subjects the student
  // never expressed interest in. Persisted here so both sides agree.
  sidIQInterests: { type: [String], default: [] },
});

module.exports = mongoose.model('User', userSchema);
