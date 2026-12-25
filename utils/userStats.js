// utils/userStats.js — the single place that computes and persists a user's
// cached quiz stats (quizzesTaken, averageScore, accuracy, streak, etc.).
// These fields are read directly off the User document by several features
// (Profile page, the global leaderboard, badge/streak-bonus checks) that
// never re-derive them from QuizResult themselves, so this must run every
// time a quiz result is saved — not just when the user happens to open
// their dashboard — or those features silently go stale.
'use strict';

const mongoose = require('mongoose');

function dateKeyInTimeZone(value, timeZone = 'UTC') {
  const date = new Date(value);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function isConsecutiveDay(date1, date2, timeZone = 'UTC') {
  const [year1, month1, day1] = dateKeyInTimeZone(date1, timeZone).split('-').map(Number);
  const [year2, month2, day2] = dateKeyInTimeZone(date2, timeZone).split('-').map(Number);
  const firstDay = Date.UTC(year1, month1 - 1, day1);
  const secondDay = Date.UTC(year2, month2 - 1, day2);
  return (secondDay - firstDay) === 86400000;
}

function isSameDay(date1, date2, timeZone = 'UTC') {
  return dateKeyInTimeZone(date1, timeZone) === dateKeyInTimeZone(date2, timeZone);
}

// Every 7-day streak milestone (7, 14, 21, ...) pays out once — gated on
// lastStreakRewardStreak so re-computing stats later the same day (or a
// streak that later breaks and climbs back past an old milestone) never
// double-pays the same milestone. Shared by computeAndSyncUserStats and
// recordDailyVisit so the reward fires from whichever one crosses the
// milestone first. Returns null when no reward is due; otherwise
// { fields, streakReward } — `fields` merges into the caller's $set,
// `streakReward` goes back to the frontend to show the celebration popup.
const STREAK_REWARD_XP = 50;
function buildStreakReward(user, currentStreak) {
  const lastRewarded = user.lastStreakRewardStreak || 0;
  if (!(currentStreak > 0 && currentStreak % 7 === 0 && currentStreak > lastRewarded)) return null;

  const discountCode = `STREAK${currentStreak}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);
  const discountEntry = {
    id:        `disc_${Date.now()}`,
    label:     '10% Off',
    value:     10,
    rarity:    'common',
    emoji:     '🔥',
    code:      discountCode,
    expiresAt: expiresAt.toISOString(),
    used:      false,
    source:    'streak',
  };
  return {
    fields: {
      lastStreakRewardStreak: currentStreak,
      xp: (user.xp || 0) + STREAK_REWARD_XP,
      discounts: [...(Array.isArray(user.discounts) ? user.discounts : []), discountEntry],
    },
    streakReward: { days: currentStreak, xpAwarded: STREAK_REWARD_XP, discountCode, discountValue: 10 },
  };
}

// Computes fresh stats from `results` (must be sorted createdAt desc) against
// `user`'s current streak fields, persists them, and returns the computed
// values so the caller can reuse them without re-deriving.
//
// `advanceStreak` must be true ONLY when a quiz was just completed right now
// (the quiz-submission path) — never on a passive read like a dashboard load.
// Streak advancement compares `lastStreakCreditDate` (not `lastQuizDate`, see
// recordDailyVisit below) against *today*, so if this ran on every read, a
// passive dashboard load would advance the streak on its own before the
// day's real activity happened. Passive callers get the stored
// currentStreak/bestStreak back untouched; only the real completion path is
// allowed to move them from here (recordDailyVisit is the other, separate
// path allowed to move them, from simply opening the app).
async function computeAndSyncUserStats(user, results, { advanceStreak = false, timeZone = 'UTC' } = {}) {
  const quizzesTaken = results.length;
  const totalScore   = results.reduce((sum, r) => sum + (r.score || 0), 0);
  const averageScore = quizzesTaken > 0 ? Math.round(totalScore / quizzesTaken) : 0;
  // accuracy = same as averageScore since score = (correct/total)*100
  const accuracy = averageScore;

  const hoursPracticed = results.reduce((sum, r) => sum + (r.timeSpent || 0), 0) / 3600;

  const today = new Date();
  let currentStreak = user.currentStreak || 0;
  let bestStreak     = user.bestStreak    || 0;
  // Falls back to the old lastQuizDate gate when lastStreakCreditDate has
  // never been set (every existing user, right after this field was added)
  // — otherwise everyone's already-legitimate streak would get wrongly
  // reset to 1 on their first run through this since the new field defaults
  // to null regardless of how real their streak already was.
  const lastStreakCreditDate = user.lastStreakCreditDate || user.lastQuizDate || null;
  let newStreakCreditDate = lastStreakCreditDate;

  if (advanceStreak && quizzesTaken > 0) {
    if (lastStreakCreditDate) {
      if (isSameDay(lastStreakCreditDate, today, timeZone)) {
        // already counted today, streak stays
      } else if (isConsecutiveDay(lastStreakCreditDate, today, timeZone)) {
        currentStreak += 1;
      } else {
        currentStreak = 1; // streak broken
      }
    } else {
      currentStreak = 1;
    }
    if (currentStreak > bestStreak) bestStreak = currentStreak;
    newStreakCreditDate = today;
  }

  let weeklyImprovement = 0;
  if (results.length >= 2) {
    const recent = results.slice(0, Math.min(5, results.length));
    const older  = results.slice(Math.min(5, results.length), Math.min(10, results.length));
    const recentAvg = recent.reduce((s, r) => s + r.score, 0) / recent.length;
    const olderAvg  = older.length > 0
      ? older.reduce((s, r) => s + r.score, 0) / older.length
      : recentAvg;
    weeklyImprovement = Math.round(recentAvg - olderAvg);
  }

  const newLastQuizDate = results.length > 0 ? results[0].createdAt : (user.lastQuizDate || null);
  const roundedHours = parseFloat(hoursPracticed.toFixed(1));

  let streakReward = null;
  const setFields = {
    quizzesTaken, averageScore, totalScore, accuracy,
    hoursPracticed: roundedHours,
    currentStreak, bestStreak, weeklyImprovement,
    lastQuizDate: newLastQuizDate,
    lastStreakCreditDate: newStreakCreditDate,
  };

  if (advanceStreak) {
    const reward = buildStreakReward(user, currentStreak);
    if (reward) {
      Object.assign(setFields, reward.fields);
      streakReward = reward.streakReward;
    }
  }

  const User = mongoose.model('User');
  await User.updateOne({ _id: user._id }, { $set: setFields });

  return {
    quizzesTaken, averageScore, totalScore, accuracy,
    hoursPracticed: roundedHours,
    currentStreak, bestStreak, weeklyImprovement,
    lastQuizDate: newLastQuizDate,
    streakReward,
  };
}

// Advances currentStreak/bestStreak from simply opening the app, once per
// calendar day — called from a route the frontend hits on every page load
// (GET /gamification/profile, via NavUser) rather than only on quiz
// completion. Shares the lastStreakCreditDate gate with
// computeAndSyncUserStats's advanceStreak path so a quiz and a plain visit
// on the same day never double-advance the streak, whichever happens first.
// Also pays out the 7-day milestone reward (via buildStreakReward) when a
// visit is what crosses it, same as a quiz would.
// Also bumps lastActive, which nothing was previously writing.
async function recordDailyVisit(user, timeZone = 'UTC') {
  const today = new Date();
  // Same lastQuizDate fallback as computeAndSyncUserStats, for the same
  // migration reason — see its comment.
  const lastStreakCreditDate = user.lastStreakCreditDate || user.lastQuizDate || null;
  let currentStreak = user.currentStreak || 0;
  let bestStreak     = user.bestStreak    || 0;

  if (lastStreakCreditDate && isSameDay(lastStreakCreditDate, today, timeZone)) {
    // Already credited today (by an earlier visit or a quiz) — just
    // refresh lastActive, don't touch the streak fields.
    const User = mongoose.model('User');
    await User.updateOne({ _id: user._id }, { $set: { lastActive: today } });
    return { currentStreak, bestStreak, streakReward: null, xp: user.xp || 0 };
  }

  if (lastStreakCreditDate && isConsecutiveDay(lastStreakCreditDate, today, timeZone)) {
    currentStreak += 1;
  } else {
    currentStreak = 1; // no prior credit, or the streak was broken
  }
  if (currentStreak > bestStreak) bestStreak = currentStreak;

  const setFields = { currentStreak, bestStreak, lastStreakCreditDate: today, lastActive: today };
  let streakReward = null;
  const reward = buildStreakReward(user, currentStreak);
  if (reward) {
    Object.assign(setFields, reward.fields);
    streakReward = reward.streakReward;
  }

  const User = mongoose.model('User');
  await User.updateOne({ _id: user._id }, { $set: setFields });

  return { currentStreak, bestStreak, streakReward, xp: setFields.xp ?? (user.xp || 0) };
}

module.exports = { isConsecutiveDay, isSameDay, computeAndSyncUserStats, recordDailyVisit };
