const express = require('express');
const auth = require('../middlewares/auth');
const FeatureReview = require('../models/FeatureReview');

const router = express.Router();

router.post('/', auth, async (req, res) => {
  try {
    const feature = typeof req.body.feature === 'string' ? req.body.feature.trim() : '';
    const rating = Number(req.body.rating);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';

    if (!feature || feature.length > 80) {
      return res.status(400).json({ error: 'A valid feature is required.' });
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating must be between 1 and 5.' });
    }
    if (rating <= 3 && !reason) {
      return res.status(400).json({ error: 'Please tell us what went wrong.' });
    }
    if (reason.length > 1000) {
      return res.status(400).json({ error: 'Review reason must be 1000 characters or fewer.' });
    }

    await FeatureReview.create({ userId: req.user.userId, feature, rating, reason });
    res.status(201).json({ success: true });
  } catch (error) {
    console.error('[feedback] save review error:', error.message);
    res.status(500).json({ error: 'Could not save your review.' });
  }
});

module.exports = router;