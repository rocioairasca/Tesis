'use strict';
const express = require('express');
const checkRole = require('../middleware/checkRole');
const requirePermission = require('../middleware/requirePermission');
const { PERMISSIONS } = require('../constants/permissions');
const service = require('../services/productPriceReferences');

module.exports = pool => {
  const router = express.Router({ mergeParams: true });
  const h = fn => async (req, res, next) => {
    try { await fn(req, res); } catch (e) { next(e); }
  };

  // GET /products/:id/prices?limit&offset
  // Acceso económico: requiere planning.view + inventory.view (igual que snapshots económicos).
  router.get('/',
    checkRole(0),
    requirePermission(PERMISSIONS.PLANNING_VIEW),
    requirePermission(PERMISSIONS.INVENTORY_VIEW),
    h(async (req, res) => {
      const result = await service.list(pool, {
        user: req.user,
        productId: req.params.id,
        limit: Math.min(Number(req.query.limit) || 50, 200),
        offset: Number(req.query.offset) || 0,
      });
      res.json(result);
    })
  );

  // POST /products/:id/prices  — solo role >= 2
  router.post('/',
    checkRole(2),
    requirePermission(PERMISSIONS.INVENTORY_EDIT),
    h(async (req, res) => {
      const row = await service.create(pool, {
        user: req.user,
        productId: req.params.id,
        body: req.body,
      });
      res.status(201).json(row);
    })
  );

  // GET /products/:id/prices/suggestion?date=YYYY-MM-DD
  // Mismo acceso económico que el listado; la sugerencia refleja datos de costo.
  router.get('/suggestion',
    checkRole(0),
    requirePermission(PERMISSIONS.PLANNING_VIEW),
    requirePermission(PERMISSIONS.INVENTORY_VIEW),
    h(async (req, res) => {
      const result = await service.suggest(pool, {
        user: req.user,
        productId: req.params.id,
        date: req.query.date || null,
      });
      res.json(result);
    })
  );

  return router;
};
