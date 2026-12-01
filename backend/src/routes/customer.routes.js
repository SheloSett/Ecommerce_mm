const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const { buildUnsubscribeToken } = require("../services/cron.service");
const { verifyMarketingUnsubscribeToken } = require("../services/broadcast.service");
const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)
const {
  register,
  customerLogin,
  getAll,
  getById, // un cliente recién leído para "Editar cliente" (01/12/2026)
  updateStatus,
  updateType,
  updateCustomer,
  deleteCustomer,
  getMe,
  updateMe,
  requestEmailChange,
  getMyEmailChangeRequest,
  getAllEmailChangeRequests,
  approveEmailChangeRequest,
  rejectEmailChangeRequest,
  createCustomerAdmin,
  markCustomerSeen,
  forgotPassword,
  resetPassword,
  changePassword,
} = require("../controllers/customer.controller");
const { authMiddleware, adminMiddleware, customerMiddleware, requireAnyPermission } = require("../middleware/auth.middleware");
const upload = require("../middleware/upload.middleware");
const { verifyImageBytes } = require("../middleware/upload.middleware");
const { validateRegister, validateCustomerLogin } = require("../middleware/validate.middleware");
const { loginByAccountLimiter, loginByIpLimiter } = require("../middleware/customerLoginLimiter");

// Rate limiter estricto para registro y login de clientes
// Mitiga creación masiva de cuentas falsas y ataques de fuerza bruta
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiados intentos. Esperá 15 minutos e intentá de nuevo." },
});

// "Olvidé mi contraseña" manda un email por pedido: sin tope se podía llenar de emails de
// recuperación la casilla de un cliente (y gastar el cupo diario de Gmail de la tienda).
const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiados intentos. Esperá 15 minutos e intentá de nuevo." },
});

// Rutas públicas
router.post("/register", authLimiter, validateRegister, register);
// authLimiter removido del login de clientes: los clientes no deben tener límite de intentos de login.
// Ahora tiene límites que cuentan solo los intentos FALLIDOS, por cuenta y por IP (ver
// middleware/customerLoginLimiter.js, ahí está la historia). Antes: router.post("/login", validateCustomerLogin, customerLogin);
router.post("/login", validateCustomerLogin, loginByIpLimiter, loginByAccountLimiter, customerLogin);
// Antes: router.post("/forgot-password", forgotPassword); y reset-password sin límite
router.post("/forgot-password", passwordLimiter, forgotPassword);
router.post("/reset-password",  passwordLimiter, resetPassword);

// Opt-out de emails de restock (link desde el email, sin autenticación requerida)
router.get("/unsubscribe/restock", async (req, res) => {
  try {
    const { token, id } = req.query;
    const customerId = parseInt(id);
    if (!token || isNaN(customerId)) return res.status(400).json({ error: "Parámetros inválidos" });

    const expected = buildUnsubscribeToken(customerId);
    if (token !== expected) return res.status(400).json({ error: "Token inválido" });

    await prisma.customer.update({
      where: { id: customerId },
      data: { unsubscribeRestock: true },
    });
    res.json({ ok: true });
  } catch (err) {
    console.error("Error en unsubscribe restock:", err);
    res.status(500).json({ error: "Error interno" });
  }
});

// Baja de los emails promocionales (avisos de campañas, emails del admin, recomendaciones).
// GET: la página /desuscribirse del front, a la que lleva el link del pie del email.
// POST: "un clic" del header List-Unsubscribe (Gmail muestra "Anular suscripción" y hace un POST acá,
// sin pasar por el front — RFC 8058).
async function unsubscribeMarketing(req, res) {
  try {
    const customerId = parseInt(req.query.id);
    if (isNaN(customerId) || !verifyMarketingUnsubscribeToken(customerId, req.query.token)) {
      return res.status(400).json({ error: "El link no es válido" });
    }
    const updated = await prisma.customer.updateMany({ where: { id: customerId }, data: { unsubscribeMarketing: true } });
    if (updated.count === 0) return res.status(404).json({ error: "La cuenta ya no existe" });
    res.json({ ok: true });
  } catch (err) {
    console.error("Error en unsubscribe marketing:", err);
    res.status(500).json({ error: "Error interno" });
  }
}
router.get("/unsubscribe/marketing", unsubscribeMarketing);
router.post("/unsubscribe/marketing", unsubscribeMarketing);

// Rutas self-service: el propio cliente autenticado gestiona su perfil
// IMPORTANTE: deben ir ANTES de /:id para que "/me" no sea interpretado como un id
router.get("/me", authMiddleware, customerMiddleware, getMe);
router.put("/me", authMiddleware, customerMiddleware, updateMe);

// Solicitudes de cambio de email (cliente)
router.post("/me/email-change-request", authMiddleware, customerMiddleware, requestEmailChange);
router.get("/me/email-change-request",  authMiddleware, customerMiddleware, getMyEmailChangeRequest);
router.put("/me/password",              authMiddleware, customerMiddleware, changePassword);

// Rutas protegidas: solo el admin puede gestionar clientes
// IMPORTANTE: /admin/create debe ir ANTES de /:id
router.post("/admin/create", authMiddleware, adminMiddleware, requireAnyPermission("clientes"), createCustomerAdmin);
router.get("/", authMiddleware, adminMiddleware, requireAnyPermission("clientes", "cupones", "emails", "ordenes"), getAll);

// Solicitudes de cambio de email (admin)
router.get("/email-change-requests",                     authMiddleware, adminMiddleware, requireAnyPermission("emails", "clientes"), getAllEmailChangeRequests);
router.patch("/email-change-requests/:id/approve",       authMiddleware, adminMiddleware, requireAnyPermission("emails", "clientes"), approveEmailChangeRequest);
router.patch("/email-change-requests/:id/reject",        authMiddleware, adminMiddleware, requireAnyPermission("emails", "clientes"), rejectEmailChangeRequest);
// Un cliente recién leído, para "Editar cliente" del panel (01/12/2026). Va después de /me y de
// /email-change-requests, que también son GET y no tienen que caer acá.
router.get("/:id", authMiddleware, adminMiddleware, requireAnyPermission("clientes"), getById);
router.patch("/:id/seen", authMiddleware, adminMiddleware, requireAnyPermission("clientes"), markCustomerSeen);
router.patch("/:id/status", authMiddleware, adminMiddleware, requireAnyPermission("clientes"), updateStatus);
router.patch("/:id/type", authMiddleware, adminMiddleware, requireAnyPermission("clientes"), updateType);
router.put("/:id", authMiddleware, adminMiddleware, requireAnyPermission("clientes"), updateCustomer);
router.delete("/:id", authMiddleware, adminMiddleware, requireAnyPermission("clientes"), deleteCustomer);

module.exports = router;
