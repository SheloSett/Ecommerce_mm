const express = require("express");
const {
  getOrders, getOrder, createOrder, updateOrderStatus, updateOrderFields, getStats, getStatsUsd, getMetrics, deleteOrder,
  getMyOrders, getMyOrderById, getMyCotizaciones, getMyQuoteById, updateMyQuoteItems,
  updateOrderItem, updateOrderItemSupplier, deleteOrderItem, addItemToOrder, modifyOrder,
  publishCotizacion, approveCotizacion, cancelByCustomer, confirmCotizacionPayment,
  applyCouponToOrder, createManualOrder, getBadgeCounts, markOrderSeen, uploadManualItemImage,
} = require("../controllers/order.controller");
const { authMiddleware, adminMiddleware, customerMiddleware, requireAnyPermission } = require("../middleware/auth.middleware");
const upload = require("../middleware/upload.middleware");
const { validateOrder } = require("../middleware/validate.middleware");

const router = express.Router();

// Pública: crear orden desde el checkout
router.post("/", validateOrder, createOrder);

// Cliente: ver su propio historial de pedidos aprobados
// IMPORTANTE: debe ir ANTES de /:id para que /my no sea interpretado como un ID
router.get("/my", authMiddleware, customerMiddleware, getMyOrders);

// Cliente: ver detalle completo de un pedido propio por ID
// IMPORTANTE: debe ir ANTES de /:id
router.get("/my/:id", authMiddleware, customerMiddleware, getMyOrderById);

// Cliente MAYORISTA: ver sus cotizaciones enviadas
// IMPORTANTE: también debe ir ANTES de /:id
router.get("/my-quotes", authMiddleware, customerMiddleware, getMyCotizaciones);
// Cliente MAYORISTA: ver una cotización propia por ID (para la página de pago)
// IMPORTANTE: también debe ir ANTES de /:id
router.get("/my-quotes/:id", authMiddleware, customerMiddleware, getMyQuoteById);
// Cliente: modificar su propia cotización (cantidades, sacar o agregar productos).
// Al modificarla vuelve a "pendiente" para que el admin la revise y la apruebe de nuevo.
// IMPORTANTE: también va ANTES de /:id
router.put("/my-quotes/:id/items", authMiddleware, customerMiddleware, updateMyQuoteItems);

// Admin: registrar una venta manual (presencial, por teléfono, etc.)
// IMPORTANTE: va antes de /:id para que /admin/manual no sea interpretado como un ID
router.post("/admin/manual", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), createManualOrder);
// Admin: foto opcional de un producto libre de la venta manual (se sube a Cloudinary y se guarda la URL)
router.post("/admin/manual/upload-image", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), upload.single("image"), upload.verifyImageBytes, uploadManualItemImage);

// Admin: contadores de pendientes para badges del sidebar
router.get("/badge-counts", authMiddleware, adminMiddleware, getBadgeCounts);

// Admin: ver y gestionar órdenes
router.get("/stats", authMiddleware, adminMiddleware, requireAnyPermission("finanzas", "metricas"), getStats);
// Estadísticas de lo vendido en dólares — cuadro aparte del dashboard, sin mezclar con los pesos
router.get("/stats-usd", authMiddleware, adminMiddleware, requireAnyPermission("finanzas", "metricas"), getStatsUsd);
router.get("/metrics", authMiddleware, adminMiddleware, requireAnyPermission("metricas"), getMetrics);
router.get("/", authMiddleware, adminMiddleware, requireAnyPermission("ordenes", "finanzas"), getOrders);
router.get("/:id", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), getOrder);
router.patch("/:id/seen", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), markOrderSeen);
router.patch("/:id/status", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), updateOrderStatus);
// Admin: actualizar método de pago y/o estado de pedido (fulfillment)
router.patch("/:id/fields", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), updateOrderFields);
// Admin: editar/eliminar un item individual de una orden
router.patch("/:orderId/items/:itemId", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), updateOrderItem);
// Proveedor de una línea para este pedido (selector de Cotizaciones). Solo eso: no toca totales ni el pedido.
router.patch("/:orderId/items/:itemId/supplier", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), updateOrderItemSupplier);
router.delete("/:orderId/items/:itemId", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), deleteOrderItem);
// Admin: agregar un único producto a un pedido existente
router.post("/:id/items", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), addItemToOrder);
// Admin: modificación batch de un pedido (agrega/edita/elimina items en una sola llamada)
router.post("/:id/modify", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), modifyOrder);
// Admin: publicar cambios al cliente (actualiza snapshot + notifica)
router.post("/:id/publish", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), publishCotizacion);
// Admin: aprobar cotización
router.post("/:id/approve", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), approveCotizacion);
// Cliente: cancelar su propia cotización con motivo
router.post("/:id/cancel-by-customer", authMiddleware, customerMiddleware, cancelByCustomer);
// Cliente MAYORISTA: confirmar pago manual de cotización (efectivo o transferencia)
router.post("/:id/confirm-payment", authMiddleware, customerMiddleware, confirmCotizacionPayment);
// Cliente MAYORISTA: aplicar cupón a una cotización aprobada antes de pagar
router.patch("/:id/apply-coupon", authMiddleware, customerMiddleware, applyCouponToOrder);
router.delete("/:id", authMiddleware, adminMiddleware, requireAnyPermission("ordenes"), deleteOrder);

module.exports = router;
