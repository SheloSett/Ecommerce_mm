import { test } from "node:test";
import assert from "node:assert/strict";
import { sheetRows, stockSheetHtml, mlStockOf } from "./mlStockSheet.js";

const pool = (extra = {}) => ({ productId: 1, active: false, mlQty: null, unit: { name: "CABLE RCA", sku: "RCA1", qty: 188 },
  listings: [{ itemId: "MLA1", title: "Cable Rca Macho", sku: "cable rca", quantity: 96, thumbnail: "https://http2.mlstatic.com/a.jpg" }], ...extra });

test("la hoja para contar: los dos stocks, ordenada por el nombre de la web", () => {
  const rows = sheetRows([pool({ unit: { name: "ZAPATO", qty: 2 } }), pool(), pool({ productId: null, unit: null, listings: [{ itemId: "MLA9", title: "Adaptador", quantity: 5 }] })]);
  assert.deepEqual(rows.map((r) => r.webName || r.title), ["Adaptador", "CABLE RCA", "ZAPATO"]);
  assert.deepEqual([rows[1].mlStock, rows[1].webStock, rows[1].state], [96, 188, "Vinculada, sin activar"]);
  assert.equal(rows[0].state, "Sin vincular");
  assert.equal(rows[0].webStock, null);
  assert.equal(sheetRows([pool({ unit: { name: "X", stockUnlimited: true, qty: 0 } })])[0].webStock, "∞");
  assert.equal(mlStockOf(pool({ mlQty: 7 })), 7, "el número leído por el motor manda");
});

test("la hoja escapa los textos y solo usa fotos de Mercado Libre", () => {
  const html = stockSheetHtml([pool({ unit: { name: "<img src=x onerror=alert(1)>", qty: 1 }, listings: [{ itemId: "MLA1", title: "T", thumbnail: "https://evil.example/x.jpg" }] })], { title: "Vinculadas" });
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("&lt;img src=x"));
  assert.ok(!html.includes("evil.example"));
  assert.match(html, /1 publicación/);
  assert.match(stockSheetHtml([pool()], {}), /http2\.mlstatic\.com\/a\.jpg/);
});
