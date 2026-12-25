// routes/gamification.js
const express = require('express');
const router  = express.Router();
const auth    = require('../middlewares/auth');
const User    = require('../models/User');
const QuizResult = require('../models/QuizResult');
const Quiz    = require('../models/Quiz');
const TopicMastery = require('../models/TopicMastery');
const StudyPlan = require('../models/StudyPlan');
const ActivityLog = require('../models/ActivityLog');
const Subscription = require('../models/Subscription');
const Package = require('../models/Package');
const { getUserPlan, getPlanFeatures, getPlanName, getFeatureRequiredPlanMap, grantBonusAccessDays } = require('../utils/subscription');
const { recordDailyVisit } = require('../utils/userStats');

// Feature keys worth pitching mid-conversation when a student hits one —
// matches the upgrade-prompt flags in Package.access (see models/Package.js).
const UPSELL_FEATURE_KEYS = ['moreTools', 'studyJourney', 'examMode', 'studyBuddy', 'forecaster', 'sidIQ'];
const {
  BADGE_DEFS, LEVEL_THRESHOLDS, POWERUP_COSTS,
  getLevelInfo, checkNewBadges, awardXP,
} = require('../utils/gamificationUtils');
// bad-words@4.x ships ESM-only ("type":"module" in its own package.json) —
// a top-level `require('bad-words')` throws on any Node runtime without
// require()-of-ESM interop (which includes Vercel's production runtime),
// and since that require ran at module load time, it silently took down
// EVERY route in this file, not just name-buddy, in every deployment that
// runs this code. Dynamic import() is Node's own recommended way to consume
// an ESM-only package from CommonJS — it works regardless of target module
// format — so this loads it lazily instead, cached after first success, and
// name-buddy simply skips the profanity check (never blocks) if it fails.
let profanityFilterPromise = null;
function getProfanityFilter() {
  if (!profanityFilterPromise) {
    profanityFilterPromise = import('bad-words')
      .then(({ Filter }) => new Filter())
      .catch(err => {
        console.error('[gamification] Failed to load profanity filter:', err.message);
        return null;
      });
  }
  return profanityFilterPromise;
}

const { gemini } = require('../utils/ai');
const { escapeRegExp } = require('../utils/subjectResolver');
const { getScheduleContext } = require('../utils/scheduleContext');

// ─── GET /api/gamification/profile ────────────────────────────────────────────
router.get('/profile', auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const [user, results] = await Promise.all([
      User.findById(userId),
      QuizResult.find({ userId }),
    ]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // This fires on every page load (NavUser renders it on every authenticated
    // page), so it's the one reliable "the app was actually opened today"
    // signal — advances the streak from that alone, not only from finishing
    // a quiz. Update the in-memory user before badge checks below so a
    // streak badge/milestone earned purely by showing up today still fires
    // immediately instead of waiting for the next quiz.
    const timeZone = req.get('X-Client-Timezone') || 'UTC';
    const visit = await recordDailyVisit(user, timeZone);
    user.currentStreak = visit.currentStreak;
    user.bestStreak     = visit.bestStreak;
    user.xp             = visit.xp;

    const levelInfo = getLevelInfo(user.xp || 0);
    const oldLevel  = user.level || 1;
    // Update in-memory level before checkNewBadges (same reason as the xp/streak
    // fields above) — otherwise a visit-granted XP bump that crosses into Level 5
    // would have its level_5 badge check read the stale pre-visit level and miss
    // firing until the next page load.
    user.level = levelInfo.level;
    const newBadges  = checkNewBadges(user, results);

    if (newBadges.length > 0 || oldLevel !== levelInfo.level) {
      const update = { $set: { level: levelInfo.level } };
      if (newBadges.length > 0) update.$addToSet = { badges: { $each: newBadges } };
      await User.updateOne({ _id: userId }, update);
      // Keep in-memory user in sync for the response below
      if (newBadges.length > 0)
        user.badges = [...new Set([...(user.badges || []), ...newBadges])];
    }

    const allBadges = Object.entries(BADGE_DEFS).map(([id, def]) => ({
      id,
      ...def,
      earned: (user.badges || []).includes(id),
    }));

    res.json({
      success:        true,
      xp:             user.xp || 0,
      level:          levelInfo.level,
      levelTitle:     levelInfo.title,
      levelProgress:  levelInfo.progress,
      xpInLevel:      levelInfo.xpInLevel,
      xpToNextLevel:  levelInfo.xpToNext,
      nextLevelTitle: levelInfo.nextTitle,
      badges:         user.badges || [],
      allBadges,
      newBadges,
      powerUps:       user.powerUps || { timeFreeze: 0, fiftyFifty: 0, hint: 0, doubleXP: 0 },
      currentStreak:  user.currentStreak || 0,
      streakReward:   visit.streakReward || null,
      totalWagersWon: user.totalWagersWon || 0,
      studyBuddyName: user.studyBuddyName || 'Siddy',
      activeWager:    user.activeWager || null,
      doubleXPActive: user.doubleXPActive || false,
    });
  } catch (err) {
    console.error('Gamification profile error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/award-xp ──────────────────────────────────────────
router.post('/award-xp', auth, async (req, res) => {
  try {
    const { amount = 0, reason = '', score = null, timeSpent = 0, timeLimit = 0, quizId = null } = req.body;
    const userId = req.user.userId;

    const [user, results] = await Promise.all([
      User.findById(userId),
      QuizResult.find({ userId }),
    ]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const result = await awardXP(user, results, { baseXP: amount, reason, score, timeSpent, timeLimit, quizId });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Award XP error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/wager ─────────────────────────────────────────────
router.post('/wager', auth, async (req, res) => {
  try {
    const { quizId, wagerAmount } = req.body;
    if (!quizId || wagerAmount == null)
      return res.status(400).json({ error: 'quizId and wagerAmount are required' });

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Refund any stale unresolved wager (e.g. the student abandoned that quiz
    // without submitting a result) before placing a new one, so escrowed XP
    // is never silently lost.
    const existing = user.activeWager;
    const refund = (existing && existing.wagerAmount > 0 && existing.quizId && existing.quizId.toString() !== quizId)
      ? existing.wagerAmount
      : 0;

    const wager = Math.max(0, Math.floor(Number(wagerAmount)));
    const availableXP = (user.xp || 0) + refund;
    if (wager > availableXP)
      return res.status(400).json({ error: `Insufficient XP. You have ${availableXP} XP.` });

    // Escrow the wager immediately — it's a real bet from this point on,
    // not just a promise resolved later against a balance that never moved.
    await User.updateOne(
      { _id: req.user.userId },
      {
        $inc: { xp: refund - wager },
        $set: { activeWager: { quizId, wagerAmount: wager } },
      }
    );

    res.json({ success: true, wager: { quizId, wagerAmount: wager } });
  } catch (err) {
    console.error('Wager error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── GET /api/gamification/study-buddy ────────────────────────────────────────
router.get('/study-buddy', auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const [user, results] = await Promise.all([
      User.findById(userId),
      QuizResult.find({ userId }).sort({ createdAt: -1 }).limit(10),
    ]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const streak      = user.currentStreak || 0;
    const xp          = user.xp || 0;
    const level       = user.level || 1;
    const taken       = results.length;
    const avgScore    = taken > 0 ? Math.round(results.reduce((s, r) => s + r.score, 0) / taken) : 0;
    const buddyName   = user.studyBuddyName || 'Siddy';

    // Choose mood + message pool based on user state
    let mood = 'happy';
    let pool = [];

    if (taken === 0) {
      mood = 'encouraging';
      pool = [
        `Hey! I'm ${buddyName}, your study buddy! Take your first quiz and let's get this started! 🎯`,
        `Welcome! I'll be cheering for you every step of the way. Ready to begin? 💪`,
        `Your adventure starts with one quiz. Let's make it happen! 🚀`,
      ];
    } else if (streak >= 7) {
      mood = 'excited';
      pool = [
        `${streak} days in a row — you're UNSTOPPABLE! 🔥`,
        `I can't believe the streak you've got! ${streak} days! Keep going! ⚡`,
        `This dedication is LEGENDARY. ${streak} days and counting! 🌟`,
      ];
    } else if (streak >= 3) {
      mood = 'happy';
      pool = [
        `${streak}-day streak! You're building something special! 🌟`,
        `Consistency is your superpower right now. Day ${streak}! 💪`,
        `Don't break it now — ${streak} days and still going strong!`,
      ];
    } else if (avgScore >= 85) {
      mood = 'impressed';
      pool = [
        `Wow — ${avgScore}% average? You're seriously talented! 🏆`,
        `These scores are elite-level. Can we push for 100% today? 😄`,
        `Top-tier performance! Let's keep raising the bar! 📈`,
      ];
    } else if (avgScore < 55 && taken > 2) {
      mood = 'encouraging';
      pool = [
        `Every expert was once a beginner. You've got this! 💪`,
        `Struggle now, shine later. One more quiz will make a difference! ✨`,
        `I see real improvement ahead — don't give up! 🚀`,
      ];
    } else {
      mood = 'happy';
      pool = [
        `Looking good! Let's push for an even higher score today! 🎯`,
        `Consistency beats intensity — you're on the right track! 📈`,
        `Good job so far! Ready to tackle something harder? 💡`,
      ];
    }

    const message = pool[Math.floor(Math.random() * pool.length)];

    // Detect weak subjects for study tip
    const subjectMap = {};
    for (const r of results) {
      const tag = r.subjectTag || 'General';
      if (!subjectMap[tag]) subjectMap[tag] = { total: 0, count: 0 };
      subjectMap[tag].total += r.score || 0;
      subjectMap[tag].count++;
    }
    const weakSubjects = Object.entries(subjectMap)
      .filter(([, d]) => d.total / d.count < 60)
      .map(([s]) => s);

    let studyTip = null;
    if (weakSubjects.length > 0) {
      studyTip = `Focus on: ${weakSubjects.join(', ')} — these need the most attention right now!`;
    } else if (xp < 100) {
      studyTip = 'Complete a few more quizzes to hit your first XP milestone!';
    } else if (streak === 0 && taken > 0) {
      studyTip = 'Start a new streak today — even one quiz a day makes a huge difference!';
    } else if (level < 3) {
      studyTip = `You're a ${['', 'Novice', 'Apprentice', 'Scholar', 'Expert', 'Master', 'Elite', 'Legend'][level]} — keep earning XP to reach Scholar (300 XP)!`;
    }

    // Try AI-powered personalized motivation message
    let aiMotivation = null;
    if (gemini.ready && taken > 0) {
      try {
        const prompt = `You are ${buddyName}, a friendly digital study mascot for a student learning app called Sidis.
The student has: ${taken} quizzes taken, ${avgScore}% average score, ${streak}-day streak, ${xp} XP, Level ${level}.
${weakSubjects.length > 0 ? `Weak subjects: ${weakSubjects.join(', ')}.` : 'No notable weak subjects.'}

Write ONE short motivational message (2-3 sentences max) as ${buddyName} to this student. Be warm, encouraging, specific to their stats, and add one actionable tip. Keep it under 60 words.
Return JSON: { "message": "..." }`;

        const parsed = await gemini.generateJSON(prompt, { maxOutputTokens: 256 });
        if (parsed.message) aiMotivation = parsed.message;
      } catch (_) { /* AI optional — silently skip */ }
    }

    const levelInfo = getLevelInfo(xp);

    res.json({
      success:      true,
      name:         buddyName,
      mood,
      message:      aiMotivation || message,
      studyTip,
      xp,
      level,
      levelProgress: levelInfo.progress,
      xpToNextLevel: levelInfo.xpToNext,
      streak,
      avgScore,
      quizzesTaken: taken,
    });
  } catch (err) {
    console.error('Study buddy error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── GET /api/gamification/study-journey ──────────────────────────────────────
router.get('/study-journey', auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const [user, results] = await Promise.all([
      User.findById(userId),
      QuizResult.find({ userId }).sort({ createdAt: -1 }),
    ]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const taken    = results.length;
    const avgScore = taken > 0 ? Math.round(results.reduce((s, r) => s + r.score, 0) / taken) : 0;
    const xp       = user.xp || 0;
    const streak   = user.currentStreak || 0;
    const bestStr  = user.bestStreak    || 0;

    // Build recommended quiz for weak subjects
    const subjectMap = {};
    for (const r of results) {
      const tag = r.subjectTag || 'General';
      if (!subjectMap[tag]) subjectMap[tag] = { total: 0, count: 0 };
      subjectMap[tag].total += r.score || 0;
      subjectMap[tag].count++;
    }
    const weakSubjects = Object.entries(subjectMap).filter(([, d]) => d.total / d.count < 60).map(([s]) => s);

    let recommendedQuizzes = [];
    if (weakSubjects.length > 0) {
      recommendedQuizzes = await Quiz.find({
        subject: { $in: weakSubjects.map(s => new RegExp(escapeRegExp(s), 'i')) },
        isPublic: true,
      }).limit(3).select('title subject numQuestions difficulty').lean();
    }
    if (recommendedQuizzes.length === 0) {
      recommendedQuizzes = await Quiz.find({ isPublic: true })
        .limit(3).select('title subject numQuestions difficulty').lean();
    }

    // AI-powered personalised next step
    let aiNextStep = null;
    if (gemini.ready && taken > 0) {
      try {
        const prompt = `Student stats: ${taken} quizzes, ${avgScore}% avg, ${streak}-day streak, ${xp} XP.
${weakSubjects.length > 0 ? `Weak subjects: ${weakSubjects.join(', ')}.` : ''}
Suggest ONE concise actionable study step for this student (max 25 words).
Return JSON: { "step": "..." }`;
        const parsed = await gemini.generateJSON(prompt, { maxOutputTokens: 128 });
        if (parsed.step) aiNextStep = parsed.step;
      } catch (_) {}
    }

    const steps = [
      {
        id: 1, title: 'Take Your First Quiz',
        desc:      'Begin your learning adventure by completing one quiz.',
        xpReward:  20, type: 'quiz',
        completed: taken >= 1,
        link:      '/public-quizzes',
      },
      {
        id: 2, title: 'Score Above 70%',
        desc:      'Show understanding by hitting 70% or higher on a quiz.',
        xpReward:  30, type: 'performance',
        completed: results.some(r => r.score >= 70),
        link:      '/create-quiz',
      },
      {
        id: 3, title: 'Build a 3-Day Streak',
        desc:      'Study three consecutive days to build your habit.',
        xpReward:  50, type: 'streak',
        completed: streak >= 3 || bestStr >= 3,
        link:      '/public-quizzes',
      },
      {
        id: 4, title: 'Complete 5 Quizzes',
        desc:      'Explore multiple topics and subjects.',
        xpReward:  50, type: 'quiz',
        completed: taken >= 5,
        link:      '/public-quizzes',
      },
      {
        id: 5, title: 'Achieve 80% Average Score',
        desc:      'Maintain a strong average across your recent quizzes.',
        xpReward:  75, type: 'performance',
        completed: avgScore >= 80,
        link:      '/my-quizzes',
      },
      {
        id: 6, title: 'Win Your First XP Wager',
        desc:      'Wager XP on a quiz in Exam Mode and come out on top!',
        xpReward:  40, type: 'wager',
        completed: (user.totalWagersWon || 0) >= 1,
        link:      '/my-quizzes',
      },
      {
        id: 7, title: 'Reach Level 3 — Scholar',
        desc:      'Accumulate 300 XP to unlock Scholar status.',
        xpReward:  100, type: 'xp',
        completed: xp >= 300,
        link:      '/over',
      },
      {
        id: 8, title: 'Complete 25 Quizzes',
        desc:      'Become a truly dedicated learner.',
        xpReward:  100, type: 'quiz',
        completed: taken >= 25,
        link:      '/public-quizzes',
      },
      {
        id: 9, title: 'Score Perfect 100%',
        desc:      'Prove absolute mastery with a flawless quiz.',
        xpReward:  150, type: 'performance',
        completed: results.some(r => r.score === 100),
        link:      '/create-quiz',
      },
      {
        id: 10, title: 'Reach Level 5 — Master',
        desc:      'Accumulate 1 000 XP to achieve Master status.',
        xpReward:  200, type: 'xp',
        completed: (user.level || 1) >= 5,
        link:      '/over',
      },
    ];

    const completedSteps  = steps.filter(s => s.completed).length;
    const totalXPReward   = steps.reduce((s, st) => s + st.xpReward, 0);
    const earnedXPReward  = steps.filter(s => s.completed).reduce((s, st) => s + st.xpReward, 0);

    res.json({
      success:         true,
      steps,
      completedSteps,
      totalSteps:      steps.length,
      totalXPReward,
      earnedXPReward,
      journeyProgress: Math.round((completedSteps / steps.length) * 100),
      recommendedQuizzes: recommendedQuizzes.map(q => ({
        id: q._id, title: q.title, subject: q.subject,
        numQuestions: q.numQuestions, difficulty: q.difficulty,
      })),
      aiNextStep,
      weakSubjects,
    });
  } catch (err) {
    console.error('Study journey error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/buy-powerup ───────────────────────────────────────
router.post('/buy-powerup', auth, async (req, res) => {
  try {
    const { powerUp } = req.body;
    if (!POWERUP_COSTS[powerUp])
      return res.status(400).json({ error: 'Invalid power-up type' });

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const cost = POWERUP_COSTS[powerUp];
    if ((user.xp || 0) < cost)
      return res.status(400).json({ error: `Need ${cost} XP. You have ${user.xp || 0}.` });

    // Use atomic $inc so Mixed-type powerUps field is actually persisted
    await User.updateOne(
      { _id: req.user.userId },
      { $inc: { xp: -cost, [`powerUps.${powerUp}`]: 1 } }
    );

    res.json({
      success:     true,
      powerUp,
      quantity:    (user.powerUps?.[powerUp] || 0) + 1,
      xpRemaining: (user.xp || 0) - cost,
    });
  } catch (err) {
    console.error('Buy power-up error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/use-powerup ───────────────────────────────────────
router.post('/use-powerup', auth, async (req, res) => {
  try {
    const { powerUp } = req.body;
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const powerUps = user.powerUps || { timeFreeze: 0, fiftyFifty: 0, hint: 0, doubleXP: 0 };
    if ((powerUps[powerUp] || 0) <= 0)
      return res.status(400).json({ error: 'No power-ups of this type available' });

    const updateOp = {
      $inc: { [`powerUps.${powerUp}`]: -1 },
    };
    if (powerUp === 'doubleXP') updateOp.$set = { doubleXPActive: true };
    await User.updateOne({ _id: req.user.userId }, updateOp);

    res.json({
      success:        true,
      powerUp,
      remaining:      (powerUps[powerUp] || 0) - 1,
      doubleXPActive: powerUp === 'doubleXP' ? true : (user.doubleXPActive || false),
    });
  } catch (err) {
    console.error('Use power-up error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/name-buddy ────────────────────────────────────────
router.post('/name-buddy', auth, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || name.trim().length < 1 || name.trim().length > 20)
      return res.status(400).json({ error: 'Name must be 1–20 characters' });
    const profanityFilter = await getProfanityFilter();
    if (profanityFilter?.isProfane(name.trim()))
      return res.status(400).json({ error: 'That name isn\'t allowed — please choose a different one.' });

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    await User.updateOne(
      { _id: req.user.userId },
      { $set: { studyBuddyName: name.trim() } }
    );

    res.json({ success: true, name: name.trim() });
  } catch (err) {
    console.error('Name buddy error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── GET /api/gamification/badges ─────────────────────────────────────────────
router.get('/badges', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const allBadges = Object.entries(BADGE_DEFS).map(([id, def]) => ({
      id, ...def, earned: (user.badges || []).includes(id),
    }));

    res.json({ success: true, badges: user.badges || [], allBadges });
  } catch (err) {
    console.error('Badges error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── GET /api/gamification/motivation ─────────────────────────────────────────
// Returns a motivational insight / notification message
router.get('/motivation', auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const [user, results] = await Promise.all([
      User.findById(userId),
      QuizResult.find({ userId }).sort({ createdAt: -1 }).limit(5),
    ]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const streak   = user.currentStreak || 0;
    const xp       = user.xp || 0;
    const level    = user.level || 1;
    const taken    = results.length;
    const avgScore = taken > 0 ? Math.round(results.reduce((s, r) => s + r.score, 0) / taken) : 0;
    const { title: levelTitle } = getLevelInfo(xp);

    // Generate AI motivation if available
    let aiMessage = null;
    if (gemini.ready) {
      try {
        const prompt = `You are an AI coach for a student learning app called Sidis.
Student: ${taken} quizzes, ${avgScore}% avg score, ${streak}-day streak, ${xp} XP (Level ${level}: ${levelTitle}).
Write ONE motivational push-notification message (max 20 words). Be specific and inspiring.
Return JSON: { "title": "short title", "body": "message body" }`;

        const parsed = await gemini.generateJSON(prompt, { maxOutputTokens: 128 });
        if (parsed.title && parsed.body) aiMessage = parsed;
      } catch (_) {}
    }

    // Fallback pool
    const fallbackMessages = [
      { title: '🔥 Keep the streak alive!',  body: `Day ${streak || 1} — quiz now to protect your streak!` },
      { title: '⚡ XP is waiting',            body: `You're ${xp} XP into Level ${level}. Let's push further!` },
      { title: '🎯 Daily challenge',           body: 'Beat your last score and earn a streak bonus today!' },
      { title: '🚀 Level up is close!',        body: `Keep going — you're a ${levelTitle} on the rise!` },
      { title: '💡 Study smarter today',       body: 'Try Exam Mode and wager XP to earn even more rewards!' },
    ];

    const msg = aiMessage || fallbackMessages[Math.floor(Math.random() * fallbackMessages.length)];

    res.json({ success: true, notification: msg, xp, level, streak, levelTitle });
  } catch (err) {
    console.error('Motivation error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/spin-discount ─────────────────────────────────────
const SPIN_COST = 100; // XP per spin
// Mixed prize pool: 'percent' prizes work exactly as before (banked onto
// User.discounts, applied at next checkout). 'freeAccess' prizes grant raw
// access time immediately via grantBonusAccessDays instead of a code to redeem.
const DISCOUNT_WHEEL = [
  { type: 'percent',    label: '5% Off',       value: 5,  rarity: 'common',    weight: 24, emoji: '🎁' },
  { type: 'percent',    label: '10% Off',      value: 10, rarity: 'uncommon',  weight: 18, emoji: '🎀' },
  { type: 'percent',    label: '15% Off',      value: 15, rarity: 'rare',      weight: 12, emoji: '🎊' },
  { type: 'percent',    label: '20% Off',      value: 20, rarity: 'epic',      weight: 7,  emoji: '⭐' },
  { type: 'percent',    label: '25% Off',      value: 25, rarity: 'legendary', weight: 3,  emoji: '💫' },
  { type: 'percent',    label: '50% Off',      value: 50, rarity: 'mythic',    weight: 1,  emoji: '🌟' },
  { type: 'freeAccess', label: '2 Days Free',  days: 2,   rarity: 'common',    weight: 16, emoji: '🕑' },
  { type: 'freeAccess', label: '5 Days Free',  days: 5,   rarity: 'uncommon',  weight: 10, emoji: '📅' },
  { type: 'freeAccess', label: '1 Week Free',  days: 7,   rarity: 'rare',      weight: 6,  emoji: '🗓️' },
  { type: 'freeAccess', label: '2 Weeks Free', days: 14,  rarity: 'epic',      weight: 2,  emoji: '🎉' },
  { type: 'freeAccess', label: '1 Month Free', days: 30,  rarity: 'legendary', weight: 1,  emoji: '👑' },
];

function spinWheel() {
  const total  = DISCOUNT_WHEEL.reduce((s, d) => s + d.weight, 0);
  let rand     = Math.random() * total;
  for (const slot of DISCOUNT_WHEEL) {
    rand -= slot.weight;
    if (rand <= 0) return slot;
  }
  return DISCOUNT_WHEEL[0];
}

router.post('/spin-discount', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if ((user.xp || 0) < SPIN_COST)
      return res.status(400).json({ error: `Need ${SPIN_COST} XP to spin. You have ${user.xp || 0} XP.` });

    const slot = spinWheel();

    if (slot.type === 'freeAccess') {
      const { appliedImmediately, expiresAt } = await grantBonusAccessDays(req.user.userId, slot.days, {
        plan: 'promo_pass', planName: `${slot.label} (Spin Wheel)`,
      });
      await User.updateOne({ _id: req.user.userId }, { $inc: { xp: -SPIN_COST, spinCount: 1 } });

      return res.json({
        success:     true,
        prize:       { type: 'freeAccess', label: slot.label, rarity: slot.rarity, emoji: slot.emoji, days: slot.days, appliedImmediately, expiresAt },
        xpRemaining: (user.xp || 0) - SPIN_COST,
        spinCount:   (user.spinCount || 0) + 1,
      });
    }

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // 30-day validity

    const newDiscount = {
      id:        `disc_${Date.now()}`,
      label:     slot.label,
      value:     slot.value,
      rarity:    slot.rarity,
      emoji:     slot.emoji,
      code:      `SIDIS${slot.value}OFF${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      expiresAt: expiresAt.toISOString(),
      used:      false,
    };

    const currentDiscounts = Array.isArray(user.discounts) ? user.discounts : [];

    await User.updateOne(
      { _id: req.user.userId },
      {
        $inc: { xp: -SPIN_COST, spinCount: 1 },
        $set: { discounts: [...currentDiscounts, newDiscount] },
      }
    );

    res.json({
      success:     true,
      prize:       { type: 'percent', ...newDiscount },
      xpRemaining: (user.xp || 0) - SPIN_COST,
      spinCount:   (user.spinCount || 0) + 1,
    });
  } catch (err) {
    console.error('Spin discount error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── GET /api/gamification/my-discounts ───────────────────────────────────────
router.get('/my-discounts', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select('discounts spinCount xp adsRemovedUntil');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const now       = new Date();
    const discounts = (Array.isArray(user.discounts) ? user.discounts : [])
      .filter(d => !d.used && new Date(d.expiresAt) > now);

    const adsActive = user.adsRemovedUntil && new Date(user.adsRemovedUntil) > now;

    res.json({
      success:         true,
      discounts,
      spinCount:       user.spinCount || 0,
      xp:              user.xp || 0,
      spinCost:        SPIN_COST,
      adsActive,
      adsRemovedUntil: user.adsRemovedUntil || null,
    });
  } catch (err) {
    console.error('My discounts error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/remove-ads ────────────────────────────────────────
const ADS_PLANS = {
  week:  { days: 7,  cost: 150, label: '7 Days Ad-Free'  },
  month: { days: 30, cost: 400, label: '30 Days Ad-Free' },
};

router.post('/remove-ads', auth, async (req, res) => {
  try {
    const { plan = 'week' } = req.body;
    if (!ADS_PLANS[plan])
      return res.status(400).json({ error: 'Invalid plan. Choose "week" or "month".' });

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const { days, cost, label } = ADS_PLANS[plan];
    if ((user.xp || 0) < cost)
      return res.status(400).json({ error: `Need ${cost} XP for ${label}. You have ${user.xp || 0} XP.` });

    const now    = new Date();
    // Extend from current expiry if already active
    const base   = (user.adsRemovedUntil && new Date(user.adsRemovedUntil) > now)
      ? new Date(user.adsRemovedUntil) : now;
    const until  = new Date(base);
    until.setDate(until.getDate() + days);

    await User.updateOne(
      { _id: req.user.userId },
      { $inc: { xp: -cost }, $set: { adsRemovedUntil: until } }
    );

    res.json({
      success:         true,
      label,
      adsRemovedUntil: until,
      xpRemaining:     (user.xp || 0) - cost,
    });
  } catch (err) {
    console.error('Remove ads error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// App page directory the tutor draws on to route students to the right
// feature — keep in sync with the routes actually defined in src/App.jsx.
const APP_PAGES = [
  { route: '/over',           label: 'Dashboard',          desc: 'Home base — stats, streak, XP, and your recommended next action.' },
  { route: '/ai-tutor',       label: 'AI Tutor',           desc: 'Upload a note and get taught through it section by section, with a quiz or flashcard check after each one and a readiness report at the end.' },
  { route: '/create-quiz',    label: 'Create a Quiz',      desc: 'Generate an AI quiz from a topic, pasted text, or an uploaded PDF/DOCX.' },
  { route: '/my-quizzes',     label: 'My Quizzes',         desc: 'Your quiz history and past results.' },
  { route: '/public-quizzes', label: 'Browse Quizzes',     desc: 'Community quizzes made by other students, searchable by subject.' },
  { route: '/create-flashcard', label: 'Create Flashcards', desc: 'Generate flashcards from a topic, pasted text, or an uploaded PDF.' },
  { route: '/my-flashcards',  label: 'My Flashcards',      desc: 'Your saved flashcard sets and study progress.' },
  { route: '/public-flashcards', label: 'Browse Flashcards', desc: 'Community flashcard sets made by other students.' },
  { route: '/sid-iq',         label: "Sidis IQ",           desc: 'Adaptive learning profile — exam readiness score, weak/strong subjects, personalised recommendations.' },
  { route: '/study-journey',  label: 'Study Journey',      desc: 'Guided step-by-step milestones with XP rewards.' },
  { route: '/more-tools',     label: 'More Tools',         desc: 'Hub for Study Planner, Study Catch-Up, Question Forecaster, Discount Randomizer, Ads Remover.' },
  { route: '/study-planner',  label: 'Study Planner',      desc: 'AI-generated day-by-day study schedule for an upcoming exam.' },
  { route: '/forecaster',     label: 'Question Forecaster', desc: 'Upload past exam papers and the AI predicts likely topics.' },
  { route: '/study-catchup',  label: 'Study Catch-Up',     desc: 'Behind on class? Upload lecture docs and get an AI summary, mini-quiz, and flashcards.' },
  { route: '/exam-mode',      label: 'Exam Mode',          desc: 'Upload course material for a guided walkthrough, Q&A study chat, then a proper timed exam with pass/fail feedback.' },
  { route: '/discount',       label: 'Discount Randomizer', desc: 'Fun discount/reward spinner tool.' },
  { route: '/ads-remover',    label: 'Remove Ads',         desc: 'Turn off in-app ads.' },
  { route: '/profile',        label: 'Profile & Billing',  desc: 'Account settings, subscription plan, and upgrading/managing billing.' },
  { route: '/pricing',        label: 'Pricing',            desc: 'Compare all subscription plans and prices.' },
];

// The two routes where routing the student there isn't the end of the
// job — they also need a title/subject to get started, so the tutor is
// asked to prefill those too (used by the frontend to pre-fill the
// create form instead of landing on an empty one).
const HANDOFF_ROUTES = new Set(['/ai-tutor', '/study-catchup']);

// ─── POST /api/gamification/tutor-chat ────────────────────────────────────────
// Real conversational AI tutor powering the StudyBuddy "Chat" tab. Grounds
// every answer in the student's own data (recent scores, weak topics, active
// study plan) so "why did I score low" / "what should I review next" get real
// answers instead of generic advice. Chat history is passed in by the client
// and not persisted server-side (kept intentionally simple/ephemeral).
router.post('/tutor-chat', auth, async (req, res) => {
  if (!gemini.ready) return res.status(503).json({ error: 'AI service is temporarily unavailable. Please try again shortly.' });

  try {
    const { message, history } = req.body;
    if (!message || !message.trim()) return res.status(400).json({ error: 'message is required' });

    const userId = req.user.userId;
    const [planKey, user, results, weakTopics, plan, scheduleContext] = await Promise.all([
      getUserPlan(userId),
      User.findById(userId).select('fullName studyBuddyName xp level currentStreak tutorChatCount tutorChatCountDate'),
      QuizResult.find({ userId }).sort({ createdAt: -1 }).limit(10).lean(),
      TopicMastery.find({ userId, status: 'weak' }).sort({ masteryScore: 1 }).limit(5).lean(),
      StudyPlan.findOne({ userId, examDate: { $gt: new Date() } }).sort({ examDate: 1 }).lean(),
      getScheduleContext(userId).catch(() => null), // never block the chat on this
    ]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Daily rate limit — free/exam_mode tiers only, paid tiers are unlimited.
    // Only checked here; the counter is only incremented once a reply is
    // actually generated below, so a failed/unavailable AI call never burns
    // part of the student's daily quota for nothing.
    const { tutorChatDailyLimit } = await getPlanFeatures(planKey);
    let usedToday = 0;
    if (tutorChatDailyLimit !== -1) {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const lastCountDate = user.tutorChatCountDate ? new Date(user.tutorChatCountDate) : null;
      if (lastCountDate) lastCountDate.setHours(0, 0, 0, 0);
      const sameDay = lastCountDate && lastCountDate.getTime() === todayStart.getTime();
      usedToday = sameDay ? (user.tutorChatCount || 0) : 0;

      if (usedToday >= tutorChatDailyLimit) {
        return res.status(403).json({
          error: `You've used all ${tutorChatDailyLimit} AI tutor messages for today. Upgrade your plan for unlimited chat.`,
          limitReached: true,
        });
      }
    }

    const avgScore = results.length > 0
      ? Math.round(results.reduce((s, r) => s + (r.score || 0), 0) / results.length)
      : null;
    const recentScoresStr = results.slice(0, 5).map(r => `${r.subjectTag || 'General'}: ${r.score}%`).join(', ') || 'no quizzes taken yet';
    const weakStr = weakTopics.map(t => `${t.topic} (${t.subject}, ${t.masteryScore}% mastery)`).join(', ') || 'none identified yet';
    const planStr = plan
      ? `"${plan.examName}" on ${new Date(plan.examDate).toDateString()} — ${plan.schedule.filter(s => s.completed).length}/${plan.schedule.length} sessions done`
      : 'no active study plan';
    const firstName = (user?.fullName || '').trim().split(/\s+/)[0] || '';

    // What this student's CURRENT plan doesn't unlock yet — lets the bot make
    // a real, specific, correctly-priced upgrade pitch when a natural
    // opening comes up, instead of either staying silent or guessing.
    const planFeatures = await getPlanFeatures(planKey);
    const requiredPlanMap = await getFeatureRequiredPlanMap(UPSELL_FEATURE_KEYS);
    const lockedFeatures = UPSELL_FEATURE_KEYS
      .filter((key) => !planFeatures[key] && requiredPlanMap[key])
      .map((key) => {
        const labels = {
          moreTools: 'Study Planner, Study Catch-Up, and other extra tools', studyJourney: 'Study Journey',
          examMode: 'Exam Mode (guided walkthrough + timed exam)', studyBuddy: 'unlimited AI tutor chat',
          forecaster: 'the Question Forecaster', sidIQ: "Sidis IQ adaptive learning profile",
        };
        return `${labels[key] || key} (needs ${requiredPlanMap[key]})`;
      });

    const historyText = Array.isArray(history)
      ? history.slice(-6).map(h => `${h.role === 'user' ? 'Student' : 'Tutor'}: ${h.content}`).join('\n')
      : '';

    // Cross-tool schedule awareness (utils/scheduleContext.js) — so the
    // tutor can reason about actual available time instead of guessing or
    // asking when it doesn't need to.
    const scheduleStr = scheduleContext
      ? [
          scheduleContext.nearestExam
            ? `${scheduleContext.nearestExam.examName} exam in ${scheduleContext.nearestExam.daysLeft} day(s)${scheduleContext.isExamWeek ? ' — EXAM WEEK' : ''}`
            : 'no upcoming exam on their calendar',
          `${scheduleContext.availableMinutesToday} minute(s) of study time still scheduled for today`,
        ].join('; ')
      : 'no schedule data available';

    const prompt = `You are ${user?.studyBuddyName || 'Siddy'}, a warm, upbeat, genuinely engaging personal AI tutor AND app guide inside a study app called Sidis — think of a great tutor who also happens to know the product inside out and isn't shy about recommending the right upgrade when it genuinely helps.

Student context (ground your answer in this — don't ask for info you already have here):
${firstName ? `- Name: ${firstName}\n` : ''}- Recent quiz scores: ${recentScoresStr}
- Average score (last 10 quizzes): ${avgScore !== null ? avgScore + '%' : 'no data yet'}
- Weakest topics: ${weakStr}
- Current streak: ${user?.currentStreak || 0} days, Level ${user?.level || 1}, ${user?.xp || 0} XP
- Active study plan: ${planStr}
- Schedule right now: ${scheduleStr}
- Current plan: ${await getPlanName(planKey)}${lockedFeatures.length ? `\n- NOT yet unlocked on their plan: ${lockedFeatures.join('; ')}` : ' (already has full access to everything)'}
${historyText ? `\nRecent conversation:\n${historyText}\n` : ''}
Student's new message: "${message.trim()}"

BE INTERACTIVE, not a one-way answer machine: use their name naturally sometimes, react to their actual situation (celebrate a streak or a good score, show real concern about a weak topic), vary your energy instead of sounding the same every time, and — when it fits the moment — end with a short, genuine follow-up question that moves the conversation forward (e.g. "want me to quiz you on that right now?") rather than just stopping. Don't force a question onto every single reply if the conversation doesn't call for one.

Reply as their tutor — be specific and reference their real data above where relevant (e.g. if asked why they scored low, name a real weak topic; if asked what to review next, recommend one of their actual weak topics). If asked to generate a revision question, include one short question and its answer directly in your reply. No markdown headers.

FORMATTING: if your answer involves a calculation, a multi-step solution, or a list of distinct points, lay it out clearly — a short line per step (use actual newlines between them), not one dense run-on paragraph. For any mathematical, chemical, or scientific notation (exponents, fractions, roots, subscripts, Greek letters — e.g. x², H2O, √, π), write it using standard inline LaTeX delimited by single dollar signs, e.g. $x^2$, $H_2O$, $\\sqrt{16}$, $\\pi$ — never as plain-text approximations like "x^2" or spelled out in words, since this gets rendered as real math for the student. NEVER use a bare dollar sign for a money amount (don't write "$4,000") — the renderer treats a pair of dollar signs as a math formula, so a currency "$" breaks the next real equation after it. For money, write "₦4,000" or "4,000 naira" instead.

MATCH YOUR LENGTH TO THE QUESTION — don't default to the same length every time: for a quick check-in, a yes/no, or anything that has a short real answer, give a short reply (1-3 sentences) that hits the point directly, the way a real tutor would rather than padding it out. When they ask for an explanation, say "explain", "why", "I don't get it", "go deeper", or ask a genuine conceptual/how-does-this-work question, go as long and thorough as the topic actually needs — walk through it properly with real depth, don't cut it short just to stay brief. Read what they're actually asking for and size the reply to that, not to a fixed word count.

YOU ARE ALSO A SHARP, NATURAL SALES REP for Sidis' paid plans — genuinely, not pushily. When a real opening comes up (they hit a limit, ask about a feature they don't have, mention exam stress a locked feature would solve, or their study pattern shows they'd clearly benefit), mention the specific plan and price from "NOT yet unlocked" above and say concretely what it'd do for THEM right now — never a generic "consider upgrading!", always tied to their actual moment. Never bring it up in a reply that has nothing to do with it, never more than once every few messages, and never if they're already on full access.

You are also the app's guide AND its router — not just a link-dropper. When a student describes an academic problem (behind on a topic, exam coming up, doesn't understand something, wants to get ahead), figure out which ONE tool actually fits best right now and send them there, using their schedule above:
- AI Tutor (/ai-tutor): they want to learn/understand a topic properly, section by section, with checks along the way — good for real depth when they have reasonable time.
- Study Catch-Up (/study-catchup): they're behind and have (or can get) the actual class material to catch up on fast — summary + quiz + flashcards, good when time is tighter.
- Exam Mode (/exam-mode): an exam is close (check the schedule above — exam week or a few days out) and they need focused exam prep, not general learning.
- Study Planner (/study-planner): they have no active plan and need their study time organized first, before diving into any one topic.
- Question Forecaster (/forecaster): they want to predict what's likely to be examined, from past papers.
Only recommend one of these five when the student's message actually describes a real study problem to solve, not for small talk or app-navigation questions — for those, pick whichever APP_PAGES entry fits instead (or null).

If you genuinely can't tell AI Tutor vs Study Catch-Up apart yet (e.g. you don't know if they have material to upload, or whether they're pressed for time), ask ONE short clarifying question in your reply instead of guessing — e.g. "Do you have your notes/slides to upload, or should we build this up from scratch?" or "How much time do you realistically have for this today?" — and leave suggestedRoute null until they answer. Don't ask when the schedule/context above already answers it for you (e.g. exam week → straight to Exam Mode).

When you DO route to /ai-tutor or /study-catchup specifically, also fill prefillTitle/prefillSubject with your best short guess from the conversation (e.g. title: "Thermodynamics basics", subject: "Physics") so the app can pre-fill the upload form instead of handing them a blank page — leave both null for every other route.

For any other navigation/feature question, mention it naturally in your reply AND set suggestedRoute/suggestedLabel so the app can show a button to jump straight there. Only pick a route when it's genuinely the right next step — leave both null for plain conversation. Full page list:
${APP_PAGES.map(p => `- ${p.route} — "${p.label}": ${p.desc}`).join('\n')}

Return JSON: { "reply": "...", "suggestedRoute": "/exact-route-from-list-or-null", "suggestedLabel": "short button text or null", "prefillTitle": "short title or null", "prefillSubject": "short subject or null" }`;

    let reply, suggestedRoute = null, suggestedLabel = null, prefillTitle = null, prefillSubject = null;
    try {
      const parsed = await gemini.generateJSON(prompt, { maxOutputTokens: 1500, temperature: 0.7 });
      reply = parsed.reply;
      const validRoute = APP_PAGES.find(p => p.route === parsed.suggestedRoute);
      if (validRoute) {
        suggestedRoute = validRoute.route;
        suggestedLabel = (typeof parsed.suggestedLabel === 'string' && parsed.suggestedLabel.trim())
          ? parsed.suggestedLabel.trim().slice(0, 40)
          : validRoute.label;
        if (HANDOFF_ROUTES.has(validRoute.route)) {
          if (typeof parsed.prefillTitle === 'string' && parsed.prefillTitle.trim()) prefillTitle = parsed.prefillTitle.trim().slice(0, 80);
          if (typeof parsed.prefillSubject === 'string' && parsed.prefillSubject.trim()) prefillSubject = parsed.prefillSubject.trim().slice(0, 40);
        }
      }
    } catch (aiErr) {
      console.error('Tutor chat AI error:', aiErr.message);
      return res.status(500).json({ error: 'AI failed to respond. Try again.' });
    }
    if (!reply) return res.status(500).json({ error: 'AI returned an empty response.' });

    if (tutorChatDailyLimit !== -1) {
      await User.updateOne({ _id: userId }, { $set: { tutorChatCount: usedToday + 1, tutorChatCountDate: new Date() } });
    }

    // Fire-and-forget usage tracking — tutorChatCount above resets daily
    // (it's a rate-limit counter, not a history), so this is the only
    // record of lifetime Study Buddy usage for the admin feature-usage
    // overview. Never allowed to block or fail the actual chat reply.
    ActivityLog.create({ userId, action: 'tutor_chat_message', entityType: 'user' }).catch(() => {});

    res.json({ success: true, reply, suggestedRoute, suggestedLabel, prefillTitle, prefillSubject });
  } catch (err) {
    console.error('Tutor chat error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── POST /api/gamification/redeem-xp ─────────────────────────────────────────
// Trade XP directly for temporary full access (Exam Mode, Sidis IQ, every other
// paid feature) — implemented as a short-lived Subscription so it rides on
// the exact same access-gating path (getEffectiveSubscription/getPlanFeatures)
// every real paid plan uses, rather than a parallel "unlock" system.
// Granting goes through grantBonusAccessDays, which extends the student's
// own active subscription instead of starting a wastefully-concurrent one if
// they're already on a paid plan.
const XP_PASS_OPTIONS = {
  day:  { days: 1, cost: 120, label: '24-Hour Full Access Pass' },
  week: { days: 7, cost: 500, label: '7-Day Full Access Pass'  },
};

router.post('/redeem-xp', auth, async (req, res) => {
  try {
    const { option = 'day' } = req.body;
    const choice = XP_PASS_OPTIONS[option];
    if (!choice) return res.status(400).json({ error: 'Invalid option. Choose "day" or "week".' });

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if ((user.xp || 0) < choice.cost)
      return res.status(400).json({ error: `Need ${choice.cost} XP for the ${choice.label}. You have ${user.xp || 0} XP.` });

    const { appliedImmediately, expiresAt } = await grantBonusAccessDays(req.user.userId, choice.days, {
      plan: 'xp_pass', planName: choice.label,
    });

    await User.updateOne({ _id: req.user.userId }, { $inc: { xp: -choice.cost } });

    res.json({
      success:     true,
      label:       choice.label,
      appliedImmediately,
      expiresAt,
      xpRemaining: (user.xp || 0) - choice.cost,
    });
  } catch (err) {
    console.error('Redeem XP error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
