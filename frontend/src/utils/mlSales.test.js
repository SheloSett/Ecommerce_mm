import { test } from "node:test";
import assert from "node:assert/strict";
import { canPrintLabel, saleStatus, shippingText, paymentText, buyerText, saleMatches, saleRange, mergeRows, saleMoney } from "./mlSales.js";

test("textos de una venta de Mercado Libre", () => {
  assert.equal(saleStatus("paid").text, "Pagada");
  assert.equal(saleStatus("raro").text, "raro");
  assert.equal(shippingText({ shippingId: null }), "Entrega a acordar");
  assert.equal(shippingText({ shippingId: "1", shipping: { logisticType: "self_service", status: "ready_to_ship" } }), "Flex · Lista para despachar");
  assert.equal(shippingText({ shippingId: "1", shipping: null, detailsError: "x" }), "Envío: no se pudo consultar");
  assert.equal(shippingText({ shippingId: "1", shipping: null }), "Envío: consultando…");
  assert.equal(paymentText({ payments: [{ status: "approved", method: "visa", installments: 3 }] }), "Visa · 3 cuotas");
  assert.equal(paymentText({ payments: [] }), "—");
  assert.equal(buyerText({ buyerNickname: "JUAN1" }), "JUAN1");
});

test("una venta ya despachada lo dice y no ofrece la etiqueta", () => {
  const sale = (shipping) => ({ shippingId: "1", shipping });
  assert.equal(shippingText(sale({ logisticType: "xd_drop_off", status: "ready_to_ship", substatus: "dropped_off" })), "Punto de despacho · Ya despachada");
  assert.equal(shippingText(sale({ logisticType: "xd_drop_off", status: "ready_to_ship", substatus: "ready_to_print" })), "Punto de despacho · Lista para imprimir la etiqueta");
  assert.equal(canPrintLabel(sale({ status: "ready_to_ship", substatus: "ready_to_print" })), true);
  assert.equal(canPrintLabel(sale({ status: "ready_to_ship", substatus: "dropped_off" })), false);
  assert.equal(canPrintLabel(sale({ status: "shipped" })), false);
  assert.equal(canPrintLabel(sale(null)), true);
  assert.equal(canPrintLabel({ shippingId: null }), false);
});

test("con qué filtros de Órdenes se ven", () => {
  assert.equal(saleMatches({ status: "paid" }, {}), true);
  assert.equal(saleMatches({ status: "paid" }, { status: "APPROVED" }), true);
  assert.equal(saleMatches({ status: "cancelled" }, { status: "APPROVED" }), false);
  assert.equal(saleMatches({ status: "cancelled" }, { status: "CANCELLED" }), true);
  assert.equal(saleMatches({ status: "paid" }, { status: "PENDING" }), false);
  assert.equal(saleMatches({ status: "paid" }, { customerType: "MAYORISTA" }), false);
});

test("entre qué fechas van las ventas de cada página", () => {
  const page = [{ createdAt: "2026-12-07T10:00:00Z" }, { createdAt: "2026-12-05T10:00:00Z" }];
  assert.deepEqual(saleRange(page, { page: 1, totalPages: 1 }), { from: undefined, to: undefined });
  assert.deepEqual(saleRange(page, { page: 1, totalPages: 3 }), { from: "2026-12-05T10:00:00Z", to: undefined });
  assert.deepEqual(saleRange(page, { page: 2, totalPages: 3, prevEdge: "2026-12-08T00:00:00Z" }), { from: "2026-12-05T10:00:00Z", to: "2026-12-08T00:00:00Z" });
  assert.deepEqual(saleRange(page, { page: 3, totalPages: 3 }), { from: undefined, to: "2026-12-07T10:00:00Z" });
  assert.deepEqual(saleRange([], { page: 1, totalPages: 0 }), { from: undefined, to: undefined });
  const asc = [...page].reverse();
  assert.deepEqual(saleRange(asc, { page: 1, totalPages: 2, sort: "asc" }), { from: undefined, to: "2026-12-07T10:00:00Z" });
});

test("pedidos y ventas intercalados por fecha", () => {
  const rows = mergeRows([{ id: 1, createdAt: "2026-12-07T10:00:00Z" }, { id: 2, createdAt: "2026-12-05T10:00:00Z" }], [{ orderId: "A", dateCreated: "2026-12-06T10:00:00Z" }]);
  assert.deepEqual(rows.map((r) => r.order?.id || r.sale.orderId), [1, "A", 2]);
  assert.deepEqual(mergeRows([{ id: 1, createdAt: "2026-12-07T10:00:00Z" }], [{ orderId: "A", dateCreated: "2026-12-06T10:00:00Z" }], "asc").map((r) => r.order?.id || r.sale.orderId), ["A", 1]);
});

test("la plata: ganancia solo con todo vinculado y con costo", () => {
  const sale = { status: "paid", net: 40000, netPending: false, items: [{ quantity: 2, product: { cost: 5000, currency: "ARS" } }] };
  assert.deepEqual(saleMoney(sale), { linked: true, cost: 10000, net: 40000, profit: 30000, missing: null });
  assert.equal(saleMoney({ ...sale, items: [{ quantity: 1, product: null }] }).profit, null);
  assert.match(saleMoney({ ...sale, items: [{ quantity: 1, product: null }] }).missing, /sin vincular/);
  assert.match(saleMoney({ ...sale, items: [{ quantity: 1, product: { cost: null } }] }).missing, /no tiene costo/);
  assert.equal(saleMoney({ ...sale, netPending: true }).profit, null, "sin el envío todavía no se sabe");
  assert.equal(saleMoney({ ...sale, status: "cancelled", net: 0 }).profit, null);
});
