// Mercado Libre simulado para los tests de la sincronización: hace de fetch (fetchImpl) y atiende lo
// que usa la tienda (usuarios, publicaciones, stock, búsqueda, tokens).
//
// Modelo: cada user product (UP) tiene un stock que comparten sus publicaciones; cada publicación
// tiene su contador de vendidos. Una venta baja el stock del UP y sube los vendidos de la publicación;
// una escritura (PUT /items) cambia el stock del UP y no toca los vendidos.
//
// Para los casos difíciles:
//   ml.onPut(fn)            corre fn justo ANTES de aplicar la próxima escritura (una venta que entra
//                           entre la lectura y la escritura: la escritura la pisa)
//   ml.afterPut(fn)         corre fn justo DESPUÉS de aplicarla (una venta que no se pisa)
//   ml.failNextPut(mode)    "timeout-before" (no entra y no hay respuesta), "timeout-after" (entra y no
//                           hay respuesta), 429, 500, 400
//   ml.storeOnPut(n)        la próxima escritura guarda n en vez de lo pedido (tope de la publicación)
//   ml.staleReads(itemId,k) las próximas k lecturas de esa publicación devuelven lo de antes del último cambio
//   ml.failReads(kind, k)   las próximas k lecturas fallan (429, 500, "timeout")
//
// Variaciones del modelo viejo (11/12/2026): addItem(id, { variations: [{ id, available_quantity, sold_quantity }] }).
// Un PUT con "variations" hace lo que dice Mercado Libre: cambia las que van en la lista y BORRA las que no.
//   ml.sellVariation(itemId, variationId, n)   una venta de ese color
//   ml.dropVariationOnPut = id                 la próxima escritura con variaciones pierde esa variación igual

function timeoutError() {
  const e = new Error("The operation was aborted due to timeout");
  e.name = "TimeoutError";
  return e;
}

function response(status, body, headers = {}) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const h = new Map(Object.entries({ "content-type": "application/json", ...headers }).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { ok: status >= 200 && status < 300, status, headers: { get: (k) => h.get(String(k).toLowerCase()) ?? null }, text: async () => text };
}

class FakeMl {
  constructor({ userId = "123456789", appId = "1234567890", clientSecret = "secreto-app" } = {}) {
    this.userId = userId;
    this.appId = appId;
    this.clientSecret = clientSecret;
    this.ups = new Map();     // upId -> { qty, history: [qty...] }
    this.items = new Map();   // itemId -> { id, seller_id, status, user_product_id, sold_quantity, title, sku, variations? }
    this.calls = [];          // { method, path, body }
    this.puts = [];           // { itemId, body }
    this.hooks = { onPut: [], afterPut: [] };
    this.putFailure = null;
    this.putStore = null;
    this.stale = new Map();   // itemId -> { left, snapshot }
    this.readFailures = [];   // kinds
    // OAuth
    this.codes = new Map();   // code -> { verifier }
    this.validRefresh = null;
    this.tokenSeq = 0;
    this.validAccess = new Set();
    this.revoked = false;
    this.fetch = this.fetch.bind(this);
  }

  // ─── Armado ────────────────────────────────────────────────────────────────
  addUp(upId, qty) {
    this.ups.set(upId, { qty });
    return this;
  }
  addItem(itemId, { up, sold = 0, status = "active", seller = this.userId, title = `Publicación ${itemId}`, sku = null, variations = null } = {}) {
    this.items.set(itemId, { id: itemId, seller_id: Number(seller), status, user_product_id: up, sold_quantity: sold, title, sku, variations });
    return this;
  }
  issueTokens() {
    this.tokenSeq++;
    const access = `APP_USR-acceso-${this.tokenSeq}-xxxxxxxx`;
    const refresh = `TG-renovar-${this.tokenSeq}-xxxxxxxx`;
    this.validAccess.add(access);
    this.validRefresh = refresh;
    return { access, refresh };
  }

  // ─── Lo que pasa en Mercado Libre ─────────────────────────────────────────
  qty(upId) {
    return this.ups.get(upId).qty;
  }
  sell(itemId, n = 1) {
    const item = this.items.get(itemId);
    const up = this.ups.get(item.user_product_id);
    this.snapshot(itemId);
    up.qty -= n;
    item.sold_quantity += n;
  }
  setQty(upId, n) {
    for (const [id, item] of this.items) if (item.user_product_id === upId) this.snapshot(id);
    this.ups.get(upId).qty = n;
  }
  sellVariation(itemId, variationId, n = 1) {
    const item = this.items.get(itemId);
    const v = item.variations.find((x) => String(x.id) === String(variationId));
    this.snapshot(itemId);
    v.available_quantity -= n;
    v.sold_quantity = (v.sold_quantity || 0) + n;
    item.sold_quantity += n;
  }
  variation(itemId, variationId) {
    return (this.items.get(itemId)?.variations || []).find((x) => String(x.id) === String(variationId)) || null;
  }
  snapshot(itemId) {
    const s = this.stale.get(itemId);
    if (s && s.left > 0 && !s.snapshot) s.snapshot = this.itemJson(itemId);
  }

  // ─── Fallas y momentos ────────────────────────────────────────────────────
  onPut(fn) { this.hooks.onPut.push(fn); return this; }
  afterPut(fn) { this.hooks.afterPut.push(fn); return this; }
  failNextPut(mode) { this.putFailure = mode; return this; }
  storeOnPut(n) { this.putStore = n; return this; }
  staleReads(itemId, k) { this.stale.set(itemId, { left: k, snapshot: this.itemJson(itemId) }); return this; }
  failReads(kind, k = 1) { for (let i = 0; i < k; i++) this.readFailures.push(kind); return this; }

  itemJson(itemId) {
    const item = this.items.get(itemId);
    if (!item) return null;
    const json = {
      id: item.id, seller_id: item.seller_id, status: item.status, title: item.title,
      user_product_id: item.user_product_id,
      available_quantity: item.user_product_id && this.ups.has(item.user_product_id) ? this.ups.get(item.user_product_id).qty : 0,
      sold_quantity: item.sold_quantity,
      permalink: `https://articulo.mercadolibre.com.ar/${item.id}`,
      secure_thumbnail: `https://http2.mlstatic.com/D_${item.id}.jpg`,
      seller_custom_field: item.sku,
    };
    if (item.variations) {
      json.variations = item.variations.map((v) => ({ ...v }));
      // sin user product, el stock de la publicación es la suma de sus variaciones (como en Mercado Libre)
      if (!item.user_product_id) json.available_quantity = item.variations.reduce((n, v) => n + (v.available_quantity || 0), 0);
    }
    // Opcionales (01/12/2026, "Crear en la web" desde Mercado Libre)
    // y (11/12/2026, «Publicar de nuevo») lo que se copia de una publicación cerrada
    for (const k of ["price", "currency_id", "pictures", "condition", "attributes", "category_id", "listing_type_id", "sale_terms", "shipping", "sub_status", "buying_mode"]) if (item[k] !== undefined) json[k] = item[k];
    return json;
  }

  // ─── fetch ────────────────────────────────────────────────────────────────
  async fetch(url, init = {}) {
    const u = new URL(url);
    if (u.hostname === "res.cloudinary.com" && !init.headers?.Authorization) return new Response(new Blob(["foto"], { type: "image/jpeg" }));
    if (u.origin === "https://api.mercadopago.com") return this.mercadopago(init.method || "GET", u, init.headers?.Authorization || "");
    if (u.origin !== "https://api.mercadolibre.com") throw new Error(`fetch a un host inesperado: ${u.origin}`);
    const method = init.method || "GET";
    const body = init.body;
    this.calls.push({ method, path: u.pathname + u.search, body });
    const auth = init.headers?.Authorization || "";

    if (u.pathname === "/oauth/token" && method === "POST") return this.oauth(new URLSearchParams(body));
    const token = auth.replace(/^Bearer /, "");
    if (!this.validAccess.has(token)) return response(401, { message: "invalid_token", error: "not_found", status: 401 });

    if (u.pathname === "/users/me") return response(200, { id: Number(this.userId), nickname: "TIENDA_PRUEBA" });

    let m;
    if ((m = u.pathname.match(/^\/users\/(\d+)\/items\/search$/))) {
      const sku = u.searchParams.get("seller_sku");
      if (sku !== null) {
        if (this.skuSearchFails) return response(500, { message: "falla" });
        const found = [...this.items.values()].filter((i) => i.sku === sku && String(i.seller_id) === m[1]).map((i) => i.id);
        return response(200, { results: found, paging: { total: found.length, offset: 0, limit: 50 } });
      }
      const status = u.searchParams.get("status");
      const ids = [...this.items.values()].filter((i) => i.status === status && String(i.seller_id) === m[1]).map((i) => i.id);
      const offset = parseInt(u.searchParams.get("offset") || "0", 10);
      return response(200, { results: ids.slice(offset, offset + 100), paging: { total: ids.length, offset, limit: 100 } });
    }

    // Ventas (solo lectura): ml.orders = [venta], ml.shipments: id -> envío, ml.shipmentCosts: id -> costos,
    // ml.billing: orderId -> facturación; ml.salesFail = { orders|shipment|billing: status } para simular fallas.
    if (method === "GET" && u.pathname === "/orders/search") {
      if (this.salesFail?.orders) return response(this.salesFail.orders, { message: "falla" });
      const from = u.searchParams.get("order.date_last_updated.from");
      const all = (this.orders || []).filter((o) => !from || new Date(o.last_updated || o.date_created) >= new Date(from));
      const offset = parseInt(u.searchParams.get("offset") || "0", 10);
      return response(200, { results: all.slice(offset, offset + 50), paging: { total: all.length, offset, limit: 50 } });
    }
    // Etiquetas (09/12/2026): response_type=pdf → un "PDF" con los envíos; zpl2 → un .zip con el .txt, como lo manda
    // Mercado Libre. ml.labelsFail = { pdf|zpl2: status } simula una falla; ml.zplPlain = true manda el .txt suelto.
    if (method === "GET" && u.pathname === "/shipment_labels") {
      const ids = (u.searchParams.get("shipment_ids") || "").split(",");
      const type = u.searchParams.get("response_type");
      if (this.labelsFail?.[type]) return response(this.labelsFail[type], { message: "shipment not ready_to_print" });
      if (type === "pdf") return new Response(Buffer.from(`%PDF-1.4 etiquetas ${ids.join(",")}`), { status: 200, headers: { "Content-Type": "application/pdf" } });
      const txt = ids.map((id) => `^XA^FD${id}^FS^XZ`).join("\n");
      if (this.zplPlain) return new Response(Buffer.from(txt), { status: 200, headers: { "Content-Type": "text/plain" } });
      const zip = new (require("jszip"))();
      zip.file("Etiqueta de envio.txt", txt);
      return new Response(await zip.generateAsync({ type: "nodebuffer" }), { status: 200, headers: { "Content-Type": "application/zip" } });
    }
    if (method === "GET" && (m = u.pathname.match(/^\/shipments\/(\d+)(\/costs)?$/))) {
      if (this.salesFail?.shipment) return response(this.salesFail.shipment, { message: "falla" });
      const hit = (m[2] ? this.shipmentCosts : this.shipments)?.get(m[1]);
      return hit ? response(200, hit) : response(404, { message: "shipment not found" });
    }
    if (method === "GET" && (m = u.pathname.match(/^\/orders\/billing-info\/MLA\/(\d+)$/))) {
      const hit = this.billingById?.get(m[1]);
      return hit ? response(200, hit) : response(404, { message: "billing not found" });
    }
    if (method === "GET" && (m = u.pathname.match(/^\/orders\/(\d+)\/billing_info$/))) {
      if (this.salesFail?.billing) return response(this.salesFail.billing, { message: "falla" });
      const hit = this.billing?.get(m[1]);
      return hit ? response(200, hit) : response(404, { message: "billing not found" });
    }

    // Devoluciones (14/12/2026, services/ml/mlReturns.js): los reclamos de una venta y la devolución de un reclamo.
    // ml.orderClaims: [reclamo con resource_id]; ml.claimReturns: claimId -> devolución; ml.returnsFail: { claims|returns: status }
    if (method === "GET" && u.pathname === "/post-purchase/v1/claims/search" && u.searchParams.get("resource") === "order" && this.orderClaims) {
      const f = this.returnsFail?.claims;
      if (f) return response(f, { message: f === 429 ? "too many requests" : `falla ${f}` }, f === 429 ? { "retry-after": "30" } : {});
      const list = this.orderClaims.filter((c) => String(c.resource_id) === u.searchParams.get("resource_id"));
      return response(200, { paging: { total: list.length, offset: 0, limit: 50 }, data: list });
    }
    if (method === "GET" && (m = u.pathname.match(/^\/post-purchase\/v2\/claims\/(\d+)\/returns$/))) {
      const f = this.returnsFail?.returns;
      if (f) return response(f, { message: `falla ${f}` }, f === 429 ? { "retry-after": "30" } : {});
      const hit = this.claimReturns?.get(m[1]);
      return hit ? response(200, hit) : response(404, { message: "Claim has no associated return" });
    }

    const inbox = this.inbox(method, u, body);
    if (inbox) return inbox;

    const pub = this.publishing(method, u, body);
    if (pub) return pub;

    if ((m = u.pathname.match(/^\/items\/(MLA\d+)$/))) {
      const itemId = m[1];
      if (method === "GET") {
        const fail = this.readFailures.shift();
        if (fail === "timeout") throw timeoutError();
        if (fail) return response(fail, { message: `falla ${fail}` }, fail === 429 ? { "retry-after": "30" } : {});
        if (!this.items.has(itemId)) return response(404, { message: "item not found" });
        const s = this.stale.get(itemId);
        if (s && s.left > 0) { s.left--; return response(200, s.snapshot); }
        return response(200, this.itemJson(itemId));
      }
      if (method === "PUT") return this.put(itemId, JSON.parse(body));
    }
    return response(404, { message: `ruta simulada desconocida ${method} ${u.pathname}` });
  }

  // ─── Preguntas, mensajes y reclamos (09/12/2026, services/ml/mlInbox.js) ────
  // ml.questions       [pregunta como la da Mercado Libre: { id, seller_id, item_id, text, status, date_created, answer? }]
  // ml.unread          [{ pack, count }] conversaciones con mensajes sin leer
  // ml.convos          pack -> { messages: [...], conversation_status, seller_max_message_length }
  // ml.claims          [reclamo]; ml.claimDetails: id -> detalle; ml.claimMsgs: id -> [mensaje]
  // ml.inboxFail       { questions|unread|claims|claimDetail|claimMessages|answer|send|claimSend: status, "timeout" o "timeout-after" }
  // ml.answers / ml.sent / ml.claimSent / ml.markedRead   lo que se escribió
  // ml.clock           () => Date para la fecha de los mensajes nuevos
  setupInbox() {
    if (this.questions) return this;
    this.questions = [];
    this.unread = [];
    this.convos = new Map();
    this.claims = [];
    this.claimDetails = new Map();
    this.claimMsgs = new Map();
    this.inboxFail = {};
    this.answers = [];
    this.sent = [];
    this.claimSent = [];
    this.markedRead = [];
    return this;
  }

  inbox(method, u, body) {
    if (!this.questions) return null;
    const fail = this.inboxFail;
    const failWith = (key) => {
      const f = fail[key];
      if (!f) return null;
      if (f === "timeout") throw timeoutError();
      return typeof f === "number" ? response(f, { message: f === 429 ? "too many requests" : `falla ${f}` }, f === 429 ? { "retry-after": "30" } : {}) : null;
    };
    let m;
    if (method === "GET" && u.pathname === "/questions/search") {
      const f = failWith("questions"); if (f) return f;
      const item = u.searchParams.get("item");
      const status = u.searchParams.get("status");
      const list = this.questions.filter((q) => (!item || q.item_id === item) && (!status || q.status === status));
      return response(200, { total: list.length, limit: 50, questions: list.slice(0, 50) });
    }
    if (method === "GET" && (m = u.pathname.match(/^\/questions\/(\d+)$/))) {
      const q = this.questions.find((x) => String(x.id) === m[1]);
      return q ? response(200, q) : response(404, { message: "question not found" });
    }
    if (method === "POST" && u.pathname === "/answers") {
      const b = JSON.parse(body);
      const q = this.questions.find((x) => x.id === b.question_id);
      const apply = () => { q.status = "ANSWERED"; q.answer = { text: b.text }; this.answers.push(b); };
      if (fail.answer === "timeout-after") { if (q) apply(); throw timeoutError(); }
      const f = failWith("answer"); if (f) return f;
      if (!q) return response(404, { message: "question not found" });
      if (q.status !== "UNANSWERED") return response(400, { message: "Question already answered" });
      apply();
      return response(200, q);
    }
    if (method === "GET" && u.pathname === "/messages/unread") {
      const f = failWith("unread"); if (f) return f;
      return response(200, { results: this.unread.map((r) => ({ resource: r.resource || `/packs/${r.pack}/sellers/${this.userId}`, count: r.count })) });
    }
    if ((m = u.pathname.match(/^\/messages\/packs\/(\d+)\/sellers\/(\d+)$/))) {
      if (m[2] !== this.userId) return response(403, { message: "forbidden" });
      const c = this.convos.get(m[1]);
      if (!c) return response(404, { message: "conversation not found" });
      if (method === "GET") {
        if (u.searchParams.get("mark_as_read") !== "false") {
          this.unread = this.unread.filter((r) => r.pack !== m[1]);
          this.markedRead.push(m[1]);
        }
        if (this.convoFail?.[m[1]]) return response(this.convoFail[m[1]], { message: "falla" }, this.convoFail[m[1]] === 429 ? { "retry-after": "30" } : {});
        // De a `limit` mensajes, como Mercado Libre (ml.pageFail = offset que falla; ml.convoFail = { pack: status })
        const limit = parseInt(u.searchParams.get("limit") || "10", 10);
        const offset = parseInt(u.searchParams.get("offset") || "0", 10);
        if (this.pageFail != null && offset === this.pageFail) return response(500, { message: "falla" });
        return response(200, { ...c, messages: c.messages.slice(offset, offset + limit), paging: { total: c.messages.length, offset, limit } });
      }
      if (method === "POST") {
        const b = JSON.parse(body);
        const apply = () => {
          c.messages.push({ id: `m${c.messages.length + 1}`, from: { user_id: Number(b.from.user_id) }, to: { user_id: Number(b.to.user_id) }, text: b.text,
            message_date: { created: (this.clock ? this.clock() : new Date()).toISOString() } });
          this.sent.push({ pack: m[1], ...b });
        };
        if (fail.send === "timeout-after") { apply(); throw timeoutError(); }
        const f = failWith("send"); if (f) return f;
        apply();
        return response(201, { id: `m${c.messages.length}` });
      }
    }
    if (method === "GET" && u.pathname === "/post-purchase/v1/claims/search") {
      const f = failWith("claims"); if (f) return f;
      return response(200, { paging: { total: this.claims.length, offset: 0, limit: 50 }, data: this.claims });
    }
    if ((m = u.pathname.match(/^\/post-purchase\/v1\/claims\/(\d+)(\/detail|\/messages|\/actions\/send-message)?$/))) {
      const c = this.claims.find((x) => String(x.id) === m[1]);
      if (!c) return response(404, { message: "claim not found" });
      if (method === "GET" && !m[2]) return response(200, c);
      if (method === "GET" && m[2] === "/detail") { const f = failWith("claimDetail"); if (f) return f; }
      if (method === "GET" && m[2] === "/detail") return response(200, this.claimDetails.get(m[1]) || { title: "Reclamo", problem: "El producto no funciona", action_responsible: "seller" });
      if (method === "GET" && m[2] === "/messages") {
        const f = failWith("claimMessages"); if (f) return f;
        return response(200, this.claimMsgs.get(m[1]) || []);
      }
      if (method === "POST" && m[2] === "/actions/send-message") {
        const f = failWith("claimSend"); if (f) return f;
        this.claimSent.push({ id: m[1], ...JSON.parse(body) });
        return response(200, { id: m[1] });
      }
    }
    return null;
  }

  // ─── Publicar ─────────────────────────────────────────────────────────────
  // ml.discovery        lo que responde domain_discovery: [{ category_id, category_name, domain_name }]
  // ml.categories       id -> { name, path: [nombres], attributes: [...] }
  // ml.validateAnswers  respuestas de /items/validate en orden ({ status, body }); vacío = 204
  // ml.createAnswers    respuestas de POST /items en orden ("timeout", { status, body }); vacío = la crea
  // ml.noUserProduct    las publicaciones creadas no traen user_product_id
  // ml.created          lo que se creó: { id, body }; ml.descriptions: itemId -> texto
  setupPublishing() {
    if (this.created) return this;
    this.discovery = [];
    this.categories = new Map();
    this.validateAnswers = [];
    this.createAnswers = [];
    this.created = [];
    this.descriptions = new Map();
    this.createdSeq = 0;
    this.noUserProduct = false;
    this.familyProducts = new Map();
    this.familyDefinition = { child_attributes_ids: ["COLOR"], custom_attributes_names: [] };
    this.pictureSeq = 0;
    return this;
  }

  publishing(method, u, body) {
    this.setupPublishing();
    let m;
    if (method === "GET" && u.pathname === "/sites/MLA/domain_discovery/search") return response(200, this.discovery);
    if (method === "GET" && (m = u.pathname.match(/^\/categories\/(MLA\d+)$/))) {
      const c = this.categories.get(m[1]);
      return c ? response(200, { id: m[1], name: c.name, path_from_root: (c.path || []).map((name) => ({ name })) }) : response(404, { message: "category not found" });
    }
    if (method === "GET" && (m = u.pathname.match(/^\/categories\/(MLA\d+)\/attributes$/))) {
      const c = this.categories.get(m[1]);
      return c ? response(200, c.attributes || []) : response(404, { message: "category not found" });
    }
    if (method === "GET" && u.pathname === "/sites/MLA/listing_prices") {
      const price = Number(u.searchParams.get("price"));
      return response(200, { listing_type_id: "gold_special", sale_fee_amount: Math.round(price * 0.14 + 1000), sale_fee_details: { percentage_fee: 14, fixed_fee: 1000 } });
    }
    if (method === "POST" && u.pathname === "/items/validate") {
      const a = this.validateAnswers.shift();
      return a ? response(a.status, a.body) : response(204);
    }
    if (method === "GET" && (m = u.pathname.match(/^\/user-products\/(MLAU\d+)$/))) {
      const product = this.familyProducts.get(m[1]);
      return product ? response(200, product) : response(404, {});
    }
    if (method === "POST" && u.pathname === "/pictures/items/upload") {
      return body.get("file") ? response(201, { id: `picture-${++this.pictureSeq}` }) : response(400, {});
    }
    if (method === "GET" && u.pathname === "/user-products-families/123456") {
      return response(200, this.familyDefinition);
    }
    if (method === "POST" && u.pathname === "/user-products-families/123456/user-products") {
      const payload = JSON.parse(body);
      if (payload.attributes.some((a) => a.id === "SALE_FORMAT" && a.values.some((v) => !v.id))) {
        return response(400, { message: "Invalid value_id null for attribute SALE_FORMAT" });
      }
      const id = `MLAU7${String(this.familyProducts.size + 1).padStart(6, "0")}`;
      const base = [...this.familyProducts.values()][0];
      const parentIds = new Set([...this.categories.values()].flatMap((c) => c.attributes || [])
        .filter((a) => a.hierarchy === "PARENT_PK").map((a) => a.id));
      parentIds.add("ITEM_CONDITION");
      const product = { id, family_id: 123456, user_id: this.userId, family_name: base?.family_name, pendingOffer: true,
        attributes: [...(base?.attributes || []).filter((a) => parentIds.has(a.id)), ...payload.attributes] };
      this.familyProducts.set(id, product);
      this.addUp(id, 0);
      return response(201, product);
    }
    if (method === "POST" && (m = u.pathname.match(/^\/user-products\/(MLAU\d+)\/items$/))) {
      if (!this.familyProducts.has(m[1])) return response(404, {});
      // Un UP creado desde la familia no hereda impuestos ni medidas del paquete.
      return response(400, { message: "Missing required attributes: VALUE_ADDED_TAX, IMPORT_DUTY, SELLER_PACKAGE_HEIGHT" });
    }
    if (method === "POST" && u.pathname === "/items") {
      const a = this.createAnswers.shift();
      if (a === "timeout") throw timeoutError();
      if (a) return response(a.status, a.body);
      const payload = JSON.parse(body);
      this.createdSeq++;
      const id = `MLA9${String(this.createdSeq).padStart(8, "0")}`;
      const existing = [...this.familyProducts.values()].find((p) => p.pendingOffer && p.attributes.every((attr) => {
        const candidate = payload.attributes.find((a) => attr.id ? a.id === attr.id : !a.id && a.name === attr.name);
        const values = candidate?.values || [{ id: candidate?.value_id, name: candidate?.value_name }];
        return attr.values.every((v) => values.some((value) => value.name === v.name && (!v.id || value.id === v.id)));
      }));
      const up = this.noUserProduct ? null : existing?.id || `MLAU9${String(this.createdSeq).padStart(6, "0")}`;
      if (up) this.addUp(up, payload.available_quantity);
      if (up) this.familyProducts.set(up, { id: up, family_id: 123456, user_id: this.userId, family_name: payload.family_name,
        attributes: payload.attributes.map((a) => ({ ...(a.id ? { id: a.id } : { name: a.name }), values: a.values || [{ name: a.value_name }] })) });
      const sku = (payload.attributes || []).find((x) => x.id === "SELLER_SKU")?.value_name || null;
      this.addItem(id, { up, title: payload.family_name, sku });
      this.created.push({ id, body: payload });
      return response(201, { ...this.itemJson(id), family_name: payload.family_name });
    }
    if (method === "GET" && (m = u.pathname.match(/^\/items\/(MLA\d+)\/description$/))) {
      if (!this.descriptions.has(m[1])) return response(404, { message: "description not found" });
      return response(200, { plain_text: this.descriptions.get(m[1]) });
    }
    if (method === "POST" && (m = u.pathname.match(/^\/items\/(MLA\d+)\/description$/))) {
      if (!this.items.has(m[1])) return response(404, { message: "item not found" });
      this.descriptions.set(m[1], JSON.parse(body).plain_text);
      return response(201, { text: "", plain_text: JSON.parse(body).plain_text });
    }
    return null;
  }

  // Mercado Pago (11/12/2026): el pago de una venta, con sus impuestos (charges_details).
  // ml.mpPayments: id -> pago; si no está, un pago aprobado sin impuestos. ml.mpFail: status o "timeout".
  mercadopago(method, u, auth) {
    this.calls.push({ method, path: `mp:${u.pathname}` });
    if (!this.validAccess.has(auth.replace(/^Bearer /, ""))) return response(401, { message: "invalid_token", status: 401 });
    const m = u.pathname.match(/^\/v1\/payments\/(\d+)$/);
    if (method !== "GET" || !m) return response(404, { message: `ruta simulada desconocida ${method} ${u.pathname}` });
    if (this.mpFail === "timeout") throw timeoutError();
    if (this.mpFail) return response(this.mpFail, { message: `falla ${this.mpFail}` });
    const p = this.mpPayments?.get(m[1]);
    return response(200, p || { id: Number(m[1]), status: "approved", transaction_amount: 0, charges_details: [] });
  }

  async put(itemId, payload) {
    const item = this.items.get(itemId);
    if (!item) return response(404, { message: "item not found" });
    const failure = this.putFailure;
    this.putFailure = null;
    if (failure === 429) return response(429, { message: "too many requests" });
    if (failure === 500) return response(500, { message: "internal error" });
    if (failure === 400) return response(400, { message: "Validation error", cause: [{ type: "error", message: "item.available_quantity.invalid" }] });
    if (failure === "timeout-before") throw timeoutError();

    for (const fn of this.hooks.onPut.splice(0)) fn();
    if (Array.isArray(payload.variations)) {
      // Modelo viejo: la variación que no va en la lista se BORRA (así lo dice Mercado Libre).
      this.snapshot(itemId);
      const sent = new Map(payload.variations.map((v) => [String(v.id), v]));
      const drop = this.dropVariationOnPut != null ? String(this.dropVariationOnPut) : null;
      this.dropVariationOnPut = null;
      item.variations = (item.variations || []).filter((v) => sent.has(String(v.id)) && String(v.id) !== drop);
      for (const v of item.variations) {
        const asked = sent.get(String(v.id)).available_quantity;
        if (asked === undefined) continue;
        const stored = this.putStore ?? asked;
        this.putStore = null;
        v.available_quantity = stored;
        this.puts.push({ itemId, variationId: String(v.id), wanted: asked, stored, sentIds: [...sent.keys()] });
      }
      for (const fn of this.hooks.afterPut.splice(0)) fn();
      if (failure === "timeout-after") throw timeoutError();
      return response(200, this.itemJson(itemId));
    }
    const wanted = payload.available_quantity;
    const sku = payload.attributes?.find((a) => a.id === "SELLER_SKU")?.value_name;
    if (sku) item.sku = sku;
    const stored = this.putStore ?? wanted;
    this.putStore = null;
    for (const [id, other] of this.items) if (other.user_product_id === item.user_product_id) this.snapshot(id);
    this.ups.get(item.user_product_id).qty = stored;
    this.puts.push({ itemId, wanted, stored });
    for (const fn of this.hooks.afterPut.splice(0)) fn();

    if (failure === "timeout-after") throw timeoutError();
    return response(200, this.itemJson(itemId));
  }

  oauth(form) {
    if (form.get("client_id") !== this.appId || form.get("client_secret") !== this.clientSecret) {
      return response(400, { error: "invalid_client", message: "invalid client" });
    }
    if (form.get("grant_type") === "authorization_code") {
      const code = form.get("code");
      const entry = this.codes.get(code);
      if (!entry) return response(400, { error: "invalid_grant", message: "bad code" });
      this.codes.delete(code);
      if (entry.challenge) {
        const crypto = require("crypto");
        const verifier = form.get("code_verifier") || "";
        if (crypto.createHash("sha256").update(verifier).digest("base64url") !== entry.challenge) {
          return response(400, { error: "invalid_grant", message: "bad verifier" });
        }
      }
      const { access, refresh } = this.issueTokens();
      return response(200, { access_token: access, token_type: "bearer", expires_in: 21600, scope: "offline_access read write", user_id: Number(entry.userId || this.userId), refresh_token: refresh });
    }
    if (form.get("grant_type") === "refresh_token") {
      if (this.revoked || form.get("refresh_token") !== this.validRefresh) {
        return response(400, { error: "invalid_grant", message: "Error validating grant", status: 400, cause: [] });
      }
      const { access, refresh } = this.issueTokens();
      return response(200, { access_token: access, token_type: "bearer", expires_in: 21600, scope: "offline_access read write", user_id: Number(this.userId), refresh_token: refresh });
    }
    return response(400, { error: "unsupported_grant_type" });
  }
}

module.exports = { FakeMl, response };
