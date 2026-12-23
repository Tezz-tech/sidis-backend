const mongoose = require('mongoose');

const featureReviewSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  feature: { type: String, required: true, trim: true, maxlength: 80, index: true },
  rating: { type: Number, required: true, min: 1, max: 5 },
  reason: { type: String, trim: true, maxlength: 1000, default: '' },
}, { timestamps: true });

featureReviewSchema.index({ createdAt: -1 });

module.exports = mongoose.model('FeatureReview', featureReviewSchema);