// Tests del stock y el tope de cantidad de una línea del carrito (utils/cartLineStock.js). Correr con: npm test
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { cartLineStock, quantityCap, cappedQuantity, atQuantityCap } from "./cartLineStock.js";

describe("stock de una línea del carrito", () => {
  test("producto sin variante: su stock", () => {
    assert.equal(cartLineStock({ variantId: null, product: { stock: 5, stockUnlimited: false } }), 5);
  });

  test("producto ilimitado: sin tope aunque el stock diga 0", () => {
    assert.equal(cartLineStock({ variantId: null, product: { stock: 0, stockUnlimited: true } }), -1);
  });

  test("línea con variante: el stock de la variante, no el del padre (que queda en 0)", () => {
    assert.equal(cartLineStock({ variantId: 31, product: { stock: 0 }, variant: { stock: 4, stockUnlimited: false } }), 4);
  });

  test("variante ilimitada: sin tope", () => {
    assert.equal(cartLineStock({ variantId: 31, product: { stock: 0 }, variant: { stock: 0, stockUnlimited: true } }), -1);
  });

  test("línea con variante sin datos de la variante (servidor viejo): desconocido, sin tope", () => {
    assert.equal(cartLineStock({ variantId: 31, product: { stock: 0, stockUnlimited: false } }), -1);
  });

  test("sin datos del producto: sin tope", () => {
    assert.equal(cartLineStock({ variantId: null }), -1);
    assert.equal(cartLineStock(null), -1);
    assert.equal(cartLineStock({ variantId: null, product: { stock: null } }), -1);
  });
});

describe("tope de cantidad", () => {
  test("minorista con stock conocido: topea", () => {
    assert.equal(quantityCap({ stock: 3 }, false), 3);
    assert.equal(cappedQuantity("10", { stock: 3 }, false), 3);
  });

  test("mayorista: nunca topea", () => {
    assert.equal(quantityCap({ stock: 3 }, true), null);
    assert.equal(cappedQuantity("10", { stock: 3 }, true), 10);
  });

  test("sin tope (-1): pasa lo escrito", () => {
    assert.equal(cappedQuantity("25", { stock: -1 }, false), 25);
  });

  test("stock 0: no topea a 0 (eso borraría la línea), lo resuelve el servidor", () => {
    assert.equal(quantityCap({ stock: 0 }, false), null);
    assert.equal(cappedQuantity("2", { stock: 0 }, false), 2);
  });

  test("lo escrito inválido, 0 o negativo: no se manda nada", () => {
    assert.equal(cappedQuantity("", { stock: 5 }, false), null);
    assert.equal(cappedQuantity("abc", { stock: 5 }, false), null);
    assert.equal(cappedQuantity("0", { stock: 5 }, false), null);
    assert.equal(cappedQuantity("-3", { stock: 5 }, false), null);
  });

  test("el + se traba solo en el tope conocido", () => {
    assert.equal(atQuantityCap({ stock: 3, quantity: 3 }, false), true);
    assert.equal(atQuantityCap({ stock: 3, quantity: 2 }, false), false);
    assert.equal(atQuantityCap({ stock: 0, quantity: 1 }, false), false);
    assert.equal(atQuantityCap({ stock: -1, quantity: 99 }, false), false);
    assert.equal(atQuantityCap({ stock: 3, quantity: 3 }, true), false);
  });
});
