// Ventas de Mercado Libre en Órdenes (07/12/2026): textos de la venta y la plata.
// Funciones puras, con tests en mlSales.test.js.

const STATUS = {
  paid: { text: "Pagada", tone: "green" },
  cancelled: { text: "Cancelada", tone: "red" },
  payment_required: { text: "Esperando el pago", tone: "amber" },
  payment_in_process: { text: "Pago en proceso", tone: "amber" },
  partially_paid: { text: "Pago parcial", tone: "amber" },
  partially_refunded: { text: "Devuelta en parte", tone: "amber" },
  pending_cancel: { text: "Cancelándose", tone: "amber" },
  confirmed: { text: "Confirmada", tone: "slate" },
  invalid: { text: "Inválida", tone: "red" },
};
export function saleStatus(status) {
  return STATUS[status] || { text: status || "Sin estado", tone: "slate" };
}

const SHIP_STATUS = {
  pending: "Pendiente", handling: "Preparando", ready_to_ship: "Lista para despachar", shipped: "En camino",
  delivered: "Entregada", not_delivered: "No entregada", cancelled: "Envío cancelado",
};
const LOGISTIC = {
  fulfillment: "Full", self_service: "Flex", cross_docking: "Colecta", xd_drop_off: "Punto de despacho",
  drop_off: "Correo", custom: "Envío a acordar", not_specified: "A acordar",
};
// Dentro de "lista para despachar", en qué paso está (substatus de Mercado Libre).
const SHIP_STEP = {
  ready_to_print: "Lista para imprimir la etiqueta", printed: "Etiqueta impresa", invoice_pending: "Falta la factura",
  dropped_off: "Ya despachada", picked_up: "Ya la retiraron", in_hub: "Ya despachada (en el centro)", in_packing_list: "Ya despachada",
  in_warehouse: "En el depósito de Mercado Libre", waiting_for_carrier_authorization: "Esperando al correo",
};
// Ya salió de tus manos: no se imprime más la etiqueta.
const HANDED = new Set(["dropped_off", "picked_up", "in_hub", "in_packing_list", "in_warehouse"]);
/** ¿Todavía se puede imprimir la etiqueta de Mercado Libre? */
export function canPrintLabel(sale) {
  const s = sale?.shipping;
  if (!sale?.shippingId) return false;
  if (!s) return true; // todavía no se sabe: se deja probar
  return ["ready_to_ship", "handling", "pending"].includes(s.status) && !HANDED.has(s.substatus);
}
// "Flex · Lista para despachar"; sin envío de Mercado Libre: "Entrega a acordar".
export function shippingText(sale) {
  if (!sale?.shippingId) return "Entrega a acordar";
  const s = sale.shipping;
  if (!s) return sale.detailsError ? "Envío: no se pudo consultar" : "Envío: consultando…";
  const state = (s.status === "ready_to_ship" && SHIP_STEP[s.substatus]) || SHIP_STATUS[s.status] || s.status;
  return [LOGISTIC[s.logisticType] || s.logisticType, state].filter(Boolean).join(" · ") || "Envío de Mercado Libre";
}

const METHOD = { account_money: "Dinero en cuenta", visa: "Visa", master: "Mastercard", amex: "American Express", debvisa: "Visa débito", debmaster: "Mastercard débito", naranja: "Naranja", cabal: "Cabal", debcabal: "Cabal débito", consumer_credits: "Mercado Crédito" };
export function paymentText(sale) {
  const p = (sale?.payments || []).find((x) => x.status === "approved") || (sale?.payments || [])[0];
  if (!p) return "—";
  const name = METHOD[p.method] || p.method || "Pago";
  return p.installments > 1 ? `${name} · ${p.installments} cuotas` : name;
}

// El comprador: nombre si Mercado Libre lo da, si no el apodo.
export function buyerText(sale) {
  // Mercado Libre muchas veces no da el nombre: sirve el de quien recibe el envío.
  return sale?.buyerName || sale?.shipping?.receiver || sale?.buyerNickname || "Comprador de Mercado Libre";
}

// (09/12/2026) Acá estaban saleMatches, saleRange y mergeRows, para intercalar las ventas con los pedidos de la web
// en Todos los pedidos. Desde que las ventas de Mercado Libre tienen su pestaña no se usan: están en el historial de git.

// Las que no suman en el Dashboard (14/12/2026): el link del Dashboard a Órdenes con el período, y el texto del período
// en el cartel de Órdenes. Días AAAA-MM-DD (los del Dashboard).
export function uncountedLink(dateFrom, dateTo) {
  const q = new URLSearchParams({ tab: "mercadolibre", sinContar: "1" });
  if (dateFrom) q.set("desde", dateFrom);
  if (dateTo) q.set("hasta", dateTo);
  return `/admin/ordenes?${q.toString()}`;
}
const dayText = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || "") ? d.split("-").reverse().join("/") : null);
export function uncountedRange({ dateFrom, dateTo } = {}) {
  const f = dayText(dateFrom); const t = dayText(dateTo);
  return f && t ? ` del ${f} al ${t}` : f ? ` desde el ${f}` : t ? ` hasta el ${t}` : "";
}

// La plata de una venta: lo que se sabe y lo que falta. cost/profit solo si TODAS las líneas están vinculadas
// con un producto de la web que tiene costo en pesos. Desde el 14/12/2026 en Flex también se resta lo de la moto
// (moneyView.deliveryCost, lo arma el backend: 0 si no es Flex o va en otra venta del paquete; null si falta la zona).
export function saleMoney(sale) {
  const items = sale?.items || [];
  const linked = items.length > 0 && items.every((it) => it.product);
  // El costo guardado en la venta (el del día en que se supo); si todavía no se guardó, el del producto hoy.
  const costOf = (it) => (it.cost != null ? it.cost : it.product && it.product.cost != null && (it.product.currency || "ARS") === "ARS" ? it.product.cost : null);
  const withCost = items.length > 0 && items.every((it) => costOf(it) != null);
  const cost = withCost ? Math.round(items.reduce((s, it) => s + costOf(it) * it.quantity, 0) * 100) / 100 : null;
  const net = sale?.netPending ? null : sale?.net ?? null;
  const mv = sale?.moneyView || {};
  const delivery = mv.deliveryCost === undefined ? 0 : mv.deliveryCost;
  return {
    linked, cost, net, delivery,
    // Antes (hasta el 14/12/2026): net − cost
    profit: cost != null && net != null && delivery != null && sale.status !== "cancelled" ? Math.round((net - cost - delivery) * 100) / 100 : null,
    missing: !items.length ? null : !linked ? "Hay productos sin vincular con la web: no se puede saber el costo." : !withCost ? "Algún producto vinculado no tiene costo cargado en pesos."
      : delivery == null ? "Falta el gasto de la moto: elegí la zona arriba." : null,
  };
}
