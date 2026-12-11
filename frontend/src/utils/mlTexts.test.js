// Tests de los textos del panel de Mercado Libre. Correr con: npm test (desde frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountStatus, poolStatus, numbersMatch, cycleKind, parseStockNumber, since, matchSource, filterMissing, aiSearchText, parsePrice, measureNumber, measureText, packageRoundingHint, publishPayload, feeText, canRelist, listingStateText } from "./mlTexts.js";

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
  assert.equal(numbersMatch({ unit: { qty: 47 }, mlQty: 9, unitsPerSale: 5 }), true, "47 sueltos son 9 packs de 5");
  assert.equal(numbersMatch({ unit: { qty: 47 }, mlQty: 10, unitsPerSale: 5 }), false);
  assert.equal(numbersMatch({ unit: { qty: 47 }, mlQty: 9, unitsPerSale: 5, assorted: true }), null);
  // "Se consigue del proveedor": depósito + colchón (y el depósito en negativo cuenta 0)
  assert.equal(numbersMatch({ unit: { qty: 3, stockUnlimited: true, depotBuffer: 10 }, mlQty: 13 }), true);
  assert.equal(numbersMatch({ unit: { qty: 3, stockUnlimited: true, depotBuffer: 10 }, mlQty: 3 }), false);
  assert.equal(numbersMatch({ unit: { qty: -2, stockUnlimited: true, depotBuffer: 10 }, mlQty: 10 }), true);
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

test("publicar: precio como lo escribe una persona", () => {
  assert.equal(parsePrice("32.999,50"), 32999.5);
  assert.equal(parsePrice("$ 32.999"), 32999);
  assert.equal(parsePrice("32999.5"), 32999.5);
  assert.equal(parsePrice("1.234.567"), 1234567);
  assert.equal(parsePrice("12,345"), null);
  assert.equal(parsePrice("0"), null);
  assert.equal(parsePrice("abc"), null);
  assert.equal(parsePrice(""), null);
});

test("publicar: medidas del paquete y lo que se manda", () => {
  assert.equal(measureNumber("12.5 cm"), "12.5");
  assert.equal(measureNumber("3,5 cm"), "3.5");
  assert.equal(packageRoundingHint("3,5", "cm"), "Mercado Libre recibirá 4 cm.");
  assert.equal(packageRoundingHint("3.001", "cm"), "Mercado Libre recibirá 4 cm.");
  assert.equal(packageRoundingHint("3,0", "cm"), "");
  assert.equal(measureText("12,5", "cm"), "12.5 cm");
  assert.equal(measureText("0", "g"), "");
  const p = publishPayload({
    category: "MLA1", title: " Título ", description: "d", price: "1.000", variantAttribute: "COLOR",
    own: { BRAND: "X", MODEL: " ", SELLER_PACKAGE_LENGTH: "12", SELLER_PACKAGE_WIDTH: "7", SELLER_PACKAGE_HEIGHT: "", SELLER_PACKAGE_WEIGHT: "250" },
    attributes: [{ id: "LINE", value: "LP" }, { id: "OTRA", value: "" }],
    units: [{ variantId: 1, include: true }, { variantId: 2, include: false }, { variantId: 3, include: true, unlimited: true, qty: "5" }],
    photos: [{ url: "a", selected: true }, { url: "b", selected: false }],
    checks: { facts: true },
  });
  assert.deepEqual(p, {
    category: "MLA1", title: "Título", description: "d", price: 1000, variantAttribute: "COLOR",
    attributes: { BRAND: "X", SELLER_PACKAGE_LENGTH: "12 cm", SELLER_PACKAGE_WIDTH: "7 cm", SELLER_PACKAGE_WEIGHT: "250 g", LINE: "LP" },
    units: [{ variantId: 1 }, { variantId: 3, qty: 5 }],
    photos: ["a"],
    checks: { facts: true, photos: false, package: false },
  });
});

test("publicar: texto de la comisión", () => {
  assert.equal(feeText(null), null);
  assert.match(feeText({ fee: 5200, percent: 14, fixed: 1000, net: 24800 }), /se queda con \$5\.200 \(14 % \+ \$1\.000 fijo\): te quedan \$24\.800/);
});

// 01/12/2026: al descartar la última sugerencia, el producto no se va de "Con una publicación parecida"
test("filterMissing: keep deja a la vista un producto que se quedó sin sugerencias", () => {
  const products = [
    { productId: 1, name: "Pendrive 128GB", candidates: [], qty: 0, stockUnlimited: true },
    { productId: 2, name: "Mouse", candidates: [{ poolId: 9, listings: [] }], qty: 3 },
  ];
  assert.deepEqual(filterMissing(products, { filter: "parecido" }).map((p) => p.productId), [2]);
  assert.deepEqual(filterMissing(products, { filter: "parecido", keep: new Set([1]) }).map((p) => p.productId), [1, 2]);
});

test("publicar de nuevo: solo si no queda ninguna viva", () => {
  const pool = (...listings) => ({ listings });
  assert.equal(canRelist(pool({ itemId: "MLA1", status: "closed" })), true);
  assert.equal(canRelist(pool({ itemId: "MLA1", status: "sin_ver" })), true);
  assert.equal(canRelist(pool({ itemId: "MLA1", status: "closed" }, { itemId: "MLA2", status: "paused" })), false);
  assert.equal(canRelist(pool({ itemId: "MLA1", status: "under_review" })), false);
  assert.equal(canRelist(pool({ itemId: "MLA1", status: "closed", variationId: "123" })), false, "colores adentro: a mano");
  assert.equal(canRelist(pool()), false);
  assert.equal(listingStateText("active"), "");
  assert.equal(listingStateText("sin_ver"), "ya no aparece (cerrada o borrada)");
  assert.equal(listingStateText("closed"), "cerrada");
});
