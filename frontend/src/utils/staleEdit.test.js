import { test } from "node:test";
import assert from "node:assert/strict";
import {
  changedFields, pickChanged, variantStockTotalOf, mergeFreshProduct,
  productQuickValues, variantQuickValues, quickProductPayload, quickVariantPayload, afterQuickSave, withCounted,
  customerEditValues, customerEditPayload,
} from "./staleEdit.js";

test("changedFields: vacío/null/undefined son lo mismo y los precios se comparan como número", () => {
  const base = { a: null, b: "1500", c: "x", d: "007" };
  const cur = { a: "", b: "1500.00", c: " x ", d: "7" };
  assert.deepEqual(changedFields(base, cur, ["a", "b", "c", "d"], { numeric: ["b"] }), ["d"]);
  assert.deepEqual(pickChanged({ a: "1" }, { a: "2", b: "3" }, ["a", "b"]), { a: "2", b: "3" });
});

test("variantStockTotalOf: suma, ilimitada = -1, sin variantes = null", () => {
  assert.equal(variantStockTotalOf([]), null);
  assert.equal(variantStockTotalOf([{ stock: 2 }, { stock: 3 }]), 5);
  assert.equal(variantStockTotalOf([{ stock: 2 }, { stock: 0, stockUnlimited: true }]), -1);
  assert.equal(variantStockTotalOf([{ stock: 2, active: false }]), null);
});

test("mergeFreshProduct: toma lo leído y conserva lo que solo trae el listado", () => {
  const row = { id: 1, salePrice: 900, totalSold: 7, stockCapital: 10, _count: { variants: 0 }, variantStockTotal: null };
  const fresh = { id: 1, salePrice: null, price: 1000, variants: [{ stock: 4, active: true }], attributes: [{}] };
  const m = mergeFreshProduct(row, fresh);
  assert.equal(m.salePrice, null);
  assert.equal(m.totalSold, 7);
  assert.equal(m._count.variants, 1);
  assert.equal(m.variantStockTotal, 4);
  assert.equal(m.variants, undefined);
  assert.equal(m.attributes, undefined);
});

test("quickProductPayload: sin tocar nada no manda nada (no revive una oferta vieja)", () => {
  const vals = productQuickValues({ price: 1000, salePrice: 900, wholesalePrice: 800, stock: 5, cost: 500, sku: "A" });
  assert.deepEqual(quickProductPayload(vals), {});
});

test("quickProductPayload: solo el precio cambiado; borrar la oferta manda null", () => {
  const vals = productQuickValues({ price: 1000, salePrice: 900, wholesalePrice: 800, stock: 5, cost: 500 });
  assert.deepEqual(quickProductPayload({ ...vals, price: "1100" }), { price: "1100" });
  assert.deepEqual(quickProductPayload({ ...vals, salePrice: "" }), { salePrice: null });
  // "1000.00" es el mismo precio
  assert.deepEqual(quickProductPayload({ ...vals, price: "1000.00" }), {});
});

test("quickProductPayload: el stock va con la base que se mostró; costo vacío no se manda", () => {
  const vals = productQuickValues({ price: 1000, stock: 5, cost: 500 });
  assert.deepEqual(quickProductPayload({ ...vals, stock: "8" }), { stock: 8, stockBase: 5 });
  assert.deepEqual(quickProductPayload({ ...vals, cost: "" }), {});
  assert.deepEqual(quickProductPayload({ ...vals, stockUnlimited: true }), { stockUnlimited: true, stock: 0, stockBase: 5 });
});

test("quickVariantPayload: solo lo cambiado, vacío = null (usa el del producto)", () => {
  const vals = variantQuickValues({ price: null, salePrice: 50, wholesalePrice: 40, stock: 3, sku: "V1", visibility: "AMBOS" });
  assert.deepEqual(quickVariantPayload(vals), {});
  assert.deepEqual(quickVariantPayload({ ...vals, salePrice: "" }), { salePrice: null });
  assert.deepEqual(quickVariantPayload({ ...vals, price: "70", stock: "1" }), { price: "70", stock: 1, stockBase: 3 });
  assert.deepEqual(quickVariantPayload({ ...vals, sku: "" }), { sku: "" });
});

test("afterQuickSave: lo guardado es la nueva base (no repite la diferencia de stock)", () => {
  const vals = { ...productQuickValues({ price: 1000, salePrice: 900, stock: 5 }), stock: "8" };
  const after = afterQuickSave(vals, { price: 1000, salePrice: null, stock: 8 });
  assert.equal(after.stock, "8");
  assert.equal(after.stockBase, "8");
  assert.equal(after.salePrice, ""); // la oferta que terminó por otro lado se ve como quedó
  assert.deepEqual(quickProductPayload(after), {});
  const v = { ...variantQuickValues({ stock: 2, visibility: "MAYORISTA" }) };
  assert.equal(afterQuickSave(v, { stock: 4 }, "variant").visibility, "MAYORISTA");
});

test("afterQuickSave: lo escrito mientras se guardaba no se pisa y va en el próximo guardado", () => {
  // Se guardó el precio 1100 con el stock en 5; mientras tanto se escribió la oferta 950 y el stock 6
  const sent = { ...productQuickValues({ price: 1000, salePrice: null, stock: 5 }), price: "1100" };
  const now = { ...sent, salePrice: "950", stock: "6" };
  // El servidor devuelve stock 3 (entraron dos ventas en el medio)
  const after = afterQuickSave(now, { price: 1100, salePrice: null, stock: 3 }, "product", sent);
  assert.equal(after.price, "1100");
  assert.equal(after.salePrice, "950");
  assert.equal(after.stock, "6");
  // +1 sobre lo que se veía al escribirlo (5), no "6 - 3"
  assert.deepEqual(quickProductPayload(after), { salePrice: "950", stock: 6, stockBase: 5 });
  // Sin nada escrito en el medio, queda como antes: todo lo del servidor
  const quiet = afterQuickSave(sent, { price: 1100, salePrice: null, stock: 3 }, "product", sent);
  assert.equal(quiet.stock, "3");
  assert.deepEqual(quickProductPayload(quiet), {});
  // Variante: el stock mandado (4, base 2) y escrito 7 en el medio → la próxima vez +3 sobre 4
  const vSent = { ...variantQuickValues({ stock: 2, cost: 10, visibility: "AMBOS" }), stock: "4" };
  const vAfter = afterQuickSave({ ...vSent, stock: "7" }, { stock: 4, cost: 10 }, "variant", vSent);
  assert.deepEqual(quickVariantPayload(vAfter), { stock: 7, stockBase: 4 });
});

// ── "Se consigue del proveedor" (10/12/2026): ∞ que cuenta lo del depósito ──────────────────────────────
test("depósito: guardar otra cosa no borra lo que hay (antes un ∞ mandaba siempre stock 0)", () => {
  const vals = productQuickValues({ price: 1000, stock: 4, stockUnlimited: true, depotBuffer: 10 });
  assert.equal(vals.counted, true);
  assert.deepEqual(quickProductPayload({ ...vals, price: "1100" }), { price: "1100" });
  assert.deepEqual(quickProductPayload({ ...vals, stock: "9" }), { stock: 9, stockBase: 4 });
  // En negativo (2 vendidos sin tener) y sin tocar: no se manda
  const neg = productQuickValues({ price: 1000, stock: -2, stockUnlimited: true, depotBuffer: 10 });
  assert.deepEqual(quickProductPayload({ ...neg, price: "1100" }), { price: "1100" });
  // Volvió el pedido: se cargan 6 → +8 sobre los -2
  assert.deepEqual(quickProductPayload({ ...neg, stock: "6" }), { stock: 6, stockBase: -2 });
});

test("depósito: marcarlo en un ∞ común arranca vacío y manda el colchón de siempre", () => {
  // El 37 quedó de antes de ponerle ∞: no es lo del depósito
  const vals = productQuickValues({ price: 1000, stock: 37, stockUnlimited: true, depotBuffer: null });
  assert.equal(vals.counted, false);
  const on = withCounted(vals, true);
  assert.equal(on.stock, "");
  assert.deepEqual(quickProductPayload({ ...on, stock: "5" }), { depotBuffer: true, stock: 5, stockBase: 37 });
  // Desmarcarlo vuelve al ∞ común
  const counted = productQuickValues({ price: 1000, stock: 5, stockUnlimited: true, depotBuffer: 10 });
  assert.deepEqual(quickProductPayload(withCounted(counted, false)), { depotBuffer: null, stock: 0, stockBase: 5 });
  // De un stock limitado a "se consigue": lo que había es lo del depósito
  const limited = variantQuickValues({ stock: 8, visibility: "AMBOS" });
  const toDepot = withCounted({ ...limited, stockUnlimited: true }, true);
  assert.equal(toDepot.stock, "8");
  assert.deepEqual(quickVariantPayload(toDepot), { stockUnlimited: true, depotBuffer: true });
  // Limitar uno que contaba el depósito: deja de ser ∞ y lo del depósito pasa a ser el stock
  const v = variantQuickValues({ stock: 3, stockUnlimited: true, depotBuffer: 10, visibility: "AMBOS" });
  assert.deepEqual(quickVariantPayload({ ...v, stockUnlimited: false }), { stockUnlimited: false, depotBuffer: null });
});

test("depósito: después de guardar, lo guardado es la nueva base", () => {
  const vals = withCounted(productQuickValues({ price: 1000, stock: 0, stockUnlimited: true, depotBuffer: null }), true);
  const sent = { ...vals, stock: "5" };
  const after = afterQuickSave(sent, { price: 1000, stock: 5, stockUnlimited: true, depotBuffer: 10 }, "product", sent);
  assert.equal(after.counted, true);
  assert.equal(after.stock, "5");
  assert.deepEqual(quickProductPayload(after), {});
});

test("customerEditPayload: editar el teléfono no manda tipo ni estado", () => {
  const base = customerEditValues({ email: "a@b.c", name: "Ana", phone: "1", type: "MAYORISTA", status: "APPROVED", notes: null });
  assert.deepEqual(customerEditPayload(base, { ...base, phone: "2", password: "" }), { phone: "2" });
  assert.deepEqual(customerEditPayload(base, { ...base, type: "MINORISTA", password: " nueva1 " }), { type: "MINORISTA", password: "nueva1" });
  assert.deepEqual(customerEditPayload(base, { ...base }), {});
});
