// Tests de los textos del panel de Mercado Libre. Correr con: npm test (desde frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountStatus, poolStatus, numbersMatch, cycleKind, parseStockNumber, since, matchSource, filterMissing, aiSearchText } from "./mlTexts.js";

test("estado de la cuenta", () => {
  assert.equal(accountStatus("CONECTADA").tone, "ok");
  assert.equal(accountStatus("RECONECTAR").tone, "bad");
  assert.equal(accountStatus(undefined).text, "Sin conectar");
});

test("estado de un pozo", () => {
  assert.equal(poolStatus({ productId: null }).text, "Sin vincular");
  assert.equal(poolStatus({ productId: 1, status: "OK", active: false }).text, "Vinculado (sin activar)");
  assert.equal(poolStatus({ productId: 1, status: "OK", active: true }).text, "Compartiendo stock");
  assert.equal(poolStatus({ productId: 1, status: "REVISAR", active: true }).tone, "bad");
  assert.equal(poolStatus({ productId: 1, status: "CERRADO", active: true }).text, "Publicación cerrada");
});

test("los números coinciden o no", () => {
  assert.equal(numbersMatch({ unit: { qty: 5 }, mlQty: 5 }), true);
  assert.equal(numbersMatch({ unit: { qty: 5 }, mlQty: 4 }), false);
  assert.equal(numbersMatch({ unit: { qty: 5, stockUnlimited: true }, mlQty: 4 }), null);
  assert.equal(numbersMatch({ unit: null, mlQty: 4 }), null);
});

test("bitácora", () => {
  assert.equal(cycleKind("ESCRIBE"), "Escrito en Mercado Libre");
  assert.equal(cycleKind("NUEVO"), "NUEVO");
});

test("número de stock escrito a mano", () => {
  assert.equal(parseStockNumber("12"), 12);
  assert.equal(parseStockNumber(" 0 "), 0);
  for (const bad of ["", "-1", "3.5", "abc", "100000", null]) assert.equal(parseStockNumber(bad), null);
});

test("hace cuánto", () => {
  const now = new Date("2026-11-20T15:00:00Z");
  assert.equal(since(null, now), "nunca");
  assert.equal(since(new Date("2026-11-20T14:59:30Z"), now), "recién");
  assert.equal(since(new Date("2026-11-20T14:55:00Z"), now), "hace 5 min");
  assert.equal(since(new Date("2026-11-20T12:00:00Z"), now), "hace 3 h");
  assert.equal(since(new Date("2026-11-15T15:00:00Z"), now), "hace 5 días");
});

test("en la página y no en Mercado Libre: de dónde sale cada sugerencia", () => {
  assert.equal(matchSource({ by: "sku" }).text, "Mismo SKU");
  assert.equal(matchSource({ by: "ia", confidence: "alta" }).tone, "ai");
  assert.equal(matchSource({ by: "ia", confidence: "media" }).text, "La IA cree que puede ser");
  assert.equal(matchSource({ by: "titulo" }).text, "Título parecido");
});

test("en la página y no en Mercado Libre: filtros", () => {
  const products = [
    { productId: 1, name: "Parlante Flip", sku: "FL6", qty: 3, candidates: [{ listings: [{ title: "Parlante JBL" }] }] },
    { productId: 2, name: "Cable USB", qty: 0, candidates: [] },
    { productId: 3, name: "Servicio", qty: 0, stockUnlimited: true, candidates: [] },
  ];
  const ids = (opts) => filterMissing(products, opts).map((p) => p.productId);
  assert.deepEqual(ids({}), [1, 2, 3]);
  assert.deepEqual(ids({ filter: "parecido" }), [1]);
  assert.deepEqual(ids({ filter: "sin" }), [2, 3]);
  assert.deepEqual(ids({ withStock: true }), [1, 3]);
  assert.deepEqual(ids({ q: "jbl" }), [1], "busca también en el título de la publicación sugerida");
  assert.deepEqual(ids({ q: " fl6 " }), [1]);
  assert.deepEqual(filterMissing(null), []);
});

test("en la página y no en Mercado Libre: estado de la búsqueda con IA", () => {
  assert.equal(aiSearchText(null), null);
  assert.match(aiSearchText({ available: false }), /clave/);
  assert.equal(aiSearchText({ available: true, running: true, done: 30, total: 65 }), "Buscando con IA… 30 de 65 productos");
  assert.match(aiSearchText({ available: true, error: "La IA está saturada" }), /se cortó: La IA está saturada/);
  assert.equal(aiSearchText({ available: true }), null);
  assert.equal(aiSearchText({ available: true, finishedAt: "x", total: 10, found: 1, remaining: 0 }), "La IA revisó 10 productos: 1 con una publicación parecida.");
  assert.match(aiSearchText({ available: true, finishedAt: "x", total: 300, found: 4, remaining: 20 }), /Quedan 20 por revisar/);
  assert.equal(aiSearchText({ available: true, finishedAt: "x", total: 0 }), "No había productos nuevos para revisar.");
});
