// routes/admin.js
const express = require("express");
const router = express.Router();
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Quiz = require("../models/Quiz");
const QuizResult = require("../models/QuizResult");
const FlashcardSet = require("../models/FlashcardSet");
const ActivityLog = require("../models/ActivityLog");
const Subscription = require("../models/Subscription");
const CatchUpSession = require("../models/CatchUpSession");
const ExamModeSession = require("../models/ExamModeSession");
const StudyPlan = require("../models/StudyPlan");
const ExamForecast = require("../models/ExamForecast");
const Package = require("../models/Package");
const Referral = require("../models/Referral");
const DiscountCode = require("../models/DiscountCode");
const FeatureReview = require("../models/FeatureReview");
const { extractPdfText, pdfParseAvailable } = require("../utils/pdfExtract");
const { resolveUploadedFiles } = require("../utils/blobFetch");
const { DISCIPLINE_MCQ_INSTRUCTION } = require("../utils/disciplinePrompt");
const { getDifficultyInstruction } = require("../utils/difficultyPrompt");
const mammoth = require("mammoth");
const adminAuth = require("../middlewares/adminAuth");

require("dotenv").config();

// Escapes regex special characters so a search term like "O'Brien (test)"
// is treated as a literal substring instead of throwing/misbehaving as a
// malformed regex pattern.
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Shared by the dashboard's "Weekly Activity Trend" and each user's own
// activity breakdown — one real point per actual calendar day, oldest to
// newest ending today, zero-filled for quiet days (never just omitted,
// which would silently compress the X-axis and misrepresent the range).
// `days` defaults to 7 (weekly) but the per-user route also accepts 14
// (bi-weekly) and 30 (monthly) via a ?days= query param.
function startOfDaysAgo(now, days = 7) {
  const d = new Date(now);
  d.setDate(d.getDate() - (days - 1));
  d.setHours(0, 0, 0, 0);
  return d;
}
function buildTrend(dateCountPairs, now, days = 7) {
  const countByDate = new Map(dateCountPairs.map(d => [d._id, d.count]));
  const trend = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    // Past ~16 points a weekday-only label gets ambiguous (two Mondays
    // look identical), so longer ranges get "Jan 5" style labels instead.
    const name = days > 16
      ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : d.toLocaleDateString('en-US', { weekday: 'short' });
    trend.push({ name, active: countByDate.get(key) || 0 });
  }
  return trend;
}
// Back-compat aliases for the dashboard's fixed 7-day trend.
function startOfSevenDaysAgo(now) { return startOfDaysAgo(now, 7); }
function buildWeeklyTrend(dateCountPairs, now) { return buildTrend(dateCountPairs, now, 7); }
const ALLOWED_TREND_RANGES = [7, 14, 30];
const { gemini, capText } = require("../utils/ai");

// ==================== ADMIN LOGIN ====================
// Real, server-verified admin auth — credentials live only as an email +
// bcrypt hash in env vars, never in frontend source. Must be defined before
// the router.use(adminAuth) gate below so the login route itself stays
// reachable without a token.
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: "Email and password are required" });

    const adminEmail = process.env.ADMIN_EMAIL;
    const adminHash  = process.env.ADMIN_PASSWORD_HASH;
    if (!adminEmail || !adminHash) {
      console.error("[admin] ADMIN_EMAIL / ADMIN_PASSWORD_HASH not configured");
      return res.status(503).json({ error: "Admin login is not configured on this server." });
    }

    const emailMatches = email.trim().toLowerCase() === adminEmail.trim().toLowerCase();
    // Always run bcrypt.compare even on an email mismatch, using the real
    // hash either way, so a wrong email doesn't return faster than a wrong
    // password (fixed response time regardless of which part was wrong).
    const passwordMatches = await bcrypt.compare(password, adminHash);

    if (!emailMatches || !passwordMatches) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const token = jwt.sign({ isAdmin: true, email: adminEmail }, process.env.JWT_SECRET, { expiresIn: "12h" });
    res.json({ success: true, token, email: adminEmail });
  } catch (err) {
    console.error("[admin] login error:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// Every route below this line requires a valid admin JWT.
router.use(adminAuth);

// ==================== FEATURE REVIEWS ====================
router.get('/feature-reviews', async (req, res) => {
  try {
    const feature = (req.query.feature || '').trim();
    const rating = parseInt(req.query.rating, 10);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = 25;
    const filter = {};
    if (feature) filter.feature = feature;
    if (Number.isInteger(rating) && rating >= 1 && rating <= 5) filter.rating = rating;

    const [reviews, summary, total] = await Promise.all([
      FeatureReview.find(filter)
        .populate('userId', 'fullName email')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      FeatureReview.aggregate([
        { $group: {
          _id: '$feature',
          count: { $sum: 1 },
          averageRating: { $avg: '$rating' },
          comments: { $sum: { $cond: [{ $ne: ['$reason', ''] }, 1, 0] } },
        } },
        { $sort: { count: -1, _id: 1 } },
      ]),
      FeatureReview.countDocuments(filter),
    ]);

    res.json({ success: true, reviews, summary, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error('[admin] feature reviews error:', error.message);
    res.status(500).json({ error: 'Failed to fetch feature reviews.' });
  }
});

// ==================== USERS MANAGEMENT ====================

/* Get all users with stats + active subscription plan */
router.get("/users", async (req, res) => {
  try {
    const page  = parseInt(req.query.page)  || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip  = (page - 1) * limit;

    // Search spans the ENTIRE user collection, not just the currently
    // loaded page — without this, "search" only ever matched whichever 10
    // users happened to already be on screen.
    const search = (req.query.search || "").trim();
    const searchFilter = search
      ? { $or: [
          { fullName: { $regex: escapeRegex(search), $options: "i" } },
          { email:    { $regex: escapeRegex(search), $options: "i" } },
        ] }
      : {};

    const [users, total] = await Promise.all([
      User.find(searchFilter).select("-password").sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      User.countDocuments(searchFilter),
    ]);

    const now = new Date();

    const enriched = await Promise.all(
      users.map(async (user) => {
        const [quizCount, quizResultCount, flashcardCount, activeSub, scoreAgg] = await Promise.all([
          Quiz.countDocuments({ userId: user._id }),
          QuizResult.countDocuments({ userId: user._id }),
          FlashcardSet.countDocuments({ userId: user._id }),
          Subscription.findOne({
            userId: user._id,
            status: 'active',
            $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
          }).lean(),
          QuizResult.aggregate([
            { $match: { userId: user._id } },
            { $group: { _id: null, avg: { $avg: "$score" } } },
          ]),
        ]);

        return {
          id: user._id,
          fullName: user.fullName,
          email: user.email,
          phoneNumber: user.phoneNumber,
          isAdmin: user.isAdmin,
          createdAt: user.createdAt,
          lastLogin: user.lastLogin,
          lastActive: user.lastActive,
          isActive: user.isActive,
          stats: {
            quizzesCreated: quizCount,
            quizzesTaken: quizResultCount,
            flashcardsCreated: flashcardCount,
            averageScore: scoreAgg.length ? Math.round(scoreAgg[0].avg || 0) : 0,
            totalScore: user.totalScore,
            hoursPracticed: user.hoursPracticed,
            xp: user.xp,
            level: user.level,
            currentStreak: user.currentStreak,
          },
          subscription: activeSub ? {
            plan:     activeSub.plan,
            planName: activeSub.planName,
            status:   activeSub.status,
            expiresAt: activeSub.expiresAt,
            amount:   activeSub.amount,
          } : null,
        };
      })
    );

    res.json({ success: true, users: enriched, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    console.error("Fetch users error:", err);
    res.status(500).json({ error: "Failed to fetch users" });
  }
});

/* Get single user details with full history */
router.get("/users/:userId", async (req, res) => {
  try {
    const user = await User.findById(req.params.userId).select("-password");
    if (!user) return res.status(404).json({ error: "User not found" });

    const trendDays = ALLOWED_TREND_RANGES.includes(parseInt(req.query.days))
      ? parseInt(req.query.days)
      : 7;

    const now = new Date();
    const [quizzes, quizResults, flashcards, activities, subscriptions, trendAgg] = await Promise.all([
      Quiz.find({ userId: user._id }).lean(),
      QuizResult.find({ userId: user._id }).lean(),
      FlashcardSet.find({ userId: user._id }).lean(),
      ActivityLog.find({ userId: user._id }).sort({ timestamp: -1 }).limit(50).lean(),
      Subscription.find({ userId: user._id }).sort({ createdAt: -1 }).lean(),
      ActivityLog.aggregate([
        { $match: { userId: user._id, timestamp: { $gte: startOfDaysAgo(now, trendDays) } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } }, count: { $sum: 1 } } },
      ]),
    ]);

    res.json({
      success: true,
      user,
      quizzesCreated: quizzes.length,
      quizzesAttempted: quizResults.length,
      flashcardsCreated: flashcards.length,
      subscriptions,
      recentActivities: activities,
      weeklyActivityTrend: buildTrend(trendAgg, now, trendDays),
      trendRangeDays: trendDays,
      quizzes: quizzes.map(q => ({
        id: q._id, title: q.title, subject: q.subject,
        numQuestions: q.numQuestions, createdAt: q.createdAt,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

/* Get user activity logs */
router.get("/users/:userId/activity", async (req, res) => {
  try {
    const page  = parseInt(req.query.page)  || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip  = (page - 1) * limit;

    const [activities, total] = await Promise.all([
      ActivityLog.find({ userId: req.params.userId }).sort({ timestamp: -1 }).skip(skip).limit(limit).lean(),
      ActivityLog.countDocuments({ userId: req.params.userId }),
    ]);

    res.json({ success: true, activities, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch activity logs" });
  }
});

/* Toggle user active status */
router.patch("/users/:userId/toggle-active", async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    const newActive = !user.isActive;
    await User.updateOne({ _id: req.params.userId }, { $set: { isActive: newActive } });
    res.json({ success: true, message: `User ${newActive ? "activated" : "deactivated"}` });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

/* Promote user to admin */
router.patch("/users/:userId/make-admin", async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    await User.updateOne({ _id: req.params.userId }, { $set: { isAdmin: true } });
    res.json({ success: true, message: "User promoted to admin" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

/* Delete user and all associated data */
router.delete("/users/:userId", async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    await Promise.all([
      Quiz.deleteMany({ userId: req.params.userId }),
      QuizResult.deleteMany({ userId: req.params.userId }),
      FlashcardSet.deleteMany({ userId: req.params.userId }),
      ActivityLog.deleteMany({ userId: req.params.userId }),
      Subscription.deleteMany({ userId: req.params.userId }),
      User.findByIdAndDelete(req.params.userId),
    ]);

    res.json({ success: true, message: "User and all their data permanently deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete user" });
  }
});

// ==================== QUIZ MANAGEMENT ====================

/* Get all quizzes (admin view) */
router.get("/quizzes", async (req, res) => {
  try {
    const page  = parseInt(req.query.page)  || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip  = (page - 1) * limit;

    const [quizzes, total] = await Promise.all([
      Quiz.find().populate("userId", "fullName email").sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Quiz.countDocuments(),
    ]);

    const enriched = await Promise.all(
      quizzes.map(async (quiz) => {
        const [attempts, scoreAgg] = await Promise.all([
          QuizResult.countDocuments({ quizId: quiz._id }),
          QuizResult.aggregate([
            { $match: { quizId: quiz._id } },
            { $group: { _id: null, avg: { $avg: "$score" } } },
          ]),
        ]);
        return {
          id: quiz._id,
          title: quiz.title,
          subject: quiz.subject,
          difficulty: quiz.difficulty,
          creator: quiz.userId?.fullName || quiz.authorName || "Anonymous",
          creatorId: quiz.userId?._id || null,
          numQuestions: quiz.numQuestions,
          attempts,
          avgScore: scoreAgg.length ? Math.round(scoreAgg[0].avg || 0) : 0,
          createdAt: quiz.createdAt,
        };
      })
    );

    res.json({ success: true, quizzes: enriched, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch quizzes" });
  }
});

/* Create quiz as admin (manual) */
router.post("/quizzes", async (req, res) => {
  try {
    const { title, subject, difficulty = "medium", timeLimit = 30, questions } = req.body;
    if (!title || !subject || !Array.isArray(questions) || questions.length === 0)
      return res.status(400).json({ error: "Missing required fields" });

    const validQuestions = questions.filter(q =>
      q.question && Array.isArray(q.options) && q.options.length === 4 && q.correctAnswer !== undefined
    );
    if (validQuestions.length === 0)
      return res.status(400).json({ error: "No valid questions" });

    const quiz = new Quiz({
      userId: null, authorName: "Admin",
      title: title.trim(), subject: subject.trim(),
      difficulty, timeLimit: parseInt(timeLimit),
      numQuestions: validQuestions.length, questions: validQuestions,
      isPublic: true, isAdminCreated: true,
    });
    await quiz.save();
    res.json({ success: true, id: quiz._id, message: "Quiz created manually" });
  } catch (err) {
    res.status(500).json({ error: "Failed to create quiz" });
  }
});

/* Update quiz (admin only) */
router.patch("/quizzes/:quizId", async (req, res) => {
  try {
    const { title, subject, difficulty, timeLimit, questions } = req.body;
    const quiz = await Quiz.findById(req.params.quizId);
    if (!quiz) return res.status(404).json({ error: "Quiz not found" });

    if (title)    quiz.title      = title;
    if (subject)  quiz.subject    = subject;
    if (difficulty) quiz.difficulty = difficulty;
    if (timeLimit)  quiz.timeLimit  = timeLimit;
    if (questions && Array.isArray(questions)) {
      quiz.questions    = questions;
      quiz.numQuestions = questions.length;
    }
    await quiz.save();
    res.json({ success: true, message: "Quiz updated successfully" });
  } catch (err) {
    res.status(500).json({ error: "Failed to update quiz" });
  }
});

/* Delete quiz (admin only) */
router.delete("/quizzes/:quizId", async (req, res) => {
  try {
    const quiz = await Quiz.findByIdAndDelete(req.params.quizId);
    if (!quiz) return res.status(404).json({ error: "Quiz not found" });
    await QuizResult.deleteMany({ quizId: req.params.quizId });
    res.json({ success: true, message: "Quiz deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete quiz" });
  }
});

// ==================== FLASHCARD MANAGEMENT ====================

/* Get all flashcard sets (admin view) */
router.get("/flashcards", async (req, res) => {
  try {
    const page  = parseInt(req.query.page)  || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip  = (page - 1) * limit;

    const [sets, total] = await Promise.all([
      FlashcardSet.find().populate("userId", "fullName email").sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      FlashcardSet.countDocuments(),
    ]);

    res.json({
      success: true,
      flashcards: sets.map(set => ({
        id: set._id, title: set.title, subject: set.subject,
        creator: set.userId?.fullName || set.authorName || "Anonymous",
        creatorId: set.userId?._id || null,
        cardCount: set.cards.length, createdAt: set.createdAt,
        lastStudied: set.lastStudied,
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch flashcard sets" });
  }
});

/* Create flashcard set as admin (manual) */
router.post("/flashcards", async (req, res) => {
  try {
    const { title, subject, cards } = req.body;
    if (!title || !subject || !Array.isArray(cards) || cards.length === 0)
      return res.status(400).json({ error: "Missing fields" });

    const validCards = cards
      .map(c => ({ question: c.question?.trim(), answer: c.answer?.trim() }))
      .filter(c => c.question && c.answer);
    if (validCards.length === 0)
      return res.status(400).json({ error: "No valid cards" });

    const set = new FlashcardSet({
      userId: null, authorName: "Admin",
      title: title.trim(), subject: subject.trim(),
      cards: validCards.map(c => ({ ...c, masteryLevel: 0 })),
      isPublic: true, isAdminCreated: true,
    });
    await set.save();
    res.json({ success: true, id: set._id, message: "Flashcards created manually" });
  } catch (err) {
    res.status(500).json({ error: "Failed to create flashcards" });
  }
});

/* Update flashcard set (admin only) */
router.patch("/flashcards/:setId", async (req, res) => {
  try {
    const { title, subject, cards } = req.body;
    const set = await FlashcardSet.findById(req.params.setId);
    if (!set) return res.status(404).json({ error: "Flashcard set not found" });

    if (title)   set.title   = title;
    if (subject) set.subject = subject;
    if (cards && Array.isArray(cards)) {
      set.cards = cards.map(c => ({ question: c.question, answer: c.answer, masteryLevel: c.masteryLevel || 0 }));
    }
    await set.save();
    res.json({ success: true, message: "Flashcard set updated successfully" });
  } catch (err) {
    res.status(500).json({ error: "Failed to update flashcard set" });
  }
});

/* Delete flashcard set (admin only) */
router.delete("/flashcards/:setId", async (req, res) => {
  try {
    const set = await FlashcardSet.findByIdAndDelete(req.params.setId);
    if (!set) return res.status(404).json({ error: "Flashcard set not found" });
    res.json({ success: true, message: "Flashcard set deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete flashcard set" });
  }
});

// ==================== SUBSCRIPTION MANAGEMENT ====================

/* GET /admin/subscriptions — paginated list with user info */
router.get("/subscriptions", async (req, res) => {
  try {
    const page   = parseInt(req.query.page)  || 1;
    const limit  = parseInt(req.query.limit) || 15;
    const skip   = (page - 1) * limit;
    const status = req.query.status;
    const plan   = req.query.plan;

    const query = {};
    if (status && status !== 'all') query.status = status;
    if (plan   && plan   !== 'all') query.plan   = plan;

    const [subs, total] = await Promise.all([
      Subscription.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('userId', 'fullName email')
        .lean(),
      Subscription.countDocuments(query),
    ]);

    res.json({
      success: true,
      subscriptions: subs.map(s => ({
        id:          s._id,
        user: {
          id:       s.userId?._id || null,
          fullName: s.userId?.fullName || 'Unknown',
          email:    s.userId?.email   || 'N/A',
        },
        plan:        s.plan,
        planName:    s.planName,
        status:      s.status,
        amount:      s.amount,
        amountNGN:   (s.amount / 100).toLocaleString('en-NG'),
        isGroup:     s.isGroup,
        reference:   s.paystackReference,
        transactionId: s.paystackTransactionId,
        startDate:   s.startDate,
        expiresAt:   s.expiresAt,
        createdAt:   s.createdAt,
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Fetch subscriptions error:", err);
    res.status(500).json({ error: "Failed to fetch subscriptions" });
  }
});

/* GET /admin/subscriptions/stats — aggregated revenue and plan breakdown */
router.get("/subscriptions/stats", async (req, res) => {
  try {
    const now       = new Date();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const [
      total, active, pending, expired,
      totalRevenueAgg, monthlyRevenueAgg, lastMonthRevenueAgg,
      planDistribution, recentPayments,
    ] = await Promise.all([
      Subscription.countDocuments(),
      Subscription.countDocuments({
        status: 'active',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      }),
      Subscription.countDocuments({ status: 'pending' }),
      Subscription.countDocuments({ status: { $in: ['expired', 'cancelled'] } }),
      Subscription.aggregate([
        { $match: { status: 'active' } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      Subscription.aggregate([
        { $match: { status: 'active', startDate: { $gte: thisMonth } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      Subscription.aggregate([
        { $match: { status: 'active', startDate: { $gte: lastMonth, $lt: thisMonth } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      Subscription.aggregate([
        { $match: { status: 'active' } },
        { $group: { _id: '$plan', count: { $sum: 1 }, revenue: { $sum: '$amount' }, planName: { $first: '$planName' } } },
        { $sort: { revenue: -1 } },
      ]),
      Subscription.find({ status: 'active' })
        .sort({ startDate: -1 })
        .limit(8)
        .populate('userId', 'fullName email')
        .lean(),
    ]);

    const totalRev   = totalRevenueAgg[0]?.total || 0;
    const monthlyRev = monthlyRevenueAgg[0]?.total || 0;
    const lastMonRev = lastMonthRevenueAgg[0]?.total || 0;
    const growth = lastMonRev > 0 ? Math.round(((monthlyRev - lastMonRev) / lastMonRev) * 100) : 0;

    res.json({
      success: true,
      stats: {
        total, active, pending, expired,
        totalRevenue:   totalRev,
        totalRevenueNGN: (totalRev / 100).toLocaleString('en-NG'),
        monthlyRevenue:  monthlyRev,
        monthlyRevenueNGN: (monthlyRev / 100).toLocaleString('en-NG'),
        revenueGrowth: growth,
      },
      planDistribution: planDistribution.map(p => ({
        plan:       p._id,
        planName:   p.planName,
        count:      p.count,
        revenue:    p.revenue,
        revenueNGN: Math.round(p.revenue / 100).toLocaleString('en-NG'),
      })),
      recentPayments: recentPayments.map(s => ({
        id:       s._id,
        user:     s.userId?.fullName || 'Unknown',
        email:    s.userId?.email    || 'N/A',
        planName: s.planName,
        amount:   s.amount / 100,
        date:     s.startDate || s.createdAt,
      })),
    });
  } catch (err) {
    console.error("Subscription stats error:", err);
    res.status(500).json({ error: "Failed to fetch subscription stats" });
  }
});

/* PATCH /admin/subscriptions/:id/cancel */
router.patch("/subscriptions/:id/cancel", async (req, res) => {
  try {
    const sub = await Subscription.findById(req.params.id);
    if (!sub) return res.status(404).json({ error: "Subscription not found" });
    sub.status = 'cancelled';
    await sub.save();
    res.json({ success: true, message: "Subscription cancelled" });
  } catch (err) {
    res.status(500).json({ error: "Failed to cancel subscription" });
  }
});

/* PATCH /admin/subscriptions/:id/activate — manually activate or extend */
router.patch("/subscriptions/:id/activate", async (req, res) => {
  try {
    const sub = await Subscription.findById(req.params.id);
    if (!sub) return res.status(404).json({ error: "Subscription not found" });

    const planCfg = await Package.findOne({ key: sub.plan }).lean();
    const days    = req.body.durationDays || planCfg?.durationDays || 30;
    const now     = new Date();

    sub.status    = 'active';
    sub.startDate = sub.startDate || now;
    sub.expiresAt = new Date(now.getTime() + days * 86400 * 1000);
    await sub.save();
    res.json({ success: true, message: "Subscription activated", subscription: sub });
  } catch (err) {
    res.status(500).json({ error: "Failed to activate subscription" });
  }
});

// ==================== PACKAGES MANAGEMENT ====================
// What a plan costs and what it unlocks — replaces the old hardcoded PLANS
// objects. `key` is immutable once created (Subscription.plan references it
// by string), so edits can change price/duration/access/display copy, but
// never the key itself.

/* GET /admin/packages — every package, active or not (admin needs to see
   disabled ones too, to re-enable or confirm what existing subscribers are
   still on). */
router.get("/packages", async (req, res) => {
  try {
    const packages = await Package.find({}).sort({ sortOrder: 1, amount: 1 }).lean();
    res.json({ success: true, packages });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch packages" });
  }
});

const KEY_PATTERN = /^[a-z][a-z0-9_]{1,40}$/;

/* POST /admin/packages — create a new package */
router.post("/packages", async (req, res) => {
  try {
    const { key, name, amount, durationDays, isGroup, active, popular, badge, color, sortOrder, displayFeatures, access } = req.body || {};

    if (!key || !KEY_PATTERN.test(key))
      return res.status(400).json({ error: "Key is required and must be lowercase letters/numbers/underscores, starting with a letter." });
    if (!name || !name.trim())
      return res.status(400).json({ error: "Name is required." });
    if (typeof amount !== 'number' || amount < 0)
      return res.status(400).json({ error: "Amount must be a non-negative number (in kobo)." });
    if (typeof durationDays !== 'number' || durationDays < 0)
      return res.status(400).json({ error: "Duration (days) must be a non-negative number." });

    const existing = await Package.findOne({ key });
    if (existing) return res.status(409).json({ error: `A package with key "${key}" already exists.` });

    const pkg = await Package.create({
      key, name: name.trim(), amount, durationDays,
      isGroup: !!isGroup, active: active !== false, popular: !!popular,
      badge: badge || '', color: color || 'from-orange-500 to-pink-600',
      sortOrder: sortOrder || 0,
      displayFeatures: Array.isArray(displayFeatures) ? displayFeatures.filter(Boolean) : [],
      access: access && typeof access === 'object' ? access : {},
    });

    res.status(201).json({ success: true, package: pkg });
  } catch (err) {
    console.error("Create package error:", err);
    res.status(500).json({ error: err.message || "Failed to create package" });
  }
});

/* PATCH /admin/packages/:id — update everything except `key` */
router.patch("/packages/:id", async (req, res) => {
  try {
    const pkg = await Package.findById(req.params.id);
    if (!pkg) return res.status(404).json({ error: "Package not found" });

    const { name, amount, durationDays, isGroup, active, popular, badge, color, sortOrder, displayFeatures, access } = req.body || {};

    if (name !== undefined) {
      if (!name.trim()) return res.status(400).json({ error: "Name cannot be empty." });
      pkg.name = name.trim();
    }
    if (amount !== undefined) {
      if (typeof amount !== 'number' || amount < 0) return res.status(400).json({ error: "Amount must be a non-negative number." });
      pkg.amount = amount;
    }
    if (durationDays !== undefined) {
      if (typeof durationDays !== 'number' || durationDays < 0) return res.status(400).json({ error: "Duration must be a non-negative number." });
      pkg.durationDays = durationDays;
    }
    if (isGroup !== undefined) pkg.isGroup = !!isGroup;
    if (active !== undefined) {
      if (pkg.key === 'free' && active === false)
        return res.status(400).json({ error: "The free plan can't be deactivated — every unpaid user falls back to it." });
      pkg.active = !!active;
    }
    if (popular !== undefined) pkg.popular = !!popular;
    if (badge !== undefined) pkg.badge = badge;
    if (color !== undefined) pkg.color = color;
    if (sortOrder !== undefined) pkg.sortOrder = sortOrder;
    if (Array.isArray(displayFeatures)) pkg.displayFeatures = displayFeatures.filter(Boolean);
    if (access && typeof access === 'object') pkg.access = { ...pkg.access.toObject(), ...access };

    await pkg.save();
    res.json({ success: true, package: pkg });
  } catch (err) {
    console.error("Update package error:", err);
    res.status(500).json({ error: err.message || "Failed to update package" });
  }
});

/* DELETE /admin/packages/:id — blocked for the free plan, and for any
   package that already has subscriptions (deactivate instead, so existing
   subscribers' records don't silently lose their plan reference). */
router.delete("/packages/:id", async (req, res) => {
  try {
    const pkg = await Package.findById(req.params.id);
    if (!pkg) return res.status(404).json({ error: "Package not found" });
    if (pkg.key === 'free')
      return res.status(400).json({ error: "The free plan can't be deleted." });

    const subCount = await Subscription.countDocuments({ plan: pkg.key });
    if (subCount > 0)
      return res.status(409).json({ error: `${subCount} subscription(s) reference this plan — set it to inactive instead of deleting it.` });

    await pkg.deleteOne();
    res.json({ success: true, message: "Package deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete package" });
  }
});

// ==================== REFERRALS MANAGEMENT ====================

/* GET /admin/referrals — paginated, with referrer + referred user info */
router.get("/referrals", async (req, res) => {
  try {
    const page   = parseInt(req.query.page)  || 1;
    const limit  = parseInt(req.query.limit) || 15;
    const skip   = (page - 1) * limit;
    const status = req.query.status;

    const query = {};
    if (status && status !== 'all') query.status = status;

    const [referrals, total] = await Promise.all([
      Referral.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('referrerId', 'fullName email')
        .populate('referredId', 'fullName email')
        .lean(),
      Referral.countDocuments(query),
    ]);

    res.json({
      success: true,
      referrals: referrals.map(r => ({
        id: r._id,
        code: r.code,
        status: r.status,
        referrer: r.referrerId ? { id: r.referrerId._id, fullName: r.referrerId.fullName, email: r.referrerId.email } : null,
        referred: r.referredId ? { id: r.referredId._id, fullName: r.referredId.fullName, email: r.referredId.email } : null,
        createdAt: r.createdAt,
        convertedAt: r.convertedAt,
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Fetch referrals error:", err);
    res.status(500).json({ error: "Failed to fetch referrals" });
  }
});

/* GET /admin/referrals/stats — totals + top referrers by converted count */
router.get("/referrals/stats", async (req, res) => {
  try {
    const [total, pending, converted, topReferrers] = await Promise.all([
      Referral.countDocuments(),
      Referral.countDocuments({ status: 'pending' }),
      Referral.countDocuments({ status: 'converted' }),
      Referral.aggregate([
        { $match: { status: 'converted' } },
        { $group: { _id: '$referrerId', converted: { $sum: 1 } } },
        { $sort: { converted: -1 } },
        { $limit: 10 },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
        { $unwind: '$user' },
        { $project: { fullName: '$user.fullName', email: '$user.email', converted: 1 } },
      ]),
    ]);

    const conversionRate = total > 0 ? Math.round((converted / total) * 100) : 0;

    res.json({
      success: true,
      stats: { total, pending, converted, conversionRate },
      topReferrers: topReferrers.map(t => ({ id: t._id, fullName: t.fullName, email: t.email, converted: t.converted })),
    });
  } catch (err) {
    console.error("Referral stats error:", err);
    res.status(500).json({ error: "Failed to fetch referral stats" });
  }
});

// ==================== DISCOUNT CODES ====================
// Global, admin-created codes — distinct from the per-user codes the spin
// wheel awards (those live on User.discounts and are never editable here).
// Both are checked/redeemed together via resolveDiscount() in payments.js.

router.get("/discount-codes", async (req, res) => {
  try {
    const codes = await DiscountCode.find({}).sort({ createdAt: -1 }).lean();
    res.json({ success: true, codes });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch discount codes" });
  }
});

router.post("/discount-codes", async (req, res) => {
  try {
    const { code, type, percentOff, freeDays, active, maxUses, expiresAt, planKey, note } = req.body || {};
    const normalized = (code || '').trim().toUpperCase();
    const codeType = type === 'freeAccess' ? 'freeAccess' : 'percent';
    if (!/^[A-Z0-9_-]{3,30}$/.test(normalized))
      return res.status(400).json({ error: "Code must be 3-30 characters: letters, numbers, underscore, or hyphen." });
    if (codeType === 'percent' && (typeof percentOff !== 'number' || percentOff < 1 || percentOff > 100))
      return res.status(400).json({ error: "Percent off must be between 1 and 100." });
    if (codeType === 'freeAccess' && (typeof freeDays !== 'number' || freeDays < 1))
      return res.status(400).json({ error: "Free days must be at least 1." });

    const existing = await DiscountCode.findOne({ code: normalized });
    if (existing) return res.status(409).json({ error: `A discount code "${normalized}" already exists.` });

    const created = await DiscountCode.create({
      code: normalized,
      type: codeType,
      percentOff: codeType === 'percent' ? percentOff : null,
      freeDays: codeType === 'freeAccess' ? freeDays : null,
      active: active !== false,
      maxUses: (typeof maxUses === 'number' && maxUses > 0) ? maxUses : null,
      expiresAt: expiresAt ? new Date(expiresAt) : null,
      // A freeAccess code isn't tied to any one plan — it grants raw access time.
      planKey: codeType === 'percent' ? (planKey || null) : null,
      note: note || '',
    });
    res.status(201).json({ success: true, discountCode: created });
  } catch (err) {
    console.error("Create discount code error:", err);
    res.status(500).json({ error: err.message || "Failed to create discount code" });
  }
});

router.patch("/discount-codes/:id", async (req, res) => {
  try {
    const dc = await DiscountCode.findById(req.params.id);
    if (!dc) return res.status(404).json({ error: "Discount code not found" });

    const { percentOff, freeDays, active, maxUses, expiresAt, planKey, note } = req.body || {};
    // type is intentionally not editable after creation — changing it would
    // leave the other field (percentOff/freeDays) stale or null for a code
    // that may already be in use.
    if (percentOff !== undefined && dc.type === 'percent') {
      if (typeof percentOff !== 'number' || percentOff < 1 || percentOff > 100)
        return res.status(400).json({ error: "Percent off must be between 1 and 100." });
      dc.percentOff = percentOff;
    }
    if (freeDays !== undefined && dc.type === 'freeAccess') {
      if (typeof freeDays !== 'number' || freeDays < 1)
        return res.status(400).json({ error: "Free days must be at least 1." });
      dc.freeDays = freeDays;
    }
    if (active !== undefined) dc.active = !!active;
    if (maxUses !== undefined) dc.maxUses = (typeof maxUses === 'number' && maxUses > 0) ? maxUses : null;
    if (expiresAt !== undefined) dc.expiresAt = expiresAt ? new Date(expiresAt) : null;
    if (planKey !== undefined && dc.type === 'percent') dc.planKey = planKey || null;
    if (note !== undefined) dc.note = note;

    await dc.save();
    res.json({ success: true, discountCode: dc });
  } catch (err) {
    console.error("Update discount code error:", err);
    res.status(500).json({ error: err.message || "Failed to update discount code" });
  }
});

router.delete("/discount-codes/:id", async (req, res) => {
  try {
    const dc = await DiscountCode.findByIdAndDelete(req.params.id);
    if (!dc) return res.status(404).json({ error: "Discount code not found" });
    res.json({ success: true, message: "Discount code deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete discount code" });
  }
});

// ==================== ANALYTICS & DASHBOARD STATS ====================

/* Dashboard summary stats — includes subscription data */
router.get("/dashboard/stats", async (req, res) => {
  try {
    const now       = new Date();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const sevenDaysAgoStart = startOfSevenDaysAgo(now);

    const [
      totalUsers, totalQuizzes, totalFlashcards, totalQuizResults,
      activeUsers, activeSubscriptions, totalSubscriptions,
      totalRevenueAgg, monthlyRevenueAgg,
      recentActivities, weeklyActivityAgg, newUsersAgg,
    ] = await Promise.all([
      User.countDocuments(),
      Quiz.countDocuments(),
      FlashcardSet.countDocuments(),
      QuizResult.countDocuments(),
      User.countDocuments({ lastActive: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } }),
      Subscription.countDocuments({ status: 'active', $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }),
      Subscription.countDocuments(),
      Subscription.aggregate([{ $match: { status: 'active' } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
      Subscription.aggregate([
        { $match: { status: 'active', startDate: { $gte: thisMonth } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      ActivityLog.find().sort({ timestamp: -1 }).limit(10).populate("userId", "fullName").lean(),
      // Genuine last-7-calendar-days activity count, grouped by actual date —
      // NOT derived from the `recentActivities` sample above, which is just
      // the 10 most recent log entries with no date scoping at all (that
      // sample was previously bucketed by day-of-week on the frontend and
      // presented as a "weekly trend", which is meaningless: 10 events
      // globally, however old, telling you nothing about any real week).
      ActivityLog.aggregate([
        { $match: { timestamp: { $gte: sevenDaysAgoStart } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } }, count: { $sum: 1 } } },
      ]),
      // New signups per day over the last 30 days, for the "New User Growth"
      // chart — real User.createdAt counts, not the old mock/sample data the
      // dashboard used to show.
      User.aggregate([
        { $match: { createdAt: { $gte: startOfDaysAgo(now, 30) } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, count: { $sum: 1 } } },
      ]),
    ]);

    const weeklyActivityTrend = buildWeeklyTrend(weeklyActivityAgg, now);
    const newUsersTrend       = buildTrend(newUsersAgg, now, 30);

    const scoreAgg = totalQuizResults > 0
      ? await QuizResult.aggregate([{ $group: { _id: null, avg: { $avg: "$score" } } }])
      : [];

    res.json({
      success: true,
      stats: {
        totalUsers,
        activeUsers,
        totalQuizzes,
        totalFlashcards,
        totalQuizAttempts: totalQuizResults,
        averageScore: scoreAgg.length ? Math.round(scoreAgg[0].avg || 0) : 0,
        activeSubscriptions,
        totalSubscriptions,
        totalRevenue:    totalRevenueAgg[0]?.total   || 0,
        monthlyRevenue:  monthlyRevenueAgg[0]?.total  || 0,
      },
      recentActivities: recentActivities.map(a => ({
        action:    a.action,
        user:      a.userId?.fullName || "System",
        timestamp: a.timestamp,
        details:   a.details,
      })),
      weeklyActivityTrend,
      newUsersTrend,
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch dashboard stats" });
  }
});

/* Most active users over a trailing window (default last 7 days) — powers
   the "Most Active Users" leaderboard on the Users tab. A separate path
   rather than a /users sub-route on purpose: /users/:userId is a greedy
   dynamic segment registered earlier, so a literal /users/most-active would
   never be reached — Express matches routes in registration order. */
router.get("/analytics/most-active-users", async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days) || 7, 1), 90);
    const windowStart = new Date();
    windowStart.setDate(windowStart.getDate() - (days - 1));
    windowStart.setHours(0, 0, 0, 0);

    const leaders = await ActivityLog.aggregate([
      { $match: { timestamp: { $gte: windowStart } } },
      { $group: { _id: "$userId", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
      { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "user" } },
      { $unwind: "$user" },
      { $project: { _id: 0, userId: "$_id", count: 1, fullName: "$user.fullName", email: "$user.email" } },
    ]);

    res.json({ success: true, days, leaders });
  } catch (err) {
    console.error("Most active users error:", err);
    res.status(500).json({ error: "Failed to fetch most active users" });
  }
});

/* Get all activity logs */
router.get("/activity-logs", async (req, res) => {
  try {
    const page  = parseInt(req.query.page)  || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip  = (page - 1) * limit;

    const [logs, total] = await Promise.all([
      ActivityLog.find().populate("userId", "fullName email").sort({ timestamp: -1 }).skip(skip).limit(limit).lean(),
      ActivityLog.countDocuments(),
    ]);

    res.json({ success: true, logs, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch activity logs" });
  }
});

// ==================== ADMIN AI: Generate Quiz ====================
router.post("/quizzes/generate", async (req, res) => {
  if (!gemini.ready) return res.status(503).json({ error: "AI service is temporarily unavailable. Please try again shortly." });

  try {
    const { title = "Untitled Quiz", subject = "General", numQuestions = 15, difficulty = "medium", timeLimit = 30, content } = req.body;
    let file;
    try {
      const files = await resolveUploadedFiles(req, { fileField: "file", urlField: "fileUrls" });
      file = files[0];
    } catch (fetchErr) {
      return res.status(422).json({ error: `Could not read the uploaded file: ${fetchErr.message}` });
    }
    // 'vision' sends the raw PDF straight to Gemini so diagrams/charts/images
    // are actually read, not just whatever text pdf-parse could pull out.
    // Only meaningful for PDFs — DOCX has no page-image concept.
    const extractionMode = req.body?.extractionMode === "vision" ? "vision" : "text";
    let extractedText = "";
    let useVision = false;

    if (content && typeof content === "string" && content.trim().length > 150) {
      extractedText = content.trim();
    } else if (file) {
      const allowed = ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];
      if (!allowed.includes(file.mimetype)) return res.status(400).json({ error: "Only PDF and DOCX allowed" });
      if (file.data.length > 10 * 1024 * 1024) return res.status(400).json({ error: "File must be under 10MB" });

      if (file.mimetype === "application/pdf") {
        if (extractionMode === "vision") {
          useVision = true;
        } else {
          if (!pdfParseAvailable()) return res.status(503).json({ error: "PDF parser unavailable on this server." });
          try {
            extractedText += await extractPdfText(file.data);
          } catch (extractErr) {
            console.error("PDF parse error:", extractErr.message);
            return res.status(422).json({ error: "PDF parsing failed. Try the \"Has Images / Diagrams\" option, or paste the text instead." });
          }
        }
      } else {
        try {
          const result = await mammoth.extractRawText({ buffer: file.data });
          extractedText = result.value;
        } catch (extractErr) {
          console.error("DOCX parse error:", extractErr.message);
          return res.status(422).json({ error: "DOCX parsing failed. Please try a different file or paste the text instead." });
        }
      }
    } else {
      return res.status(400).json({ error: "Provide either content or file" });
    }

    if (!useVision && !extractedText.trim()) return res.status(400).json({ error: "No readable text found" });

    const safeText = capText(extractedText, 60000);
    const prompt = `Generate ${numQuestions} multiple-choice questions.\nSubject: ${subject}.\n${getDifficultyInstruction(difficulty)}\n${DISCIPLINE_MCQ_INSTRUCTION}\nIf the content contains any calculations or numeric worked examples, test them properly — don't skip calculation-based content.\nReturn ONLY a valid JSON array, no markdown:\n[{"question":"...","options":["A","B","C","D"],"correctAnswer":0}]\n${useVision ? "The content is attached as a PDF file — read all text AND any diagrams, charts, tables, or images it contains." : `Content:\n${safeText}`}`.trim();

    let questions;
    try {
      const parsed = useVision
        ? await gemini.generateJSONFromFiles(prompt, [{ data: file.data, mimeType: file.mimetype }])
        : await gemini.generateJSON(prompt);
      questions = (Array.isArray(parsed) ? parsed : parsed?.questions || [])
        .map(q => ({
          question: q.question?.trim(),
          options:  Array.isArray(q.options) ? q.options.slice(0, 4) : [],
          correctAnswer: Number(q.correctAnswer),
        }))
        .filter(q => q.question && q.options.length === 4 && !isNaN(q.correctAnswer));
    } catch (aiErr) {
      console.error("Admin quiz AI error:", aiErr.message);
      return res.status(500).json({ error: `AI error: ${aiErr.message}` });
    }

    if (questions.length === 0) return res.status(500).json({ error: "No valid questions generated" });

    const quiz = new Quiz({
      userId: null, authorName: "Admin",
      title: title.trim(), subject: subject.trim(),
      difficulty, timeLimit: parseInt(timeLimit),
      numQuestions: questions.length, questions,
      isPublic: true, isAdminCreated: true,
    });
    await quiz.save();
    res.json({ success: true, id: quiz._id, message: "Quiz created successfully!", count: questions.length });
  } catch (err) {
    console.error("Admin generate quiz error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ==================== ADMIN AI: Generate Flashcards ====================
router.post("/flashcards/generate", async (req, res) => {
  if (!gemini.ready) return res.status(503).json({ error: "AI service is temporarily unavailable. Please try again shortly." });

  try {
    const { title = "Untitled Flashcards", subject = "General", content } = req.body;
    let pdfFile;
    try {
      const files = await resolveUploadedFiles(req, { fileField: "pdfFile", urlField: "pdfUrls" });
      pdfFile = files[0];
    } catch (fetchErr) {
      return res.status(422).json({ error: `Could not read the uploaded file: ${fetchErr.message}` });
    }
    const extractionMode = req.body?.extractionMode === "vision" ? "vision" : "text";
    let extractedText = "";
    let useVision = false;

    if (content && typeof content === "string" && content.trim().length > 100) {
      extractedText = content.trim();
    } else if (pdfFile) {
      if (pdfFile.mimetype !== "application/pdf") return res.status(400).json({ error: "Only PDF allowed" });
      if (pdfFile.data.length > 10 * 1024 * 1024) return res.status(400).json({ error: "PDF must be under 10MB" });

      if (extractionMode === "vision") {
        useVision = true;
      } else {
        if (!pdfParseAvailable()) return res.status(503).json({ error: "PDF parser unavailable on this server." });
        try {
          extractedText += await extractPdfText(pdfFile.data);
        } catch (extractErr) {
          console.error("PDF parse error:", extractErr.message);
          return res.status(422).json({ error: "PDF parsing failed. Try the \"Has Images / Diagrams\" option, or paste the text instead." });
        }
      }
    } else {
      return res.status(400).json({ error: "Provide content or PDF" });
    }

    if (!useVision && !extractedText.trim()) return res.status(400).json({ error: "No text extracted" });

    const safeText = capText(extractedText, 30000);
    const prompt = `Generate 12 high-quality flashcards for ${subject}.\nReturn ONLY a valid JSON array, no markdown:\n[{"question":"Term?","answer":"Definition"}]\n${useVision ? "The content is attached as a PDF file — read all text AND any diagrams, charts, tables, or images it contains." : `Content:\n${safeText}`}`.trim();

    let cards;
    try {
      const parsed = useVision
        ? await gemini.generateJSONFromFiles(prompt, [{ data: pdfFile.data, mimeType: pdfFile.mimetype || "application/pdf" }])
        : await gemini.generateJSON(prompt);
      cards = (Array.isArray(parsed) ? parsed : parsed?.cards || [])
        .map(c => ({ question: c.question?.trim(), answer: c.answer?.trim() }))
        .filter(c => c.question && c.answer);
    } catch (aiErr) {
      return res.status(500).json({ error: `AI error: ${aiErr.message}` });
    }

    if (cards.length === 0) return res.status(500).json({ error: "No valid flashcards generated" });

    const set = new FlashcardSet({
      userId: null, authorName: "Admin",
      title: title.trim(), subject: subject.trim(),
      cards: cards.map(c => ({ ...c, masteryLevel: 0 })),
      isPublic: true, isAdminCreated: true,
    });
    await set.save();
    res.json({ success: true, id: set._id, message: "Flashcards created!", count: cards.length });
  } catch (err) {
    console.error("Admin generate flashcards error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ==================== FINANCE SUMMARY ====================
router.get("/finance/summary", async (req, res) => {
  try {
    const now       = new Date();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [
      totalUsers, activeUsers, totalQuizAttempts, totalQuizzes, totalFlashcards,
      activeSubscriptions, totalSubscriptions,
      totalRevenueAgg, monthlyRevenueAgg, lastMonthRevenueAgg,
      planDistribution, dailyActivity, topSubjects, recentPayments,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ lastActive: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } }),
      QuizResult.countDocuments(),
      Quiz.countDocuments(),
      FlashcardSet.countDocuments(),
      Subscription.countDocuments({ status: 'active', $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }),
      Subscription.countDocuments(),
      Subscription.aggregate([{ $match: { status: 'active' } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
      Subscription.aggregate([
        { $match: { status: 'active', startDate: { $gte: thisMonth } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      Subscription.aggregate([
        { $match: { status: 'active', startDate: { $gte: lastMonth, $lt: thisMonth } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      Subscription.aggregate([
        { $match: { status: 'active' } },
        { $group: { _id: '$plan', count: { $sum: 1 }, revenue: { $sum: '$amount' }, planName: { $first: '$planName' } } },
        { $sort: { revenue: -1 } },
      ]),
      ActivityLog.aggregate([
        { $match: { timestamp: { $gte: thirtyDaysAgo } } },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp" } }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } }, { $limit: 30 },
      ]),
      QuizResult.aggregate([
        { $lookup: { from: "quizzes", localField: "quizId", foreignField: "_id", as: "quiz" } },
        { $unwind: { path: "$quiz", preserveNullAndEmptyArrays: true } },
        { $group: { _id: "$quiz.subject", attempts: { $sum: 1 }, avgScore: { $avg: "$score" } } },
        { $sort: { attempts: -1 } }, { $limit: 8 },
      ]),
      Subscription.find({ status: 'active' })
        .sort({ startDate: -1 }).limit(10)
        .populate('userId', 'fullName email').lean(),
    ]);

    const totalRev   = totalRevenueAgg[0]?.total   || 0;
    const monthlyRev = monthlyRevenueAgg[0]?.total  || 0;
    const lastMonRev = lastMonthRevenueAgg[0]?.total || 0;
    const revenueGrowth = lastMonRev > 0 ? Math.round(((monthlyRev - lastMonRev) / lastMonRev) * 100) : 0;

    res.json({
      success: true,
      summary: {
        totalUsers, activeUsers, totalQuizAttempts, totalQuizzes, totalFlashcards,
        engagementRate: totalUsers > 0 ? Math.round((activeUsers / totalUsers) * 100) : 0,
        activeSubscriptions, totalSubscriptions,
        totalRevenue:    totalRev,
        monthlyRevenue:  monthlyRev,
        revenueGrowth,
      },
      planDistribution: planDistribution.map(p => ({
        plan: p._id, planName: p.planName,
        count: p.count, revenue: p.revenue,
      })),
      recentPayments: recentPayments.map(s => ({
        user:     s.userId?.fullName || 'Unknown',
        email:    s.userId?.email    || 'N/A',
        planName: s.planName,
        amount:   s.amount,
        date:     s.startDate || s.createdAt,
        status:   s.status,
      })),
      dailyActivity: dailyActivity.map(d => ({ date: d._id, count: d.count })),
      topSubjects: topSubjects.map(s => ({
        subject:  s._id || "General",
        attempts: s.attempts,
        avgScore: Math.round(s.avgScore || 0),
      })),
    });
  } catch (err) {
    console.error("Finance summary error:", err);
    res.status(500).json({ error: "Failed to fetch finance summary" });
  }
});

// ==================== OPERATIONS HEALTH ====================
router.get("/operations/health", async (req, res) => {
  try {
    const [
      totalUsers, totalQuizzes, totalFlashcards, totalResults, totalLogs, totalSubscriptions, recentErrors,
    ] = await Promise.all([
      User.countDocuments(),
      Quiz.countDocuments(),
      FlashcardSet.countDocuments(),
      QuizResult.countDocuments(),
      ActivityLog.countDocuments(),
      Subscription.countDocuments(),
      ActivityLog.find({ action: { $regex: /error|fail/i } }).sort({ timestamp: -1 }).limit(5).lean(),
    ]);

    res.json({
      success: true,
      status: "healthy",
      uptime: Math.round(process.uptime()),
      memoryMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      dbStats: {
        users: totalUsers, quizzes: totalQuizzes, flashcards: totalFlashcards,
        quizResults: totalResults, activityLogs: totalLogs, subscriptions: totalSubscriptions,
      },
      recentErrors: recentErrors.map(e => ({ action: e.action, timestamp: e.timestamp, details: e.details })),
    });
  } catch (err) {
    console.error("Operations health error:", err);
    res.status(500).json({ error: "Failed to fetch operations health" });
  }
});

// ==================== CONTACT MESSAGES ====================
const ContactMessage = require('../models/ContactMessage');

router.get('/contact-messages', async (req, res) => {
  try {
    const messages = await ContactMessage.find().sort({ createdAt: -1 }).lean();
    res.json({ success: true, messages, unread: messages.filter(m => !m.read).length });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

router.patch('/contact-messages/:id/read', async (req, res) => {
  try {
    await ContactMessage.findByIdAndUpdate(req.params.id, { read: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

router.delete('/contact-messages/:id', async (req, res) => {
  try {
    await ContactMessage.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete message' });
  }
});

// ==================== FEATURE USAGE OVERVIEW ====================
// Every feature that has its own collection (Quiz, FlashcardSet,
// CatchUpSession, ExamModeSession, StudyPlan, ExamForecast) is counted
// directly from it. Sidis IQ and Study Buddy/tutor-chat have no persisted
// records of their own anywhere in the app — they're logged to the shared
// ActivityLog instead (see the sidiq_viewed / tutor_chat_message writes in
// routes/dashboard.js and routes/gamification.js), grouped here the same way.
async function usageFor(Model, match, dateField = 'createdAt') {
  // Some collections (e.g. public/anonymous FlashcardSets) allow a null
  // userId — exclude those from "who's using this," since there's no user
  // to attribute the usage to.
  const combinedMatch = { userId: { $ne: null }, ...(match || {}) };
  const grouped = await Model.aggregate([
    { $match: combinedMatch },
    { $group: { _id: '$userId', count: { $sum: 1 }, lastUsed: { $max: `$${dateField}` } } },
    { $sort: { count: -1 } },
  ]);
  const totalCount = grouped.reduce((s, g) => s + g.count, 0);
  return { totalCount, uniqueUsers: grouped.length, top: grouped.slice(0, 5) };
}

router.get('/features/summary', async (req, res) => {
  try {
    const [
      quizzes, flashcards, catchup, exammode, studyplanner, forecaster,
      sidiq, tutorchat, arcade, totalUsers, examCompleted, examPassed,
    ] = await Promise.all([
      usageFor(Quiz, { isAdminCreated: false }),
      usageFor(FlashcardSet),
      usageFor(CatchUpSession),
      usageFor(ExamModeSession),
      usageFor(StudyPlan),
      usageFor(ExamForecast),
      usageFor(ActivityLog, { action: 'sidiq_viewed' }, 'timestamp'),
      usageFor(ActivityLog, { action: 'tutor_chat_message' }, 'timestamp'),
      // Arcade games (Flash Cube, Boss Battle, Gold Vault, Truth or Toss,
      // Study Reels) submit through the exact same /quizzes/quiz-results
      // endpoint a plain quiz attempt does — previously every arcade play
      // logged as a plain 'quiz_taken' activity, so arcade usage was
      // invisible here, silently folded into the Quizzes count instead.
      usageFor(ActivityLog, { action: 'arcade_played' }, 'timestamp'),
      User.countDocuments(),
      ExamModeSession.countDocuments({ phase: 'completed' }),
      ExamModeSession.countDocuments({ 'attempts.passed': true }),
    ]);

    const features = [
      { key: 'quizzes',      label: 'Quizzes Created',     icon: 'BookOpen',       ...quizzes },
      { key: 'flashcards',   label: 'Flashcard Sets',      icon: 'Layers',         ...flashcards },
      { key: 'arcade',       label: 'Arcade Games',        icon: 'Gamepad2',       ...arcade },
      { key: 'catchup',      label: 'Study Catch-Up',      icon: 'GraduationCap',  ...catchup },
      { key: 'exammode',     label: 'Exam Mode',           icon: 'Zap',            ...exammode, extra: { completedExams: examCompleted, passedExams: examPassed } },
      { key: 'studyplanner', label: 'Study Planner',       icon: 'CalendarCheck',  ...studyplanner },
      { key: 'forecaster',   label: 'Question Forecaster', icon: 'TrendingUp',     ...forecaster },
      { key: 'sidiq',        label: "Sidis IQ",            icon: 'Brain',          ...sidiq },
      { key: 'tutorchat',    label: 'Study Buddy Chat',    icon: 'MessageCircle',  ...tutorchat },
    ];

    // Resolve every top-user id across every feature in one batch query
    // instead of N+1 lookups.
    const allTopIds = [...new Set(features.flatMap(f => f.top.map(t => String(t._id))))];
    const users = await User.find({ _id: { $in: allTopIds } }).select('fullName email').lean();
    const userMap = Object.fromEntries(users.map(u => [String(u._id), u]));
    features.forEach(f => {
      f.top = f.top.map(t => ({
        userId:   t._id,
        fullName: userMap[String(t._id)]?.fullName || 'Unknown user',
        email:    userMap[String(t._id)]?.email || '',
        count:    t.count,
        lastUsed: t.lastUsed,
      }));
    });

    res.json({ success: true, totalUsers, features });
  } catch (err) {
    console.error('Feature usage summary error:', err);
    res.status(500).json({ error: 'Failed to fetch feature usage summary' });
  }
});

module.exports = router;
