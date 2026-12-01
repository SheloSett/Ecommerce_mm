// Tests de utils/quoteChanged.js (si la cotización cambió antes de pagarla). Correr con: npm test
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { quoteChanged } from "./quoteChanged.js";

const base = {
  id: 280, status: "QUOTE_APPROVED", total: 23000, shippingCost: 0, ivaAmount: 0,
  updatedAt: "2026-12-01T10:00:00.000Z",
  items: [
    { id: 1, productId: 7, variantId: null, quantity: 2, price: 10000, currency: "ARS" },
    { id: 2, productId: 9, variantId: 31, quantity: 1, price: 3000, currency: "ARS" },
  ],
};

describe("¿cambió la cotización?", () => {
  test("la misma cotización: no cambió", () => {
    assert.equal(quoteChanged(base, structuredClone(base)), false);
  });

  test("solo cambió updatedAt (por ejemplo, el admin la marcó vista): no frena el pago", () => {
    assert.equal(quoteChanged(base, { ...base, updatedAt: "2026-12-01T11:00:00.000Z", seen: true }), false);
  });

  test("cambió el total", () => {
    assert.equal(quoteChanged(base, { ...base, total: 21000 }), true);
  });

  test("la tienda agregó una línea", () => {
    const fresh = { ...base, items: [...base.items, { id: 3, productId: 11, variantId: null, quantity: 1, price: 500, currency: "ARS" }] };
    assert.equal(quoteChanged(base, fresh), true);
  });

  test("cambió una cantidad o un precio", () => {
    const qty = structuredClone(base); qty.items[0].quantity = 3;
    const price = structuredClone(base); price.items[1].price = 2500;
    assert.equal(quoteChanged(base, qty), true);
    assert.equal(quoteChanged(base, price), true);
  });

  test("cambió el estado (ya no está aprobada)", () => {
    assert.equal(quoteChanged(base, { ...base, status: "PENDING" }), true);
  });

  test("números que vienen como texto (Decimal de Prisma) valen lo mismo", () => {
    const asText = { ...base, total: "23000", items: base.items.map((i) => ({ ...i, price: String(i.price) })) };
    assert.equal(quoteChanged(base, asText), false);
  });
});
