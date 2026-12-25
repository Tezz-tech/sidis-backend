const express = require('express');
const path = require('path');
const mammoth = require('mammoth');
const auth = require('../middlewares/auth');
const StudyMaterial = require('../models/StudyMaterial');
const { fetchBlobFile, isTrustedBlobUrl } = require('../utils/blobFetch');
const { extractPdfText, pdfParseAvailable } = require('../utils/pdfExtract');

const router = express.Router();
const MAX_CONTENT_LENGTH = 100000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.docx', '.txt']);

router.get('/', auth, async (req, res) => {
  try {
    const materials = await StudyMaterial.find({ userId: req.user.userId })
      .select('title subject fileName contentType createdAt contentLength')
      .sort({ createdAt: -1 })
      .lean();
    res.json({
      success: true,
      materials: materials.map(({ contentLength, ...material }) => ({ ...material, characters: contentLength })),
    });
  } catch (err) {
    console.error('[materials] list error:', err.message);
    res.status(500).json({ error: 'Could not load your materials.' });
  }
});

router.post('/', auth, async (req, res) => {
  try {
    const { url, name, title, subject = '', contentType = '' } = req.body || {};
    if (!url || !isTrustedBlobUrl(url)) return res.status(400).json({ error: 'Upload a file to Sidis before saving it.' });
    const fileName = String(name || '').slice(0, 255);
    const extension = path.extname(fileName).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension)) return res.status(415).json({ error: 'My Materials supports PDF, DOCX, and TXT files.' });

    const file = await fetchBlobFile(url, fileName, { maxBytes: MAX_FILE_BYTES });
    let content;
    if (extension === '.pdf') {
      if (!pdfParseAvailable()) return res.status(503).json({ error: 'PDF reading is temporarily unavailable.' });
      content = await extractPdfText(file.data);
    } else if (extension === '.docx') {
      const parsed = await mammoth.extractRawText({ buffer: file.data });
      content = parsed.value;
    } else {
      content = file.data.toString('utf8');
    }

    content = String(content || '').replace(/\u0000/g, '').trim().slice(0, MAX_CONTENT_LENGTH);
    if (!content) return res.status(422).json({ error: 'No readable text was found. For scanned PDFs, use AI Tutor’s image-aware upload.' });

    const material = await StudyMaterial.create({
      userId: req.user.userId,
      title: String(title || path.basename(fileName, extension)).trim().slice(0, 120) || fileName,
      subject: String(subject).trim().slice(0, 80),
      fileName,
      fileUrl: url,
      contentType: contentType || file.mimetype,
      content,
      contentLength: content.length,
    });
    res.status(201).json({ success: true, material: { ...material.toObject(), characters: content.length } });
  } catch (err) {
    console.error('[materials] save error:', err.message);
    res.status(422).json({ error: err.message || 'Could not read that file. Please try another copy.' });
  }
});

router.get('/:id', auth, async (req, res) => {
  try {
    const material = await StudyMaterial.findOne({ _id: req.params.id, userId: req.user.userId }).lean();
    if (!material) return res.status(404).json({ error: 'Material not found.' });
    res.json({ success: true, material });
  } catch (err) {
    res.status(500).json({ error: 'Could not load this material.' });
  }
});

router.delete('/:id', auth, async (req, res) => {
  try {
    const result = await StudyMaterial.deleteOne({ _id: req.params.id, userId: req.user.userId });
    if (!result.deletedCount) return res.status(404).json({ error: 'Material not found.' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not remove this material.' });
  }
});

module.exports = router;
