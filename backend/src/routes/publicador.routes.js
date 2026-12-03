// /api/pub — el publicador (el de trastienda adentro de la tienda, 01/12/2026). Todo para admins con permiso de
// Productos (decisión del dueño del 24/11: publican los admins con permiso de Productos). Ver
// services/publicador/.
const express = require("express");
const rateLimit = require("express-rate-limit");
const { authMiddleware, adminMiddleware, requireAnyPermission } = require("../middleware/auth.middleware");
const upload = require("../middleware/upload.middleware");
const { verifyImageBytes } = require("../middleware/upload.middleware");
const fichas = require("../services/publicador/fichas");
const publisher = require("../services/publicador/publish");
const mayoristas = require("../services/publicador/mayoristas");
const { actorOf } = require("../services/stock.service");

const router = express.Router();
const guard = [authMiddleware, adminMiddleware, requireAnyPermission("productos")];
const importLimit = rateLimit({ windowMs: 3600000, limit: 60, keyGenerator: (req) => String(req.user.id),
  standardHeaders: "draft-7", legacyHeaders: false,
  message: { error: "Ya creaste muchas fichas esta hora. Esperá un rato antes de seguir." } });
const privateCatalog = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };

// Respuesta común: los Problem van con su código y su texto (y la lista de problemas si la hay).
function wrap(fn) {
  return async (req, res) => {
    try {
      const out = await fn(req, actorOf(req.user));
      res.status(req.method === "POST" && out?.created ? 201 : 200).json(out);
    } catch (err) {
      if (err && typeof err.status === "number" && err.message) {
        return res.status(err.status).json({ error: err.message, ...(Array.isArray(err.problems) ? { problems: err.problems } : {}), ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}) });
      }
      console.error("[publicador]", err);
      res.status(500).json({ error: "Error inesperado en el publicador" });
    }
  };
}

router.get("/fichas", ...guard, wrap(async () => ({ fichas: await fichas.list() })));
router.get("/mayoristas/impotekno", ...guard, privateCatalog, wrap(() => mayoristas.catalog()));
router.post("/mayoristas/impotekno/fichas", ...guard, privateCatalog, importLimit, wrap((req, who) => mayoristas.createDraft(req.body, who)));
router.get("/ml-prices", ...guard, wrap(async (req) => ({ prices: await fichas.liveMlPrices(String(req.query.ids || "").split(",")) })));
router.post("/fichas", ...guard, wrap(async (req, who) => ({ created: true, ficha: await fichas.create(req.body, who) })));
router.get("/fichas/:id", ...guard, wrap(async (req) => ({ ficha: await fichas.get(req.params.id) })));
router.post("/fichas/:id/validate", ...guard, wrap((req) => fichas.validateDraft(req.params.id, req.body?.data)));
router.put("/fichas/:id", ...guard, wrap(async (req, who) => ({ ficha: await fichas.save(req.params.id, req.body, who) })));
router.delete("/fichas/:id", ...guard, wrap(async (req) => fichas.remove(req.params.id, req.body?.version)));

router.post("/fichas/:id/photos", ...guard, upload.single("photo"), verifyImageBytes, wrap(async (req, who) => ({
  ficha: await fichas.addPhoto(req.params.id, { buffer: req.file?.buffer, version: req.body?.version }, who),
})));
router.post("/fichas/:id/photos/order", ...guard, wrap(async (req, who) => ({ ficha: await fichas.orderPhotos(req.params.id, req.body, who) })));
router.delete("/fichas/:id/photos/:photoId", ...guard, wrap(async (req, who) => ({ ficha: await fichas.deletePhoto(req.params.id, req.params.photoId, req.body || {}, who) })));

router.post("/fichas/:id/ai-draft", ...guard, wrap(async (req, who) => fichas.aiDraft(req.params.id, req.body || {}, who)));
router.post("/fichas/:id/variants/suggest", ...guard, wrap(async (req, who) => fichas.suggestVariants(req.params.id, who)));
router.post("/fichas/:id/titles", ...guard, wrap(async (req, who) => fichas.titles(req.params.id, req.body || {}, who)));
router.get("/fichas/:id/similar", ...guard, wrap(async (req) => fichas.similar(req.params.id, req.query.title)));

router.get("/categories", ...guard, wrap(async (req, who) => fichas.searchCategories(req.query.q, who)));
router.get("/categories/:id", ...guard, wrap(async (req) => fichas.categoryInfo(req.params.id)));

router.get("/fichas/:id/publish", ...guard, wrap(async (req) => publisher.preview(req.params.id)));
router.get("/fichas/:id/ml-family", ...guard, wrap(async (req) => publisher.publishedFamily(req.params.id)));
router.post("/fichas/:id/publish", ...guard, wrap(async (req, who) => publisher.publish(req.params.id, req.body || {}, who)));

module.exports = router;
