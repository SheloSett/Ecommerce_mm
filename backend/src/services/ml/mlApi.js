// Llamadas a la API de Mercado Libre. Solo a api.mercadolibre.com (y la pantalla de autorización de
// auth.mercadolibre.com.ar): las direcciones se arman acá con identificadores validados por patrón, y
// nada de lo que llega en un aviso se usa como dirección.
//
// Ninguna función lanza: devuelven { ok: true, status, data } o { ok: false, kind, status, message }.
// kind dice qué hacer:
//   transient   corte, demora o error de Mercado Libre (5xx): reintentar más tarde. En una escritura,
//               el resultado es DESCONOCIDO (puede haber entrado).
//   rate_limit  429: frenar toda la cuenta un rato.
//   auth        401: el token no sirve.
//   forbidden   403: sin permiso para ese recurso.
//   not_found   404.
//   rejected    otro 4xx: Mercado Libre dijo que no, con su motivo. No se reintenta igual.
//   bad_response respuesta que no es JSON o es demasiado grande.
// Los mensajes nunca incluyen el token.

const API_BASE = "https://api.mercadolibre.com";
// Mercado Pago (11/12/2026): el cobro de cada venta (impuestos y retenciones). El acceso de Mercado Libre sirve.
const MP_BASE = "https://api.mercadopago.com";
const AUTH_URL = "https://auth.mercadolibre.com.ar/authorization";
const TIMEOUT_MS = 12000;
const MAX_BYTES = 2 * 1024 * 1024;

const PATTERNS = {
  item:        /^MLA\d{6,15}$/,
  userProduct: /^MLAU\d{3,20}$/,
  variation:   /^\d{1,20}$/,
  user:        /^\d{3,15}$/,
  order:       /^\d{6,20}$/,
  payment:     /^\d{1,20}$/,
  category:    /^MLA\d{1,12}$/,
};
function isId(kind, value) {
  return typeof value === "string" && PATTERNS[kind].test(value);
}

function classify(status) {
  if (status === 429) return "rate_limit";
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status >= 500) return "transient";
  return "rejected";
}

// Motivo legible de un error de Mercado Libre: message, error o los "cause" de tipo error.
function reasonOf(data, fallback) {
  if (!data || typeof data !== "object") return fallback;
  const causes = Array.isArray(data.cause)
    ? data.cause.filter((c) => c && typeof c === "object" && c.message && c.type !== "warning").map((c) => String(c.message))
    : [];
  const text = [data.message || data.error_description || data.error, ...causes].filter(Boolean).join(" | ");
  return (text || fallback).slice(0, 300);
}

function retryAfterMs(headers) {
  const raw = headers?.get?.("retry-after");
  const secs = raw != null ? parseInt(raw, 10) : NaN;
  return Number.isFinite(secs) && secs > 0 ? Math.min(secs, 3600) * 1000 : null;
}

// Lee el cuerpo contando los bytes a medida que llegan: corta apenas pasa MAX_BYTES (no espera a tener
// todo en memoria). Sin cuerpo legible por partes (los tests), usa text().
async function readCapped(res) {
  const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw Object.assign(new Error("grande"), { code: "TOO_BIG" });
    return text;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      try { await reader.cancel(); } catch { /* ya se cortó */ }
      throw Object.assign(new Error("grande"), { code: "TOO_BIG" });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Una llamada. path empieza con "/" y ya viene armado con identificadores validados.
 * @returns {Promise<{ok:true,status:number,data:any,headers:any}|{ok:false,kind:string,status:number,message:string,retryAfterMs?:number|null,data?:any}>}
 */
async function call({ method = "GET", path, token, json, form, multipart, extraHeaders, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, mp = false }) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    return { ok: false, kind: "rejected", status: 0, message: "Dirección inválida" };
  }
  // extraHeaders: fijos del código (versión del formato que pide cada recurso), nunca de un aviso.
  const headers = { Accept: "application/json", ...(extraHeaders || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  let body = multipart;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }

  let res;
  try {
    res = await fetchImpl((mp ? MP_BASE : API_BASE) + path, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return { ok: false, kind: "transient", status: 0, message: timedOut ? "Mercado Libre no respondió a tiempo" : "No se pudo conectar con Mercado Libre" };
  }

  const declared = parseInt(res.headers?.get?.("content-length") || "", 10);
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    return { ok: false, kind: "bad_response", status: res.status, message: "Respuesta demasiado grande" };
  }
  let text = "";
  try {
    text = await readCapped(res);
  } catch (err) {
    if (err?.code === "TOO_BIG") return { ok: false, kind: "bad_response", status: res.status, message: "Respuesta demasiado grande" };
    return { ok: false, kind: "transient", status: res.status, message: "Se cortó la respuesta de Mercado Libre" };
  }
  let data = null;
  if (text.trim()) {
    try {
      // Algunos family_id superan los 64 bits con signo. Conservar los dígitos originales (Node 22).
      data = text.includes('"family_id"') ? JSON.parse(text, (key, value, context) =>
        key === "family_id" && typeof value === "number" ? context.source : value) : JSON.parse(text);
    } catch {
      if (res.ok) return { ok: false, kind: "bad_response", status: res.status, message: "Respuesta inesperada de Mercado Libre" };
    }
  }

  if (res.ok) return { ok: true, status: res.status, data, headers: res.headers };
  const kind = classify(res.status);
  return {
    ok: false,
    kind,
    status: res.status,
    message: reasonOf(data, `Mercado Libre respondió ${res.status}`),
    retryAfterMs: kind === "rate_limit" ? retryAfterMs(res.headers) : null,
    data: kind === "rejected" || kind === "auth" ? data : undefined,
  };
}

// ─── Recursos que usa la tienda ─────────────────────────────────────────────
const bad = (message) => ({ ok: false, kind: "rejected", status: 0, message });

function getMe(token, opts = {}) {
  return call({ path: "/users/me", token, ...opts });
}

function getItem(token, itemId, opts = {}) {
  if (!isId("item", itemId)) return Promise.resolve(bad("Publicación inválida"));
  return call({ path: `/items/${itemId}?include_attributes=all`, token, ...opts });
}

// Ids de publicaciones de la cuenta en un estado (active | paused), de a 100.
function searchItemIds(token, userId, { status, offset = 0, scrollId = null } = {}, opts = {}) {
  if (!isId("user", userId)) return Promise.resolve(bad("Usuario inválido"));
  if (status !== "active" && status !== "paused") return Promise.resolve(bad("Estado inválido"));
  const q = new URLSearchParams({ status, limit: "100" });
  if (scrollId) {
    if (!/^[A-Za-z0-9+/=_-]{1,500}$/.test(scrollId)) return Promise.resolve(bad("Paginado inválido"));
    q.set("search_type", "scan");
    q.set("scroll_id", scrollId);
  } else if (offset === "scan") {
    q.set("search_type", "scan");
  } else {
    q.set("offset", String(Math.max(0, parseInt(offset, 10) || 0)));
  }
  return call({ path: `/users/${userId}/items/search?${q}`, token, ...opts });
}

// Cambia el stock. Sin Full ni multi-origen, Mercado Libre pide PUT /items con available_quantity y
// copia el número a todas las publicaciones del mismo user_product_id. Devuelve además lo que dice la
// respuesta (stored), para compararlo con lo que se mandó.
//
// Las variaciones del modelo viejo van por putVariationQuantity (abajo).
async function putItemQuantity(token, itemId, variationId, quantity, opts = {}) {
  if (!isId("item", itemId)) return bad("Publicación inválida");
  // Antes: if (variationId) return bad("Las publicaciones con variaciones del modelo viejo no se escriben")
  if (variationId) return putVariationQuantity(token, itemId, variationId, quantity, opts);
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99999) return bad("Cantidad inválida");
  const r = await call({ method: "PUT", path: `/items/${itemId}`, token, json: { available_quantity: quantity }, ...opts });
  if (!r.ok) return r;
  const stored = Number.isInteger(r.data?.available_quantity) ? r.data.available_quantity : null;
  return { ...r, stored };
}

// El stock de UNA variación de una publicación del modelo viejo (los colores adentro de la publicación).
// 11/12/2026, pedido del dueño ("y qué hago" con las publicaciones viejas que no se podían activar).
//
// Mercado Libre no tiene un llamado para una sola variación: se manda PUT /items/{id} con la lista
// "variations", y según su documentación la variación que NO va en la lista se BORRA de la publicación
// (con sus ventas). Por eso: se lee la publicación justo antes, se mandan TODAS sus variaciones (las demás
// solo con su id, que las deja como están) y después se vuelve a leer para controlar que sigan todas.
// lost: las que ya no están después de escribir (el que llama frena todo y avisa: ver mlSync).
// stored: lo que quedó en la variación según la relectura (null si no se pudo saber).
async function putVariationQuantity(token, itemId, variationId, quantity, opts = {}) {
  const vid = String(variationId);
  if (!isId("item", itemId) || !isId("variation", vid)) return bad("Publicación inválida");
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99999) return bad("Cantidad inválida");
  const before = await getItem(token, itemId, opts);
  if (!before.ok) return before;
  const vars = Array.isArray(before.data?.variations) ? before.data.variations : [];
  const ids = vars.map((v) => String(v?.id ?? ""));
  if (!vars.length || ids.some((id) => !isId("variation", id))) {
    return { ok: false, kind: "bad_response", status: 0, message: `La publicación ${itemId} no trae bien sus variaciones: no se escribe` };
  }
  if (!ids.includes(vid)) return bad(`La variación ${vid} ya no está en la publicación ${itemId}`);
  const json = { variations: vars.map((v) => (String(v.id) === vid ? { id: v.id, available_quantity: quantity } : { id: v.id })) };
  const r = await call({ method: "PUT", path: `/items/${itemId}`, token, json, ...opts });
  if (!r.ok) return r;
  // Control (dos intentos: la primera lectura puede fallar justo después de escribir)
  let after = await getItem(token, itemId, opts);
  if (!after.ok) after = await getItem(token, itemId, opts);
  if (!after.ok) {
    return { ok: false, kind: "transient", status: 0, message: `Se mandó el stock a ${itemId} pero no se pudo volver a leer para controlar sus variaciones` };
  }
  const now = Array.isArray(after.data?.variations) ? after.data.variations : [];
  const nowIds = new Set(now.map((v) => String(v?.id ?? "")));
  const lost = ids.filter((id) => !nowIds.has(id));
  const mine = now.find((v) => String(v?.id) === vid);
  const stored = Number.isInteger(mine?.available_quantity) ? mine.available_quantity : null;
  return { ok: true, status: r.status, data: r.data, stored, lost };
}

// ─── Publicar (ver mlPublish.js) ────────────────────────────────────────────

// Categorías que Mercado Libre propone para un nombre de producto (hasta 3).
function domainDiscovery(token, query, opts = {}) {
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!q) return Promise.resolve(bad("Falta el nombre"));
  return call({ path: `/sites/MLA/domain_discovery/search?${new URLSearchParams({ limit: "3", q })}`, token, ...opts });
}

function getCategory(token, categoryId, opts = {}) {
  if (!isId("category", categoryId)) return Promise.resolve(bad("Categoría inválida"));
  return call({ path: `/categories/${categoryId}`, token, ...opts });
}

// Lo que más busca la gente en una categoría (los chips del título en el publicador, 01/12/2026)
function getTrends(token, categoryId, opts = {}) {
  if (!isId("category", categoryId)) return Promise.resolve(bad("Categoría inválida"));
  return call({ path: `/trends/MLA/${categoryId}`, token, ...opts });
}

function getCategoryAttributes(token, categoryId, opts = {}) {
  if (!isId("category", categoryId)) return Promise.resolve(bad("Categoría inválida"));
  return call({ path: `/categories/${categoryId}/attributes`, token, ...opts });
}

// Lo que cobra Mercado Libre por vender a ese precio en esa categoría (publicación Clásica).
function listingPrices(token, price, categoryId, opts = {}) {
  if (!isId("category", categoryId)) return Promise.resolve(bad("Categoría inválida"));
  if (!Number.isFinite(price) || price <= 0 || price > 1e8) return Promise.resolve(bad("Precio inválido"));
  const q = new URLSearchParams({ price: String(price), category_id: categoryId, listing_type_id: "gold_special" });
  return call({ path: `/sites/MLA/listing_prices?${q}`, token, ...opts });
}

// Publicaciones de la cuenta con ese SKU (SELLER_SKU), para no publicar dos veces lo mismo.
function searchBySku(token, userId, sku, opts = {}) {
  if (!isId("user", userId)) return Promise.resolve(bad("Usuario inválido"));
  const s = String(sku || "").trim();
  if (!s || s.length > 60) return Promise.resolve(bad("SKU inválido"));
  return call({ path: `/users/${userId}/items/search?${new URLSearchParams({ seller_sku: s })}`, token, ...opts });
}

// Prueba sin crear nada: Mercado Libre dice qué le falta o qué no acepta.
function validateItem(token, body, opts = {}) {
  return call({ method: "POST", path: "/items/validate", token, json: body, ...opts });
}

function createItem(token, body, opts = {}) {
  return call({ method: "POST", path: "/items", token, json: body, timeoutMs: 30000, ...opts });
}

// La descripción de una publicación (texto plano), para crear el producto en la web (01/12/2026).
function getDescription(token, itemId, opts = {}) {
  if (!isId("item", itemId)) return Promise.resolve(bad("Publicación inválida"));
  return call({ path: `/items/${itemId}/description`, token, ...opts });
}

function setDescription(token, itemId, text, opts = {}) {
  if (!isId("item", itemId)) return Promise.resolve(bad("Publicación inválida"));
  return call({ method: "POST", path: `/items/${itemId}/description`, token, json: { plain_text: String(text) }, ...opts });
}

// Token: canje del código de autorización o renovación. Formulario, como pide Mercado Libre.
// ─── Ventas (solo lectura) ──────────────────────────────────────────────────
// Ventas de la cuenta cambiadas desde `from` (ISO), la más reciente primero, de a 50.
function searchOrders(token, userId, { from, offset = 0 } = {}, opts = {}) {
  if (!isId("user", userId)) return Promise.resolve(bad("Usuario inválido"));
  const q = new URLSearchParams({ seller: userId, sort: "date_desc", limit: "50", offset: String(Math.max(0, parseInt(offset, 10) || 0)) });
  if (from) q.set("order.date_last_updated.from", new Date(from).toISOString());
  return call({ path: `/orders/search?${q}`, token, ...opts });
}
function getOrder(token, orderId, opts = {}) {
  if (!isId("order", String(orderId))) return Promise.resolve(bad("Venta inválida"));
  return call({ path: `/orders/${orderId}`, token, ...opts });
}
// El pago de una venta en Mercado Pago: charges_details trae la comisión y los impuestos y retenciones que se
// descuentan (créditos y débitos, IIBB), y transaction_details.net_received_amount lo que queda (11/12/2026).
function getMpPayment(token, paymentId, opts = {}) {
  if (!isId("payment", String(paymentId))) return Promise.resolve(bad("Pago inválido"));
  return call({ path: `/v1/payments/${paymentId}`, token, mp: true, ...opts });
}
// Datos de facturación del comprador (documento, condición frente al IVA, domicilio).
function getBillingInfo(token, orderId, opts = {}) {
  if (!isId("order", String(orderId))) return Promise.resolve(bad("Venta inválida"));
  return call({ path: `/orders/${orderId}/billing_info`, token, extraHeaders: { "x-version": "2" }, ...opts });
}
// Lo mismo por el número de los datos de facturación que trae la venta (buyer.billing_info.id): es la forma
// nueva; la de arriba la rechaza con "policy returned UNAUTHORIZED" (visto en producción el 07/12/2026).
function getBillingInfoById(token, billingInfoId, opts = {}) {
  if (!isId("order", String(billingInfoId))) return Promise.resolve(bad("Facturación inválida"));
  return call({ path: `/orders/billing-info/MLA/${billingInfoId}`, token, ...opts });
}
function getShipment(token, shipmentId, opts = {}) {
  if (!isId("order", String(shipmentId))) return Promise.resolve(bad("Envío inválido"));
  return call({ path: `/shipments/${shipmentId}`, token, ...opts });
}
// Lo que paga cada parte por el envío (senders: el vendedor).
function getShipmentCosts(token, shipmentId, opts = {}) {
  if (!isId("order", String(shipmentId))) return Promise.resolve(bad("Envío inválido"));
  return call({ path: `/shipments/${shipmentId}/costs`, token, ...opts });
}
// Las etiquetas de uno o varios envíos (hasta 50, el máximo de Mercado Libre) en una sola descarga (09/12/2026):
// - format "pdf": las etiquetas y la hoja de control, para ver o imprimir en hoja → { ok, buffer, kind: "pdf" };
// - format "zpl2": lo que se manda a la impresora térmica de 10x15. Mercado Libre lo entrega en un .zip con el
//   .txt adentro (kind "zip"); si alguna vez lo manda suelto, es el .txt mismo (kind "txt").
// Error: { ok:false, kind, status, message }.
// Antes: getShipmentLabel(token, shipmentId) → solo una etiqueta y solo en PDF.
async function getShipmentLabels(token, shipmentIds, { format = "pdf", fetchImpl = globalThis.fetch } = {}) {
  const ids = [...new Set((Array.isArray(shipmentIds) ? shipmentIds : [shipmentIds]).map(String))];
  if (ids.length === 0 || ids.length > 50 || !ids.every((id) => isId("order", id))) return bad("Envío inválido");
  if (!["pdf", "zpl2"].includes(format)) return bad("Formato de etiqueta inválido");
  let res;
  try {
    res = await fetchImpl(`${API_BASE}/shipment_labels?shipment_ids=${ids.join(",")}&response_type=${format}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: format === "pdf" ? "application/pdf" : "application/zip, text/plain" },
      redirect: "error", signal: AbortSignal.timeout(30000),
    });
  } catch {
    return { ok: false, kind: "transient", status: 0, message: "No se pudo conectar con Mercado Libre" };
  }
  if (!res.ok) {
    let data = null;
    try { data = JSON.parse(await res.text()); } catch { /* sin detalle */ }
    return { ok: false, kind: classify(res.status), status: res.status, message: reasonOf(data, `Mercado Libre respondió ${res.status}`) };
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const head = buffer.subarray(0, 4).toString("latin1");
  if (buffer.length > 20 * 1024 * 1024) return { ok: false, kind: "bad_response", status: res.status, message: "Mercado Libre devolvió un archivo demasiado grande" };
  if (format === "pdf") {
    if (head !== "%PDF") return { ok: false, kind: "bad_response", status: res.status, message: "Mercado Libre no devolvió las etiquetas en PDF" };
    return { ok: true, status: res.status, buffer, kind: "pdf" };
  }
  if (head === "PK\u0003\u0004") return { ok: true, status: res.status, buffer, kind: "zip" };
  if (buffer.toString("latin1", 0, 400).includes("^XA")) return { ok: true, status: res.status, buffer, kind: "txt" };
  return { ok: false, kind: "bad_response", status: res.status, message: "Mercado Libre no devolvió las etiquetas para la impresora térmica" };
}
// Una sola etiqueta en PDF (lo que hacía antes). Devuelve { ok, buffer } o { ok:false, kind, status, message }.
function getShipmentLabel(token, shipmentId, opts = {}) {
  return getShipmentLabels(token, [shipmentId], { ...opts, format: "pdf" });
}

// ─── Preguntas, mensajes y reclamos (09/12/2026, ver mlInbox.js) ────────────
// Mismas direcciones que usaba la trastienda (igwt-publicador-ml/equipo/gateway.py).
const numId = (v) => /^\d{1,20}$/.test(String(v ?? ""));

// Preguntas sin responder de la cuenta (hasta 50; las mismas opciones que usaba la trastienda).
function searchQuestions(token, sellerId, opts = {}) {
  if (!isId("user", sellerId)) return Promise.resolve(bad("Usuario inválido"));
  const q = new URLSearchParams({ seller_id: sellerId, status: "UNANSWERED", limit: "50", api_version: "4" });
  return call({ path: `/questions/search?${q}`, token, ...opts });
}
function getQuestion(token, questionId, opts = {}) {
  if (!numId(questionId)) return Promise.resolve(bad("Pregunta inválida"));
  return call({ path: `/questions/${questionId}?api_version=4`, token, ...opts });
}
// Lo que ya se contestó en esa publicación (para que la IA responda igual que antes).
function itemAnsweredQuestions(token, itemId, opts = {}) {
  if (!isId("item", itemId)) return Promise.resolve(bad("Publicación inválida"));
  const q = new URLSearchParams({ item: itemId, status: "ANSWERED", limit: "8", sort_fields: "date_created", sort_types: "DESC", api_version: "4" });
  return call({ path: `/questions/search?${q}`, token, ...opts });
}
// Escritura: si se corta, NO se sabe si entró (kind transient).
function answerQuestion(token, questionId, text, opts = {}) {
  // Va como número: más de 15 cifras se redondearía y la respuesta iría a otra pregunta.
  if (!/^\d{1,15}$/.test(String(questionId ?? ""))) return Promise.resolve(bad("Pregunta inválida"));
  return call({ method: "POST", path: "/answers", token, json: { question_id: Number(questionId), text: String(text) }, ...opts });
}

// Conversaciones de ventas con mensajes del comprador sin leer: { results: [{ resource: "/packs/<pack>/sellers/<yo>", count }] }
function unreadMessages(token, opts = {}) {
  return call({ path: "/messages/unread?role=seller&tag=post_sale", token, ...opts });
}
// La conversación de una venta (pack o venta suelta), de a 20 mensajes (offset para las siguientes). markRead
// false: mirarla en la tienda no la da por leída en Mercado Libre; true: se da por leída (botón "Marcar como
// leída" y después de contestar).
function getConversation(token, packId, sellerId, { markRead = false, offset = 0, ...opts } = {}) {
  if (!isId("order", String(packId)) || !isId("user", sellerId)) return Promise.resolve(bad("Conversación inválida"));
  const q = new URLSearchParams({ tag: "post_sale", mark_as_read: markRead ? "true" : "false", limit: "20" });
  if (offset > 0) q.set("offset", String(Math.min(10000, Math.floor(offset))));
  return call({ path: `/messages/packs/${packId}/sellers/${sellerId}?${q}`, token, ...opts });
}
function sendMessage(token, packId, sellerId, buyerId, text, opts = {}) {
  if (!isId("order", String(packId)) || !isId("user", sellerId) || !isId("user", String(buyerId))) return Promise.resolve(bad("Conversación inválida"));
  return call({ method: "POST", path: `/messages/packs/${packId}/sellers/${sellerId}?tag=post_sale`, token,
    json: { from: { user_id: sellerId }, to: { user_id: String(buyerId) }, text: String(text) }, ...opts });
}
// Las ventas de un carrito (pack): { orders: [{ id }] }
function getPack(token, packId, opts = {}) {
  if (!isId("order", String(packId))) return Promise.resolve(bad("Carrito inválido"));
  return call({ path: `/packs/${packId}`, token, ...opts });
}

// Reclamos abiertos (de la cuenta y en los que la cuenta reclama: se filtran después por rol).
function searchClaims(token, opts = {}) {
  return call({ path: "/post-purchase/v1/claims/search?status=opened&limit=50", token, ...opts });
}
// Los reclamos de una venta (14/12/2026, devoluciones: mlReturns.js). Sin resource no deja buscar.
function searchClaimsByOrder(token, orderId, opts = {}) {
  if (!isId("order", String(orderId ?? ""))) return Promise.resolve(bad("Venta inválida"));
  return call({ path: `/post-purchase/v1/claims/search?resource=order&resource_id=${orderId}`, token, ...opts });
}
// La devolución de un reclamo: el envío de vuelta, su estado y cuántas unidades vuelven (404 si no hay devolución).
function getClaimReturn(token, claimId, opts = {}) {
  if (!numId(claimId)) return Promise.resolve(bad("Reclamo inválido"));
  return call({ path: `/post-purchase/v2/claims/${claimId}/returns`, token, ...opts });
}
function getClaim(token, claimId, opts = {}) {
  if (!numId(claimId)) return Promise.resolve(bad("Reclamo inválido"));
  return call({ path: `/post-purchase/v1/claims/${claimId}`, token, ...opts });
}
// Lo que dice Mercado Libre del reclamo: título, problema, quién tiene que actuar.
function getClaimDetail(token, claimId, opts = {}) {
  if (!numId(claimId)) return Promise.resolve(bad("Reclamo inválido"));
  return call({ path: `/post-purchase/v1/claims/${claimId}/detail`, token, ...opts });
}
function getClaimMessages(token, claimId, opts = {}) {
  if (!numId(claimId)) return Promise.resolve(bad("Reclamo inválido"));
  return call({ path: `/post-purchase/v1/claims/${claimId}/messages`, token, ...opts });
}
// receiverRole: "complainant" (el comprador) o "mediator" (Mercado Libre, cuando interviene).
function sendClaimMessage(token, claimId, receiverRole, text, opts = {}) {
  if (!numId(claimId)) return Promise.resolve(bad("Reclamo inválido"));
  if (!["complainant", "mediator"].includes(receiverRole)) return Promise.resolve(bad("Destinatario inválido"));
  return call({ method: "POST", path: `/post-purchase/v1/claims/${claimId}/actions/send-message`, token,
    json: { receiver_role: receiverRole, message: String(text) }, ...opts });
}

function oauthToken(form, opts = {}) {
  return call({ method: "POST", path: "/oauth/token", form, ...opts });
}

function authorizationUrl({ appId, redirectUri, state, codeChallenge }) {
  const q = new URLSearchParams({ response_type: "code", client_id: appId, redirect_uri: redirectUri, state });
  if (codeChallenge) {
    q.set("code_challenge", codeChallenge);
    q.set("code_challenge_method", "S256");
  }
  return `${AUTH_URL}?${q}`;
}

module.exports = {
  API_BASE, AUTH_URL, PATTERNS, isId, classify, reasonOf,
  call, getMe, getItem, searchItemIds, putItemQuantity, putVariationQuantity, oauthToken, authorizationUrl,
  domainDiscovery, getCategory, getCategoryAttributes, listingPrices, searchBySku, validateItem, createItem, setDescription, getDescription, getTrends,
  searchOrders, getOrder, getMpPayment, getBillingInfo, getBillingInfoById, getShipment, getShipmentCosts, getShipmentLabel, getShipmentLabels,
  searchQuestions, getQuestion, itemAnsweredQuestions, answerQuestion, unreadMessages, getConversation, sendMessage, getPack,
  searchClaims, getClaim, getClaimDetail, getClaimMessages, sendClaimMessage, searchClaimsByOrder, getClaimReturn,
};
