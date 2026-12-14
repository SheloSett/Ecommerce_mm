import { test } from "node:test";
import assert from "node:assert/strict";
import { canPrintLabel, saleStatus, shippingText, paymentText, buyerText, saleMoney, uncountedLink, uncountedRange } from "./mlSales.js";

test("las que no suman en el Dashboard: el link a Órdenes y el período del cartel", () => {
  assert.equal(uncountedLink("2026-11-01", "2026-11-30"), "/admin/ordenes?tab=mercadolibre&sinContar=1&desde=2026-11-01&hasta=2026-11-30");
  assert.equal(uncountedLink(null, null), "/admin/ordenes?tab=mercadolibre&sinContar=1");
  assert.equal(uncountedRange({ dateFrom: "2026-11-01", dateTo: "2026-11-30" }), " del 01/11/2026 al 30/11/2026");
  assert.equal(uncountedRange({ dateFrom: "2026-01-01", dateTo: "" }), " desde el 01/01/2026");
  assert.equal(uncountedRange({ dateFrom: "basura", dateTo: "" }), "");
});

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

test("la plata: ganancia solo con todo vinculado y con costo", () => {
  const sale = { status: "paid", net: 40000, netPending: false, items: [{ quantity: 2, product: { cost: 5000, currency: "ARS" } }] };
  assert.deepEqual(saleMoney(sale), { linked: true, cost: 10000, net: 40000, delivery: 0, profit: 30000, missing: null });
  assert.equal(saleMoney({ ...sale, items: [{ quantity: 1, product: null }] }).profit, null);
  assert.match(saleMoney({ ...sale, items: [{ quantity: 1, product: null }] }).missing, /sin vincular/);
  assert.match(saleMoney({ ...sale, items: [{ quantity: 1, product: { cost: null } }] }).missing, /no tiene costo/);
  assert.equal(saleMoney({ ...sale, netPending: true }).profit, null, "sin el envío todavía no se sabe");
  assert.equal(saleMoney({ ...sale, status: "cancelled", net: 0 }).profit, null);
});

test("la plata en Flex: se resta lo de la moto; si falta la zona no se inventa la ganancia", () => {
  const sale = { status: "paid", net: 40000, netPending: false, items: [{ quantity: 2, product: { cost: 5000, currency: "ARS" } }] };
  const flex = (deliveryCost) => ({ ...sale, moneyView: { flex: true, deliveryCost } });
  assert.deepEqual([saleMoney(flex(7800)).delivery, saleMoney(flex(7800)).profit, saleMoney(flex(7800)).missing], [7800, 22200, null]);
  assert.deepEqual([saleMoney(flex(null)).profit, saleMoney(flex(null)).cost], [null, 10000]);
  assert.match(saleMoney(flex(null)).missing, /moto/);
  assert.equal(saleMoney(flex(0)).profit, 30000, "va en otra venta del paquete o sin gasto");
  assert.equal(saleMoney({ ...sale, moneyView: { flex: false, deliveryCost: 0 } }).profit, 30000);
});
