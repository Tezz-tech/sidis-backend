const jwt = require('jsonwebtoken');
const User = require('../models/User');

const auth = async (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token provided' });

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    return res.status(401).json({ error: 'Invalid token' });
  }

  try {
    const user = await User.findById(decoded.userId).select('activeSessionId').lean();
    if (!user) return res.status(401).json({ error: 'Invalid token' });
    if (decoded.sessionId && !user.activeSessionId) {
      return res.status(401).json({ error: 'SESSION_REVOKED' });
    }
    if (user.activeSessionId && user.activeSessionId !== decoded.sessionId) {
      return res.status(401).json({ error: 'SESSION_REPLACED' });
    }
    req.user = decoded;
    next();
  } catch (error) {
    console.error('[auth] session verification error:', error.message);
    res.status(503).json({ error: 'Session verification is temporarily unavailable.' });
  }
};

module.exports = auth;