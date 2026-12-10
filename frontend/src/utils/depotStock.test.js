import { test } from "node:test";
import assert from "node:assert/strict";
import { isCounted, unlimitedLabel, depotText, depotBufferError, depotStartStock, mlUnitStockLabel } from "./depotStock.js";

test("isCounted: ∞ con colchón cuenta el depósito; ∞ sin colchón o limitado, no", () => {
  assert.equal(isCounted({ stockUnlimited: true, depotBuffer: 10 }), true);
  assert.equal(isCounted({ stockUnlimited: true, depotBuffer: 0 }), true);
  assert.equal(isCounted({ stockUnlimited: true, depotBuffer: null }), false);
  assert.equal(isCounted({ stockUnlimited: false, depotBuffer: 10 }), false);
  assert.equal(isCounted(null), false);
});

test("unlimitedLabel: lo del depósito, y los vendidos sin tener", () => {
  assert.equal(unlimitedLabel({ stockUnlimited: true, depotBuffer: null, stock: 4 }), "∞");
  assert.equal(unlimitedLabel({ stockUnlimited: true, depotBuffer: 10, stock: 4 }), "∞ · depósito 4");
  assert.equal(unlimitedLabel({ stockUnlimited: true, depotBuffer: 10, stock: -2 }), "∞ · depósito 0 (2 sin tener)");
  assert.equal(depotText({ stock: 0 }), "depósito 0");
});

test("mlUnitStockLabel: el número, ∞ o ∞ con lo del depósito", () => {
  assert.equal(mlUnitStockLabel({ qty: 7, stockUnlimited: false, depotBuffer: null }), 7);
  assert.equal(mlUnitStockLabel({ qty: 0, stockUnlimited: true, depotBuffer: null }), "∞");
  assert.equal(mlUnitStockLabel({ qty: 3, stockUnlimited: true, depotBuffer: 10 }), "∞ · depósito 3");
  assert.equal(mlUnitStockLabel(null), null);
});

test("depotBufferError: vacío es el de siempre; enteros de 0 a 999", () => {
  assert.equal(depotBufferError(""), null);
  assert.equal(depotBufferError("0"), null);
  assert.equal(depotBufferError("25"), null);
  assert.match(depotBufferError("-1"), /entre 0 y 999/);
  assert.match(depotBufferError("2.5"), /entre 0 y 999/);
  assert.match(depotBufferError("mucho"), /entre 0 y 999/);
});

test("depotStartStock: de un ∞ común arranca vacío; de un limitado, lo que había", () => {
  assert.equal(depotStartStock({ stockUnlimited: true, depotBuffer: null }, "37"), "");
  assert.equal(depotStartStock({ stockUnlimited: false }, "8"), "8");
  assert.equal(depotStartStock({ stockUnlimited: true, depotBuffer: 10 }, "3"), "3");
});
