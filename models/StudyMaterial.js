const mongoose = require('mongoose');

const studyMaterialSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  subject: { type: String, default: '', trim: true, maxlength: 80 },
  fileName: { type: String, required: true, maxlength: 255 },
  fileUrl: { type: String, required: true },
  contentType: { type: String, default: 'application/octet-stream' },
  content: { type: String, required: true, maxlength: 100000 },
  contentLength: { type: Number, required: true },
}, { timestamps: true });

module.exports = mongoose.model('StudyMaterial', studyMaterialSchema);
