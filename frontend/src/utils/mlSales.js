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
// La etiqueta de la venta en la lista y el detalle (14/12/2026): una cancelada después de salir es una «Devuelta».
export function saleBadge(sale) {
  if (sale?.ret) return sale.ret.comesBack === false ? { text: "Devuelta la plata", tone: "red" } : { text: "Devuelta", tone: "amber" };
  return saleStatus(sale?.status);
}

// ── Devoluciones (14/12/2026) ──
// El envío de vuelta (el de la devolución)
const RET_SHIP = {
  pending: "el comprador todavía no lo despachó", ready_to_ship: "el comprador todavía no lo despachó", handling: "el comprador todavía no lo despachó",
  shipped: "en camino de vuelta", delivered: "ya llegó", not_delivered: "el correo no lo pudo entregar", cancelled: "el envío de vuelta se canceló",
};
/** En qué está la devolución, en una frase. */
export function returnText(ret, sale) {
  if (!ret) return null;
  if (ret.comesBack === null) return ret.error ? `No se pudo leer la devolución en Mercado Libre (${ret.error}). Se vuelve a probar sola.` : "Leyendo la devolución en Mercado Libre…";
  if (ret.comesBack === false) return "El comprador se quedó con el producto (no hay devolución): se pierde su costo.";
  if (ret.shipmentStatus) return `Vuelve el producto: ${RET_SHIP[ret.shipmentStatus] || ret.shipmentStatus}.`;
  if (sale?.shipping?.status === "not_delivered") return "No se pudo entregar: el paquete vuelve por el correo.";
  return "Vuelve el producto.";
}
/**
 * Qué hacer en «¿Llegó bien?», según si ya llegó y si algo se suma al stock. Antes (hasta el 14/12/2026) decía siempre
 * «Cuando llegue, revisalo…» (también con «ya llegó» al lado) y no explicaba para qué contestar si no se suma nada.
 */
export function returnAsk(ret) {
  // Igual que returnText: manda el estado del envío de vuelta; sin envío, el de la devolución
  const arrived = ret?.shipmentStatus ? ret.shipmentStatus === "delivered" : ret?.status === "delivered";
  const adds = (ret?.plan || []).some((l) => l.add);
  const first = arrived ? "Revisalo" : "Cuando llegue, revisalo";
  return adds
    ? `${first} y contá cuántos llegaron bien: eso vuelve al stock. Lo que no llegó bien no se suma.`
    : `${first} y contá cuántos llegaron bien. Al stock no se suma nada (abajo dice por qué), pero lo que no llegó bien se resta de la ganancia.`;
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
// Una devuelta (14/12/2026, sale.ret): el costo es solo el de lo que no volvió bien (ret.lines[].lost). Sin revisar
// «¿Llegó bien?», como si todo hubiera llegado bien (igual que el Dashboard, ver dashboardOf en el servidor); null solo
// si todavía no se sabe si vuelve.
export function saleMoney(sale) {
  const items = sale?.items || [];
  const ret = sale?.ret || null;
  const units = items.map((it, i) => (ret ? ret.lines?.[i]?.lost ?? (ret.comesBack === true ? 0 : null) : it.quantity));
  const unchecked = !!ret && ret.comesBack === true && items.some((_, i) => ret.lines?.[i]?.lost == null);
  const unknown = !!ret && units.some((u) => u == null);
  const counts = (i) => units[i] == null || units[i] > 0;
  const linked = items.length > 0 && items.every((it, i) => it.product || !counts(i));
  // El costo guardado en la venta (el del día en que se supo); si todavía no se guardó, el del producto hoy.
  const costOf = (it) => (it.cost != null ? it.cost : it.product && it.product.cost != null && (it.product.currency || "ARS") === "ARS" ? it.product.cost : null);
  const withCost = items.length > 0 && items.every((it, i) => costOf(it) != null || !counts(i));
  const cost = withCost && !unknown ? Math.round(items.reduce((s, it, i) => s + (units[i] ? costOf(it) * units[i] : 0), 0) * 100) / 100 : null;
  const net = sale?.netPending ? null : sale?.net ?? null;
  const mv = sale?.moneyView || {};
  const delivery = mv.deliveryCost === undefined ? 0 : mv.deliveryCost;
  return {
    linked, cost, net, delivery,
    // Antes (hasta el 14/12/2026): net − cost
    profit: cost != null && net != null && delivery != null && (sale.status !== "cancelled" || !!ret) ? Math.round((net - cost - delivery) * 100) / 100 : null,
    missing: !items.length ? null : unknown ? (ret.comesBack === null ? "Todavía no se sabe si vuelve el producto (se lee de Mercado Libre)." : "Falta revisar si llegó bien la devolución (arriba).") : !linked ? "Hay productos sin vincular con la web: no se puede saber el costo." : !withCost ? "Algún producto vinculado no tiene costo cargado en pesos."
      : delivery == null ? "Falta el gasto de la moto: elegí la zona arriba."
      : unchecked ? "Por ahora cuenta como si todo hubiera llegado bien. Si algo no llegó bien, contestalo arriba y se resta." : null,
  };
}
