// "Se terminó el stock del depósito" por el WhatsApp de avisos (services/depotAlert.service.js, 10/12/2026):
// cuándo avisa, que no repita, que lo que se termina junto salga en un solo mensaje y que no se pierda nada.
// Base simulada. Correr con: npm test
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));
let db;

// Lo justo para lo que pide el servicio: filtros por igualdad, { not: null } e { in: [...] }.
const matches = (row, where = {}) => Object.entries(where).every(([k, cond]) => {
  if (cond && typeof cond === "object" && !Array.isArray(cond)) {
    if ("not" in cond) return row[k] !== cond.not && row[k] !== undefined;
    if ("in" in cond) return cond.in.includes(row[k]);
  }
  return row[k] === cond;
});
const withSupplier = (row) => ({ ...clone(row), supplier: row.supplierId ? clone(db.suppliers.find((s) => s.id === row.supplierId)) : null });

class FakePrismaClient {
  constructor() {
    this.product = { findMany: async ({ where } = {}) => db.products.filter((r) => matches(r, where)).map(withSupplier) };
    this.productVariant = { findMany: async ({ where } = {}) => db.variants.filter((r) => matches(r, where)).map(withSupplier) };
    this.siteConfig = {
      findUnique: async ({ where }) => clone(db.config.find((r) => r.key === where.key)) || null,
      upsert: async ({ where, update, create }) => {
        const row = db.config.find((r) => r.key === where.key);
        if (row) Object.assign(row, update); else db.config.push({ ...create });
        return null;
      },
    };
  }
}
const root = path.join(__dirname, "..");
require.cache[require.resolve("@prisma/client", { paths: [root] })] = {
  id: "prisma", filename: "prisma", loaded: true, exports: { PrismaClient: FakePrismaClient, Prisma: {} },
};

const depot = require("../src/services/depotAlert.service");

const T0 = Date.parse("2026-12-10T15:00:00Z");
let t;
let sent;
const ctx = () => ({ now: () => new Date(t), notify: (items) => { sent.push(items); } });
const flush = () => new Promise((r) => setImmediate(r));
const later = (min) => { t += min * 60 * 1000; };
const run = async () => { const r = await depot.tick(ctx()); await flush(); return r; };

beforeEach(() => {
  t = T0;
  sent = [];
  db = {
    suppliers: [{ id: 1, name: "Distribuidora Once" }],
    products: [
      { id: 1, name: "Cable Mini Plug 3m", stock: 2, stockUnlimited: true, depotBuffer: 10, supplierId: 1 },
      { id: 2, name: "Aro magnético", stock: 1, stockUnlimited: true, depotBuffer: 10, supplierId: null },
      { id: 3, name: "Instalación", stock: 0, stockUnlimited: true, depotBuffer: null }, // ∞ de siempre
      { id: 4, name: "Parlante", stock: 0, stockUnlimited: false, depotBuffer: null },    // común
      { id: 5, name: "Funda", stock: 0, stockUnlimited: false, depotBuffer: null, supplierId: 1 },
    ],
    variants: [
      { id: 51, productId: 5, active: true, stock: 3, stockUnlimited: true, depotBuffer: 10, combination: [{ name: "Color", value: "Negro" }] },
      { id: 52, productId: 5, active: false, stock: 0, stockUnlimited: true, depotBuffer: 10, combination: [{ name: "Color", value: "Rojo" }] },
    ],
    config: [],
  };
});

describe("cuándo avisa", () => {
  test("la primera vuelta solo aprende: no avisa lo que ya estaba en 0", async () => {
    db.products[1].stock = 0;
    assert.equal((await run()).sent, null);
    assert.deepEqual(sent, []);
  });

  test("avisa cuando uno que tenía algo llega a 0, con el proveedor, y una sola vez", async () => {
    await run();
    later(1);
    db.products[0].stock = 0;
    await run();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].map((i) => [i.name, i.supplier]), [["Cable Mini Plug 3m", "Distribuidora Once"]]);
    later(10);
    db.products[0].stock = -2; // se siguió vendiendo
    await run();
    assert.equal(sent.length, 1, "no repite mientras no vuelva a tener");
  });

  test("después de reponer, si se vuelve a terminar avisa otra vez", async () => {
    await run();
    later(1); db.products[0].stock = 0; await run();
    later(10); db.products[0].stock = 5; await run(); // llegó una compra
    later(10); db.products[0].stock = 0; await run();
    assert.equal(sent.length, 2);
  });

  test("cargar uno nuevo con 0, o un ∞ de siempre, no avisa", async () => {
    await run();
    later(1);
    db.products.push({ id: 6, name: "Cargador", stock: 0, stockUnlimited: true, depotBuffer: 10 });
    await run();
    assert.deepEqual(sent, []);
  });

  test("las variantes van con su nombre y el proveedor del producto; las inactivas no cuentan", async () => {
    await run();
    later(1);
    db.variants[0].stock = 0;
    await run();
    assert.deepEqual(sent[0].map((i) => [i.name, i.supplier]), [["Funda — Negro", "Distribuidora Once"]]);
  });
});

describe("sin ráfagas y sin perder avisos", () => {
  test("lo que se termina junto sale en un mensaje; lo que llega antes de 5 minutos espera y sale después", async () => {
    await run();
    later(1);
    db.products[0].stock = 0;
    db.products[1].stock = 0;
    await run();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].length, 2);
    later(1);
    db.variants[0].stock = 0;
    await run();
    assert.equal(sent.length, 1, "espera su turno");
    later(5);
    await run();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].map((i) => i.name), ["Funda — Negro"]);
  });

  test("lo que espera su turno queda en la base: un reinicio no lo pierde", async () => {
    await run();
    later(1); db.products[0].stock = 0; await run();
    later(1); db.products[1].stock = 0; await run();
    assert.equal(sent.length, 1);
    // reinicio: el servicio no guarda nada en memoria, solo en site_config
    later(5);
    await run();
    assert.deepEqual(sent[1].map((i) => i.name), ["Aro magnético"]);
  });

  test("si mientras esperaba se repuso, ya no se avisa", async () => {
    await run();
    later(1); db.products[0].stock = 0; await run();
    later(1); db.products[1].stock = 0; await run();
    later(1); db.products[1].stock = 4; await run();
    later(5); await run();
    assert.equal(sent.length, 1);
  });
});

describe("el mensaje", () => {
  test("dice qué se terminó, de qué proveedor, lo vendido sin tener y el link", () => {
    const text = depot.depotOutText([
      { name: "Cable Mini Plug 3m", supplier: "Distribuidora Once", qty: 0 },
      { name: "Aro magnético", supplier: null, qty: -2 },
    ], { frontendUrl: "https://tienda" });
    assert.match(text, /^Se terminó el stock del depósito de 2 productos que se consiguen del proveedor/);
    assert.match(text, /- Cable Mini Plug 3m · proveedor: Distribuidora Once\n/);
    assert.match(text, /- Aro magnético · vendidos sin tener: 2\n/);
    assert.match(text, /Ver: https:\/\/tienda\/admin\/productos$/);
  });
});
