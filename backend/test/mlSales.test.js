// Ventas de Mercado Libre en el panel (07/12/2026): lo que se guarda de cada venta, lo que queda, y que una
// falla nunca se guarde como "sin envío" o "sin facturación". Base y Mercado Libre simulados.
// Correr con: npm test
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");

process.env.SECRETS_KEY = crypto.randomBytes(32).toString("base64");

const root = path.join(__dirname, "..");
const stub = (resolved, exportsObj) => { require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }; };
const { makeFakePrisma } = require("./helpers/fakeMlDb");
const { FakeMl } = require("./helpers/fakeMl");

let db;
let clock;
const fake = makeFakePrisma(() => db, () => clock.now());
stub(require.resolve("@prisma/client", { paths: [root] }), { PrismaClient: function FakePrismaClient() { return fake; } });
stub(require.resolve("../src/services/errorAlerts.service"), { reportError: () => {} });
// La búsqueda de partido por red (OpenStreetMap) no se usa en las pruebas: se anota qué se buscó
const lookups = [];
let lookupAnswer = null;
stub(require.resolve("../src/services/partidoLookup.service"), { lookupPartidos: async (city) => { lookups.push(city); return lookupAnswer; }, partidosFromResults: () => [], clearPartidoCache: () => {} });

const { seal } = require("../src/utils/secretBox");
const mlSales = require("../src/services/ml/mlSales");

const T0 = Date.parse("2026-12-07T15:00:00Z");
const cfg = { enabled: true, expectedUserId: "123456789", tokenSource: "propia", webhookToken: "w".repeat(32) };
let ml;
const ctx = () => ({ cfg, fetchImpl: ml.fetch, now: () => clock.now(), sleep: null });

const order = (extra = {}) => ({
  id: 2000001111222333, status: "paid", date_created: "2026-12-06T14:00:00.000-03:00", date_closed: "2026-12-06T14:00:05.000-03:00",
  last_updated: "2026-12-06T14:10:00.000-03:00", currency_id: "ARS", total_amount: 59998, paid_amount: 64998, pack_id: null,
  buyer: { id: 55667788, nickname: "COMPRADOR1", first_name: "Ana", last_name: "Pérez" },
  order_items: [{ item: { id: "MLA2340672061", title: "Tapa Trasera", seller_sku: "HT-44", variation_id: null, variation_attributes: [] }, quantity: 2, unit_price: 29999, sale_fee: 8119.84 }],
  payments: [{ id: 9911, status: "approved", payment_method_id: "visa", payment_type: "credit_card", installments: 3, transaction_amount: 59998, total_paid_amount: 64998, shipping_cost: 5000, date_approved: "2026-12-06T14:00:05.000-03:00" }],
  shipping: { id: 44556677889 },
  ...extra,
});

function reset(mode = "OBSERVAR") {
  clock = { t: T0, now() { return new Date(this.t); } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], mlSale: [], product: [], productVariant: [], movements: [], siteConfig: [] };
  lookups.length = 0;
  lookupAnswer = null;
  ml = new FakeMl({ userId: cfg.expectedUserId });
  const { access, refresh } = ml.issueTokens();
  db.mlAccount.push({ id: 1, mlUserId: cfg.expectedUserId, status: "CONECTADA", mode, pauseLevel: 0,
    accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000) });
  ml.orders = [order()];
  ml.shipments = new Map([["44556677889", { id: 44556677889, status: "ready_to_ship", substatus: "ready_to_print", logistic_type: "xd_drop_off", mode: "me2", tracking_number: "TRK1",
    receiver_address: { address_line: "Av. Siempre Viva 742", city: { name: "Caballito" }, state: { name: "Capital Federal" }, zip_code: "1405", receiver_name: "Ana Pérez", receiver_phone: "1155550000", comment: "Timbre 2" } }]]);
  ml.shipmentCosts = new Map([["44556677889", { senders: [{ cost: 3200 }], receiver: { cost: 5000 } }]]);
  ml.billing = new Map([["2000001111222333", { buyer: { billing_info: { name: "Ana", last_name: "Pérez", identification: { type: "DNI", number: "30111222" },
    taxes: { taxpayer_type: { description: "Consumidor Final" } }, address: { street_name: "Av. Siempre Viva", street_number: "742", city_name: "CABA", state: { name: "Capital Federal" }, zip_code: "1405" } } } }]]);
}

describe("ventas de Mercado Libre", () => {
  beforeEach(() => reset());

  test("trae la venta con el comprador, los productos, el pago, el envío, la facturación y lo que queda", async () => {
    const r = await mlSales.sync(ctx());
    assert.deepEqual(r, { ok: true, saved: 1 });
    const s = (await mlSales.list({})).sales[0];
    assert.equal(s.orderId, "2000001111222333");
    assert.equal(s.buyerName, "Ana Pérez");
    assert.deepEqual([s.total, s.paid, s.saleFee, s.shippingCost], [59998, 64998, 16239.68, 3200]);
    assert.equal(s.net, 40558.32, "59998 − 16239,68 de comisión − 3200 de envío");
    assert.equal(s.netPending, false);
    assert.deepEqual([s.items[0].sku, s.items[0].quantity, s.items[0].unitPrice], ["HT-44", 2, 29999]);
    assert.deepEqual([s.shipping.status, s.shipping.logisticType, s.shipping.receiver, s.shipping.tracking], ["ready_to_ship", "xd_drop_off", "Ana Pérez", "TRK1"]);
    assert.match(s.shipping.address, /Av\. Siempre Viva 742 · Caballito, Capital Federal · CP 1405/);
    assert.deepEqual([s.billing.docType, s.billing.docNumber, s.billing.taxType], ["DNI", "30111222", "Consumidor Final"]);
    assert.equal(s.payments[0].installments, 3);
    assert.ok(s.detailsAt);
  });

  test("no toca el stock ni crea pedidos de la tienda", async () => {
    db.product.push({ id: 7, name: "TAPA", sku: "HT-44", stock: 8, cost: 5000 });
    await mlSales.sync(ctx());
    assert.equal(db.product[0].stock, 8);
    assert.equal(db.movements.length, 0);
  });

  test("si la publicación está vinculada, cada línea trae su producto de la web con el costo", async () => {
    db.product.push({ id: 7, name: "TAPA TRASERA", sku: "HT-44", stock: 8, cost: 5000, currency: "ARS", images: ["https://x/1.jpg"] });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: true, status: "OK" });
    db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", poolId: 3, title: "Tapa", status: "active" });
    await mlSales.sync(ctx());
    const s = await mlSales.get("2000001111222333");
    assert.deepEqual([s.items[0].product.id, s.items[0].product.cost], [7, 5000]);
  });

  test("si falla el envío o la facturación, no queda como 'sin envío': queda pendiente con el motivo y se reintenta", async () => {
    ml.salesFail = { shipment: 500 };
    await mlSales.sync(ctx());
    let s = await mlSales.get("2000001111222333");
    assert.equal(s.detailsAt, null);
    assert.match(s.detailsError, /envío/);
    assert.equal(s.shippingCost, null);
    assert.equal(s.netPending, true, "lo que queda todavía no se sabe");
    ml.salesFail = null;
    await mlSales.sync(ctx());
    s = await mlSales.get("2000001111222333");
    assert.equal(s.shippingCost, 3200);
    assert.equal(s.detailsError, null);
  });

  test("si no se pueden consultar las ventas, lo dice (y no borra las que había)", async () => {
    await mlSales.sync(ctx());
    ml.salesFail = { orders: 500 };
    const r = await mlSales.sync(ctx());
    assert.equal(r.ok, false);
    assert.match(mlSales.status().error, /No se pudieron consultar las ventas/);
    assert.equal(db.mlSale.length, 1);
  });

  test("una venta cancelada después se actualiza y no deja nada", async () => {
    await mlSales.sync(ctx());
    ml.orders = [order({ status: "cancelled", last_updated: "2026-12-07T10:00:00.000-03:00" })];
    await mlSales.sync(ctx());
    const s = await mlSales.get("2000001111222333");
    assert.deepEqual([s.status, s.net], ["cancelled", 0]);
    assert.equal(db.mlSale.length, 1);
  });

  test("una venta nueva hace releer su publicación vinculada enseguida (sin esperar el barrido ni el aviso)", async () => {
    db.mlPool.push({ id: 1, key: "UP:MLAU1", productId: 10, variantId: null, active: true, status: "OK", dirty: false, unitsPerSale: 1, assorted: false });
    db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", poolId: 1, title: "Tapa Trasera", status: "active" });
    db.mlPool.push({ id: 2, key: "UP:MLAU2", productId: 11, variantId: null, active: true, status: "OK", dirty: false, unitsPerSale: 1, assorted: true });
    db.mlListing.push({ id: 2, itemId: "MLA2340672062", variationId: "", poolId: 2, title: "Surtido", status: "active" });
    ml.orders = [order(), order({ id: 2000001111222444, order_items: [{ item: { id: "MLA2340672062", title: "Surtido" }, quantity: 1, unit_price: 100, sale_fee: 10 }] })];
    await mlSales.sync(ctx());
    assert.equal(db.mlPool[0].dirty, true, "la vinculada se relee");
    assert.equal(db.mlPool[1].dirty, false, "el surtido va por su cuenta");

    db.mlPool[0].dirty = false;
    await mlSales.sync(ctx());
    assert.equal(db.mlPool[0].dirty, false, "una venta ya vista y sin cambios no vuelve a marcar");

    ml.orders = [order({ status: "cancelled", last_updated: "2026-12-07T10:00:00.000-03:00" })];
    await mlSales.sync(ctx());
    assert.equal(db.mlPool[0].dirty, true, "una cancelación también se relee");
  });

  test("sin avisos de Mercado Libre las ventas se consultan cada 3 minutos; con avisos, cada 10", async () => {
    await mlSales.sync(ctx());
    clock.t += 2 * 60 * 1000;
    assert.equal(await mlSales.tick(ctx()), null, "a los 2 minutos todavía no");
    clock.t += 70 * 1000;
    assert.equal((await mlSales.tick(ctx())).ok, true, "a los 3 minutos sí");

    db.mlAccount[0].lastWebhookAt = clock.now(); // Mercado Libre avisa
    clock.t += 4 * 60 * 1000;
    assert.equal(await mlSales.tick(ctx()), null, "con avisos, a los 4 minutos no");
    clock.t += 7 * 60 * 1000;
    assert.equal((await mlSales.tick(ctx())).ok, true, "con avisos, a los 10 minutos sí");
  });

  test("en modo Apagado no consulta nada", async () => {
    reset("APAGADO");
    const before = ml.calls.length;
    const r = await mlSales.sync(ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /Apagado/);
    assert.equal(ml.calls.length, before);
    assert.equal(await mlSales.tick(ctx()), null);
  });

  test("entrega en mano (sin envío): el envío a tu cargo es 0", async () => {
    ml.orders = [order({ shipping: { id: null } })];
    await mlSales.sync(ctx());
    const s = await mlSales.get("2000001111222333");
    assert.equal(s.shippingCost, 0);
    assert.equal(s.net, 43758.32);
    assert.equal((await mlSales.label("2000001111222333", ctx())).status, 400);
  });

  test("se buscan por comprador o por número, y por fechas", async () => {
    await mlSales.sync(ctx());
    assert.equal((await mlSales.list({ search: "pérez" })).sales.length, 1);
    assert.equal((await mlSales.list({ search: "111222" })).sales.length, 1);
    assert.equal((await mlSales.list({ search: "otro" })).sales.length, 0);
    assert.equal((await mlSales.list({ to: "2026-12-01T00:00:00Z" })).sales.length, 0);
    assert.equal((await mlSales.list({ from: "2026-12-01T00:00:00Z" })).sales.length, 1);
  });

  test("la pestaña Ventas de Mercado Libre: por páginas, por estado y de vieja a nueva (09/12/2026)", async () => {
    for (let i = 1; i <= 5; i++) {
      db.mlSale.push({ id: i, orderId: `200000000000000${i}`, status: i === 3 ? "cancelled" : "paid", dateCreated: new Date(Date.UTC(2026, 11, i, 12)),
        total: 1000, paid: 1000, saleFee: 0, shippingCost: 0, currency: "ARS", items: [], payments: [] });
    }
    const last = (r) => r.sales.map((s) => s.orderId.slice(-1));
    const p1 = await mlSales.list({ limit: 2, page: 1 });
    assert.deepEqual(last(p1), ["5", "4"]);
    assert.deepEqual(p1.pagination, { page: 1, limit: 2, total: 5, totalPages: 3 });
    assert.deepEqual(last(await mlSales.list({ limit: 2, page: 3 })), ["1"]);
    const paid = await mlSales.list({ status: "paid" });
    assert.equal(paid.pagination.total, 4);
    assert.equal(paid.total, 5); // el renglón de arriba cuenta todas las traídas
    assert.equal(typeof paid.sync, "object"); // status() sigue siendo el de la sincronización
    assert.deepEqual(last(await mlSales.list({ status: "cancelled" })), ["3"]);
    assert.deepEqual(last(await mlSales.list({ status: "cualquiera" })), ["5", "4", "3", "2", "1"]);
    assert.deepEqual(last(await mlSales.list({ sort: "asc", limit: 2 })), ["1", "2"]);
  });

  test("si Mercado Libre no deja ver la facturación (403), queda anotado y no se reintenta para siempre", async () => {
    ml.salesFail = { billing: 403 };
    await mlSales.sync(ctx());
    const s = await mlSales.get("2000001111222333");
    assert.deepEqual(s.billing, { denied: true });
    assert.ok(s.detailsAt, "lo demás quedó bien: no vuelve a pedirse en cada vuelta");
    assert.equal(s.detailsError, null);
    assert.equal(s.shippingCost, 3200);
  });

  test("si la venta trae el número de facturación, se pide por la forma nueva", async () => {
    ml.salesFail = { billing: 403 }; // la forma vieja, rechazada
    ml.orders = [order({ buyer: { id: 1, nickname: "N", billing_info: { id: 778899001122 } } })];
    ml.billingById = new Map([["778899001122", { buyer: { billing_info: { name: "Débora", last_name: "J", identification: { type: "DNI", number: "28999111" } } } }]]);
    await mlSales.sync(ctx());
    const s = await mlSales.get("2000001111222333");
    assert.deepEqual([s.billing.name, s.billing.docNumber], ["Débora J", "28999111"]);
  });

  test("Dashboard: suma solo las ventas con todo vinculado y con costo; las otras se informan aparte", async () => {
    ml.orders = [order(), order({ id: 2000001111222444, order_items: [{ item: { id: "MLA999000111", title: "Otro" }, quantity: 1, unit_price: 10000, sale_fee: 1500 }], total_amount: 10000, shipping: { id: null } })];
    db.product.push({ id: 7, name: "TAPA", sku: "HT-44", stock: 8, cost: 5000, currency: "ARS" });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: true, status: "OK" });
    db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", poolId: 3, title: "Tapa", status: "active", thumbnail: "https://http2.mlstatic.com/x.jpg" });
    await mlSales.sync(ctx());
    const r = await mlSales.summary({});
    assert.deepEqual(r, { counted: 1, revenue: 59998, net: 40558.32, cost: 10000, delivery: 0, profit: 30558.32, skipped: 1, skippedNet: 8500, returns: 0,
      parts: { sold: 59998, refunded: 0, fees: 16239.68, taxes: 0, shipping: -3200 } }, "el desglose suma lo que dejó: 59998 − 16239,68 − 3200");
    assert.equal((await mlSales.summary({ to: new Date("2026-01-01") })).counted, 0);
    assert.equal((await mlSales.get("2000001111222333")).items[0].thumbnail, "https://http2.mlstatic.com/x.jpg");
  });

  // 14/12/2026, el dueño: "esos botones me llevan a órdenes pero no me filtra por esas ventas"
  test("Órdenes filtra las que el Dashboard no cuenta (las mismas) y dice por qué", async () => {
    ml.orders = [order(), order({ id: 2000001111222444, order_items: [{ item: { id: "MLA999000111", title: "Otro" }, quantity: 1, unit_price: 10000, sale_fee: 1500 }], total_amount: 10000, shipping: { id: null } }),
      order({ id: 2000001111222555, status: "cancelled", order_items: [{ item: { id: "MLA999000111", title: "Otro" }, quantity: 1, unit_price: 10000, sale_fee: 1500 }], total_amount: 10000, shipping: { id: null } })];
    db.product.push({ id: 7, name: "TAPA", sku: "HT-44", stock: 8, cost: 5000, currency: "ARS" });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: true, status: "OK" });
    db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", poolId: 3, title: "Tapa", status: "active" });
    await mlSales.sync(ctx());
    const sum = await mlSales.summary({});
    const r = await mlSales.list({ uncounted: true });
    assert.deepEqual(r.sales.map((x) => x.orderId), ["2000001111222444"], "ni la que cuenta ni la cancelada");
    assert.equal(r.pagination.total, sum.skipped);
    assert.equal(r.uncountedNet, sum.skippedNet);
    assert.deepEqual(r.sales[0].uncounted, ["falta vincular un producto con la web"]);
    // En la lista de siempre también se ve por qué
    const all = await mlSales.list({});
    assert.deepEqual(all.sales.map((x) => [x.orderId, x.uncounted]).sort(), [["2000001111222333", null], ["2000001111222444", ["falta vincular un producto con la web"]], ["2000001111222555", null]]);
    // Del período: el mismo corte que el Dashboard
    assert.equal((await mlSales.list({ uncounted: true, to: new Date("2026-01-01") })).sales.length, 0);
    // Producto vinculado sin costo
    db.product[0].cost = null;
    db.mlSale.find((x) => x.orderId === "2000001111222333").items[0].cost = null;
    assert.deepEqual((await mlSales.list({ uncounted: true })).sales.map((x) => [x.orderId, x.uncounted]).sort(), [["2000001111222333", ["falta el costo en pesos de un producto"]], ["2000001111222444", ["falta vincular un producto con la web"]]]);
    assert.equal((await mlSales.summary({})).skipped, 2);
  });

  test("el costo queda guardado en la venta: si después cambia el del producto, la venta no cambia", async () => {
    db.product.push({ id: 7, name: "TAPA", sku: "HT-44", stock: 8, cost: 1000, currency: "ARS" });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: true, status: "OK" });
    db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", poolId: 3, title: "Tapa", status: "active" });
    await mlSales.sync(ctx());
    assert.equal(db.mlSale[0].items[0].cost, 1000);
    db.product[0].cost = 1500; // mañana sube el costo
    ml.orders = [order({ last_updated: "2026-12-07T11:00:00.000-03:00" })]; // y la venta se vuelve a traer
    await mlSales.sync(ctx());
    assert.equal(db.mlSale[0].items[0].cost, 1000, "sigue con el costo del día de la venta");
    assert.equal((await mlSales.summary({})).cost, 2000);
    // una venta nueva del mismo producto ya entra con 1500
    ml.orders = [order({ id: 2000001111222999, last_updated: "2026-12-07T12:00:00.000-03:00" })];
    await mlSales.sync(ctx());
    assert.equal(db.mlSale.find((s) => s.orderId === "2000001111222999").items[0].cost, 1500);
  });

  test("el envío se vuelve a mirar: al abrir la venta y cada media hora, aunque la venta no haya cambiado", async () => {
    await mlSales.sync(ctx());
    assert.equal((await mlSales.get("2000001111222333")).shipping.status, "ready_to_ship");
    // Se despachó: cambia el envío, la venta no
    ml.shipments.get("44556677889").substatus = "dropped_off";
    clock.t += 3 * 60 * 1000;
    const opened = await mlSales.get("2000001111222333", { refresh: true, ctx: ctx() });
    assert.equal(opened.shipping.substatus, "dropped_off", "al abrirla se refresca");
    ml.shipments.get("44556677889").status = "shipped";
    clock.t += 31 * 60 * 1000;
    await mlSales.sync(ctx());
    assert.equal((await mlSales.get("2000001111222333")).shipping.status, "shipped", "la pasada de cada media hora");
    // Entregada: ya no se vuelve a pedir
    ml.shipments.get("44556677889").status = "delivered";
    clock.t += 31 * 60 * 1000;
    await mlSales.sync(ctx());
    const before = ml.calls.length;
    clock.t += 31 * 60 * 1000;
    await mlSales.sync(ctx());
    assert.equal(ml.calls.filter((c, i) => i >= before && c.path.startsWith("/shipments/")).length, 0);
    // Si al refrescar falla, queda lo que ya se sabía
    ml.shipments.get("44556677889").status = "shipped";
    await fake.mlSale.update({ where: { orderId: "2000001111222333" }, data: { shipping: { status: "shipped" } } });
    ml.salesFail = { shipment: 500 };
    clock.t += 3 * 60 * 1000;
    assert.equal((await mlSales.get("2000001111222333", { refresh: true, ctx: ctx() })).shipping.status, "shipped");
  });

  test("un pack: el costo de la venta es el del producto por las unidades del pack", async () => {
    db.product.push({ id: 7, name: "CABLE MINI PLUG", sku: "CAB", stock: 50, cost: 800, currency: "ARS" });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: false, status: "OK", unitsPerSale: 5 });
    db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", poolId: 3, title: "Pack X5 Cable", status: "active" });
    await mlSales.sync(ctx());
    const s = await mlSales.get("2000001111222333");
    assert.deepEqual([s.items[0].product.cost, s.items[0].product.unitsPerSale, s.items[0].cost], [4000, 5, 4000]);
    assert.equal((await mlSales.summary({})).cost, 8000, "2 packs vendidos × 5 cables × $ 800");
  });

  test("surtido: se dice qué variantes salieron y recién ahí baja el stock; no se descuenta dos veces; se puede deshacer", async () => {
    db.product.push({ id: 7, name: "CABLE MINI PLUG", sku: "CAB", stock: 0, cost: 800, currency: "ARS" });
    db.productVariant.push({ id: 71, productId: 7, stock: 10, combination: [{ name: "Color", value: "Negro" }] }, { id: 72, productId: 7, stock: 4, combination: [{ name: "Color", value: "Rojo" }] });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: false, status: "OK", unitsPerSale: 1, assorted: true });
    db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", poolId: 3, title: "Cable", status: "active" });
    await mlSales.sync(ctx());
    let s = (await mlSales.list({})).sales[0];
    assert.equal(s.assortedPending, true);
    assert.deepEqual(s.items[0].product.variants.map((v) => [v.label, v.qty]), [["Negro", 10], ["Rojo", 4]]);
    assert.match((await mlSales.deductAssorted(s.orderId, 0, [{ variantId: 71, qty: 1 }], "Ana")).error, /sumar 2/);
    assert.equal((await mlSales.deductAssorted(s.orderId, 0, [{ variantId: 99, qty: 2 }], "Ana")).ok, false);
    const r = await mlSales.deductAssorted(s.orderId, 0, [{ variantId: 71, qty: 1 }, { variantId: 72, qty: 1 }], "Ana");
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(db.productVariant.map((v) => v.stock), [9, 3]);
    assert.equal((await mlSales.deductAssorted(s.orderId, 0, [{ variantId: 71, qty: 2 }], "Ana")).status, 409, "ya descontada");
    assert.deepEqual(db.productVariant.map((v) => v.stock), [9, 3]);
    // Al volver a traer la venta desde Mercado Libre, lo descontado no se pierde
    ml.orders = [order({ last_updated: "2026-12-07T11:00:00.000-03:00" })];
    await mlSales.sync(ctx());
    s = (await mlSales.list({})).sales[0];
    assert.equal(s.assortedPending, false);
    assert.deepEqual(s.items[0].picked.map((p) => [p.label, p.qty]), [["Negro", 1], ["Rojo", 1]]);
    assert.equal((await mlSales.undoAssorted(s.orderId, 0, "Ana")).ok, true);
    assert.deepEqual(db.productVariant.map((v) => v.stock), [10, 4]);
    assert.equal((await mlSales.list({})).sales[0].assortedPending, true);
  });

  test("facturación en formato de lista (additional_info)", () => {
    const b = mlSales.billingFromInfo({ billing_info: { doc_type: "CUIT", doc_number: "30712345678", additional_info: [{ type: "BUSINESS_NAME", value: "ACME SA" }, { type: "TAXPAYER_TYPE_ID", value: "IVA Responsable Inscripto" }, { type: "STREET_NAME", value: "Rivadavia" }, { type: "STREET_NUMBER", value: "100" }] } });
    assert.deepEqual([b.name, b.docType, b.docNumber, b.taxType, b.address], ["ACME SA", "CUIT", "30712345678", "IVA Responsable Inscripto", "Rivadavia 100"]);
    assert.equal(mlSales.billingFromInfo({}), null);
  });
});

// Etiquetas como las baja Mercado Libre (09/12/2026, pedido del dueño): el .zip con el .txt para la térmica de
// 10x15 y el PDF con la hoja de control; varias ventas juntas con la hoja completa. Nada se saltea en silencio.
describe("etiquetas de Mercado Libre", () => {
  beforeEach(() => reset());
  const JSZip = require("jszip");
  const labelCalls = () => ml.calls.filter((c) => c.path.startsWith("/shipment_labels"));
  const second = (extra = {}) => order({ id: 2000001111222444, buyer: { id: 99, nickname: "OTRO", first_name: "Beto", last_name: "Gómez" }, shipping: { id: 44556677890 }, ...extra });
  const shipmentReady = (id, substatus = "ready_to_print") => ({ id: Number(id), status: "ready_to_ship", substatus, logistic_type: "self_service", mode: "me2", receiver_address: {} });

  test("una venta: el .zip trae el .txt de Mercado Libre y el PDF con la hoja de control", async () => {
    await mlSales.sync(ctx());
    const r = await mlSales.labels(["2000001111222333"], { format: "zip" }, ctx());
    assert.equal(r.ok, true, r.error);
    assert.deepEqual([r.format, r.count], ["zip", 1]);
    const zip = await JSZip.loadAsync(r.buffer);
    assert.deepEqual(Object.keys(zip.files).sort(), ["Etiqueta de envio.txt", "Etiqueta y hoja de control.pdf"]);
    assert.match(await zip.file("Etiqueta de envio.txt").async("string"), /\^XA\^FD44556677889/);
    assert.match(await zip.file("Etiqueta y hoja de control.pdf").async("string"), /^%PDF/);
    assert.deepEqual(labelCalls().map((c) => new URL("https://x" + c.path).searchParams.get("response_type")), ["pdf", "zpl2"]);
  });

  test("solo el PDF para ver: no pide el .txt", async () => {
    await mlSales.sync(ctx());
    const r = await mlSales.label("2000001111222333", ctx());
    assert.equal(r.ok, true, r.error);
    assert.match(r.buffer.toString("latin1"), /^%PDF/);
    assert.equal(labelCalls().length, 1);
  });

  test("varias ventas: un solo pedido a Mercado Libre, y las de un mismo carrito llevan una sola etiqueta", async () => {
    const third = order({ id: 2000001111222555, pack_id: 777, shipping: { id: 44556677889 } }); // mismo envío que la primera
    ml.orders = [order(), second(), third];
    ml.shipments.set("44556677890", shipmentReady("44556677890"));
    await mlSales.sync(ctx());
    const r = await mlSales.labels(["2000001111222333", "2000001111222444", "2000001111222555"], { format: "zip" }, ctx());
    assert.equal(r.ok, true, r.error);
    assert.equal(r.count, 2, "dos envíos");
    const zip = await JSZip.loadAsync(r.buffer);
    assert.ok(zip.file("Etiquetas y hoja de control.pdf"), "la hoja de control completa");
    const txt = await zip.file("Etiqueta de envio.txt").async("string");
    assert.equal((txt.match(/\^XA/g) || []).length, 2);
    const ids = labelCalls().map((c) => new URL("https://x" + c.path).searchParams.get("shipment_ids"));
    assert.deepEqual(ids, ["44556677889,44556677890", "44556677889,44556677890"]);
  });

  test("si Mercado Libre manda el .txt suelto, va como Etiquetas.txt", async () => {
    ml.zplPlain = true;
    await mlSales.sync(ctx());
    const r = await mlSales.labels(["2000001111222333"], { format: "zip" }, ctx());
    const zip = await JSZip.loadAsync(r.buffer);
    assert.ok(zip.file("Etiquetas.txt"));
  });

  test("una venta ya despachada en la selección: no baja nada y dice cuál", async () => {
    ml.orders = [order(), second()];
    ml.shipments.set("44556677890", shipmentReady("44556677890", "dropped_off"));
    await mlSales.sync(ctx());
    const r = await mlSales.labels(["2000001111222333", "2000001111222444"], { format: "zip" }, ctx());
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.match(r.error, /…222444/);
    assert.equal(labelCalls().length, 0);
  });

  test("una venta sin envío en la selección: no baja nada y dice cuál", async () => {
    ml.orders = [order(), second({ shipping: { id: null } })];
    await mlSales.sync(ctx());
    const r = await mlSales.labels(["2000001111222333", "2000001111222444"], { format: "zip" }, ctx());
    assert.equal(r.status, 400);
    assert.match(r.error, /…222444/);
  });

  test("si falla el .txt de Mercado Libre no se entrega un .zip a medias", async () => {
    ml.labelsFail = { zpl2: 400 };
    await mlSales.sync(ctx());
    const r = await mlSales.labels(["2000001111222333"], { format: "zip" }, ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /impresora térmica/);
  });

  test("más de 50 ventas o ninguna: se rechaza", async () => {
    const many = Array.from({ length: 51 }, (_, i) => String(2000001111222333 + i));
    assert.equal((await mlSales.labels(many, { format: "zip" }, ctx())).status, 400);
    assert.equal((await mlSales.labels([], { format: "zip" }, ctx())).status, 400);
  });
});

// «Lo que te deja» igual que el «Detalle de cobro» de Mercado Libre (11/12/2026): impuestos y retenciones de Mercado
// Pago y lo que entra por el envío en Flex. Los números son los de 3 ventas reales del dueño.
describe("lo que te deja: impuestos y envío Flex, igual que Mercado Libre", () => {
  const tax = (entity, amount) => ({
    name: entity === "sirtac" ? "tax_withholding_sirtac-buenos_aires" : `tax_withholding_collector-${entity}`, type: "tax",
    amounts: { original: amount, refunded: 0 }, accounts: { from: "collector", to: "mp" },
    metadata: { mov_detail: entity === "sirtac" ? "tax_withholding_sirtac" : "tax_withholding_collector", mov_financial_entity: entity === "sirtac" ? "buenos_aires" : entity },
  });
  const mpPay = (id, amount, { dc, tuc, sirtac, fee }) => [String(id), { id, status: "approved", transaction_amount: amount, charges_details: [
    tax("debitos_creditos", dc), tax("iibb_tucuman", tuc), tax("sirtac", sirtac),
    { name: "meli_percentage_fee", type: "fee", amounts: { original: fee, refunded: 0 }, accounts: { from: "collector", to: "ml" } },
  ] }];
  const sale = (id, { pack, ship, price, qty = 1, fee, pay }) => order({
    id, pack_id: pack, total_amount: price * qty, paid_amount: price * qty, shipping: { id: ship },
    order_items: [{ item: { id: "MLA1000" + String(id).slice(-6), title: `Producto ${id}` }, quantity: qty, unit_price: price, sale_fee: fee }],
    payments: [{ id: pay, status: "approved", transaction_amount: price * qty, total_paid_amount: price * qty, shipping_cost: 0 }],
  });
  // (14/12/2026) Con dirección en CABA: en Flex se resta lo de la moto ($ 4.500 con los precios de partida)
  const shipment = (id, logistic) => [String(id), { id, status: "ready_to_ship", substatus: "ready_to_print", logistic_type: logistic, mode: "me2",
    receiver_address: { address_line: "Calle 1", city: { name: "Palermo" }, state: { id: "AR-C", name: "Capital Federal" }, zip_code: "1425" } }];

  beforeEach(() => {
    reset();
    ml.billing = new Map();
    ml.orders = [
      // Flex, el comprador pagó el envío: Total de Mercado Libre 13.579,64
      sale(2000020144415152, { pack: 2000016589953321, ship: 48801359237, price: 5519.08, qty: 2, fee: 2185.46, pay: 194676499990 }),
      // Mercado Envíos normal (lo que paga el comprador es de Mercado Libre): 211,09
      sale(2000020142093172, { pack: 2000016587883087, ship: 48800268617, price: 1839.08, fee: 1615.06, pay: 194653185500 }),
      // Paquete de 3 ventas con un solo envío Flex, gratis para el comprador (Mercado Libre lo bonifica): 15.969,58
      sale(2000020139936844, { pack: 2000016585982553, ship: 48799204507, price: 7359.08, fee: 2470.66, pay: 194632958918 }),
      sale(2000020139942320, { pack: 2000016585982553, ship: 48799204507, price: 5699.05, fee: 2147.81, pay: 194632715478 }),
      sale(2000020139929384, { pack: 2000016585982553, ship: 48799204507, price: 2391.08, fee: 1700.62, pay: 194632405902 }),
    ];
    ml.shipments = new Map([shipment(48801359237, "self_service"), shipment(48800268617, "xd_drop_off"), shipment(48799204507, "self_service")]);
    const sender = { cost: 0, charges: { charge_flex: 0 }, compensation: 0 };
    ml.shipmentCosts = new Map([
      ["48801359237", { gross_amount: 6990, receiver: { cost: 6990, discounts: [] }, senders: [sender] }],
      ["48800268617", { gross_amount: 8490, receiver: { cost: 8490, discounts: [] }, senders: [sender] }],
      ["48799204507", { gross_amount: 6990, receiver: { cost: 0, discounts: [{ rate: 1, type: "loyal", promoted_amount: 6990 }] }, senders: [sender] }],
    ]);
    ml.mpPayments = new Map([
      mpPay(194676499990, 11038.16, { dc: 66.23, tuc: 0.33, sirtac: 11.04, fee: 1710.92 }),
      mpPay(194653185500, 1839.08, { dc: 11.03, tuc: 0.06, sirtac: 1.84, fee: 285.06 }),
      mpPay(194632958918, 7359.08, { dc: 44.15, tuc: 0.22, sirtac: 7.36, fee: 1140.66 }),
      mpPay(194632715478, 5699.05, { dc: 34.19, tuc: 0.17, sirtac: 5.7, fee: 817.81 }),
      mpPay(194632405902, 2391.08, { dc: 14.35, tuc: 0.07, sirtac: 2.39, fee: 370.62 }),
    ]);
  });
  const one = async (id) => mlSales.get(String(id));

  test("Flex con el envío pagado por el comprador: 13.579,64", async () => {
    await mlSales.sync(ctx());
    const s = await one(2000020144415152);
    assert.equal(s.netPending, false);
    assert.equal(s.net, 13579.64);
    assert.equal(s.taxes, 77.6);
    assert.deepEqual(s.moneyView.taxLines, [
      { label: "Impuesto a los créditos y débitos", amount: 66.23 },
      { label: "Retención IIBB Tucuman", amount: 0.33 },
      { label: "Retención IIBB (SIRTAC)", amount: 11.04 },
    ]);
    assert.deepEqual([s.moneyView.buyerPaid, s.moneyView.bonus, s.moneyView.shipHere], [6990, 0, true]);
  });

  test("envío normal de Mercado Libre: 211,09 (lo que pagó el comprador por el envío no es de la tienda)", async () => {
    await mlSales.sync(ctx());
    const s = await one(2000020142093172);
    assert.equal(s.net, 211.09);
    assert.equal(s.moneyView.buyerPaid, 0);
  });

  test("paquete: el envío va en una sola venta y entre las 3 dan 15.969,58", async () => {
    await mlSales.sync(ctx());
    const ids = [2000020139936844, 2000020139942320, 2000020139929384];
    const rows = await Promise.all(ids.map(one));
    assert.deepEqual(rows.map((r) => r.net), [4836.69, 3511.18, 7621.71], "la bonificación (6.990 − 41,94 de créditos y débitos) va en la de número más bajo");
    assert.equal(Math.round(rows.reduce((a, r) => a + r.net, 0) * 100) / 100, 15969.58);
    assert.deepEqual(rows.map((r) => r.moneyView.shipHere), [false, false, true]);
    assert.equal(rows[0].moneyView.shipLead, "2000020139929384");
    assert.equal(rows[0].moneyView.together, 3);
    assert.equal(rows[2].moneyView.bonusTax, 41.94);
    const listed = (await mlSales.list({})).sales.filter((r) => ids.includes(Number(r.orderId)));
    assert.equal(Math.round(listed.reduce((a, r) => a + r.net, 0) * 100) / 100, 15969.58, "en la lista también");
  });

  test("Dashboard: el paquete suma su envío una sola vez", async () => {
    ml.orders = ml.orders.slice(2);
    db.product.push({ id: 7, name: "P", stock: 5, cost: 100, currency: "ARS" });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: true, status: "OK" });
    for (const o of ml.orders) db.mlListing.push({ itemId: o.order_items[0].item.id, variationId: "", poolId: 3, title: "P", status: "active" });
    await mlSales.sync(ctx());
    const r = await mlSales.summary({});
    // Antes del 14/12/2026: [3, 15969.58, 300] sin la moto. La moto también va una sola vez.
    assert.deepEqual([r.counted, r.net, r.cost, r.delivery, r.profit], [3, 15969.58, 300, 4500, 11169.58]);
    // El desglose (14/12/2026) suma lo mismo: el envío va una sola vez
    const p = r.parts;
    assert.equal(Math.round((p.sold - p.refunded - p.fees - p.taxes + p.shipping) * 100) / 100, 15969.58);
    assert.equal(p.shipping, 6990);
  });

  test("si Mercado Pago falla, no queda en 0: queda «calculando», con el motivo, y se reintenta solo", async () => {
    ml.mpFail = 500;
    await mlSales.sync(ctx());
    let s = await one(2000020142093172);
    assert.equal(s.taxes, null);
    assert.equal(s.netPending, true);
    assert.match(s.moneyView.taxesError, /Mercado Pago/);
    assert.ok(s.detailsAt, "lo demás quedó bien");
    ml.mpFail = null;
    clock.t += 16 * 60 * 1000;
    await mlSales.sync(ctx());
    s = await one(2000020142093172);
    assert.deepEqual([s.taxes, s.net, s.netPending, s.moneyView.taxesError], [12.93, 211.09, false, null]);
  });

  test("si la venta cambia y Mercado Pago falla, se conservan los impuestos que ya se sabían", async () => {
    await mlSales.sync(ctx());
    ml.orders = ml.orders.map((o) => (o.id === 2000020142093172 ? { ...o, last_updated: "2026-12-07T11:00:00.000-03:00" } : o));
    ml.mpFail = 500;
    await mlSales.sync(ctx());
    const s = await one(2000020142093172);
    assert.deepEqual([s.taxes, s.net], [12.93, 211.09]);
  });

  test("las ventas de antes (sin impuestos) se completan solas", async () => {
    db.mlSale.push({ id: 50, orderId: "2000020142093172", packId: null, status: "paid", dateCreated: new Date(T0 - 86400000), lastUpdated: new Date(T0 - 86400000),
      total: 1839.08, paid: 1839.08, saleFee: 1615.06, shippingCost: 0, shippingId: "48800268617", currency: "ARS",
      items: [], payments: [{ id: "194653185500", status: "approved" }], shipping: { status: "delivered", logisticType: "xd_drop_off" }, detailsAt: new Date(T0 - 86400000) });
    ml.orders = [];
    let s = await one(2000020142093172);
    assert.equal(s.netPending, true, "antes de completarse no muestra un número que no es");
    await mlSales.sync(ctx());
    s = await one(2000020142093172);
    assert.deepEqual([s.net, s.netPending], [211.09, false]);
  });

  test("impuestos: se ignoran los que no paga la tienda y lo devuelto", () => {
    const r = mlSales.taxesFromPayment({ transaction_amount: 1000, charges_details: [
      { name: "tax_withholding_collector-debitos_creditos", type: "tax", amounts: { original: 6, refunded: 2 }, accounts: { from: "collector" }, metadata: { mov_financial_entity: "debitos_creditos" } },
      { name: "tax_payer", type: "tax", amounts: { original: 50, refunded: 0 }, accounts: { from: "payer" } },
      { name: "meli_percentage_fee", type: "fee", amounts: { original: 155, refunded: 0 }, accounts: { from: "collector" } },
    ] });
    assert.deepEqual(r, { lines: [{ label: "Impuesto a los créditos y débitos", amount: 4 }], dc: 4, base: 1000 });
  });
});

// Gasto de la moto en Flex (14/12/2026): «en los gastos de los pedidos de Mercado Libre Flex hay que agregar el gasto
// de envío, nosotros los tenemos cargados por zona». Precios de partida: CABA 4.500, Zona 1 6.200, Zona 2 7.800,
// Zona 3 9.200 (en producción mandan los de Configuración → Envíos).
describe("gasto de la moto en las ventas Flex", () => {
  const flexDelivery = require("../src/services/ml/mlFlexDelivery");
  const shipTo = (logistic, address) => ({ id: 44556677889, status: "ready_to_ship", substatus: "ready_to_print", logistic_type: logistic, mode: "me2", receiver_address: { address_line: "Calle 1", ...address } });
  const gba = (city, zip) => ({ city: { name: city }, state: { id: "AR-B", name: "Buenos Aires" }, zip_code: zip });
  beforeEach(() => {
    reset();
    db.product.push({ id: 7, name: "TAPA", sku: "HT-44", stock: 8, cost: 5000, currency: "ARS" });
    db.mlPool.push({ id: 3, key: "UP:MLAU1", productId: 7, variantId: null, active: true, status: "OK" });
    db.mlListing.push({ itemId: "MLA2340672061", variationId: "", poolId: 3, title: "Tapa", status: "active" });
  });
  const theSale = async () => mlSales.get("2000001111222333");

  test("Flex: la zona sale de la dirección y se resta de la ganancia (Dashboard incluido)", async () => {
    ml.shipments.set("44556677889", shipTo("self_service", gba("Moreno", "1744")));
    await mlSales.sync(ctx());
    const s = await theSale();
    assert.deepEqual(s.moneyView.delivery, { zoneId: "zona2", zoneName: "Zona 2", price: 7800, review: false, manual: false, by: null });
    assert.equal(s.moneyView.deliveryCost, 7800);
    assert.equal(s.moneyView.flex, true);
    const r = await mlSales.summary({});
    assert.deepEqual([r.counted, r.cost, r.delivery], [1, 10000, 7800]);
    assert.equal(r.profit, Math.round((r.net - 10000 - 7800) * 100) / 100);
  });

  test("un envío normal de Mercado Libre no tiene gasto de moto", async () => {
    await mlSales.sync(ctx()); // xd_drop_off
    const s = await theSale();
    assert.deepEqual([s.moneyView.flex, s.moneyView.delivery, s.moneyView.deliveryCost], [false, null, 0]);
    assert.equal(db.mlSale[0].delivery, null);
    assert.equal((await mlSales.summary({})).delivery, 0);
  });

  test("queda guardado: si después cambian los precios de las zonas, la venta no cambia", async () => {
    ml.shipments.set("44556677889", shipTo("self_service", gba("San Isidro", "1642")));
    await mlSales.sync(ctx());
    assert.equal(db.mlSale[0].delivery.price, 6200);
    const { DEFAULT_MOTO_CONFIG } = require("../src/utils/motoShipping");
    db.siteConfig.push({ id: 1, key: "motoShipping", value: JSON.stringify({ ...DEFAULT_MOTO_CONFIG, zones: DEFAULT_MOTO_CONFIG.zones.map((z) => ({ ...z, price: z.price + 1000 })) }) });
    assert.equal(await flexDelivery.freezeDeliveries(new Date(clock.now().getTime() + 7 * 3600 * 1000)), 0);
    assert.equal((await theSale()).moneyView.deliveryCost, 6200);
  });

  test("si no se puede saber la zona: lo dice, no se inventa un 0 y la venta no cuenta en el Dashboard; se elige a mano", async () => {
    ml.shipments.set("44556677889", shipTo("self_service", { city: { name: "Córdoba" }, state: { id: "AR-X", name: "Córdoba" }, zip_code: "5000" }));
    await mlSales.sync(ctx());
    let s = await theSale();
    assert.equal(s.moneyView.delivery, null);
    assert.match(s.moneyView.deliveryError, /solo para CABA y Gran Buenos Aires/);
    assert.equal(s.moneyView.deliveryCost, null);
    assert.deepEqual(s.deliveryZones.map((z) => [z.id, z.price]), [["caba", 4500], ["zona1", 6200], ["zona2", 7800], ["zona3", 9200]]);
    assert.deepEqual([(await mlSales.summary({})).counted, (await mlSales.summary({})).skipped], [0, 1]);
    assert.deepEqual((await mlSales.list({ uncounted: true })).sales[0].uncounted, ["falta la zona de la moto"]);

    const r = await flexDelivery.setDelivery("2000001111222333", "zona3", "Dueño");
    assert.equal(r.ok, true);
    s = await theSale();
    assert.deepEqual([s.moneyView.delivery.zoneName, s.moneyView.delivery.price, s.moneyView.delivery.manual, s.moneyView.delivery.by], ["Zona 3", 9200, true, "Dueño"]);
    assert.equal((await mlSales.summary({})).delivery, 9200);
    // Lo que se reintenta solo (las que dieron error, cada 6 horas) no la pisa
    assert.equal(await flexDelivery.freezeDeliveries(new Date(clock.now().getTime() + 7 * 3600 * 1000)), 0);
    assert.equal(db.mlSale[0].delivery.zoneId, "zona3");
  });

  test("a mano: «sin gasto» queda en 0 a propósito; una zona que no existe o una venta que no es Flex, no", async () => {
    ml.shipments.set("44556677889", shipTo("self_service", gba("Pilar", "1629")));
    await mlSales.sync(ctx());
    assert.equal(db.mlSale[0].delivery.price, 9200);
    assert.deepEqual((await flexDelivery.setDelivery("2000001111222333", "none", "Dueño")).delivery.price, 0);
    assert.equal((await theSale()).moneyView.deliveryCost, 0);
    assert.equal((await flexDelivery.setDelivery("2000001111222333", "zona9", "Dueño")).status, 400);
    ml.shipments.set("44556677889", shipTo("xd_drop_off", gba("Pilar", "1629")));
    db.mlSale[0].shipping.logisticType = "xd_drop_off";
    assert.match((await flexDelivery.setDelivery("2000001111222333", "zona1", "Dueño")).error, /no es Flex/);
  });

  test("una localidad que no está en la base se busca por su partido, como en el checkout", async () => {
    lookupAnswer = ["Tigre"];
    ml.shipments.set("44556677889", shipTo("self_service", gba("Barrio Inventado", "1600")));
    await mlSales.sync(ctx());
    assert.deepEqual(lookups, ["Barrio Inventado"]);
    assert.equal(db.mlSale[0].delivery.zoneName, "Zona 2");
    assert.equal(db.mlSale[0].delivery.review, true, "queda para revisar");
  });

  test("si la búsqueda del partido falla, lo dice (no que la moto no llega) y se reintenta después", async () => {
    lookupAnswer = null; // falló la búsqueda
    ml.shipments.set("44556677889", shipTo("self_service", gba("Barrio Inventado", "1600")));
    await mlSales.sync(ctx());
    assert.match(db.mlSale[0].delivery.error, /no se pudo buscar «Barrio Inventado»/);
    assert.equal((await theSale()).moneyView.deliveryCost, null);
    lookupAnswer = ["Tigre"];
    const later = (h) => new Date(clock.now().getTime() + h * 3600 * 1000);
    assert.equal(await flexDelivery.freezeDeliveries(later(1)), 0, "antes de las 6 horas no se reintenta");
    assert.equal(await flexDelivery.freezeDeliveries(later(7)), 1);
    assert.equal(db.mlSale[0].delivery.zoneName, "Zona 2");
  });

  test("la dirección de las ventas guardadas antes (solo el texto) también sirve", () => {
    assert.deepEqual(flexDelivery.flexAddress({ address: "Av. Siempre Viva 742 · Caballito, Capital Federal · CP 1405" }),
      { postalCode: "1405", provinceCode: "C", city: "Caballito", neighborhood: "" });
    assert.deepEqual(flexDelivery.flexAddress({ address: "Calle 9 · Centro, Moreno, Buenos Aires · CP 1744" }),
      { postalCode: "1744", provinceCode: "B", city: "Moreno", neighborhood: "Centro" });
    assert.deepEqual(flexDelivery.flexAddress({ zip: "1642", stateId: "AR-B", city: "San Isidro" }),
      { postalCode: "1642", provinceCode: "B", city: "San Isidro", neighborhood: "" });
    assert.equal(flexDelivery.flexAddress({ address: "" }), null);
    assert.equal(flexDelivery.provinceOf(null, "Ciudad Autónoma de Buenos Aires"), "C");
  });

  test("cancelada: sin gasto de moto", async () => {
    ml.shipments.set("44556677889", shipTo("self_service", gba("Moreno", "1744")));
    ml.orders = [order({ status: "cancelled" })];
    await mlSales.sync(ctx());
    assert.equal(db.mlSale[0].delivery, null);
    assert.equal((await theSale()).moneyView.deliveryCost, 0);
  });
});
