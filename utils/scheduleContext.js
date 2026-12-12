// utils/scheduleContext.js — shared "what does this user's schedule say
// about right now" read. Backs the dashboard's exam-week nudge today, and
// is meant to become the one place any other feature (Topic Set, AI Tutor,
// the Study Buddy navigator) checks before deciding how much to generate
// or which tool to recommend, instead of guessing or ignoring the user's
// actual time budget entirely.
//
// Deliberately read-only and provider-agnostic — it only reads StudyPlan,
// never guesses a fallback time budget on its own. A consumer with no
// active plan and no sessions today gets `hasActivePlan: false` /
// `availableMinutesToday: 0` and decides for itself whether to prompt the
// user to set one up or just ask directly ("how much time do you have?").
const StudyPlan = require('../models/StudyPlan');

const EXAM_WEEK_DAYS = 7;

function daysUntil(date, from = new Date()) {
  const a = new Date(from); a.setUTCHours(0, 0, 0, 0);
  const b = new Date(date); b.setUTCHours(0, 0, 0, 0);
  return Math.round((b - a) / 86400000);
}

async function getScheduleContext(userId) {
  const plans = await StudyPlan.find({ userId, generated: true }).lean();

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const upcoming = plans
    .map(plan => ({ plan, daysLeft: daysUntil(plan.examDate) }))
    .filter(p => p.daysLeft >= 0)
    .sort((a, b) => a.daysLeft - b.daysLeft);

  const toExamSummary = p => ({
    planId: p.plan._id,
    examName: p.plan.examName,
    examDate: p.plan.examDate,
    subjects: p.plan.subjects,
    daysLeft: p.daysLeft,
  });

  const nearestExam = upcoming.length ? toExamSummary(upcoming[0]) : null;
  const examsThisWeek = upcoming.filter(p => p.daysLeft <= EXAM_WEEK_DAYS).map(toExamSummary);

  const todaysSessions = [];
  for (const plan of plans) {
    for (const s of plan.schedule) {
      if (s.completed) continue;
      const sessionDay = new Date(s.date);
      sessionDay.setUTCHours(0, 0, 0, 0);
      if (sessionDay.getTime() === todayStart.getTime()) {
        todaysSessions.push({
          planId: plan._id,
          examName: plan.examName,
          subject: s.subject,
          durationMinutes: s.durationMinutes,
          priority: s.priority,
        });
      }
    }
  }

  return {
    hasActivePlan: plans.length > 0,
    nearestExam,
    isExamWeek: !!nearestExam && nearestExam.daysLeft <= EXAM_WEEK_DAYS,
    examsThisWeek,
    todaysSessions,
    availableMinutesToday: todaysSessions.reduce((sum, s) => sum + (s.durationMinutes || 0), 0),
  };
}

module.exports = { getScheduleContext, EXAM_WEEK_DAYS };
