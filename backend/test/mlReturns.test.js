// Ventas de Mercado Libre canceladas y devueltas (14/12/2026). Pedido del dueño: «si se devuelve la plata hay que restar,
// y si aparte me cobran el envío de vuelta también; el stock tiene que volver», con un botón «¿Llegó bien?» por producto
// y cuántos (de entrada, lo que tenía que volver), y que un surtido descontado vuelva solo si la venta se cancela antes
// de salir. Los números son los de ventas reales (diagnostico-devolucion-ml.js). Base y Mercado Libre simulados.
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
stub(require.resolve("../src/services/partidoLookup.service"), { lookupPartidos: async () => null, partidosFromResults: () => [], clearPartidoCache: () => {} });

const { seal } = require("../src/utils/secretBox");
const mlSales = require("../src/services/ml/mlSales");
const returns = require("../src/services/ml/mlReturns");
const R = require("../src/services/ml/mlReturnRules");

const T0 = Date.parse("2026-12-07T15:00:00Z");
const SELLER = "123456789";
const cfg = { enabled: true, expectedUserId: SELLER, tokenSource: "propia", webhookToken: "w".repeat(32) };
let ml;
const ctx = () => ({ cfg, fetchImpl: ml.fetch, now: () => clock.now(), sleep: null });

// ── La venta real del OTG x7 (GIAMARI): Flex, entregada, devuelta; Mercado Libre devolvió todo menos la bonificación
// por envío. «Total» en Mercado Libre: 4.960,06 ──
const OTG = "2000019659611352";
const charge = (name, type, amount, to = "mp") => ({ name, type, amounts: { original: amount, refunded: amount }, accounts: { from: "collector", to }, metadata: { mov_financial_entity: name.includes("debitos") ? "debitos_creditos" : "" } });
const otgOrder = (extra = {}) => ({
  id: Number(OTG), status: "cancelled", pack_id: 2000016152950919, date_created: "2026-11-19T11:20:41.000-04:00", date_closed: "2026-11-19T11:20:44.000-04:00",
  last_updated: "2026-11-24T15:52:59.000-04:00", currency_id: "ARS", total_amount: 16093, paid_amount: 0,
  buyer: { id: 1, nickname: "COMPRADOR", first_name: "Ana", last_name: "P" },
  order_items: [{ item: { id: "MLA1116609050", title: "Adaptador Otg Usb A Micro Usb", variation_id: null, variation_attributes: [] }, quantity: 7, unit_price: 2299, sale_fee: 1686.34 }],
  payments: [{ id: 190518935774, status: "refunded", transaction_amount: 16093, total_paid_amount: 16093, shipping_cost: 0 }],
  shipping: { id: 48576041430 },
  ...extra,
});
const otgPayment = { id: 190518935774, status: "refunded", transaction_amount: 16093, transaction_amount_refunded: 16093, charges_details: [
  charge("tax_withholding_sirtac-caba", "tax", 16.09), charge("tax_withholding_collector-debitos_creditos", "tax", 96.56), charge("tax_withholding_collector-iibb_tucuman", "tax", 0.48),
  charge("meli_percentage_fee", "fee", 2494.38, "ml"), charge("flat_fee", "fee", 9310, "ml"),
] };
const otgClaim = { id: 5619091902, type: "returns", stage: "claim", status: "closed", resource: "order", resource_id: Number(OTG), related_entities: ["return"], date_created: "2026-11-24T10:46:57.000-04:00" };
const otgReturn = { id: 177926366, status: "delivered", subtype: "return_total", status_money: "refunded", last_updated: "2026-11-30T17:45:08.359+00:00",
  date_created: "2026-11-24T15:46:22.000-04:00", date_closed: "2026-11-30T17:45:08.000+00:00",
  shipments: [{ shipment_id: 48617699468, status: "delivered", type: "return" }], orders: [{ item_id: "MLA1116609050", variation_id: null, return_quantity: 7 }] };

function reset() {
  clock = { t: T0, now() { return new Date(this.t); } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], mlSale: [], product: [], productVariant: [], movements: [], siteConfig: [] };
  ml = new FakeMl({ userId: SELLER });
  const { access, refresh } = ml.issueTokens();
  db.mlAccount.push({ id: 1, mlUserId: SELLER, status: "CONECTADA", mode: "OBSERVAR", pauseLevel: 0,
    accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000) });
  ml.orders = [otgOrder()];
  ml.shipments = new Map([["48576041430", { id: 48576041430, status: "delivered", logistic_type: "self_service", mode: "me2",
    receiver_address: { address_line: "Calle 1", city: { name: "Palermo" }, state: { id: "AR-C", name: "Capital Federal" }, zip_code: "1425" } }]]);
  ml.shipmentCosts = new Map([
    ["48576041430", { gross_amount: 4990, receiver: { cost: 0, discounts: [{ rate: 1, type: "loyal", promoted_amount: 4990 }], cost_details: [] }, senders: [{ cost: 0, charges: { charge_flex: 0 }, discounts: [] }] }],
    // El envío de vuelta: costó 7.490 y lo pagó otro (no figura en el «Total» de Mercado Libre)
    ["48617699468", { gross_amount: 7490, receiver: { cost: 7490, cost_details: [{ sender_id: 37748326, amount: 7490 }] }, senders: [{ cost: 0 }] }],
  ]);
  ml.billing = new Map();
  ml.mpPayments = new Map([["190518935774", otgPayment]]);
  ml.orderClaims = [otgClaim];
  ml.claimReturns = new Map([["5619091902", otgReturn]]);
  // El OTG de la web, vinculado y compartiendo stock desde antes de la venta
  db.product.push({ id: 218, name: "ADAPTADOR OTG", sku: "OTG", stock: 35, cost: 500, currency: "ARS" });
  db.mlPool.push({ id: 5, key: "UP:MLAU5", productId: 218, variantId: null, active: true, status: "OK", unitsPerSale: 1 });
  db.mlListing.push({ id: 1, itemId: "MLA1116609050", variationId: "", poolId: 5, title: "Otg", status: "active" });
  db.mlCycle.push({ id: 1, poolId: 5, kind: "VINCULO", createdAt: new Date("2026-11-01T12:00:00Z") });
}
const otg = () => mlSales.get(OTG);
const stockOf = (id) => db.product.find((p) => p.id === id).stock;

describe("reglas de las devueltas (puras)", () => {
  test("lo devuelto de un pago: al comprador, la comisión y el envío que devolvió Mercado Libre", () => {
    assert.deepEqual(R.refundFromPayment(otgPayment), { amount: 16093, fee: 11804.38, shipping: 0 });
    assert.deepEqual(R.refundFromPayment({ transaction_amount_refunded: 100, charges_details: [
      { type: "shipping", amounts: { refunded: 19390 }, accounts: { from: "collector" } },
      { type: "fee", amounts: { refunded: 50 }, accounts: { from: "payer" } }, // no la paga la tienda
    ] }), { amount: 100, fee: 0, shipping: 19390 });
  });

  test("el envío de vuelta: lo que no pagó otro queda a cargo de la tienda", () => {
    const costs = { receiver: { cost: 7490, cost_details: [{ sender_id: 37748326, amount: 7490 }] } };
    assert.deepEqual(R.returnShipCost(costs, SELLER), { total: 7490, charged: 0 });
    assert.deepEqual(R.returnShipCost({ receiver: { cost: 7490, cost_details: [{ sender_id: Number(SELLER), amount: 7490 }] } }, SELLER), { total: 7490, charged: 7490 });
    assert.deepEqual(R.returnShipCost({ receiver: { cost: 5000, cost_details: [] } }, SELLER), { total: 5000, charged: 5000 });
  });

  test("cancelada antes de salir o después (devuelta)", () => {
    const s = (status, ship) => ({ status, shippingId: ship === undefined ? null : "1", shipping: ship ? { status: ship } : null });
    assert.deepEqual([R.cancelledBefore(s("cancelled", "cancelled")), R.isReturnCase(s("cancelled", "cancelled"))], [true, false]);
    assert.deepEqual([R.cancelledBefore(s("cancelled", "delivered")), R.isReturnCase(s("cancelled", "delivered"))], [false, true]);
    assert.deepEqual([R.cancelledBefore(s("cancelled", "not_delivered")), R.isReturnCase(s("cancelled", "shipped"))], [false, true]);
    assert.equal(R.cancelledBefore(s("cancelled")), true, "sin envío");
    assert.equal(R.isReturnCase(s("paid", "delivered")), false);
  });
});

describe("devoluciones de Mercado Libre", () => {
  beforeEach(() => reset());

  test("las 3 ventas reales: la devuelta deja 4.960,06 (igual que Mercado Libre); las canceladas antes de salir, 0", async () => {
    ml.orders.push(
      // Acolchado: cancelada antes de despachar (Mercado Libre devolvió todo, también el envío)
      { ...otgOrder(), id: 2000020064195084, pack_id: null, total_amount: 116100, date_created: "2026-12-07T09:47:23.000-04:00", last_updated: "2026-12-07T09:56:08.000-04:00",
        order_items: [{ item: { id: "MLA1498737691", title: "Acolchado" }, quantity: 1, unit_price: 116100, sale_fee: 9868.5 }],
        payments: [{ id: 194011308012, status: "refunded", transaction_amount: 116100 }], shipping: { id: 48763881512 } },
      // Adaptador sin envío, cancelado por una mediación
      { ...otgOrder(), id: 2000019935816154, pack_id: null, total_amount: 4849.03, date_created: "2026-12-02T06:46:23.000-04:00", last_updated: "2026-12-02T10:35:13.000-04:00",
        order_items: [{ item: { id: "MLA2070268493", title: "Adaptador" }, quantity: 1, unit_price: 4849.03, sale_fee: 2081.6 }],
        payments: [{ id: 192857893750, status: "refunded", transaction_amount: 4849.03 }], shipping: { id: null } },
    );
    ml.shipments.set("48763881512", { id: 48763881512, status: "cancelled", logistic_type: "xd_drop_off", mode: "me2", receiver_address: {} });
    ml.shipmentCosts.set("48763881512", { receiver: { cost: 0 }, senders: [{ cost: 19390 }] });
    await mlSales.sync(ctx());
    const s = await otg();
    assert.equal(s.net, 4960.06, "16.093 − 16.093 devueltos − (11.804,38 − 11.804,38) − 0 + (4.990 − 29,94) − 0");
    assert.equal(s.netPending, false);
    assert.deepEqual(s.moneyView.refund, { amount: 16093, fee: 11804.38, shipping: 0 });
    assert.equal(s.moneyView.returnCharge, 0, "el envío de vuelta lo pagó otro");
    assert.deepEqual([s.ret.comesBack, s.ret.status, s.ret.pending, s.ret.shipCost], [true, "delivered", true, { total: 7490, charged: 0 }]);
    const acolchado = await mlSales.get("2000020064195084");
    const sinEnvio = await mlSales.get("2000019935816154");
    assert.deepEqual([acolchado.net, acolchado.ret, acolchado.moneyView.cancelledBefore], [0, null, true]);
    assert.deepEqual([sinEnvio.net, sinEnvio.ret], [0, null]);
    // Solo la devuelta aparece en «Devueltas»
    assert.deepEqual((await mlSales.list({ status: "returned" })).sales.map((x) => x.orderId), [OTG]);
  });

  // Hasta el 14/12/2026 una devuelta sin revisar no sumaba y salía en las «sin contar»; el dueño eligió que esa lista quede
  // para lo que falta arreglar, y que sume como si todo hubiera llegado bien (lo que propone el botón) hasta contestar.
  test("hasta revisar si llegó bien suma como si todo hubiera llegado bien; después, lo que dejó menos lo que no volvió bien", async () => {
    await mlSales.sync(ctx());
    let sum = await mlSales.summary({});
    assert.deepEqual([sum.counted, sum.skipped, sum.returns, sum.cost, sum.delivery, sum.profit], [1, 0, 1, 0, 4500, 460.06]);
    assert.equal((await mlSales.list({ uncounted: true })).sales.length, 0, "no aparece entre las que no suman");
    assert.equal((await otg()).ret.pending, true, "pero sigue pendiente de revisar");

    const r = await returns.checkReturn(OTG, { lines: [{ index: 0, ok: 5 }] }, "Dueño");
    assert.equal(r.ok, true, r.error);
    sum = await mlSales.summary({});
    // Se perdieron 2 a $ 500; la moto la llevó igual (CABA, $ 4.500); al comprador se le devolvió todo
    assert.deepEqual([sum.counted, sum.revenue, sum.net, sum.cost, sum.delivery, sum.profit, sum.returns], [1, 0, 4960.06, 1000, 4500, -539.94, 1]);
    assert.deepEqual(sum.parts, { sold: 16093, refunded: 16093, fees: 0, taxes: 29.94, shipping: 4990 }, "el desglose de los 4.960,06");
    assert.equal((await mlSales.list({ uncounted: true })).sales.length, 0);
    const s = await otg();
    assert.deepEqual(s.ret.lines, [{ index: 0, back: 7, lost: 2 }]);
    assert.equal(s.ret.pending, false);
  });

  test("«¿Llegó bien?»: suma al stock lo que llegó bien, una sola vez, y deja anotado quién", async () => {
    await mlSales.sync(ctx());
    const s = await otg();
    assert.deepEqual(s.ret.plan, [{ index: 0, expected: 7, unitsPerSale: 1, add: true, productId: 218, variantId: null }]);
    assert.equal((await returns.checkReturn(OTG, { lines: [] }, "Dueño")).status, 400, "hay que contestar cada producto");
    assert.equal((await returns.checkReturn(OTG, { lines: [{ index: 0, ok: 8 }] }, "Dueño")).status, 400, "no pueden llegar más de los que vuelven");
    assert.equal(stockOf(218), 35);
    const [a, b] = await Promise.all([
      returns.checkReturn(OTG, { lines: [{ index: 0, ok: 7 }] }, "Dueño"),
      returns.checkReturn(OTG, { lines: [{ index: 0, ok: 7 }] }, "Dueño"),
    ]);
    assert.equal([a, b].filter((x) => x.ok).length, 1, "dos clics a la vez: suma una sola vez");
    assert.equal([a, b].find((x) => !x.ok).status, 409);
    assert.equal(stockOf(218), 42);
    const mv = db.movements.filter((m) => m.reason === "DEVOLUCION_ML");
    assert.deepEqual(mv.map((m) => [m.productId, m.delta, m.actor]), [[218, 7, "Dueño"]]);
    assert.match(mv[0].note, /llegaron bien 7/);
    const after = await otg();
    assert.deepEqual([after.ret.check.by, after.ret.check.lines[0].ok, after.ret.check.lines[0].added], ["Dueño", 7, 7]);
    assert.equal((await returns.checkReturn(OTG, { lines: [{ index: 0, ok: 7 }] }, "Dueño")).status, 409);
    // Releer la devolución no borra lo contestado
    clock.t += 2 * 3600 * 1000;
    ml.claimReturns.set("5619091902", { ...otgReturn, last_updated: "2026-12-01T10:00:00.000Z" });
    await fake.mlSale.update({ where: { orderId: OTG }, data: { returnInfo: { ...db.mlSale[0].returnInfo, ret: { ...db.mlSale[0].returnInfo.ret, status: "shipped" } } } });
    assert.deepEqual(await mlSales.sync(ctx()), { ok: true, saved: 1 });
    assert.equal(db.mlSale[0].returnInfo.ret.status, "delivered");
    assert.equal(db.mlSale[0].returnInfo.check.by, "Dueño");
  });

  test("si el vínculo se activó después de la venta, no se suma (la web no la había descontado) y dice por qué", async () => {
    db.mlCycle[0].createdAt = new Date("2026-12-01T12:00:00Z");
    await mlSales.sync(ctx());
    const s = await otg();
    assert.equal(s.ret.plan[0].add, false);
    assert.match(s.ret.plan[0].why, /el vínculo se activó el 01\/12\/2026/);
    const r = await returns.checkReturn(OTG, { lines: [{ index: 0, ok: 7 }] }, "Dueño");
    assert.equal(r.ok, true, r.error);
    assert.equal(stockOf(218), 35, "no se tocó");
    assert.match(r.check.lines[0].why, /se activó/);
    assert.equal((await otg()).ret.lines[0].lost, 0, "llegaron bien: para la ganancia no se perdió nada");
  });

  test("el vínculo sin compartir stock: no se suma y lo dice", async () => {
    db.mlPool[0].active = false;
    await mlSales.sync(ctx());
    assert.match((await otg()).ret.plan[0].why, /no comparte el stock/);
  });

  test("si Mercado Libre ya le sumó unidades a la publicación después de la devolución, se avisa", async () => {
    await mlSales.sync(ctx());
    db.movements.push({ id: 1, productId: 218, variantId: null, delta: 7, reason: "CAMBIO_ML", createdAt: new Date("2026-11-30T20:00:00Z") });
    assert.deepEqual((await otg()).ret.mlAdded, [{ index: 0, qty: 7 }]);
    // «Ya se sumaron en Mercado Libre»: llegaron bien (para la ganancia) pero no se suman de nuevo
    const r = await returns.checkReturn(OTG, { lines: [{ index: 0, ok: 7, skip: true }] }, "Dueño");
    assert.equal(r.ok, true, r.error);
    assert.equal(stockOf(218), 35);
    assert.match(r.check.lines[0].why, /ya estaban sumadas desde Mercado Libre/);
    assert.equal((await otg()).ret.lines[0].lost, 0);
  });

  test("el comprador se quedó con el producto (no hay devolución): se pierde todo a su costo y no hay botón", async () => {
    ml.orderClaims = [];
    await mlSales.sync(ctx());
    const s = await otg();
    assert.deepEqual([s.ret.comesBack, s.ret.pending, s.ret.lines[0].lost], [false, false, 7]);
    assert.equal((await returns.checkReturn(OTG, { lines: [{ index: 0, ok: 7 }] }, "Dueño")).status, 409);
    const sum = await mlSales.summary({});
    assert.deepEqual([sum.counted, sum.cost], [1, 3500]);
  });

  test("si no se puede leer la devolución, no se guarda «no hay»: queda el motivo, no suma, y se reintenta", async () => {
    ml.returnsFail = { claims: 500 };
    await mlSales.sync(ctx());
    let s = await otg();
    assert.equal(s.ret.comesBack, null);
    assert.match(s.ret.error, /No se pudieron leer los reclamos/);
    assert.deepEqual(s.uncounted, ["no se pudo leer la devolución en Mercado Libre"]);
    assert.equal((await returns.checkReturn(OTG, { lines: [{ index: 0, ok: 7 }] }, "Dueño")).status, 409);
    ml.returnsFail = null;
    clock.t += 5 * 60 * 1000;
    await mlSales.sync(ctx());
    assert.match(db.mlSale[0].returnInfo.error, /No se pudieron leer los reclamos/, "antes de los 15 minutos no se reintenta");
    clock.t += 11 * 60 * 1000;
    await mlSales.sync(ctx());
    s = await otg();
    assert.deepEqual([s.ret.comesBack, s.ret.error], [true, null]);
  });

  test("si no se puede leer lo que costó el envío de vuelta, lo que te deja queda «calculando» (no 0)", async () => {
    ml.shipmentCosts.delete("48617699468");
    await mlSales.sync(ctx());
    const s = await otg();
    assert.equal(s.moneyView.returnCharge, null);
    assert.equal(s.netPending, true);
    assert.match(s.ret.error, /envío de vuelta/);
    assert.equal(s.ret.comesBack, true, "que vuelve sí se sabe");
  });

  test("una pagada con parte de la plata devuelta: se resta, y se relee si cambia el pago", async () => {
    ml.orders = [{ ...otgOrder(), id: 2000001111222333, status: "paid", pack_id: null, paid_amount: 16093, date_created: "2026-12-06T14:00:00.000-03:00", last_updated: "2026-12-06T14:10:00.000-03:00",
      payments: [{ id: 9911, status: "approved", transaction_amount: 16093 }] }];
    ml.mpPayments.set("9911", { id: 9911, status: "approved", transaction_amount: 16093, charges_details: [] });
    await mlSales.sync(ctx());
    let s = await mlSales.get("2000001111222333");
    const before = s.net;
    assert.equal(s.moneyView.refund, null);
    // El comprador recibe $ 2.000 de vuelta: cambia el pago
    ml.orders = [{ ...ml.orders[0], last_updated: "2026-12-07T10:00:00.000-03:00", payments: [{ id: 9911, status: "partially_refunded", transaction_amount: 16093 }] }];
    ml.mpPayments.set("9911", { id: 9911, status: "partially_refunded", transaction_amount: 16093, transaction_amount_refunded: 2000, charges_details: [] });
    await mlSales.sync(ctx());
    s = await mlSales.get("2000001111222333");
    assert.deepEqual(s.moneyView.refund, { amount: 2000, fee: 0, shipping: 0 });
    assert.equal(s.net, Math.round((before - 2000) * 100) / 100);
    assert.equal((await mlSales.summary({})).revenue, 14093, "lo cobrado menos lo devuelto");
  });

  test("surtido: «¿Llegó bien?» pregunta por cada variante descontada y suma solo las que llegaron bien", async () => {
    db.product[0].stock = 0;
    db.productVariant.push({ id: 71, productId: 218, stock: 10, combination: [{ name: "Color", value: "Negro" }] }, { id: 72, productId: 218, stock: 4, combination: [{ name: "Color", value: "Rojo" }] });
    db.mlPool[0].assorted = true;
    await mlSales.sync(ctx());
    // Se había descontado: 5 negros y 2 rojos
    const items = db.mlSale[0].items;
    items[0].picked = [{ variantId: 71, qty: 5, label: "Negro" }, { variantId: 72, qty: 2, label: "Rojo" }];
    const s = await otg();
    assert.deepEqual(s.ret.plan[0].variants, [{ variantId: 71, label: "Negro", picked: 5, expected: 5 }, { variantId: 72, label: "Rojo", picked: 2, expected: 2 }]);
    assert.equal((await returns.checkReturn(OTG, { lines: [{ index: 0, variants: [{ variantId: 71, ok: 6 }, { variantId: 72, ok: 0 }] }] }, "Dueño")).status, 400);
    const r = await returns.checkReturn(OTG, { lines: [{ index: 0, variants: [{ variantId: 71, ok: 5 }, { variantId: 72, ok: 1 }] }] }, "Dueño");
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(db.productVariant.map((v) => v.stock), [15, 5]);
    assert.equal((await otg()).ret.lines[0].lost, 1);
  });
});

describe("surtidos de una venta cancelada antes de salir", () => {
  beforeEach(() => {
    reset();
    db.product[0].stock = 0;
    db.productVariant.push({ id: 71, productId: 218, stock: 10, combination: [{ name: "Color", value: "Negro" }] }, { id: 72, productId: 218, stock: 4, combination: [{ name: "Color", value: "Rojo" }] });
    db.mlPool[0].assorted = true;
    ml.orders = [otgOrder({ status: "paid", date_created: "2026-12-06T14:00:00.000-03:00", last_updated: "2026-12-06T14:10:00.000-03:00", payments: [{ id: 190518935774, status: "approved", transaction_amount: 16093 }] })];
    ml.shipments.get("48576041430").status = "ready_to_ship";
  });

  test("lo descontado vuelve solo, una sola vez, con el motivo de la cancelación", async () => {
    await mlSales.sync(ctx());
    assert.equal((await mlSales.deductAssorted(OTG, 0, [{ variantId: 71, qty: 5 }, { variantId: 72, qty: 2 }], "Ana")).ok, true);
    assert.deepEqual(db.productVariant.map((v) => v.stock), [5, 2]);
    // Se cancela antes de despachar
    ml.orders = [otgOrder({ date_created: "2026-12-06T14:00:00.000-03:00", last_updated: "2026-12-07T10:00:00.000-03:00" })];
    ml.shipments.get("48576041430").status = "cancelled";
    await mlSales.sync(ctx());
    assert.deepEqual(db.productVariant.map((v) => v.stock), [10, 4]);
    assert.equal(db.mlSale[0].items[0].picked, undefined);
    const mv = db.movements.filter((m) => m.reason === "CANCELACION");
    assert.deepEqual(mv.map((m) => m.delta), [5, 2]);
    assert.match(mv[0].note, /cancelada antes de salir/);
    await mlSales.sync(ctx());
    assert.deepEqual(db.productVariant.map((v) => v.stock), [10, 4], "no vuelve dos veces");
  });

  test("si ya había salido, no vuelve solo: va por «¿Llegó bien?»", async () => {
    await mlSales.sync(ctx());
    await mlSales.deductAssorted(OTG, 0, [{ variantId: 71, qty: 7 }], "Ana");
    ml.orders = [otgOrder({ date_created: "2026-12-06T14:00:00.000-03:00", last_updated: "2026-12-07T10:00:00.000-03:00" })];
    ml.shipments.get("48576041430").status = "delivered";
    await mlSales.sync(ctx());
    assert.deepEqual(db.productVariant.map((v) => v.stock), [3, 4]);
    assert.equal((await otg()).ret.pending, true);
  });
});
