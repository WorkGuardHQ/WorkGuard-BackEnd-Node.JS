const router = require('express').Router();
const { protect, adminOnly } = require('../middleware/auth');
const scopeGuard = require('../security/scopeGuard');
const c = require('../controllers/statutory.controller');

const globalOnly = (req, res, next) =>
  scopeGuard.isGlobalAdmin(req.user) ? next() : res.status(403).json({ message: 'Global Admin only' });

router.use(protect, adminOnly, globalOnly);

router.route('/schemes').get(c.listSchemes).post(c.createScheme);
router.delete('/schemes/:id', c.cancelScheme);
router.route('/assignments').get(c.listAssignments).post(c.createAssignment);
router.get('/report', c.report);
router.delete('/assignments/:id', c.cancelAssignment);
router.route('/profiles/:userId').get(c.getProfile).put(c.saveProfile);
router.get('/schemes/lookup', c.lookupScheme);
router.get('/effective/:userId', c.effective);
router.post('/simulate', c.simulate);
router.get('/report/export', c.exportReport);
module.exports = router;