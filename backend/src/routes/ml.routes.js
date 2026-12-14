// Mercado Libre en el panel (/api/ml). La dirección pública de avisos va aparte, en mlWebhook.routes.js.
//
// Permisos: conectar, desconectar y cambiar el modo, solo el superadministrador (es la cuenta de
// ventas de la tienda). Ver el estado: Configuración o Productos. Publicaciones, vínculos y la lista de
// productos que no están en Mercado Libre (con la búsqueda con IA): Productos.
const express = require("express");
const router  = express.Router();
const { authMiddleware, adminMiddleware, superAdminMiddleware, requireAnyPermission } = require("../middleware/auth.middleware");
const ml = require("../controllers/ml.controller");

router.get("/status",            authMiddleware, adminMiddleware, requireAnyPermission("configuracion", "productos"), ml.getStatus);
router.post("/oauth/start",      authMiddleware, adminMiddleware, superAdminMiddleware, ml.startOAuth);
router.post("/oauth/exchange",   authMiddleware, adminMiddleware, superAdminMiddleware, ml.exchangeOAuth);
router.post("/connect-publicador", authMiddleware, adminMiddleware, superAdminMiddleware, ml.connectPublicador);
router.post("/disconnect",       authMiddleware, adminMiddleware, superAdminMiddleware, ml.disconnect);
router.put("/settings",          authMiddleware, adminMiddleware, superAdminMiddleware, ml.updateSettings);

router.post("/listings/refresh", authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.refresh);
router.get("/pools",             authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.listPools);
router.get("/units",             authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.searchUnits);
router.get("/pools/:id/cycles",  authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.poolCycles);
router.get("/pools/:id/peek",    authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.peekPool);
router.get("/pools/:id/web-draft",  authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.webDraft);
// Publicar de nuevo una publicación que Mercado Libre cerró (11/12/2026)
router.get("/pools/:id/relist",     authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.relistDraft);
router.post("/pools/:id/relist",    authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.relistItem);
router.get("/image",                authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.mlImage);
router.post("/pools/:id/link",       authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.linkPool);
router.post("/pools/:id/unlink",     authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.unlinkPool);
router.post("/pools/:id/activate",   authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.activatePool);
router.post("/pools/:id/deactivate", authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.deactivate);
router.post("/pools/:id/resolve",    authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.resolvePool);
router.post("/pools/:id/check",      authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.checkPool);

// Vincular de una vez las publicaciones que coinciden por SKU (primero la lista para revisar)
router.get("/link-by-sku",           authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.linkBySkuPlan);
router.post("/link-by-sku",          authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.linkBySkuApply);

// Lo mismo por nombre parecido: propuestas para revisar de a pares
router.get("/link-by-title",         authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.linkByTitlePlan);
router.post("/link-by-title",        authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.linkByTitleApply);
router.get("/activate-matching",     authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.activateMatchingPlan);
router.post("/activate-matching",    authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.activateMatchingApply);

// Ventas de Mercado Libre en Órdenes (solo lectura; permiso Órdenes)
router.get("/sales",                 authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.listSales);
router.get("/sales/summary",         authMiddleware, adminMiddleware, requireAnyPermission("finanzas", "metricas"), ml.salesSummary);
router.post("/sales/:orderId/assorted",          authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.saleAssorted);
router.delete("/sales/:orderId/assorted/:index", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.saleAssortedUndo);
// Flex: la zona de la moto a mano (14/12/2026)
router.put("/sales/:orderId/delivery",          authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.saleDelivery);
// Devoluciones: «¿Llegó bien?» suma al stock lo que volvió bien (14/12/2026)
router.post("/sales/:orderId/return-check",     authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.saleReturnCheck);
router.post("/sales/refresh",        authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.refreshSales);
router.get("/sales/:orderId",        authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.getSale);
router.get("/sales/:orderId/label",  authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.saleLabel);
// Varias ventas juntas: el .zip con todas las etiquetas y la hoja de control completa (09/12/2026)
router.post("/sales/labels",        authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), ml.saleLabels);

// Preguntas, mensajes y reclamos (09/12/2026, ver services/ml/mlInbox.js): Órdenes o Productos
const inbox = require("../controllers/mlInbox.controller");
router.get("/inbox",                        authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.inbox);
router.post("/inbox/questions/:id/suggest", authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.suggest);
router.post("/inbox/questions/:id/answer",  authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.answer);
router.get("/inbox/packs/:pack",            authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.conversation);
router.post("/inbox/packs/:pack/messages",  authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.send);
router.post("/inbox/packs/:pack/read",      authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.markRead);
router.get("/inbox/claims/:id",             authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.claim);
router.post("/inbox/claims/:id/messages",   authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "productos"), inbox.claimReply);

// En la página y no en Mercado Libre (los vínculos se hacen con /pools/:id/link)
router.get("/missing",                       authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.listMissing);
router.get("/missing/:productId",              authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.missingOne);
router.post("/missing/ai",                   authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.startAiSearch);
router.post("/missing/:productId/skip",      authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.skipProduct);
router.post("/missing/:productId/dismiss",   authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.dismissMatch);

// Publicar en Mercado Libre (borrador con IA, comisión según el precio, y publicar)
router.get("/publish/categories",            authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.publishCats);
router.get("/publish/fees",                  authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.publishFees);
router.post("/publish/:productId/draft",     authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.publishDraft);
router.post("/publish/:productId",           authMiddleware, adminMiddleware, requireAnyPermission("productos"), ml.publishItem);

module.exports = router;
