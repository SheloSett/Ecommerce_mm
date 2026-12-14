import { test } from "node:test";
import assert from "node:assert/strict";
import { canPrintLabel, saleStatus, saleBadge, returnText, returnAsk, shippingText, paymentText, buyerText, saleMoney, uncountedLink, uncountedRange } from "./mlSales.js";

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

// Devoluciones (14/12/2026): la devuelta cuenta lo que dejó menos lo que no volvió bien; hasta revisar, como si todo hubiera llegado bien
test("devuelta: la etiqueta, en qué está y la plata (costo solo de lo que no volvió bien)", () => {
  const ret = (extra) => ({ comesBack: true, shipmentStatus: "delivered", pending: true, check: null, lines: [{ index: 0, back: 7, lost: null }], ...extra });
  const sale = (r) => ({ status: "cancelled", net: 4960.06, netPending: false, items: [{ quantity: 7, cost: 500, product: { id: 218 } }], moneyView: { deliveryCost: 4500 }, ret: r });
  assert.deepEqual(saleBadge(sale(ret())), { text: "Devuelta", tone: "amber" });
  assert.deepEqual(saleBadge({ status: "cancelled" }), { text: "Cancelada", tone: "red" });
  assert.equal(returnText(ret()), "Vuelve el producto: ya llegó.");
  assert.match(returnText(ret({ comesBack: false })), /se quedó con el producto/);
  assert.match(returnText(ret({ comesBack: null, error: "falla 500" })), /No se pudo leer la devolución.*falla 500/);
  assert.equal(returnText(ret({ comesBack: null })), "Leyendo la devolución en Mercado Libre…");
  // Sin revisar: como si todo hubiera llegado bien (igual que el Dashboard), y lo dice
  let m = saleMoney(sale(ret()));
  assert.deepEqual([m.cost, m.profit], [0, 460.06]);
  assert.match(m.missing, /como si todo hubiera llegado bien/);
  // Todavía no se sabe si vuelve: no se inventa
  m = saleMoney(sale(ret({ comesBack: null, lines: [{ index: 0, back: 7, lost: null }] })));
  assert.deepEqual([m.cost, m.profit], [null, null]);
  assert.match(m.missing, /no se sabe si vuelve/);
  // Revisada: se perdieron 2 de 7
  m = saleMoney(sale(ret({ lines: [{ index: 0, back: 7, lost: 2 }] })));
  assert.deepEqual([m.cost, m.profit, m.missing], [1000, -539.94, null]);
  // Llegó todo bien: aunque el producto no tenga costo, no se pierde nada
  m = saleMoney({ ...sale(ret({ lines: [{ index: 0, back: 7, lost: 0 }] })), items: [{ quantity: 7, product: null }] });
  assert.deepEqual([m.cost, m.profit], [0, 460.06]);
  // Una cancelada antes de salir no tiene ganancia
  assert.equal(saleMoney({ ...sale(null), net: 0 }).profit, null);
});

test("«¿Llegó bien?»: si ya llegó no dice «cuando llegue»; si no se suma nada, dice para qué contestar", () => {
  const add = [{ index: 0, add: true }];
  const no = [{ index: 0, add: false, why: "x" }];
  assert.equal(returnAsk({ shipmentStatus: "delivered", plan: add }), "Revisalo y contá cuántos llegaron bien: eso vuelve al stock. Lo que no llegó bien no se suma.");
  assert.match(returnAsk({ shipmentStatus: "shipped", plan: add }), /^Cuando llegue, revisalo/);
  assert.match(returnAsk({ shipmentStatus: "delivered", plan: no }), /^Revisalo .*Al stock no se suma nada .*se resta de la ganancia./);
});
