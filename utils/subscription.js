// utils/subscription.js — plan feature lookups + active-plan resolution.
// Feature flags and pricing used to live here as hardcoded objects; they
// now live in the Package collection (admin-editable via /api/admin/packages),
// so every lookup here is async. Falls back to a safe default (effectively
// "free") only if the DB has no matching package at all — should only ever
// happen before the initial seed runs.
const Subscription = require('../models/Subscription');
const Package = require('../models/Package');
const User = require('../models/User');

const DEFAULT_ACCESS = {
  aiQuizzesPerMonth: 5, unlimitedQuizzes: false, moreTools: false, studyJourney: false,
  examMode: false, studyBuddy: false, forecaster: false, sidIQ: false,
  sidIQMonthlyLimit: 0, adFree: false, tutorChatDailyLimit: 15, premiumTrialLimit: 5,
  timeBoxedTrialMinutes: 120,
};

// Paying for ANY plan unlocks EVERYTHING — packages only ever differ by
// price/duration/group-size from here on, never by which features they
// grant. This is also what fixes the class of bug where one specific paid
// package (e.g. Yearly) had a stale/unchecked `access.sidIQ` flag in the
// DB and so was quietly missing a feature every other paid plan had —
// since paid access no longer reads the DB's per-package `access` object
// at all, that kind of mismatch can't happen again. The admin package
// editor's per-feature checkboxes now only have any effect on the 'free'
// package.
const FULL_ACCESS = {
  aiQuizzesPerMonth: -1, unlimitedQuizzes: true, moreTools: true, studyJourney: true,
  examMode: true, studyBuddy: true, forecaster: true, sidIQ: true,
  sidIQMonthlyLimit: -1, adFree: true, tutorChatDailyLimit: -1, premiumTrialLimit: -1,
  timeBoxedTrialMinutes: -1,
};

// Maps each trial-gated tool to the real paid feature flag that unlocks
// it — a paying user bypasses the shared trial pool entirely for any of
// these, exactly as if `premiumTrialLimit` didn't exist.
// Exam Mode is NOT in this pool — it's free for everyone outright now; only
// its "verified real past questions" sub-feature is paid-plan-gated, with
// no trial fallback at all (see routes/exammode.js). Study Journey and
// Sidis IQ aren't in this pool either — see TIME_BOXED_TRIAL_TOOLS below,
// they use a shared time window instead of a shared use count.
const PREMIUM_TRIAL_TOOLS = {
  studyPlanner: 'moreTools',
  studyCatchup: 'moreTools',
  forecaster:   'forecaster',
};

// Same bypass-if-paid idea as PREMIUM_TRIAL_TOOLS, but gated by
// checkAndConsumeTimeBoxedTrial's shared 2-hour (admin-configurable)
// lifetime window instead of a discrete use count — these two tools are
// more "sit and browse" dashboards than one-shot actions, so counting
// visits as "uses" fit badly.
const TIME_BOXED_TRIAL_TOOLS = {
  studyJourney: 'studyJourney',
  sidIQ:        'sidIQ',
};

async function getPackageByKey(key) {
  if (!key) return null;
  return Package.findOne({ key }).lean();
}

async function getAllActivePackages() {
  return Package.find({ active: true }).sort({ sortOrder: 1, amount: 1 }).lean();
}

async function getAllPackages() {
  return Package.find({}).sort({ sortOrder: 1, amount: 1 }).lean();
}

/**
 * Returns the feature-flag object for a given plan key (falls back to the
 * 'free' package, then to a hardcoded default if the DB has neither).
 */
async function getPlanFeatures(planKey) {
  if (planKey && planKey !== 'free') return FULL_ACCESS;
  const pkg = await getPackageByKey('free');
  // getPackageByKey uses .lean(), which returns the raw stored document
  // with no Mongoose hydration — a field added to AccessSchema after the
  // free package was last saved in the DB is simply absent from pkg.access,
  // not defaulted. Merging DEFAULT_ACCESS underneath covers that gap for
  // every existing deployment without needing a manual re-save.
  return pkg ? { ...DEFAULT_ACCESS, ...pkg.access } : DEFAULT_ACCESS;
}

/**
 * Returns the display name for a plan key, or 'Free' if unknown.
 */
async function getPlanName(planKey) {
  if (!planKey || planKey === 'free') return 'Free';
  const pkg = await getPackageByKey(planKey);
  return pkg ? pkg.name : 'Free';
}

function formatPrice(pkg) {
  const price = `₦${(pkg.amount / 100).toLocaleString('en-NG')}`;
  const period = pkg.durationDays === 1 ? '/day'
    : pkg.durationDays === 7 ? '/week'
    : pkg.durationDays === 30 ? '/month'
    : pkg.durationDays === 365 ? '/year'
    : pkg.durationDays >= 1000 ? ' one-time'
    : '';
  return `${price}${period}`;
}

/**
 * The cheapest currently-active PAID package, formatted as
 * "Plan Name (₦price/period)" for upgrade prompts — or null if there is no
 * active paid package at all. `featureKey` no longer narrows the search
 * since every paid package now unlocks every feature (see FULL_ACCESS
 * above) — any paid plan is a correct answer, so we just recommend the
 * cheapest one.
 */
async function getFeatureRequiredPlanText(featureKey) {
  const packages = await getAllActivePackages();
  const candidates = packages
    .filter(p => p.key !== 'free')
    .sort((a, b) => a.amount - b.amount);
  if (candidates.length === 0) return null;
  return `${candidates[0].name} (${formatPrice(candidates[0])})`;
}

/**
 * Same as above but for a whole list of feature keys at once — returns
 * { featureKey: text|null }.
 */
async function getFeatureRequiredPlanMap(featureKeys) {
  const out = {};
  await Promise.all(featureKeys.map(async (k) => { out[k] = await getFeatureRequiredPlanText(k); }));
  return out;
}

const PREMIUM_TRIAL_TOOL_LABEL =
  'Study Planner, Study Catch-Up, Question Forecaster, Study Journey, and Sidis IQ';

/**
 * Read-only preview of a user's shared premium-tool trial status — no
 * counter change. `features` is passed in (not refetched) since callers
 * like GET /my-features already have it.
 */
async function getPremiumTrialStatus(userId, features) {
  const limit = features.premiumTrialLimit;
  if (limit === -1) return { limit: -1, used: 0, remaining: -1, exhausted: false };
  const user = await User.findById(userId).select('premiumTrialUsed').lean();
  const used = user?.premiumTrialUsed || 0;
  return { limit, used, remaining: Math.max(0, limit - used), exhausted: used >= limit };
}

/**
 * Gate + spend for one of the PREMIUM_TRIAL_TOOLS. If the user's plan
 * already includes the tool's own feature flag, this is a no-op pass
 * (never touches the counter). Otherwise atomically checks-and-increments
 * the shared lifetime counter in one Mongo op (`premiumTrialUsed: { $lt: limit }`
 * as the filter) so two concurrent requests can't both squeeze through on
 * the last credit. Call this right before the tool's one costly action —
 * never speculatively, since every successful call spends a credit.
 */
async function checkAndConsumePremiumTrial(userId, tool) {
  const featureKey = PREMIUM_TRIAL_TOOLS[tool];
  if (!featureKey) throw new Error(`Unknown premium trial tool: ${tool}`);

  const plan     = await getUserPlan(userId);
  const features = await getPlanFeatures(plan);
  if (features[featureKey]) return { allowed: true, isTrial: false };

  const limit = features.premiumTrialLimit;
  if (limit === -1) return { allowed: true, isTrial: true, used: 0, remaining: -1 };

  // Every account that existed before this field was added has no
  // premiumTrialUsed key at all yet (Mongoose's schema default only
  // applies to documents created from now on) — $lt alone would not
  // match a genuinely missing field, which would wrongly treat every
  // existing user as already-exhausted on their very first attempt. The
  // $exists:false arm treats "missing" the same as "0".
  const updated = await User.findOneAndUpdate(
    {
      _id: userId,
      $or: [
        { premiumTrialUsed: { $lt: limit } },
        { premiumTrialUsed: { $exists: false } },
      ],
    },
    { $inc: { premiumTrialUsed: 1 } },
    { new: true }
  ).select('premiumTrialUsed').lean();

  if (!updated) {
    const user = await User.findById(userId).select('premiumTrialUsed').lean();
    const used = user?.premiumTrialUsed || 0;
    return {
      allowed: false,
      used,
      limit,
      remaining: 0,
      message: `You've used all ${limit} free trials of Sidis' premium tools (${PREMIUM_TRIAL_TOOL_LABEL}). Upgrade to any paid plan for unlimited access.`,
    };
  }

  return {
    allowed:   true,
    isTrial:   true,
    used:      updated.premiumTrialUsed,
    remaining: Math.max(0, limit - updated.premiumTrialUsed),
  };
}

const TIME_BOXED_TRIAL_TOOL_LABEL = 'Study Journey and Sidis IQ';

/**
 * Read-only preview of a user's shared time-boxed trial status (Study
 * Journey / Sidis IQ) — no state change.
 */
async function getTimeBoxedTrialStatus(userId, features) {
  const limitMinutes = features.timeBoxedTrialMinutes;
  if (limitMinutes === -1) return { limitMinutes: -1, remainingMinutes: -1, exhausted: false, startedAt: null };
  const user = await User.findById(userId).select('timeBoxedTrialStartedAt').lean();
  if (!user?.timeBoxedTrialStartedAt) return { limitMinutes, remainingMinutes: limitMinutes, exhausted: false, startedAt: null };
  const elapsedMinutes = (Date.now() - new Date(user.timeBoxedTrialStartedAt).getTime()) / 60000;
  return {
    limitMinutes,
    remainingMinutes: Math.max(0, Math.round(limitMinutes - elapsedMinutes)),
    exhausted: elapsedMinutes >= limitMinutes,
    startedAt: user.timeBoxedTrialStartedAt,
  };
}

/**
 * Gate for Study Journey / Sidis IQ (TIME_BOXED_TRIAL_TOOLS). If the user's
 * plan already includes the tool's own feature flag, this is a no-op pass.
 * Otherwise starts a shared lifetime 2-hour (admin-configurable) window the
 * first time either tool is opened (atomic set-if-null, so two concurrent
 * first-opens can't each restart the clock), then just checks elapsed time
 * against it on every call after that — no counter to increment, so repeat
 * visits within the window are free. Call this right before serving the
 * tool's real content, same as checkAndConsumePremiumTrial.
 */
async function checkAndConsumeTimeBoxedTrial(userId, tool) {
  const featureKey = TIME_BOXED_TRIAL_TOOLS[tool];
  if (!featureKey) throw new Error(`Unknown time-boxed trial tool: ${tool}`);

  const plan     = await getUserPlan(userId);
  const features = await getPlanFeatures(plan);
  if (features[featureKey]) return { allowed: true, isTrial: false };

  const limitMinutes = features.timeBoxedTrialMinutes;
  if (limitMinutes === -1) return { allowed: true, isTrial: true, remainingMinutes: -1 };

  let user = await User.findOneAndUpdate(
    { _id: userId, timeBoxedTrialStartedAt: null },
    { $set: { timeBoxedTrialStartedAt: new Date() } },
    { new: true }
  ).select('timeBoxedTrialStartedAt').lean();
  if (!user) user = await User.findById(userId).select('timeBoxedTrialStartedAt').lean();

  const elapsedMinutes = (Date.now() - new Date(user.timeBoxedTrialStartedAt).getTime()) / 60000;
  if (elapsedMinutes >= limitMinutes) {
    return {
      allowed: false,
      remainingMinutes: 0,
      limitMinutes,
      message: `Your free ${limitMinutes}-minute trial window for ${TIME_BOXED_TRIAL_TOOL_LABEL} has ended. Upgrade to any paid plan for unlimited access.`,
    };
  }

  return {
    allowed: true,
    isTrial: true,
    limitMinutes,
    remainingMinutes: Math.max(0, Math.round(limitMinutes - elapsedMinutes)),
  };
}

/**
 * The user's own active subscription (regardless of isGroup), or null.
 */
async function getOwnActiveSubscription(userId) {
  const now = new Date();
  return Subscription.findOne({
    userId,
    status: 'active',
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  }).sort({ createdAt: -1 }).lean();
}

/**
 * An active group subscription this user has *joined* as an invited member
 * (i.e. someone else's group plan), or null.
 */
async function getGroupSubscriptionForMember(userId) {
  const now = new Date();
  return Subscription.findOne({
    isGroup: true,
    status: 'active',
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    members: { $elemMatch: { userId, status: 'joined' } },
  }).sort({ createdAt: -1 }).lean();
}

/**
 * Resolves which subscription actually grants this user their plan: their
 * own first, falling back to a group plan they've joined as a member.
 * Returns { subscription, viaGroup }.
 */
async function getEffectiveSubscription(userId) {
  const own = await getOwnActiveSubscription(userId);
  if (own) return { subscription: own, viaGroup: false };
  const group = await getGroupSubscriptionForMember(userId);
  if (group) return { subscription: group, viaGroup: true };
  return { subscription: null, viaGroup: false };
}

/**
 * Returns the active plan key for a user, or 'free' if none — checking the
 * user's own subscription first, then any group plan they've joined.
 */
async function getUserPlan(userId) {
  const { subscription } = await getEffectiveSubscription(userId);
  return subscription ? subscription.plan : 'free';
}

/**
 * Grants `days` of full paid access — used by XP-for-a-pass redemption, the
 * spin wheel's free-access prize, and admin-created freeAccess discount
 * codes. If the user already has their OWN active paid subscription (never
 * a group plan they merely joined — that's not theirs to extend), the days
 * extend its expiry, so the bonus is queued to start right where the
 * current plan would otherwise end rather than wastefully running
 * concurrently with access they already have. If they're on the free tier,
 * a new pass starts immediately. Returns { appliedImmediately, expiresAt }.
 */
async function grantBonusAccessDays(userId, days, { plan = 'promo_pass', planName } = {}) {
  await Package.findOneAndUpdate(
    { key: plan },
    { $setOnInsert: {
        key: plan, name: planName || 'Bonus Access', amount: 0, durationDays: 0,
        active: false, popular: false, badge: '', sortOrder: 999,
        displayFeatures: ['Temporary full access, granted as a bonus'],
      } },
    { upsert: true }
  );

  const own = await getOwnActiveSubscription(userId);
  const msInDay = 24 * 60 * 60 * 1000;

  if (own) {
    const base = own.expiresAt ? new Date(own.expiresAt) : new Date();
    const newExpiresAt = new Date(base.getTime() + days * msInDay);
    await Subscription.updateOne({ _id: own._id }, { $set: { expiresAt: newExpiresAt } });
    return { appliedImmediately: false, expiresAt: newExpiresAt };
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + days * msInDay);
  await Subscription.create({
    userId, plan, planName: planName || `${days}-Day Free Access`,
    amount: 0, status: 'active', startDate: now, expiresAt,
  });
  return { appliedImmediately: true, expiresAt };
}

module.exports = {
  getUserPlan, getPlanFeatures, getPlanName,
  getFeatureRequiredPlanText, getFeatureRequiredPlanMap,
  getPackageByKey, getAllActivePackages, getAllPackages,
  getEffectiveSubscription, getOwnActiveSubscription, getGroupSubscriptionForMember,
  grantBonusAccessDays,
  PREMIUM_TRIAL_TOOLS, getPremiumTrialStatus, checkAndConsumePremiumTrial,
  TIME_BOXED_TRIAL_TOOLS, getTimeBoxedTrialStatus, checkAndConsumeTimeBoxedTrial,
};
