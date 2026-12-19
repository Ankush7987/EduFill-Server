const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const { verifyAdminAccess } = require('../middleware/adminAuth');
const { publicHeavyLimiter } = require('../middleware/securityMiddleware');

const MAX_PDF_UPLOAD_BYTES = Number(process.env.MAX_PDF_UPLOAD_BYTES || 50 * 1024 * 1024);
const upload = multer({
  dest: path.resolve(__dirname, '..', 'uploads'),
  limits: {
    fileSize: MAX_PDF_UPLOAD_BYTES,
    files: 1,
    fields: 10,
    fieldSize: 32 * 1024,
  },
  fileFilter: (_req, file, callback) => {
    const isPdf =
      file.mimetype === 'application/pdf' ||
      String(file.originalname || '').toLowerCase().endsWith('.pdf');
    callback(
      isPdf ? null : new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'Only PDF uploads are allowed.'),
      isPdf
    );
  },
});

const {
  uploadAndParsePDF,
  uploadPdfPreview,
  uploadPdfCommit,
  exportColleges,
  getAdminData,
  clearCache,
  deleteCollege,
  bulkDeleteColleges,
  cleanDuplicates,
  addCollege,
  editCollege,
  bulkAddColleges,
} = require('../controllers/collegeController');
const {
  getCutoffsAdmin,
  bulkJsonUpload,
  createCollegeCutoff,
  updateCollegeCutoff,
  deleteCollegeCutoff,
} = require('../controllers/collegeCutoffController');
const {
  getPredictions,
  getDropdownOptions,
  getPredictorMeta,
  getCollegeCutoffDetail,
  getCollegeDirectory,
} = require('../controllers/predictController');

router.post('/predict', publicHeavyLimiter, getPredictions);
router.post('/dropdown', publicHeavyLimiter, getDropdownOptions);
router.get('/meta', publicHeavyLimiter, getPredictorMeta);
router.get('/directory', publicHeavyLimiter, getCollegeDirectory);
router.get('/cutoff-detail/:id', publicHeavyLimiter, getCollegeCutoffDetail);

// College data is public to read through the predictor, but every management
// operation is server-side-admin-only. A hidden frontend route is not security.
router.use(verifyAdminAccess);
router.get('/cutoffs', getCutoffsAdmin);
router.post('/bulk-json', bulkJsonUpload);
router.post('/cutoffs', createCollegeCutoff);
router.put('/cutoffs/:id', updateCollegeCutoff);
router.delete('/cutoffs/:id', deleteCollegeCutoff);

router.post('/upload-pdf', upload.single('pdf'), uploadAndParsePDF);
router.post('/upload-pdf/preview', upload.single('pdf'), uploadPdfPreview);
router.post('/upload-pdf/commit', uploadPdfCommit);
router.get('/export', exportColleges);
router.get('/admin-search', getAdminData);
router.post('/clear-cache', clearCache);
router.delete('/delete/:id', deleteCollege);
router.post('/bulk-delete', bulkDeleteColleges);
router.post('/clean-duplicates', cleanDuplicates);
router.post('/add', addCollege);
router.put('/edit/:id', editCollege);
router.post('/bulk-add', bulkAddColleges);

router.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    const message =
      error.code === 'LIMIT_FILE_SIZE'
        ? `PDF must be smaller than ${Math.floor(MAX_PDF_UPLOAD_BYTES / 1024 / 1024)} MB.`
        : 'Invalid upload.';
    return res.status(400).json({ success: false, message });
  }
  return res.status(500).json({ success: false, message: 'Upload failed.' });
});

module.exports = router;
