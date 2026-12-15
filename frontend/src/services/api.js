import axios from "axios";
import { storageGet, storageRemove } from "../utils/storage";
import { cloudinarySized } from "../utils/imageUrl";

// La URL base de la API viene de la variable de entorno de Vite
const API_URL = import.meta.env.VITE_API_URL || "http://localhost:4000";

const api = axios.create({
  baseURL: `${API_URL}/api`,
  timeout: 12000, // 12 seg — evita que el spinner de auth quede colgado para siempre si el backend no responde
});

// ─── Normalización de emails ──────────────────────────────────────────────────
// Los emails viajan SIEMPRE en minúsculas y sin espacios. El backend también los
// normaliza (normalizeEmail.middleware.js), pero hacerlo también acá evita que el
// front compare o muestre una versión distinta a la que quedó guardada.
// Motivo: cuentas creadas con la primera letra en mayúscula ("Juan@gmail.com") no
// podían loguearse escribiendo el email de otra forma.
const EMAIL_KEY_REGEX = /email$/i; // email, newEmail, customerEmail, ...
const MAX_DEPTH = 4;

function normalizeEmailsInPlace(node, depth = 0) {
  if (depth > MAX_DEPTH || node === null || typeof node !== "object") return;
  // FormData/Blob no se recorren (los envíos multipart no llevan emails)
  if (typeof FormData !== "undefined" && node instanceof FormData) return;

  if (Array.isArray(node)) {
    node.forEach((item) => normalizeEmailsInPlace(item, depth + 1));
    return;
  }

  Object.keys(node).forEach((key) => {
    const value = node[key];
    if (value !== null && typeof value === "object") {
      normalizeEmailsInPlace(value, depth + 1);
      return;
    }
    // Solo si la clave es de email Y el valor realmente parece un email
    if (EMAIL_KEY_REGEX.test(key) && typeof value === "string") {
      const trimmed = value.trim();
      if (/^[^\s@]+@[^\s@]+$/.test(trimmed)) node[key] = trimmed.toLowerCase();
    }
  });
}

function emailNormalizerInterceptor(config) {
  if (config.data && typeof config.data === "object") {
    normalizeEmailsInPlace(config.data);
  }
  return config;
}

// Interceptor: adjunta el token JWT automáticamente si existe en localStorage
api.interceptors.request.use((config) => {
  const token = storageGet("admin_token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});
api.interceptors.request.use(emailNormalizerInterceptor);

// Instancia separada que usa el token de CUSTOMER (no el de admin)
// timeout (01/12/2026): esta instancia no tenía, y si el servidor no respondía la pantalla quedaba
// "Verificando el pago…" (PaymentResult) o cargando para siempre. Mismos 12 s que `api`; los pedidos que
// pueden tardar más lo amplían en su llamada (ordersApi.create).
const customerAuthApi = axios.create({
  baseURL: `${API_URL}/api`,
  timeout: 12000,
});
customerAuthApi.interceptors.request.use((config) => {
  const token = storageGet("customer_token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});
customerAuthApi.interceptors.request.use(emailNormalizerInterceptor);
customerAuthApi.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      storageRemove("customer_token");
      storageRemove("customer_user");
      if (!window.location.pathname.startsWith("/admin")) {
        window.location.href = "/login";
      }
    }
    return Promise.reject(error);
  }
);

// Callback registrado por AuthContext para manejar 401 sin recargar la página.
// Esto evita el loop: interceptor → window.location.href → page reload → interceptor → loop.
let _onAdminUnauthorized = null;
export function setOnAdminUnauthorized(callback) {
  _onAdminUnauthorized = callback;
}

// Interceptor de respuesta: si el token expiró, notifica al AuthContext (sin reload)
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      storageRemove("admin_token");
      storageRemove("admin_user");
      // Usar callback de React (setUser(null)) en lugar de window.location.href.
      // Esto permite que ProtectedRoute use <Navigate> sin full page reload ni loops.
      if (_onAdminUnauthorized) {
        _onAdminUnauthorized();
      }
    }
    return Promise.reject(error);
  }
);

// ─── Productos ────────────────────────────────────────────────────────────────
// Las rutas públicas de productos devuelven los precios mayoristas SOLO si el token es de un
// mayorista aprobado (o de un admin): el ?visibleFor ya no alcanza. `api` manda el admin_token;
// si no hay, se manda el del cliente para que el mayorista siga viendo sus precios.
// Token vencido o inválido no da error: el backend lo trata como visitante.
function storefrontAuthHeaders() {
  if (storageGet("admin_token")) return {}; // lo pone el interceptor de `api`
  const token = storageGet("customer_token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Mercado Libre (stock compartido). Ninguna respuesta trae tokens. Ver backend services/ml/.
export const mlApi = {
  status:      () => api.get("/ml/status"),
  startOAuth:  () => api.post("/ml/oauth/start"),
  // Con la conexión del publicador: comprobarla y dejar la cuenta conectada
  connectPublicador: () => api.post("/ml/connect-publicador", null, { timeout: 30000 }),
  exchange:    (code, state) => api.post("/ml/oauth/exchange", { code, state }, { timeout: 30000 }),
  disconnect:  () => api.post("/ml/disconnect"),
  setMode:     (mode) => api.put("/ml/settings", { mode }),
  refresh:     () => api.post("/ml/listings/refresh"),
  pools:       () => api.get("/ml/pools", { timeout: 30000 }),
  units:       (q) => api.get("/ml/units", { params: { q } }),
  cycles:      (id) => api.get(`/ml/pools/${id}/cycles`),
  // Números de este momento para la ventana de Activar / Resolver (lee Mercado Libre)
  peek:        (id) => api.get(`/ml/pools/${id}/peek`, { timeout: 30000 }),
  // extra: { unitsPerSale, assorted } para un pack (09/12/2026)
  link:        (id, productId, variantId, extra = {}) => api.post(`/ml/pools/${id}/link`, { productId, variantId, ...extra }),
  unlink:      (id) => api.post(`/ml/pools/${id}/unlink`),
  // activar y resolver leen Mercado Libre en el momento: pueden tardar más de lo normal
  // extra: { countDepot: true } = un ∞ pasa a "se consigue del proveedor" con el número como lo del depósito
  activate:    (id, choice, number, extra) => api.post(`/ml/pools/${id}/activate`, { choice, number, ...(extra || {}) }, { timeout: 30000 }),
  resolve:     (id, choice, number, extra) => api.post(`/ml/pools/${id}/resolve`, { choice, number, ...(extra || {}) }, { timeout: 30000 }),
  deactivate:  (id) => api.post(`/ml/pools/${id}/deactivate`),
  check:       (id) => api.post(`/ml/pools/${id}/check`),
  // En la página y no en Mercado Libre
  missing:      () => api.get("/ml/missing", { timeout: 30000 }),
  missingOne:   (productId) => api.get(`/ml/missing/${productId}`, { timeout: 30000 }),
  // En Mercado Libre y no en la página (01/12/2026)
  webDraft:     (poolId) => api.get(`/ml/pools/${poolId}/web-draft`, { timeout: 30000 }),
  // Publicar de nuevo una que Mercado Libre cerró (11/12/2026). relist la prueba con Mercado Libre y la crea: tarda.
  relistDraft:  (poolId) => api.get(`/ml/pools/${poolId}/relist`, { timeout: 30000 }),
  relist:       (poolId, payload) => api.post(`/ml/pools/${poolId}/relist`, payload, { timeout: 120000 }),
  imageBlob:    (url) => api.get("/ml/image", { params: { url }, responseType: "blob", timeout: 30000 }),
  missingAi:    () => api.post("/ml/missing/ai"),
  linkByTitlePlan:  (state) => api.get("/ml/link-by-title", { params: { state }, timeout: 60000 }),
  linkByTitleApply: (pairs) => api.post("/ml/link-by-title", { pairs }, { timeout: 120000 }),
  linkBySkuPlan:  () => api.get("/ml/link-by-sku", { timeout: 30000 }),
  linkBySkuApply: (poolIds) => api.post("/ml/link-by-sku", { poolIds }, { timeout: 120000 }),
  // Activar de una vez los vínculos donde la web y Mercado Libre ya coinciden (de a 15 por pedido)
  activateMatchingPlan:  () => api.get("/ml/activate-matching", { timeout: 60000 }),
  // items: [{ poolId, number? }] (sin number: el número que ya coincide)
  activateMatchingApply: (items) => api.post("/ml/activate-matching", { items }, { timeout: 90000 }),
  // Ventas de Mercado Libre en Órdenes (07/12/2026)
  sales:        (params) => api.get("/ml/sales", { params, timeout: 30000 }),
  salesSummary: (params) => api.get("/ml/sales/summary", { params, timeout: 30000 }),
  // Flex: la zona de la moto de una venta, elegida a mano (14/12/2026). zoneId: el de Configuración → Envíos, o "none".
  saleDelivery: (orderId, zoneId) => api.put(`/ml/sales/${orderId}/delivery`, { zoneId }),
  sale:         (orderId) => api.get(`/ml/sales/${orderId}`),
  refreshSales: (days) => api.post("/ml/sales/refresh", days ? { days } : {}, { timeout: 120000 }),
  // format "zip": el .txt para la térmica de 10x15 y el PDF, como Mercado Libre; "pdf": solo el PDF (09/12/2026).
  // Antes: saleLabel: (orderId) => api.get(`/ml/sales/${orderId}/label`, { responseType: "blob", timeout: 40000 }),
  saleLabel:    (orderId, format = "pdf") => api.get(`/ml/sales/${orderId}/label`, { params: { format }, responseType: "blob", timeout: 60000 }),
  // Varias ventas juntas, con la hoja de control completa (09/12/2026)
  // Surtidos: qué variantes salieron en una venta (descuenta el stock) y deshacerlo (09/12/2026)
  saleAssorted:     (orderId, index, picks) => api.post(`/ml/sales/${orderId}/assorted`, { index, picks }, { timeout: 30000 }),
  saleAssortedUndo: (orderId, index) => api.delete(`/ml/sales/${orderId}/assorted/${index}`, { timeout: 30000 }),
  // Devoluciones: «¿Llegó bien?» (14/12/2026). lines: [{ index, ok, skip? }] o, en un surtido, [{ index, variants: [{ variantId, ok }] }]
  saleReturnCheck:  (orderId, lines) => api.post(`/ml/sales/${orderId}/return-check`, { lines }, { timeout: 30000 }),
  saleLabels:   (orderIds, format = "zip") => api.post("/ml/sales/labels", { orderIds, format }, { responseType: "blob", timeout: 90000 }),
  // Preguntas, mensajes y reclamos (09/12/2026). inbox(true): consulta Mercado Libre antes de responder.
  inbox:          (refresh = false) => api.get("/ml/inbox", { params: refresh ? { refresh: 1 } : {}, timeout: 60000 }),
  suggestAnswer:  (id) => api.post(`/ml/inbox/questions/${id}/suggest`, null, { timeout: 120000 }),
  answerQuestion: (id, text) => api.post(`/ml/inbox/questions/${id}/answer`, { text }, { timeout: 45000 }),
  conversation:   (pack) => api.get(`/ml/inbox/packs/${pack}`, { timeout: 30000 }),
  sendMessage:    (pack, text, lastSeenAt) => api.post(`/ml/inbox/packs/${pack}/messages`, { text, lastSeenAt }, { timeout: 45000 }),
  markRead:       (pack, lastSeenAt) => api.post(`/ml/inbox/packs/${pack}/read`, { lastSeenAt }, { timeout: 30000 }),
  claim:          (id) => api.get(`/ml/inbox/claims/${id}`, { timeout: 30000 }),
  claimReply:     (id, to, text) => api.post(`/ml/inbox/claims/${id}/messages`, { to, text }, { timeout: 45000 }),
  skipProduct:  (productId, skip) => api.post(`/ml/missing/${productId}/skip`, { skip }),
  dismissMatch: (productId, poolId) => api.post(`/ml/missing/${productId}/dismiss`, { poolId }),
  // Publicar en Mercado Libre: el borrador lo arma la IA (puede tardar más de un minuto)
  publishDraft: (productId, category) => api.post(`/ml/publish/${productId}/draft`, category ? { category } : {}, { timeout: 150000 }),
  publishFees:  (price, category) => api.get("/ml/publish/fees", { params: { price, category } }),
  publishCategories: (q) => api.get("/ml/publish/categories", { params: { q } }),
  publish:      (productId, payload) => api.post(`/ml/publish/${productId}`, payload, { timeout: 300000 }),
};

// El publicador (el de trastienda adentro de la tienda, 01/12/2026). Ver backend/src/routes/publicador.routes.js.
export const pubApi = {
  list:        () => api.get("/pub/fichas"),
  create:      (sku) => api.post("/pub/fichas", { sku }),
  get:         (id) => api.get(`/pub/fichas/${id}`),
  save:        (id, data, version) => api.put(`/pub/fichas/${id}`, { data, version }),
  validate:    (id, data, signal) => api.post(`/pub/fichas/${id}/validate`, { data }, { signal }),
  remove:      (id, version) => api.delete(`/pub/fichas/${id}`, { data: { version } }),
  mlPrices:    (ids) => api.get("/pub/ml-prices", { params: { ids: ids.join(",") }, timeout: 35000 }),
  addPhoto:    (id, file, version) => {
    const fd = new FormData();
    fd.append("photo", file);
    fd.append("version", String(version));
    return api.post(`/pub/fichas/${id}/photos`, fd, { timeout: 120000 });
  },
  orderPhotos: (id, order, version) => api.post(`/pub/fichas/${id}/photos/order`, { order, version }),
  deletePhoto: (id, photoId, version) => api.delete(`/pub/fichas/${id}/photos/${photoId}`, { data: { version } }),
  aiDraft:     (id, notes) => api.post(`/pub/fichas/${id}/ai-draft`, { notes }, { timeout: 300000 }),
  suggestVariants: (id) => api.post(`/pub/fichas/${id}/variants/suggest`, {}, { timeout: 180000 }),
  titles:      (id, title, attributes) => api.post(`/pub/fichas/${id}/titles`, { title, attributes }, { timeout: 120000 }),
  similar:     (id, title) => api.get(`/pub/fichas/${id}/similar`, { params: { title } }),
  categories:  (q) => api.get("/pub/categories", { params: { q } }),
  category:    (catId) => api.get(`/pub/categories/${catId}`, { timeout: 30000 }),
  preview:     (id) => api.get(`/pub/fichas/${id}/publish`, { timeout: 30000 }),
  mlFamily:    (id) => api.get(`/pub/fichas/${id}/ml-family`, { timeout: 120000 }),
  publish:     (id, version) => api.post(`/pub/fichas/${id}/publish`, { version }, { timeout: 300000 }),
  // Quedó «Hay que revisar» sin nada en Mercado Libre: vuelve a borrador para corregir y probar de nuevo (15/12/2026)
  reopen:      (id, version) => api.post(`/pub/fichas/${id}/reopen`, { version }),
};

function productUploadConfig(formData) {
  const config = { headers: { "Content-Type": "multipart/form-data" } };
  if (formData.has?.("images") || formData.has?.("videos")) config.timeout = 300000;
  return config;
}

export const productsApi = {
  // Antes: getAll: (params) => api.get("/products", { params }),
  getAll: (params) => api.get("/products", { params, headers: storefrontAuthHeaders() }),
  getFacets: (params) => api.get("/products/facets", { params }),
  getAllAdmin: (params) => api.get("/products/admin/all", { params }),
  // getById acepta params opcionales — pasamos visibleFor para que el backend filtre las variantes
  // según la visibility de cada una y el tipo de cliente actual.
  // Antes: getById: (id, params) => api.get(`/products/${id}`, { params }),
  getById: (id, params) => api.get(`/products/${id}`, { params, headers: storefrontAuthHeaders() }),
  create: (formData) =>
    api.post("/products", formData, productUploadConfig(formData)),
  update: (id, formData) =>
    api.put(`/products/${id}`, formData, productUploadConfig(formData)),
  // Edición rápida: actualiza precio, stock, precios especiales y estado sin multipart
  // Soporta: price, salePrice, wholesalePrice, wholesaleSalePrice, stock, stockUnlimited, minQuantity, active
  quickUpdate: (id, data) => api.patch(`/products/${id}/quick`, data),
  // Historial de stock del producto y sus variantes: { movements, variantLabels }
  stockMovements: (id, params) => api.get(`/products/${id}/stock-movements`, { params }),
  bulkPriceAdjust: (data) => api.post("/products/bulk-price-adjust", data),
  // force=true permite borrar un producto con ventas (lo desvincula de las órdenes vía SetNull).
  delete: (id, force = false) => api.delete(`/products/${id}${force ? "?force=true" : ""}`),
};

// ─── IA (Google Gemini) ─────────────────────────────────────────────────────────
// Autocompletar datos del producto y generar fotos a partir de una imagen.
// Timeouts altos: la IA (sobre todo generar imágenes) tarda más que el default de 12s.
export const aiApi = {
  // formData con fotos en "images" (hasta 5) → { name, description, sku, weight, length, width,
  // height, measuresSource }. Antes: campo "image" y timeout de 60 s; ahora la IA puede buscar en
  // la web el peso y las medidas del modelo, y eso tarda más.
  suggestText: (formData) =>
    api.post("/ai/suggest-text", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 120000,
    }),
  // formData con campo "image" (y opcional "count") → { images: [dataURL, ...] }
  suggestImages: (formData) =>
    api.post("/ai/suggest-images", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 180000,
    }),
};

// ─── Categorías ───────────────────────────────────────────────────────────────
export const categoriesApi = {
  // params opcional: { visibleFor } hace que los conteos por categoría reflejen solo lo que ese
  // tipo de cliente ve realmente (igual que la grilla). Sin params → cuenta todos los activos (admin).
  getAll: (params) => api.get("/categories", { params }),
  // Categorías con regla (stock bajo, oferta, etc.) en las que cae ese producto ahora mismo
  ruleMatches: (productId) => api.get(`/categories/rule-matches/${productId}`),
  create: (data) => api.post("/categories", data),
  update: (id, data) => api.put(`/categories/${id}`, data),
  delete: (id) => api.delete(`/categories/${id}`),
};

// ─── Proveedores ──────────────────────────────────────────────────────────────
// Solo admin: lista dinámica de proveedores asignables a un producto (se crean inline
// desde el formulario de producto, igual que las categorías).
export const suppliersApi = {
  getAll: () => api.get("/suppliers"),
  create: (data) => api.post("/suppliers", data),
  update: (id, data) => api.put(`/suppliers/${id}`, data),
  remove: (id) => api.delete(`/suppliers/${id}`),
  // Ubica direcciones de CABA en el mapa (para ordenar la orden de compra por recorrido a pie).
  // → { results: { [dirección]: { lat, lng, label } | null }, failed: [dirección] }
  geocode: (addresses) => api.post("/suppliers/geocode", { addresses }),
};

// ─── Etiquetas de envío (ex BarTender) ───────────────────────────────────────
export const shippingLabelsApi = {
  // params: { search?, customerId?, pending?: true, includePending?: true }
  //   → { labels, pendingCount, defaultSender }. Con pending: cada una trae suggestions y newerFile.
  list: (params) => api.get("/shipping-labels", { params }),
  create: (data) => api.post("/shipping-labels", data),
  update: (id, data) => api.put(`/shipping-labels/${id}`, data), // guardar una pendiente la confirma
  remove: (id) => api.delete(`/shipping-labels/${id}`),
  // formData: files[] (.btw) + lastModified (JSON). Las de envío quedan como pendientes de revisar.
  //   → { created, repeated, notShipping, unreadable: [nombres] }
  upload: (formData) => api.post("/shipping-labels/import/upload", formData, { headers: { "Content-Type": "multipart/form-data" } }),
  // items: [{ id, customerId }] → { confirmed }
  confirm: (items) => api.post("/shipping-labels/confirm", { items }),
  // ids → { discarded } (solo pendientes)
  discard: (ids) => api.post("/shipping-labels/discard", { ids }),
};

// ─── Órdenes ──────────────────────────────────────────────────────────────────
export const ordersApi = {
  // Con el token del CLIENTE: el servidor saca de ahí quién compra y a qué precio (ya no confía en el
  // customerId del body). Si la sesión venció responde 401 y customerAuthApi lo manda al login.
  // Antes: create: (data) => api.post("/orders", data),
  // timeout 30 s (01/12/2026): customerAuthApi ahora corta a los 12 s, y crear el pedido (stock, promo,
  // cupón) puede tardar más con el servidor cargado; cortarlo antes dejaría al cliente sin saber si se creó.
  // Antes: create: (data) => customerAuthApi.post("/orders", data),
  create: (data) => customerAuthApi.post("/orders", data, { timeout: 30000 }),
  // Admin: registrar una venta manual (presencial, teléfono, etc.)
  createManual: (data) => api.post("/orders/admin/manual", data),
  // Admin: foto opcional de un producto libre de la venta manual → { url }
  uploadManualImage: (file) => {
    const fd = new FormData();
    fd.append("image", file);
    return api.post("/orders/admin/manual/upload-image", fd, { headers: { "Content-Type": "multipart/form-data" } });
  },
  getAll: (params) => api.get("/orders", { params }),
  getById: (id) => api.get(`/orders/${id}`),
  updateStatus: (id, status) => api.patch(`/orders/${id}/status`, { status }),
  // Admin: actualizar método de pago y/o estado de pedido (fulfillment)
  updateFields: (id, fields) => api.patch(`/orders/${id}/fields`, fields),
  getStats:      (params) => api.get("/orders/stats",        { params: params || {} }),
  // Estadísticas de lo vendido en dólares (cuadro aparte del dashboard, sin mezclar con pesos)
  getStatsUsd:   (params) => api.get("/orders/stats-usd",    { params: params || {} }),
  getMetrics:    (params) => api.get("/orders/metrics",      { params: params || {} }),
  getBadgeCounts: ()     => api.get("/orders/badge-counts"),
  markSeen:      (id)    => api.patch(`/orders/${id}/seen`),
  delete: (id) => api.delete(`/orders/${id}`),
  // Cliente: historial de pedidos propios (APPROVED)
  getMy: () => customerAuthApi.get("/orders/my"),
  getMyById: (id) => customerAuthApi.get(`/orders/my/${id}`),
  // Cliente MAYORISTA: cotizaciones enviadas (paymentMethod: COTIZACION)
  getMyCotizaciones: () => customerAuthApi.get("/orders/my-quotes"),
  // Admin: editar/eliminar un item de una cotización
  // listPrice: precio de lista de la línea cuando tiene descuento (null = sacarle el descuento)
  updateItem: (orderId, itemId, quantity, price, listPrice) => api.patch(`/orders/${orderId}/items/${itemId}`, { quantity, ...(price !== undefined && { price }), ...(listPrice !== undefined && { listPrice }) }),
  deleteItem: (orderId, itemId) => api.delete(`/orders/${orderId}/items/${itemId}`),
  // Admin: proveedor de UNA línea para este pedido ("" o null = vuelve al de la variante o el producto)
  updateItemSupplier: (orderId, itemId, supplierId) => api.patch(`/orders/${orderId}/items/${itemId}/supplier`, { supplierId }),
  addItem: (orderId, data) => api.post(`/orders/${orderId}/items`, data),
  // Admin: modificar un pedido ya aprobado (post-pago)
  // applyCostToProduct: si true, además de guardar el costo en la orden, actualiza el costo maestro
  // del producto (para los próximos pedidos) y congela el viejo en las órdenes anteriores.
  // extra: { manualDiscountType, manualDiscountValue } — descuento sobre todo el pedido (opcional)
  //        { applyPromo } — casilla "Aplicar promo" (descuento por monto): true/false, o no mandarla
  modifyOrder: (orderId, items, applyCostToProduct = false, extra = {}) =>
    api.post(`/orders/${orderId}/modify`, { items, applyCostToProduct, ...extra }),
  // Admin: publicar cambios de items al cliente (actualiza snapshot + notifica)
  // notify=false publica los cambios SIN avisarle al cliente (igual que en aprobar).
  // Antes: publishCotizacion: (orderId, adminNotes) => api.post(`/orders/${orderId}/publish`, { adminNotes }),
  publishCotizacion: (orderId, adminNotes, notify = true) => api.post(`/orders/${orderId}/publish`, { adminNotes, notify }),
  // Admin: aprobar cotización
  approveCotizacion: (orderId, adminNotes, variantAssignments = [], notify = true) => api.post(`/orders/${orderId}/approve`, { adminNotes, variantAssignments, notify }),
  // Cliente: cancelar su cotización con motivo
  cancelCotizacion: (orderId, reason) => customerAuthApi.post(`/orders/${orderId}/cancel-by-customer`, { reason }),
  // Cliente: obtener una cotización propia por ID (para la página de pago)
  getMyQuoteById: (id) => customerAuthApi.get(`/orders/my-quotes/${id}`),
  // El cliente modifica su propia cotización: manda la lista completa de líneas como queda.
  // Cada línea es { id, quantity } si ya estaba, o { productId, quantity } si la agrega.
  // El precio de lo que agrega lo calcula el backend (nunca se manda desde acá).
  // baseItemIds (01/12/2026): los ids de las líneas que el cliente vio al empezar a editar. Si la tienda agregó
  // otra desde entonces, el servidor responde 409 en vez de borrar lo que el cliente no mandó.
  // Antes: updateMyQuoteItems: (id, items) => customerAuthApi.put(`/orders/my-quotes/${id}/items`, { items }),
  updateMyQuoteItems: (id, items, baseItemIds) =>
    customerAuthApi.put(`/orders/my-quotes/${id}/items`, { items, ...(Array.isArray(baseItemIds) ? { baseItemIds } : {}) }),
  // Cliente MAYORISTA: confirmar pago manual (efectivo o transferencia) — envía emails
  confirmCotizacionPayment: (orderId, paymentMethod) =>
    customerAuthApi.post(`/orders/${orderId}/confirm-payment`, { paymentMethod }),
  // Cliente MAYORISTA: aplicar cupón a una cotización aprobada antes de pagar
  // customerEmail ya no lo usa el backend (toma el de la sesión, para que no se pueda mandar
  // el de otra cuenta): se deja el parámetro para no romper las llamadas existentes.
  applyCoupon: (orderId, couponCode, customerEmail) =>
    customerAuthApi.patch(`/orders/${orderId}/apply-coupon`, { couponCode, customerEmail }),
};

// ─── Pagos ────────────────────────────────────────────────────────────────────
export const paymentsApi = {
  createPreference: (orderId) =>
    api.post("/payments/create-preference", { orderId }),
  // k: clave del pedido que llega en la URL de vuelta de MP. Sin clave el servidor responde solo el
  // estado (no el nombre ni los productos); con el token del cliente dueño del pedido también alcanza.
  // Antes: api.get(`/payments/order/${orderId}/status`, { params: paymentId ? { paymentId } : {} }),
  getOrderStatus: (orderId, paymentId, k) =>
    customerAuthApi.get(`/payments/order/${orderId}/status`, {
      params: { ...(paymentId ? { paymentId } : {}), ...(k ? { k } : {}) },
    }),
  // Cliente: crear preferencia de MP para pagar una cotización aprobada
  createCotizacionPreference: (orderId) =>
    customerAuthApi.post("/payments/cotizacion-preference", { orderId }),
};

// ─── Clientes ─────────────────────────────────────────────────────────────────
export const customersApi = {
  register: (data) => api.post("/customers/register", data),
  login: (data) => api.post("/customers/login", data),
  getAll: (params) => api.get("/customers", { params }),
  // Admin: un cliente recién leído, para "Editar cliente" (01/12/2026)
  getById: (id) => api.get(`/customers/${id}`),
  // Admin: crear cliente directamente (queda APPROVED)
  createAdmin: (data) => api.post("/customers/admin/create", data),
  updateStatus: (id, status, notes) => api.patch(`/customers/${id}/status`, { status, notes }),
  markSeen: (id) => api.patch(`/customers/${id}/seen`),
  updateType: (id, type) => api.patch(`/customers/${id}/type`, { type }),
  update: (id, data) => api.put(`/customers/${id}`, data),
  delete: (id) => api.delete(`/customers/${id}`),
  // Self-service: el cliente gestiona su propio perfil con su token
  getMe: () => customerAuthApi.get("/customers/me"),
  updateMe: (data) => customerAuthApi.put("/customers/me", data),
  // changeEmail: (data) => customerAuthApi.put("/customers/me/email", data), // REEMPLAZADO por sistema de solicitudes
  // Solicitud de cambio de email al admin
  requestEmailChange: (data) => customerAuthApi.post("/customers/me/email-change-request", data),
  getMyEmailChangeRequest: () => customerAuthApi.get("/customers/me/email-change-request"),
  // Admin: listar y gestionar solicitudes de cambio de email
  getAllEmailChangeRequests: () => api.get("/customers/email-change-requests"),
  approveEmailChangeRequest: (id) => api.patch(`/customers/email-change-requests/${id}/approve`),
  rejectEmailChangeRequest: (id, adminNotes) => api.patch(`/customers/email-change-requests/${id}/reject`, { adminNotes }),
  // uploadAvatar: (formData) => customerAuthApi.post("/customers/me/avatar", formData, {  // Eliminado: feature de avatar removida
  //   headers: { "Content-Type": "multipart/form-data" },
  // }),
  // Reset y cambio de contraseña
  forgotPassword: (email) => api.post("/customers/forgot-password", { email }),
  resetPassword: (token, newPassword) => api.post("/customers/reset-password", { token, newPassword }),
  changePassword: (data) => customerAuthApi.put("/customers/me/password", data),
};

// ─── Solicitudes Mayorista ────────────────────────────────────────────────────
export const mayoristaRequestsApi = {
  // Cliente: enviar solicitud y consultar la propia
  create: (data) => customerAuthApi.post("/mayorista-requests", data),
  getMy:  ()     => customerAuthApi.get("/mayorista-requests/my"),
  // Admin: listar y gestionar todas las solicitudes
  getAll:  (params) => api.get("/mayorista-requests", { params }),
  approve: (id)     => api.patch(`/mayorista-requests/${id}/approve`),
  reject:  (id)     => api.patch(`/mayorista-requests/${id}/reject`),
};

// ─── Carritos ─────────────────────────────────────────────────────────────────
export const cartsApi = {
  // Sin cuenta: nombre, foto, precio de hoy y disponibilidad de lo que hay en el carrito del navegador
  // (utils/guestCart.js). items: [{ productId, variantId, quantity, price }]
  guest: (items) => api.post("/carts/guest", { items }),
  // Cliente: obtener su propio carrito (con stock del producto)
  getMe: () => customerAuthApi.get("/carts/me"),
  // Cliente: agregar un item al carrito (crea el carrito si no existe)
  addItem: (data) => customerAuthApi.post("/carts/my/items", data),
  // Cliente: cambiar cantidad de un item propio
  updateMyItem: (itemId, quantity) => customerAuthApi.patch(`/carts/my/items/${itemId}`, { quantity }),
  // Cliente: eliminar un item de su propio carrito
  removeMyItem: (itemId) => customerAuthApi.delete(`/carts/my/items/${itemId}`),
  // Cliente: limpiar su propio carrito (usado en checkout después del pago)
  clearMyCart: () => customerAuthApi.delete("/carts/my"),

  // Admin: ver todos los carritos activos con items
  getAll: () => api.get("/carts"),
  // Admin: limpiar todo el carrito de un cliente
  clearCart: (customerId) => api.delete(`/carts/${customerId}`),
  // Admin: cambiar cantidad de un item individual
  updateItem: (itemId, quantity) => api.patch(`/carts/items/${itemId}`, { quantity }),
  // Admin: eliminar un item individual del carrito
  deleteItem: (itemId) => api.delete(`/carts/items/${itemId}`),
  // Admin: enviar email de carrito abandonado (con cupón opcional)
  sendReminder: (customerId, couponCode, couponDescription) =>
    api.post(`/carts/${customerId}/remind`, { couponCode, couponDescription }),

  // [DEPRECADO] Sincronización por debounce — reemplazada por operaciones directas
  // sync: (items) => customerAuthApi.put("/carts/sync", { items }),
};

// ─── Auth ─────────────────────────────────────────────────────────────────────
export const authApi = {
  login: (credentials) => api.post("/auth/login", credentials),
  me: () => api.get("/auth/me"),
  changePassword: (data) => api.put("/auth/change-password", data),
  updateProfile: (data) => api.put("/auth/profile", data),
};

// ─── Admin Users (solo SUPERADMIN) ───────────────────────────────────────────
export const adminUsersApi = {
  getAll: () => api.get("/admin-users"),
  create: (data) => api.post("/admin-users", data),
  update: (id, data) => api.put(`/admin-users/${id}`, data),
  remove: (id) => api.delete(`/admin-users/${id}`),
  resetPassword: (id, newPassword) => api.patch(`/admin-users/${id}/reset-password`, { newPassword }),
};

// ─── Gastos / Caja ────────────────────────────────────────────────────────────
// ─── Analíticas (admin) ──────────────────────────────────────────────────────
export const analyticsApi = {
  ventas:   (params) => api.get("/analytics/ventas",   { params: params || {} }),
  origen:   (params) => api.get("/analytics/origen",   { params: params || {} }),
  embudo:   (params) => api.get("/analytics/embudo",   { params: params || {} }),
  clientes: (params) => api.get("/analytics/clientes", { params: params || {} }),
  stock:    ()       => api.get("/analytics/stock"),
  ofertas:  ()       => api.get("/analytics/ofertas"),
  interes:  (params) => api.get("/analytics/interes",  { params: params || {} }),
  enVivo:   ()       => api.get("/analytics/en-vivo"),
  // Recorrido por cliente (26/11/2026): la lista de personas y el paso a paso de una (key "c:<id>" | "g:<email>")
  recorrido:        (params)      => api.get("/analytics/recorrido", { params: params || {} }),
  recorridoPersona: (key, params) => api.get(`/analytics/recorrido/${encodeURIComponent(key)}`, { params: params || {} }),
};

export const gastosApi = {
  getAll: (params) => api.get("/gastos", { params: params || {} }),
  create: (data)   => api.post("/gastos", data),
  remove: (id)     => api.delete(`/gastos/${id}`),
};

// ─── Notificaciones ───────────────────────────────────────────────────────────
export const notificationsApi = {
  getMy:       () => customerAuthApi.get("/notifications/my"),
  markAllRead: () => customerAuthApi.patch("/notifications/read-all"),
};

// ─── Cupones ──────────────────────────────────────────────────────────────────
export const couponsApi = {
  // Público: validar un cupón antes del checkout
  validate: (code, subtotal, customerEmail) =>
    api.post("/coupons/validate", { code, subtotal, customerEmail }),
  // Admin: CRUD
  getAll:  ()         => api.get("/coupons"),
  create:  (data)     => api.post("/coupons", data),
  update:  (id, data) => api.patch(`/coupons/${id}`, data),
  remove:  (id)       => api.delete(`/coupons/${id}`),
  getUsages: (id)     => api.get(`/coupons/${id}/usages`),
};

// ─── Descuento por monto de compra (Black Friday) ─────────────────────────────
// "Desde $X, Y% off sobre el total". Ver utils/cartPromo.js y Admin → Descuento por monto.
export const cartPromosApi = {
  // Público: promos vigentes para el carrito y el checkout. Con el token del cliente, así el mayorista
  // aprobado recibe las suyas. Desde el panel (admin_token) llegan todas, para la venta manual.
  getActive: ()       => api.get("/cart-promos/active", { headers: storefrontAuthHeaders() }),
  // Admin: CRUD
  getAll:  ()         => api.get("/cart-promos"),
  create:  (data)     => api.post("/cart-promos", data),
  update:  (id, data) => api.patch(`/cart-promos/${id}`, data),
  remove:  (id)       => api.delete(`/cart-promos/${id}`),
};

// ─── Campañas de oferta ───────────────────────────────────────────────────────
// Ofertas con vigencia: un conjunto de productos con descuento entre dos fechas. Los PRODUCTOS de
// una campaña NO se piden acá — se piden con productsApi.getAll({ offerId }), que ya resuelve
// visibilidad, stock y precios de variante igual que el resto del catálogo.
export const offersApi = {
  // Público: campañas vigentes (secciones y tarjetas del Home, filtro del catálogo). Con el token del
  // cliente para que el mayorista aprobado reciba el descuento de su tarjeta (badges.wholesale).
  // Antes: api.get("/offers/active")
  getActive: ()        => api.get("/offers/active", { headers: storefrontAuthHeaders() }),
  // Admin: CRUD
  getAll:  ()          => api.get("/offers"),
  getById: (id)        => api.get(`/offers/${id}`),
  create:  (data)      => api.post("/offers", data),
  update:  (id, data)  => api.patch(`/offers/${id}`, data),
  remove:  (id)        => api.delete(`/offers/${id}`),
  // Aplica o revierte según el reloj, sin esperar el tick del cron (que corre cada minuto)
  sync:    (id)        => api.post(`/offers/${id}/sync`),
  // Qué precio va a quedar en cada producto (y cuáles quedan afuera) antes de guardar
  preview: (data)      => api.post("/offers/preview", data),
};

export const slidesApi = {
  // Con el token del cliente: los slides solo para mayoristas se entregan según la sesión (ver productsApi)
  getAll:  (params) => api.get("/slides", { params, headers: storefrontAuthHeaders() }),
  create:  (formData) => api.post("/slides", formData),        // FormData con imagen
  update:  (id, formData) => api.patch(`/slides/${id}`, formData),
  remove:  (id) => api.delete(`/slides/${id}`),
};

// ─── Compras de stock ─────────────────────────────────────────────────────────
export const purchasesApi = {
  getAll:   ()         => api.get("/purchases"),
  getById:  (id)       => api.get(`/purchases/${id}`),
  create:   (data)     => api.post("/purchases", data),
  update:   (id, data) => api.put(`/purchases/${id}`, data),
  // DELETE con body: axios requiere pasar el payload dentro de { data } (decisiones de auto-borrado).
  remove:   (id, data) => api.delete(`/purchases/${id}`, { data }),
};

// ─── Botón de Arrepentimiento / Devoluciones ─────────────────────────────────
export const returnsApi = {
  // Desactivado en el backend (no se usaba y exponía pedidos ajenos; ver return.controller.js):
  // lookupByEmail: (email) => api.get("/returns/lookup", { params: { email } }),
  // Público: crear solicitud de arrepentimiento
  create: (data) => api.post("/returns", data),
  // Cliente autenticado: ver sus propias solicitudes
  getMy: () => customerAuthApi.get("/returns/my"),
  // Admin: listar todas
  getAll: (params) => api.get("/returns", { params }),
  // Admin: aprobar o rechazar
  updateStatus: (id, status, adminNotes) => api.patch(`/returns/${id}/status`, { status, adminNotes }),
  // Admin: marcar como visto (descuenta del badge)
  markSeen: (id) => api.patch(`/returns/${id}/seen`),
};

// ─── Variantes de producto ────────────────────────────────────────────────────
export const variantsApi = {
  // Atributos
  getAttributes:    (productId)         => api.get(`/variants/product/${productId}/attributes`),
  createAttribute:  (productId, data)   => api.post(`/variants/product/${productId}/attributes`, data),
  updateAttribute:  (id, data)          => api.put(`/variants/attributes/${id}`, data),
  deleteAttribute:  (id)                => api.delete(`/variants/attributes/${id}`),
  // Variantes
  getVariants:      (productId)         => api.get(`/variants/product/${productId}`),
  generate:         (productId)         => api.post(`/variants/product/${productId}/generate`),
  updateVariant:    (id, formData)      => api.put(`/variants/${id}`, formData),
  deleteAll:        (productId)         => api.delete(`/variants/product/${productId}/all`),
  // Sugerencias de atributos/valores ya usados en otros productos (para autocomplete)
  getSuggestions:   ()                  => api.get(`/variants/suggestions`),
};

// ─── Configuración del sitio ──────────────────────────────────────────────────
export const settingsApi = {
  get:    ()     => api.get("/settings"),           // público
  update: (data) => api.put("/settings", data),     // admin
  // Admin: manda un evento de prueba a Meta con el Pixel y el token guardados
  testMeta: ()   => api.post("/settings/meta/test"),
};

// ─── Testing de campañas de email (admin) ────────────────────────────────────
// Disparar manualmente los emails que normalmente envía el cron, sin esperar
// los thresholds reales (20 días mayoristas / semanal minoristas).
export const emailTestApi = {
  sendRestock:        (email) => api.post("/admin-test/email-restock", { email }),
  sendRecommendation: (email) => api.post("/admin-test/email-recommendation", { email }),
};

// ─── Emails a clientes (Admin → Emails) ──────────────────────────────────────
// Los envíos no salen de golpe: quedan en una cola que el servidor manda de a poco respetando el
// tope diario (ver backend/src/services/broadcast.service.js).
export const emailsApi = {
  audience:   (audience) => api.get("/emails/audience", { params: { audience } }), // { count, unsubscribed }
  customers:  (search)   => api.get("/emails/customers", { params: { search } }),
  preview:    (data)     => api.post("/emails/preview", data),       // { subject, html }
  sendTest:   (data)     => api.post("/emails/test", data),          // al email del admin logueado
  send:       (data)     => api.post("/emails/broadcasts", data),
  history:    ()         => api.get("/emails/broadcasts"),
  // Todo lo que salió de a uno, emails y WhatsApp (26/11/2026): { channel, status, q, before }
  messages:   (params)   => api.get("/emails/messages", { params }),
  detail:     (id)       => api.get(`/emails/broadcasts/${id}`),
  // A quién le salió y a qué hora: { total, items } (máx. 300), con buscador y filtro por estado
  recipients: (id, params) => api.get(`/emails/broadcasts/${id}/recipients`, { params }),
  cancel:     (id)       => api.post(`/emails/broadcasts/${id}/cancel`),
  announceOffer: (offerId, force = false) => api.post(`/emails/offers/${offerId}/announce`, { force }),
  // El aviso de una campaña solo a clientes elegidos (no la marca como avisada)
  sendOffer:  (offerId, customerIds) => api.post(`/emails/offers/${offerId}/send`, { customerIds }),
  // Descuentos por monto (25/11/2026): el mismo aviso que las campañas
  promos:        ()                    => api.get("/emails/promos"),
  setPromoAuto:  (id, emailAnnounce)   => api.put(`/emails/promos/${id}/auto`, { emailAnnounce }),
  announcePromo: (id, force = false)   => api.post(`/emails/promos/${id}/announce`, { force }),
  sendPromo:     (id, customerIds)     => api.post(`/emails/promos/${id}/send`, { customerIds }),
  // WhatsApp de avisos por Evolution (25/11/2026). type: "offer" | "promo"
  whatsapp:          ()                => api.get("/emails/whatsapp"),
  saveWhatsapp:      (data)            => api.put("/emails/whatsapp", data),
  whatsappTest:      (to)              => api.post("/emails/whatsapp/test", { to }),
  whatsappRestart:   ()                => api.post("/emails/whatsapp/restart"),
  whatsappPreview:   (type, id)        => api.get(`/emails/${type === "promo" ? "promos" : "offers"}/${id}/whatsapp`),
  whatsappAnnounce:  (type, id, force = false) => api.post(`/emails/${type === "promo" ? "promos" : "offers"}/${id}/whatsapp`, { force }),
  // QR para vincular la eSIM desde el panel: { state: "open" } | { base64, pairingCode }
  whatsappQr:        ()                => api.get("/emails/whatsapp/qr"),
  // El aviso de una campaña o promo solo a un número (side: "retail" | "wholesale"), para probarlo
  whatsappCampaignTest: (type, id, to, side) => api.post(`/emails/${type === "promo" ? "promos" : "offers"}/${id}/whatsapp/test`, { to, side }),
  getSettings:    ()     => api.get("/emails/settings"),
  updateSettings: (data) => api.put("/emails/settings", data),
};

// ─── Wishlist / Favoritos ─────────────────────────────────────────────────────
// ─── Correo Argentino / MiCorreo ─────────────────────────────────────────────
export const shippingApi = {
  // Antes: getRates → POST /shipping/rates (cotizar con MiCorreo). La ruta está desmontada: el correo
  // todavía no tiene tarifas integradas y su costo lo confirma la tienda.
  // Público: precio y día de entrega de la moto para una dirección ({ postalCode, provinceCode, city })
  motoQuote: (params) => api.get("/shipping/moto/quote", { params }),
  // Admin: precios por zona, hora de corte y días de reparto
  getMotoConfig: () => api.get("/shipping/moto/config"),
  saveMotoConfig: (config) => api.put("/shipping/moto/config", config),
  // Admin: generar envío en MiCorreo
  generate: (orderId) => api.post(`/shipping/generate/${orderId}`),
  // Admin: refrescar tracking desde MiCorreo
  refreshTracking: (orderId) => api.get(`/shipping/tracking/${orderId}`),
  // Admin: ingresar tracking manualmente
  setTrackingManual: (orderId, trackingNumber) =>
    api.patch(`/shipping/tracking/${orderId}`, { trackingNumber }),
};

export const wishlistApi = {
  getAll: ()          => customerAuthApi.get("/wishlist"),
  add:    (productId) => customerAuthApi.post("/wishlist", { productId }),
  remove: (productId) => customerAuthApi.delete(`/wishlist/${productId}`),
};

// size (opcional): pide a Cloudinary la foto a ese tamaño (cuadrada, fondo blanco como la original,
// formato y calidad automáticos). Antes todas las fotos se servían a 1200×1200 aunque se vieran a
// 64-200 px: una página de catálogo bajaba 1,7-4,6 MB de fotos de golpe. Las URLs que no son de
// Cloudinary (las viejas de /uploads) se devuelven tal cual. Usar con components/ProductImage.jsx, que
// vuelve sola a la original si el tamaño pedido falla.
export const getImageUrl = (path, size) => {
  if (!path) return null;
  if (path.startsWith("http")) return cloudinarySized(path, size);
  return `${API_URL}${path}`;
};

export default api;
