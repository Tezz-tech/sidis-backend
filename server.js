// server.js  (or index.js)
// Must run before any other require — several modules (utils/email.js among
// them) read process.env at module-load time, not lazily inside a function,
// so loading env vars any later can leave them permanently cached as unset.
require('dotenv').config();

const express = require('express');
const connectDB = require('./config/db');
let authRoutes = null;
try { authRoutes = require('./routes/auth'); console.log('auth routes: loaded'); } catch (e) { console.error('auth load error:', e.message, e.stack); }
let dashboardRoutes = null;
try { dashboardRoutes = require('./routes/dashboard'); console.log('dashboard routes: loaded'); } catch (e) { console.error('dashboard load error:', e.message, e.stack); }
let quizRoutes = null;
try { quizRoutes = require('./routes/quizzes'); console.log('quiz routes: loaded'); } catch (e) { console.error('quiz load error:', e.message, e.stack); }
let adminRoutes = null;
try { adminRoutes = require('./routes/admin'); console.log('admin routes: loaded'); } catch (e) { console.error('admin load error:', e.message, e.stack); }
let feedbackRoutes = null;
try { feedbackRoutes = require('./routes/feedback'); console.log('feedback routes: loaded'); } catch (e) { console.error('feedback load error:', e.message, e.stack); }
let flashcardRoutes = null;
try { flashcardRoutes = require('./routes/flashcards'); console.log('flashcard routes: loaded'); } catch (e) { console.error('flashcard load error:', e.message, e.stack); }
let gamificationRoutes = null;
try { gamificationRoutes = require('./routes/gamification'); } catch (e) { console.error('gamification load error:', e.message); }
let studyPlannerRoutes = null;
try { studyPlannerRoutes = require('./routes/studyplanner'); console.log('studyplanner routes: loaded'); } catch (e) { console.error('studyplanner load error:', e.message, e.stack); }
let forecasterRoutes = null;
try { forecasterRoutes = require('./routes/forecaster'); console.log('forecaster routes: loaded'); } catch (e) { console.error('forecaster load error:', e.message, e.stack); }
let supportRoutes = null;
try { supportRoutes = require('./routes/support'); } catch (e) { console.error('support load error:', e.message); }
let paymentRoutes = null;
try { paymentRoutes = require('./routes/payments'); console.log('payment routes: loaded'); } catch (e) { console.error('payment load error:', e.message, e.stack); }
let adaptiveRoutes = null;
try { adaptiveRoutes = require('./routes/adaptive'); console.log('adaptive routes: loaded'); } catch (e) { console.error('adaptive load error:', e.message, e.stack); }
let collaborationRoutes = null;
try { collaborationRoutes = require('./routes/collaboration'); console.log('collaboration routes: loaded'); } catch (e) { console.error('collaboration load error:', e.message, e.stack); }
let groupRoutes = null;
try { groupRoutes = require('./routes/group'); console.log('group routes: loaded'); } catch (e) { console.error('group load error:', e.message, e.stack); }
let catchupRoutes = null;
try { catchupRoutes = require('./routes/catchup'); console.log('catchup routes: loaded'); } catch (e) { console.error('catchup load error:', e.message, e.stack); }
let exammodeRoutes = null;
try { exammodeRoutes = require('./routes/exammode'); console.log('exammode routes: loaded'); } catch (e) { console.error('exammode load error:', e.message, e.stack); }
let cloudinaryRoutes = null;
try { cloudinaryRoutes = require('./routes/cloudinary'); console.log('cloudinary routes: loaded'); } catch (e) { console.error('cloudinary load error:', e.message, e.stack); }
let pushRoutes = null;
try { pushRoutes = require('./routes/push'); console.log('push routes: loaded'); } catch (e) { console.error('push load error:', e.message, e.stack); }
let referralRoutes = null;
try { referralRoutes = require('./routes/referrals'); console.log('referral routes: loaded'); } catch (e) { console.error('referral load error:', e.message, e.stack); }
let tutorRoutes = null;
try { tutorRoutes = require('./routes/tutor'); console.log('tutor routes: loaded'); } catch (e) { console.error('tutor load error:', e.message, e.stack); }
let mausbotRoutes = null;
try { mausbotRoutes = require('./routes/mausbot'); console.log('mausbot routes: loaded'); } catch (e) { console.error('mausbot load error:', e.message, e.stack); }
let speechRoutes = null;
try { speechRoutes = require('./routes/speech'); console.log('speech routes: loaded'); } catch (e) { console.error('speech load error:', e.message, e.stack); }
let topicSetRoutes = null;
try { topicSetRoutes = require('./routes/topicset'); console.log('topic set routes: loaded'); } catch (e) { console.error('topic set load error:', e.message, e.stack); }
let materialsRoutes = null;
try { materialsRoutes = require('./routes/materials'); console.log('materials routes: loaded'); } catch (e) { console.error('materials load error:', e.message, e.stack); }
const fileUpload = require('express-fileupload');
const cors = require('cors');

const app = express();

// -------------------------------------------------
// 1. CORS – allow **every** origin
// -------------------------------------------------
const corsOptions = {
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'X-Client-Timezone'],
  optionsSuccessStatus: 200,
};
app.use(cors(corsOptions));

// Respond to ALL preflight OPTIONS requests immediately with 200
app.options('*', cors(corsOptions));

// -------------------------------------------------
// 2. Make sure Vercel Serverless returns the headers
// -------------------------------------------------
app.use((req, res, next) => {
  // Reflect origin (allows any)
  const origin = req.headers.origin;
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);

  res.setHeader('Access-Control-Allow-Credentials', 'true');
  next();
});

// -------------------------------------------------
// 3. Other middleware
// -------------------------------------------------
connectDB(); // fire off an initial attempt so a fully-cold container has a head start

// Every request gets a chance to (re)connect if the DB isn't currently
// connected — connectDB() is a fast no-op once connected, so this is cheap
// on the common path. Without this, a container whose one connection
// attempt at boot failed (a transient Atlas hiccup, a dropped connection)
// would otherwise stay disconnected for its entire lifetime, since nothing
// else ever retries.
app.use(async (req, res, next) => {
  try { await connectDB(); } catch (_) { /* individual routes already handle DB errors */ }
  next();
});

app.use(express.json());
app.use(
  fileUpload({
    limits: { fileSize: 4.3 * 1024 * 1024 },  // 4.3 MB — Vercel's hard request-body cap is 4.5 MB; this leaves headroom for multipart overhead
    abortOnLimit: true,
    responseOnLimit: JSON.stringify({ error: 'File too large. Each file must be under 4.3 MB.' }),
    useTempFiles: false,
    safeFileNames: true,
    // `true` here maps to express-fileupload's default 3-character extension
    // cap, which silently mangles anything longer (.docx, .xlsx, .pptx,
    // .jpeg -> e.g. "notes.docx" becomes "notesd.ocx") since the file name
    // only affects display/logging, this was never caught by functional
    // testing. 10 comfortably covers every real extension this app accepts.
    preserveExtension: 10,
  })
);

// -------------------------------------------------
// 4. Routes
// -------------------------------------------------

// Quick health check — no auth, no router, impossible to intercept.
// Routes through the shared AI client so this reflects the SAME
// model/key failover the rest of the app uses, and never leaks provider
// name, model name, or raw error text — only a clean ok/degraded/down status.
app.get('/api/health', async (req, res) => {
  const { gemini } = require('./utils/ai');

  let aiStatus = 'no keys configured';
  if (gemini.ready) {
    try {
      await gemini.generateText('Say: ok');
      aiStatus = 'ok';
    } catch (e) {
      console.error('[health] AI check failed:', e.message);
      aiStatus = 'degraded';
    }
  }

  let pdfStatus = false;
  try { require('pdf-parse/lib/pdf-parse.js'); pdfStatus = true; } catch (_) {
    try { require('pdf-parse'); pdfStatus = true; } catch (_2) {}
  }

  const mongoose = require('mongoose');
  const READY_STATES = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  let dbPingMs = null;
  const dbState = READY_STATES[mongoose.connection.readyState] || 'unknown';
  if (mongoose.connection.readyState === 1) {
    const t0 = Date.now();
    try { await mongoose.connection.db.admin().ping(); dbPingMs = Date.now() - t0; } catch (_) {}
  }

  res.json({ ai: aiStatus, pdfParse: pdfStatus, keys: gemini.keyCount, dbState, dbPingMs });
});

if (authRoutes)      app.use('/api/auth',      authRoutes);
if (dashboardRoutes) app.use('/api/dashboard', dashboardRoutes);
if (quizRoutes)      app.use('/api/quizzes',   quizRoutes);

// Resolve possible export shapes (router, { default: router }, or module with .router)
let adminRouter = adminRoutes;
if (adminRouter && adminRouter.default) adminRouter = adminRouter.default;
if (adminRouter && adminRouter.router) adminRouter = adminRouter.router;

if (!adminRouter || (typeof adminRouter !== 'function' && typeof adminRouter !== 'object')) {
  console.error('Admin routes did not export a valid router — skipping mount of /api/admin');
} else {
  app.use('/api/admin', adminRouter);
}

if (feedbackRoutes) app.use('/api/feedback', feedbackRoutes);

if (flashcardRoutes) app.use('/api/flashcards', flashcardRoutes);
if (gamificationRoutes)  app.use('/api/gamification',  gamificationRoutes);

// Study planner inline health check — always reachable regardless of router load
app.get('/api/study-planner/ping', (req, res) => {
  res.json({ ok: true, routesLoaded: !!studyPlannerRoutes });
});

if (studyPlannerRoutes)  app.use('/api/study-planner', studyPlannerRoutes);
if (forecasterRoutes)    app.use('/api/forecaster',    forecasterRoutes);
if (supportRoutes)       app.use('/api/support',       supportRoutes);
if (paymentRoutes)       app.use('/api/payments',      paymentRoutes);
if (adaptiveRoutes)      app.use('/api/adaptive',      adaptiveRoutes);
if (collaborationRoutes) app.use('/api/collaboration', collaborationRoutes);
if (groupRoutes)         app.use('/api/group',         groupRoutes);
if (catchupRoutes)       app.use('/api/catchup',       catchupRoutes);
if (exammodeRoutes)      app.use('/api/exammode',      exammodeRoutes);
if (cloudinaryRoutes)    app.use('/api/cloudinary',    cloudinaryRoutes);
if (pushRoutes)          app.use('/api/push',          pushRoutes);
if (referralRoutes)      app.use('/api/referrals',     referralRoutes);
if (tutorRoutes)         app.use('/api/tutor',         tutorRoutes);
if (mausbotRoutes)       app.use('/api/mausbot',       mausbotRoutes);
if (speechRoutes)        app.use('/api/speech',        speechRoutes);
if (topicSetRoutes)      app.use('/api/topic-set',     topicSetRoutes);
if (materialsRoutes)     app.use('/api/materials',    materialsRoutes);

// -------------------------------------------------
// 5. JSON 404 for any unmatched route (so CORS headers are always present)
// -------------------------------------------------
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
});

// -------------------------------------------------
// 6. Global error handler (still sends CORS headers)
// -------------------------------------------------
app.use((err, req, res, next) => {
  console.error(err.stack);
  // Vercel will strip headers if we don’t set them again
  const origin = req.headers.origin;
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  res.status(err.status || 500).json({ error: err.message || 'Something went wrong!' });
});

// -------------------------------------------------
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

// Required for @vercel/node — export the Express app as the serverless handler
module.exports = app;