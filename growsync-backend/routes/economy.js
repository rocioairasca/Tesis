const router = require('express').Router();
const { pool } = require('../db/supabaseClient');
const service = require('../services/economyDashboard');
const checkJwt = require('../middleware/checkJwt');
const userData = require('../middleware/userData');
const requirePermission = require('../middleware/requirePermission');
const { PERMISSIONS } = require('../constants/permissions');

router.get('/summary', checkJwt, userData, requirePermission(PERMISSIONS.HARVEST_VIEW), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store').json(await service.summary(pool, { user: req.user, query: req.query }));
  } catch (error) { next(error); }
});
// A campaign need not have harvest records yet to be available in Economy.
router.get('/campaigns', checkJwt, userData, requirePermission(PERMISSIONS.HARVEST_VIEW), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store').json(await service.campaigns(pool, { user: req.user }));
  } catch (error) { next(error); }
});
router.get('/by-crop', checkJwt, userData, requirePermission(PERMISSIONS.HARVEST_VIEW), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store').json(await service.byCrop(pool, {
      user: req.user, campaignId: req.query.campaign_id, cropId: req.query.crop_id,
    }));
  } catch (error) { next(error); }
});
module.exports = router;
