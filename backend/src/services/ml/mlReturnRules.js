// Ventas de Mercado Libre canceladas o devueltas (14/12/2026): reglas puras, sin base ni red (con tests).
//
// Pedido del dueño: «si se devuelve la plata hay que restar, y si aparte me cobran el envío de vuelta también; el
// stock tiene que volver», con un botón que pregunta si llegó bien (por producto y cuántos), y la venta resaltada
// hasta revisarla. Lo que se vio en ventas reales (diagnostico-devolucion-ml.js, 14/12/2026):
// - Mercado Libre pasa la venta a "cancelled" y el pago a "refunded", y devuelve la comisión, los impuestos y el envío
//   (charges_details[].amounts.refunded). Si ya se había entregado, la bonificación por envío Flex NO se devuelve: la
//   venta del OTG x7 dejó 4.960,06 (4.990 − créditos y débitos), igual que el «Total» de Mercado Libre.
// - La devolución está en el reclamo (tipo "returns") y en GET /post-purchase/v2/claims/:id/returns: el envío de
//   vuelta, su estado y cuántas unidades vuelven. Lo que costó ese envío está en GET /shipments/:id/costs.
// Antes de esto una venta cancelada quedaba en 0 siempre, y el stock de lo devuelto no volvía.

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (n) => Math.round(n * 100) / 100;
const str = (v, max = 80) => (v == null || v === "" ? null : String(v).slice(0, max));

// El paquete ya salió de las manos de la tienda: en camino, entregado o que no se pudo entregar (vuelve).
const LEFT = new Set(["shipped", "delivered", "not_delivered"]);
const leftHands = (s) => !!s?.shippingId && LEFT.has(s.shipping?.status);
// Cancelada después de salir: queda lo que Mercado Libre no devolvió y el producto vuelve (o se lo quedó el comprador).
const isReturnCase = (s) => s?.status === "cancelled" && leftHands(s);
// Cancelada antes de salir: no deja nada y el producto nunca salió.
const cancelledBefore = (s) => s?.status === "cancelled" && !leftHands(s);

// Pagos con plata devuelta (toda o parte)
const REFUNDISH = new Set(["refunded", "partially_refunded", "charged_back"]);
// Lo que identifica el estado de los pagos: si cambia, se vuelve a leer lo devuelto en Mercado Pago.
const refundKeyOf = (s) => (Array.isArray(s?.payments) ? s.payments : []).map((p) => `${p?.id}:${p?.status}`).sort().join(",");
const hasRefund = (s) => (Array.isArray(s?.payments) ? s.payments : []).some((p) => REFUNDISH.has(p?.status));
// Hay que leer (o volver a leer) lo devuelto: una venta devuelta, o una pagada con plata devuelta, cuyos pagos
// cambiaron desde la última lectura.
const needsRefundRead = (s) => (isReturnCase(s) || (s?.status === "paid" && hasRefund(s))) && s?.money?.refund?.key !== refundKeyOf(s);

/** Lo devuelto de un pago de Mercado Pago: al comprador, y lo que Mercado Libre le devolvió al vendedor (comisión, envío). */
function refundFromPayment(p) {
  let fee = 0;
  let shipping = 0;
  for (const c of Array.isArray(p?.charges_details) ? p.charges_details : []) {
    if (c?.accounts?.from && c.accounts.from !== "collector") continue;
    const back = num(c?.amounts?.refunded);
    if (c?.type === "fee") fee += back;
    else if (c?.type === "shipping") shipping += back;
  }
  return { amount: round(num(p?.transaction_amount_refunded)), fee: round(fee), shipping: round(shipping) };
}
function mergeRefunds(parts) {
  return { amount: round(parts.reduce((a, p) => a + p.amount, 0)), fee: round(parts.reduce((a, p) => a + p.fee, 0)), shipping: round(parts.reduce((a, p) => a + p.shipping, 0)) };
}

/**
 * El envío de vuelta (GET /shipments/:id/costs del envío de la devolución). La tienda lo recibe (receiver); en
 * cost_details figura quién lo pagó. En la devolución del OTG x7 costó 7.490 y lo pagó otro (no figura en el
 * «Total» de Mercado Libre): lo que no pagó otro queda a cargo de la tienda.
 */
function returnShipCost(costs, sellerId) {
  const r = costs?.receiver || {};
  const total = round(num(r.cost));
  const others = (Array.isArray(r.cost_details) ? r.cost_details : []).filter((d) => String(d?.sender_id) !== String(sellerId)).reduce((a, d) => a + num(d?.amount), 0);
  return { total, charged: round(Math.max(0, total - others)) };
}

// Estados finales de una devolución: después de eso no se vuelve a preguntar.
const RETURN_FINAL = new Set(["delivered", "cancelled", "expired", "failed", "closed"]);

/** La devolución (GET /post-purchase/v2/claims/:id/returns) → lo que se guarda. */
function returnFromApi(ret) {
  const ships = Array.isArray(ret?.shipments) ? ret.shipments : [];
  const ship = ships.find((s) => s?.type === "return") || ships[0] || null;
  return {
    id: ret?.id != null ? String(ret.id) : null,
    status: str(ret?.status, 40),
    subtype: str(ret?.subtype, 40),
    money: str(ret?.status_money, 40),
    shipmentId: ship?.shipment_id != null ? String(ship.shipment_id) : null,
    shipmentStatus: str(ship?.status, 40),
    createdAt: str(ret?.date_created, 40),
    closedAt: str(ret?.date_closed, 40),
    lastUpdated: str(ret?.last_updated, 40),
    items: (Array.isArray(ret?.orders) ? ret.orders : []).map((o) => ({
      itemId: str(o?.item_id, 20), variationId: o?.variation_id != null ? String(o.variation_id) : null,
      qty: Math.max(0, Math.round(num(o?.return_quantity))),
    })),
  };
}

/**
 * ¿La mercadería vuelve? true: hay una devolución, o el envío no se pudo entregar o se canceló en camino (vuelve por
 * el mismo correo). false: se entregó y no hay devolución (el comprador se quedó con el producto). null: todavía no se
 * sabe (falta leer la devolución, o falló).
 */
function comesBack(s) {
  if (!isReturnCase(s)) return null;
  const st = s.shipping?.status;
  if (st === "not_delivered" || st === "shipped") return true;
  // Lo último que se supo (si la última lectura falló, se conserva lo de antes; sin nada, no se sabe)
  const r = s.returnInfo;
  if (r?.ret) return true;
  if (r?.none) return false;
  return null;
}

/** Cuántas unidades de la línea i vuelven (de Mercado Libre: packs, no unidades de la web). */
function returnQtyOf(s, i) {
  const it = (Array.isArray(s?.items) ? s.items : [])[i];
  if (!it) return 0;
  const listed = s.returnInfo?.ret?.items || [];
  const hit = listed.find((x) => x.itemId === it.itemId && (x.variationId || null) === (it.variationId || null)) || (listed.length === 1 && s.items.length === 1 ? listed[0] : null);
  return hit ? Math.min(hit.qty, it.quantity) : it.quantity;
}

/**
 * Unidades (de Mercado Libre) que se perdieron en la línea i: no volvieron, o volvieron rotas. null si todavía no se
 * sabe (falta revisar si llegó bien). Para el costo: se pierde lo que no vuelve bien.
 */
function lostOf(s, i) {
  const it = (Array.isArray(s?.items) ? s.items : [])[i];
  if (!it) return 0;
  const back = comesBack(s);
  if (back === null) return null;
  if (back === false) return it.quantity;
  const line = (s.returnInfo?.check?.lines || []).find((l) => l.index === i);
  if (!line) return null;
  const per = Math.max(1, num(line.unitsPerSale) || 1);
  return Math.max(0, it.quantity - line.ok / per);
}

/** Lo que le cobraron a la tienda por el envío de vuelta (0 si lo pagó otro o no hay; null si no se pudo saber). */
function returnChargeOf(s) {
  if (!isReturnCase(s)) return 0;
  const r = s.returnInfo;
  if (!r?.ret?.shipmentId) return 0;
  return r.ret.shipCost ? num(r.ret.shipCost.charged) : null;
}

module.exports = {
  LEFT, leftHands, isReturnCase, cancelledBefore, REFUNDISH, refundKeyOf, hasRefund, needsRefundRead,
  refundFromPayment, mergeRefunds, returnShipCost, RETURN_FINAL, returnFromApi, comesBack, returnQtyOf, lostOf, returnChargeOf,
};
