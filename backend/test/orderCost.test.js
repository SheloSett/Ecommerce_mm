// El costo que se guarda en cada línea de un pedido abonado (services/orderCost.service.js). Correr con: npm test
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const root = path.join(__dirname, "..");
const stub = (resolved, exportsObj) => { require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }; };

// Base simulada mínima: líneas, variantes y el estado del pedido.
let db;
const fake = {
  orderItem: {
    findMany: async ({ where, take }) => db.items
      .filter((i) => i.id > where.id.gt && i.cost == null && i.productId != null && db.orders[i.orderId] === "APPROVED")
      .sort((a, b) => a.id - b.id).slice(0, take)
      .map((i) => ({ id: i.id, currency: i.currency, variantId: i.variantId || null, productId: i.productId, order: { createdAt: new Date(db.orderDates?.[i.orderId] || "2026-12-01") }, product: db.products[i.productId] || null })),
    updateMany: async ({ where, data }) => {
      const hit = db.items.filter((i) => i.id === where.id && i.cost == null);
      for (const i of hit) i.cost = data.cost;
      return { count: hit.length };
    },
  },
  purchaseItem: { findMany: async ({ where }) => (db.purchases || []).filter((p) => where.productId.in.includes(p.productId) && p.prevCost != null).map((p) => ({ productId: p.productId, prevCost: p.prevCost, purchase: { createdAt: new Date(p.at) } })) },
  productVariant: { findMany: async ({ where }) => db.variants.filter((v) => where.id.in.includes(v.id)) },
};
stub(require.resolve("@prisma/client", { paths: [root] }), { PrismaClient: function FakePrismaClient() { return fake; } });
const { costToFreeze, costAtDate, freezeApprovedCosts } = require("../src/services/orderCost.service");

test("pedidos viejos: el costo de aquel día sale de Compras (lo que costaba antes de la compra siguiente)", async () => {
  const buys = [{ prevCost: 1000, at: new Date("2026-11-20") }, { prevCost: 1800, at: new Date("2026-12-03") }];
  assert.equal(costAtDate(buys, "2026-11-10"), 1000, "antes de la primera compra: lo que costaba antes de ella");
  assert.equal(costAtDate(buys, "2026-11-25"), 1800, "entre las dos: lo que costaba antes de la segunda");
  assert.equal(costAtDate(buys, "2026-12-05"), null, "después de la última: no cambió por compras, vale el de hoy");
  assert.equal(costAtDate([], "2026-11-10"), null);
  // El vaso: se vendió el 10/11 con costo 1000; una compra del 20/11 lo llevó a 3000
  db = {
    orders: { 1: "APPROVED", 2: "APPROVED" }, orderDates: { 1: "2026-11-10", 2: "2026-12-01" },
    products: { 10: { cost: 3000, currency: "ARS" } }, variants: [],
    purchases: [{ productId: 10, prevCost: 1000, at: "2026-11-20" }],
    items: [{ id: 1, orderId: 1, productId: 10, currency: "ARS", cost: null }, { id: 2, orderId: 2, productId: 10, currency: "ARS", cost: null }],
  };
  await freezeApprovedCosts();
  assert.deepEqual(db.items.map((i) => i.cost), [1000, 3000], "la venta vieja recupera su costo de 1000");
});

test("qué costo se guarda: el de la variante, si no el del producto, y solo en la misma moneda", () => {
  const p = { cost: 1000, currency: "ARS" };
  assert.equal(costToFreeze({ currency: "ARS", product: p }), 1000);
  assert.equal(costToFreeze({ currency: "ARS", product: p }, 1200), 1200);
  assert.equal(costToFreeze({ currency: "USD", product: p }), null, "costo en pesos, línea en dólares: no se mezcla");
  assert.equal(costToFreeze({ currency: "ARS", product: { cost: null, currency: "ARS" } }), null, "sin costo cargado no se congela");
  assert.equal(costToFreeze({ currency: "ARS", product: { cost: 0, currency: "ARS" } }), 0);
  assert.equal(costToFreeze({ currency: "ARS", product: null }), null);
});

test("guarda el costo en los pedidos abonados y después ya no cambia", async () => {
  db = {
    orders: { 1: "APPROVED", 2: "PENDING" },
    products: { 10: { cost: 1000, currency: "ARS" }, 11: { cost: null, currency: "ARS" } },
    variants: [{ id: 5, cost: 1300 }],
    items: [
      { id: 1, orderId: 1, productId: 10, currency: "ARS", cost: null },
      { id: 2, orderId: 1, productId: 10, variantId: 5, currency: "ARS", cost: null },
      { id: 3, orderId: 1, productId: 10, currency: "ARS", cost: 700 },  // ya editado a mano: no se toca
      { id: 4, orderId: 2, productId: 10, currency: "ARS", cost: null }, // todavía no abonado
      { id: 5, orderId: 1, productId: 11, currency: "ARS", cost: null }, // producto sin costo
    ],
  };
  assert.equal(await freezeApprovedCosts({ take: 2 }), 2);
  assert.deepEqual(db.items.map((i) => i.cost), [1000, 1300, 700, null, null]);
  db.products[10].cost = 3000; // sube el costo
  db.orders[2] = "APPROVED";   // y se abona el otro pedido
  assert.equal(await freezeApprovedCosts(), 1);
  assert.deepEqual(db.items.map((i) => i.cost), [1000, 1300, 700, 3000, null], "lo viejo queda en 1000; lo nuevo entra con 3000");
});
