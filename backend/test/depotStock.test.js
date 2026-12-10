// Las reglas de "se consigue del proveedor" (utils/depotStock.js, 10/12/2026). Correr con: npm test
const { test } = require("node:test");
const assert = require("node:assert/strict");
const d = require("../src/utils/depotStock");

test("es 'se consigue' solo con ∞ y un colchón", () => {
  assert.equal(d.isCounted({ stockUnlimited: true, depotBuffer: 10 }), true);
  assert.equal(d.isCounted({ stockUnlimited: true, depotBuffer: 0 }), true);
  assert.equal(d.isCounted({ stockUnlimited: true, depotBuffer: null }), false);
  assert.equal(d.isCounted({ stockUnlimited: false, depotBuffer: 10 }), false);
  assert.equal(d.isPlainUnlimited({ stockUnlimited: true, depotBuffer: null }), true);
  assert.equal(d.isPlainUnlimited({ stockUnlimited: true, depotBuffer: 10 }), false);
});

test("lo que llega del panel", () => {
  assert.deepEqual(d.parseDepotBuffer(undefined), { value: undefined });
  for (const off of [null, "", "null", false, "false"]) assert.deepEqual(d.parseDepotBuffer(off), { value: null });
  assert.deepEqual(d.parseDepotBuffer(true), { value: 10 });
  assert.deepEqual(d.parseDepotBuffer("15"), { value: 15 });
  assert.deepEqual(d.parseDepotBuffer(0), { value: 0 });
  for (const bad of ["-1", "2.5", "abc", 1000]) assert.match(d.parseDepotBuffer(bad).error, /colchón/);
});

test("sin ∞ no queda 'se consigue'; sin pedido se conserva el que había", () => {
  assert.equal(d.depotBufferAfter({ unlimitedAfter: false, asked: 10, current: 10 }), null);
  assert.equal(d.depotBufferAfter({ unlimitedAfter: true, asked: undefined, current: 12 }), 12);
  assert.equal(d.depotBufferAfter({ unlimitedAfter: true, asked: null, current: 12 }), null);
  assert.equal(d.depotBufferAfter({ unlimitedAfter: true, asked: 10, current: null }), 10);
});
