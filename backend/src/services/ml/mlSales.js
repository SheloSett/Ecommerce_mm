// Ventas de Mercado Libre en el panel (07/12/2026). Pedido del dueño: ver en la tienda todas las ventas de
// Mercado Libre, con los datos del cliente, de facturación, lo que pagó y lo que deja.
//
// Solo LEE de Mercado Libre y guarda en ml_sales (tabla propia: no son pedidos de la tienda). No toca el
// stock: eso es del motor de stock compartido (mlSync), que ya baja la web cuando una publicación vinculada
// y activa se vende. Tampoco toca el Dashboard ni Caja.
//
// Cuándo se traen: cada 10 minutos (3 si Mercado Libre no está mandando avisos; tick, desde el cron de cada
// minuto), apenas llega un aviso de venta (noteOrder) y con el botón "Actualizar" del panel. Con Mercado Libre
// en Apagado no se consulta nada. Una venta nueva hace que el motor relea su publicación (markSold): así la web
// baja el stock enseguida aunque no lleguen los avisos de Mercado Libre.
const prisma = require("../../lib/prisma");
const api = require("./mlApi");
const mlPublish = require("./mlPublish");
const { makeCtx, brake } = require("./mlSync");
const flex = require("./mlFlexDelivery"); // gasto de la moto en Flex (14/12/2026)
const R = require("./mlReturnRules"); // canceladas y devueltas (14/12/2026)
const returns = require("./mlReturns");
const JSZip = require("jszip"); // el .zip de las etiquetas, como el que baja Mercado Libre (09/12/2026)

const FIRST_DAYS = 30;            // la primera vez: los últimos 30 días
const OVERLAP_MS = 60 * 60 * 1000; // después: desde el último cambio visto menos 1 hora
const EVERY_MS = 10 * 60 * 1000;
// Sin avisos de Mercado Libre (ninguno en las últimas 2 horas), las ventas se consultan cada 3 minutos: son las
// que le dicen al motor de stock que relea esa publicación enseguida (ver markSold). Con avisos, cada 10.
const EVERY_MS_NO_WEBHOOK = 3 * 60 * 1000;
const WEBHOOK_FRESH_MS = 2 * 60 * 60 * 1000;
const MAX_PAGES = 20;             // 1000 ventas por pasada
const MAX_DETAILS = 60;           // envíos y facturación por pasada (el resto queda para la siguiente)
// El envío cambia (lista → despachada → en camino → entregada) SIN que cambie la venta, así que no vuelve a
// aparecer en la búsqueda de ventas cambiadas: los envíos que no llegaron a un estado final se vuelven a pedir
// cada media hora, y al abrir el detalle de la venta (07/12/2026: decía "Lista para despachar" una ya despachada).
const SHIP_FINAL = new Set(["delivered", "cancelled", "not_delivered"]);
const RECHECK_MS = 30 * 60 * 1000;
const RECHECK_ON_OPEN_MS = 2 * 60 * 1000;
const RECHECK_DAYS = 30;
// Impuestos que no se pudieron traer de Mercado Pago (o ventas de antes del 11/12/2026): se reintentan cada 15 minutos.
const TAXES_RETRY_MS = 15 * 60 * 1000;
const moving = (row) => !!row.shippingId && row.status !== "cancelled" && !SHIP_FINAL.has(row.shipping?.status);

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (n) => Math.round(n * 100) / 100;
const str = (v, max = 200) => (v == null || v === "" ? null : String(v).slice(0, max));
const date = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };

// ── De lo que manda Mercado Libre a lo que se guarda (funciones puras, con tests) ──

/** La venta (GET /orders/:id o un resultado de /orders/search) → columnas de ml_sales. null si no sirve. */
function saleFromOrder(o) {
  if (!o || typeof o !== "object" || !api.isId("order", String(o.id ?? ""))) return null;
  const created = date(o.date_created);
  if (!created) return null;
  const items = (Array.isArray(o.order_items) ? o.order_items : []).map((it) => {
    const attrs = Array.isArray(it?.item?.variation_attributes) ? it.item.variation_attributes : [];
    return {
      itemId: str(it?.item?.id, 20),
      variationId: it?.item?.variation_id != null ? String(it.item.variation_id) : null,
      title: str(it?.item?.title, 200) || "Producto",
      sku: str(it?.item?.seller_sku ?? it?.item?.seller_custom_field, 60),
      variation: attrs.map((a) => `${a?.name}: ${a?.value_name}`).filter((x) => !x.includes("undefined")).join(" / ").slice(0, 200) || null,
      quantity: Math.max(0, parseInt(it?.quantity, 10) || 0),
      unitPrice: num(it?.unit_price),
      saleFee: num(it?.sale_fee), // por unidad
    };
  });
  const payments = (Array.isArray(o.payments) ? o.payments : []).map((p) => ({
    id: p?.id != null ? String(p.id) : null,
    status: str(p?.status, 40),
    method: str(p?.payment_method_id, 40),
    type: str(p?.payment_type, 40),
    installments: parseInt(p?.installments, 10) || null,
    amount: num(p?.transaction_amount),
    paid: num(p?.total_paid_amount),
    shipping: num(p?.shipping_cost),
    approvedAt: date(p?.date_approved)?.toISOString() || null,
  }));
  const buyerName = [o.buyer?.first_name, o.buyer?.last_name].filter(Boolean).join(" ").trim();
  return {
    orderId: String(o.id),
    packId: o.pack_id != null ? String(o.pack_id) : null,
    status: str(o.status, 40) || "desconocido",
    dateCreated: created,
    dateClosed: date(o.date_closed),
    lastUpdated: date(o.last_updated || o.date_last_updated),
    buyerId: o.buyer?.id != null ? String(o.buyer.id) : null,
    buyerNickname: str(o.buyer?.nickname, 80),
    buyerName: str(buyerName, 120),
    currency: str(o.currency_id, 5) || "ARS",
    total: num(o.total_amount),
    paid: num(o.paid_amount),
    saleFee: round(items.reduce((s, it) => s + it.saleFee * it.quantity, 0)),
    shippingId: o.shipping?.id != null ? String(o.shipping.id) : null,
    items,
    payments,
  };
}

/** El envío, en el formato viejo (receiver_address) o el nuevo (destination). */
function shippingFromShipment(s) {
  if (!s || typeof s !== "object") return null;
  const a = s.receiver_address || s.destination?.shipping_address || {};
  const line = a.address_line || [a.street_name, a.street_number].filter(Boolean).join(" ");
  const place = [a.neighborhood?.name, a.city?.name, a.state?.name].filter(Boolean).join(", ");
  return {
    status: str(s.status, 40),
    substatus: str(s.substatus, 60),
    logisticType: str(s.logistic_type || s.logistic?.type, 40),
    mode: str(s.mode || s.logistic?.mode, 20),
    tracking: str(s.tracking_number, 60),
    trackingMethod: str(s.tracking_method || s.shipping_option?.name, 80),
    receiver: str(a.receiver_name || s.destination?.receiver_name, 120),
    phone: str(a.receiver_phone || s.destination?.receiver_phone, 40),
    address: str([line, place, a.zip_code ? `CP ${a.zip_code}` : null].filter(Boolean).join(" · "), 300),
    // Las partes, para la zona de la moto en Flex (14/12/2026, mlFlexDelivery)
    zip: str(a.zip_code, 12), stateId: str(a.state?.id, 10), stateName: str(a.state?.name, 60),
    city: str(a.city?.name, 80), neighborhood: str(a.neighborhood?.name, 80),
    comment: str(a.comment, 300),
  };
}

/** Lo que paga el vendedor por el envío (GET /shipments/:id/costs). */
function sellerShippingCost(costs) {
  const senders = Array.isArray(costs?.senders) ? costs.senders : [];
  return round(senders.reduce((s, x) => s + num(x?.cost), 0));
}

/** Datos de facturación (GET /orders/:id/billing_info, x-version 2), en los dos formatos que devuelve. */
function billingFromInfo(raw) {
  const b = raw?.buyer?.billing_info || raw?.billing_info;
  if (!b || typeof b !== "object") return null;
  // Formato de lista: additional_info: [{ type: "DOC_NUMBER", value }]
  const extra = Object.fromEntries((Array.isArray(b.additional_info) ? b.additional_info : []).map((x) => [x?.type, x?.value]));
  const a = b.address || {};
  const name = [b.name || extra.FIRST_NAME, b.last_name || extra.LAST_NAME].filter(Boolean).join(" ").trim() || extra.BUSINESS_NAME;
  const address = a.street_name
    ? [[a.street_name, a.street_number].filter(Boolean).join(" "), a.comment, a.city_name, a.state?.name, a.zip_code ? `CP ${a.zip_code}` : null].filter(Boolean).join(" · ")
    : [[extra.STREET_NAME, extra.STREET_NUMBER].filter(Boolean).join(" "), extra.COMMENT, extra.CITY_NAME, extra.STATE_NAME, extra.ZIP_CODE ? `CP ${extra.ZIP_CODE}` : null].filter(Boolean).join(" · ");
  const out = {
    name: str(name, 160),
    docType: str(b.identification?.type || b.doc_type || extra.DOC_TYPE, 20),
    docNumber: str(b.identification?.number || b.doc_number || extra.DOC_NUMBER, 30),
    taxType: str(b.taxes?.taxpayer_type?.description || extra.TAXPAYER_TYPE_ID, 80),
    address: str(address, 300),
  };
  return Object.values(out).some(Boolean) ? out : null;
}

// ── Lo que descuenta Mercado Pago y lo que entra por el envío (11/12/2026) ──
// El dueño comparó «te deja ML» con el «Detalle de cobro» de Mercado Libre: faltaban los impuestos y retenciones
// (créditos y débitos, IIBB) y, en Flex, la plata que entra por el envío (lo que pagó el comprador, o la
// «Bonificación por envío» de Mercado Libre, que además paga créditos y débitos). Con eso da igual que el Total
// de Mercado Libre: probado con 3 ventas reales (13.579,64; 211,09 y un paquete de 3 ventas por 15.969,58).
const DC_LABEL = "Impuesto a los créditos y débitos";
const DC_RATE = 0.006; // ley 25.413: si el pago no deja calcularlo, para la bonificación por envío
const cap = (s) => s.replace(/_/g, " ").replace(/(^|\s)(\p{L})/gu, (_, sp, c) => sp + c.toUpperCase());
function taxLabel(c) {
  const entity = String(c?.metadata?.mov_financial_entity || "");
  const name = String(c?.name || "");
  if (entity === "debitos_creditos" || name.includes("debitos_creditos")) return DC_LABEL;
  if (name.includes("sirtac") || String(c?.metadata?.mov_detail || "").includes("sirtac")) return "Retención IIBB (SIRTAC)";
  const m = `${entity} ${name}`.match(/iibb_([a-z_]+)/);
  if (m) return `Retención IIBB ${cap(m[1])}`;
  return str(name, 80) || "Impuesto";
}

/** Los impuestos y retenciones de un pago de Mercado Pago (charges_details de tipo "tax" a cargo del vendedor). */
function taxesFromPayment(p) {
  const lines = [];
  let dc = 0;
  for (const c of Array.isArray(p?.charges_details) ? p.charges_details : []) {
    if (c?.type !== "tax" || (c.accounts?.from && c.accounts.from !== "collector")) continue;
    const amount = round(num(c.amounts?.original) - num(c.amounts?.refunded));
    if (!amount) continue;
    const label = taxLabel(c);
    lines.push({ label, amount });
    if (label === DC_LABEL) dc += amount;
  }
  return { lines, dc: round(dc), base: num(p?.transaction_amount) };
}

/** Los de todos los pagos de una venta, sumados por renglón. dcRate: créditos y débitos sobre lo cobrado. */
function mergeTaxes(parts) {
  const by = new Map();
  for (const p of parts) for (const l of p.lines) by.set(l.label, round((by.get(l.label) || 0) + l.amount));
  const lines = [...by].map(([label, amount]) => ({ label, amount }));
  const base = parts.reduce((s, p) => s + p.base, 0);
  const dc = parts.reduce((s, p) => s + p.dc, 0);
  return { total: round(lines.reduce((s, l) => s + l.amount, 0)), lines, // redondeado a 0,01 %: cada pago redondea sus centavos (66,23 sobre 11.038,16 es 0,6 %, no 0,60001 %)
    dcRate: base > 0 && dc > 0 ? Math.round((dc / base) * 1e4) / 1e4 : null };
}

/**
 * Envío Flex (logística self_service: lo lleva la tienda), de GET /shipments/:id/costs: lo que pagó el comprador
 * por el envío va para la tienda, y si el envío le salió gratis al comprador, Mercado Libre lo bonifica
 * (receiver.discounts[].promoted_amount). En los otros envíos no entra nada (lo que paga el comprador es de ML).
 */
function flexFromCosts(costs, logisticType) {
  if (logisticType !== "self_service") return { buyerPaid: 0, bonus: 0, flexCharge: 0 };
  const r = costs?.receiver || {};
  return {
    buyerPaid: round(num(r.cost)),
    bonus: round((Array.isArray(r.discounts) ? r.discounts : []).reduce((s, d) => s + num(d?.promoted_amount), 0)),
    flexCharge: round((Array.isArray(costs?.senders) ? costs.senders : []).reduce((s, x) => s + num(x?.charges?.charge_flex), 0)),
  };
}

/** Lo del envío de una venta: lo que entra (Flex) menos lo que paga la tienda. */
function shipMoney(sale) {
  const ship = sale.money?.ship || {};
  const bonus = num(ship.bonus);
  const bonusTax = round(bonus * (sale.money?.taxes?.dcRate ?? DC_RATE));
  const cost = num(sale.shippingCost);
  return { buyerPaid: num(ship.buyerPaid), bonus, bonusTax, flexCharge: num(ship.flexCharge), cost,
    total: round(num(ship.buyerPaid) + bonus - bonusTax - num(ship.flexCharge) - cost) };
}

/**
 * Lo que queda de una venta, igual que el Total del detalle de cobro de Mercado Libre (sin el costo del producto).
 * shipHere: en un paquete el envío es uno solo para varias ventas, y va en una sola (ver shipLeads).
 * Antes (hasta el 11/12/2026): total − comisión − envío a cargo del vendedor, sin impuestos ni lo de Flex.
 */
// Desde el 14/12/2026 con lo devuelto (mlReturnRules): lo que se le devolvió al comprador se resta y lo que Mercado
// Libre le devolvió a la tienda (comisión, envío) se suma; en una devuelta, también el envío de vuelta si lo pagó la
// tienda. Una cancelada antes de salir deja 0 (Mercado Libre devuelve todo). Antes: cualquier cancelada, 0.
// netParts (14/12/2026, para el desglose del Dashboard: «desglosame ahí lo de ML»): las partes de lo que queda, que
// sumadas dan netOf (sold − refunded − fees − taxes + shipping). taxes incluye los créditos y débitos de la bonificación
// Flex; shipping es lo del envío (lo que entra en Flex menos lo que paga la tienda, más lo devuelto, menos el envío de vuelta).
function netParts(sale, { shipHere = true } = {}) {
  if (R.cancelledBefore(sale)) return { sold: 0, refunded: 0, fees: 0, taxes: 0, shipping: 0 };
  const r = sale.money?.refund || {};
  const m = shipMoney(sale);
  return {
    sold: num(sale.total), refunded: num(r.amount), fees: round(num(sale.saleFee) - num(r.fee)),
    taxes: round(num(sale.taxes) + (shipHere ? m.bonusTax : 0)),
    shipping: round((shipHere ? m.buyerPaid + m.bonus - m.flexCharge - m.cost + num(r.shipping) : 0) - num(R.returnChargeOf(sale))),
  };
}
function netOf(sale, opts) {
  const p = netParts(sale, opts);
  return round(p.sold - p.refunded - p.fees - p.taxes + p.shipping);
}
/** Todavía falta algo para saber lo que queda: el envío, lo de Flex, los impuestos, lo devuelto o el envío de vuelta. */
function netPendingOf(sale) {
  if (R.cancelledBefore(sale)) return false;
  if (sale.shippingCost == null || (!!sale.shippingId && !sale.money?.ship) || sale.taxes == null) return true;
  // Lo devuelto sin leer, o leído antes de que cambiara un pago (no se muestra un número viejo como si fuera el final)
  if (R.needsRefundRead(sale)) return true;
  return R.returnChargeOf(sale) == null;
}

// En un paquete, varias ventas comparten un envío: lo del envío va en UNA (la de número más bajo, sin cancelar).
// Antes se contaba en cada venta del paquete.
const cmpId = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
async function shipLeads(rows) {
  const ids = [...new Set(rows.map((r) => r.shippingId).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;
  const all = await prisma.mlSale.findMany({ where: { shippingId: { in: ids } }, select: { orderId: true, shippingId: true, status: true } });
  const by = new Map();
  for (const r of all) by.set(r.shippingId, [...(by.get(r.shippingId) || []), r]);
  for (const [sid, list] of by) {
    const live = list.filter((r) => r.status !== "cancelled");
    const lead = [...(live.length ? live : list)].sort((a, b) => cmpId(String(a.orderId), String(b.orderId)))[0];
    out.set(sid, { lead: lead.orderId, together: list.length });
  }
  return out;
}
const isShipHere = (s, leads) => !s.shippingId || !leads.has(s.shippingId) || leads.get(s.shippingId).lead === s.orderId;

/**
 * Los impuestos de los pagos de la venta, de Mercado Pago, y lo devuelto (14/12/2026: refund, ver mlReturnRules).
 * Antes solo los pagos aprobados: los de una venta devuelta quedan "refunded" y también cuentan.
 */
async function paymentTaxes(token, sale, ctx) {
  const ids = (Array.isArray(sale.payments) ? sale.payments : []).filter((p) => (p?.status === "approved" || R.REFUNDISH.has(p?.status)) && p.id).map((p) => String(p.id));
  if (!ids.length) return { ok: false, error: "La venta no tiene un pago aprobado" };
  const parts = [];
  const refunds = [];
  for (const id of ids) {
    const r = await api.getMpPayment(token, id, { fetchImpl: ctx.fetchImpl });
    if (!r.ok) return { ok: false, error: `Mercado Pago, pago ${id}: ${r.message}`.slice(0, 200), limited: r.kind === "rate_limit" ? r : null };
    parts.push(taxesFromPayment(r.data));
    refunds.push(R.refundFromPayment(r.data));
  }
  return { ok: true, ...mergeTaxes(parts), refund: { ...R.mergeRefunds(refunds), key: R.refundKeyOf(sale) } };
}

// ── El costo de cada venta ──
// Pedido del dueño (07/12/2026): "hoy se vendió y el costo es 1.000; mañana el costo es 1.500: que esta venta
// quede con 1.000". El costo se guarda EN la venta (items[].cost) la primera vez que se sabe: al entrar la
// venta si la publicación ya está vinculada con un producto con costo en pesos, o cuando se vincula después
// (ahí queda el costo de ese día). Una vez guardado no cambia aunque cambie el costo del producto.
function keepCosts(items, oldItems) {
  const old = Array.isArray(oldItems) ? oldItems : [];
  return items.map((it) => {
    const prev = old.find((o) => o.itemId === it.itemId && (o.variationId || null) === (it.variationId || null) && o.cost != null);
    const kept = prev ? { ...it, cost: prev.cost, costAt: prev.costAt || null } : it;
    // Lo que se descontó de un surtido también queda (ver deductAssorted): si no, al volver a traer la venta
    // se perdería y se podría descontar dos veces.
    const done = old.find((o) => o.itemId === it.itemId && (o.variationId || null) === (it.variationId || null) && Array.isArray(o.picked));
    return done ? { ...kept, picked: done.picked, pickedAt: done.pickedAt || null, pickedBy: done.pickedBy || null } : kept;
  });
}
async function freezeCosts(now = new Date()) {
  // También las devueltas (14/12/2026): lo que no vuelve bien se pierde a su costo
  const rows = await prisma.mlSale.findMany({ where: { OR: [{ status: { not: "cancelled" } }, { shippingId: { not: null } }] }, orderBy: { dateCreated: "desc" }, take: 3000 });
  const todo = rows.filter((s) => !R.cancelledBefore(s) && (Array.isArray(s.items) ? s.items : []).some((it) => it.cost == null));
  if (!todo.length) return 0;
  let n = 0;
  for (const s of await attachProducts(todo)) {
    let changed = false;
    const items = s.items.map(({ product, thumbnail, ...it }) => {
      if (it.cost == null && product && product.cost != null && (product.currency || "ARS") === "ARS") {
        changed = true;
        return { ...it, cost: product.cost, costAt: now.toISOString() };
      }
      return it;
    });
    if (changed) { await prisma.mlSale.update({ where: { orderId: s.orderId }, data: { items } }); n++; }
  }
  return n;
}

// ── Traer ──

let state = { at: null, ok: null, error: null, saved: 0, running: false };
let wanted = true; // hay que traer apenas se pueda (arranque, o llegó un aviso de venta)
const status = () => ({ at: state.at, ok: state.ok, error: state.error, saved: state.saved, running: state.running });

// El número de los datos de facturación que trae la venta (para pedirlos por la forma nueva).
const billingIdOf = (o) => (o?.buyer?.billing_info?.id != null && api.isId("order", String(o.buyer.billing_info.id)) ? String(o.buyer.billing_info.id) : null);

async function details(token, sale, ctx, billingId = null) {
  const opts = { fetchImpl: ctx.fetchImpl };
  const out = { detailsAt: ctx.now(), detailsError: null };
  const problems = [];
  let limited = null;
  const note = (r, what) => { problems.push(`${what}: ${r.message}`); if (r.kind === "rate_limit") limited = r; };
  const money = { ...(sale.money && typeof sale.money === "object" ? sale.money : {}) };
  if (sale.shippingId) {
    const s = await api.getShipment(token, sale.shippingId, opts);
    if (s.ok) out.shipping = shippingFromShipment(s.data);
    else if (s.kind !== "not_found") note(s, "envío");
    const c = await api.getShipmentCosts(token, sale.shippingId, opts);
    if (c.ok) {
      out.shippingCost = sellerShippingCost(c.data);
      // Flex: lo que entra por el envío (hace falta saber la logística: si el envío no se pudo leer, queda para después)
      const known = out.shipping || sale.shipping;
      if (known) money.ship = flexFromCosts(c.data, known.logisticType);
    } else if (c.kind !== "not_found") note(c, "costo del envío");
  } else {
    out.shippingCost = 0; // se entrega en mano: no hay envío que pagar
    money.ship = { buyerPaid: 0, bonus: 0, flexCharge: 0 };
  }
  // Impuestos y retenciones (Mercado Pago), si todavía no se saben. Van por su cuenta: si fallan no frenan lo demás,
  // quedan sin saber (nunca 0) y se reintentan (TAXES_RETRY_MS). Desde el 14/12/2026 también en una venta devuelta
  // (cancelada después de salir) y cuando cambió un pago con plata devuelta: se vuelven a leer con lo devuelto.
  const cur = { ...sale, shipping: out.shipping || sale.shipping };
  if (((sale.status === "paid" || R.isReturnCase(cur)) && sale.taxes == null) || R.needsRefundRead(cur)) {
    const t = await paymentTaxes(token, sale, ctx);
    out.taxesAt = ctx.now();
    if (t.ok) {
      out.taxes = t.total;
      money.taxes = { lines: t.lines, dcRate: t.dcRate };
      money.taxesError = null;
      if (R.isReturnCase(cur) || R.hasRefund(cur)) money.refund = t.refund;
    } else if (sale.prevTaxes != null) {
      // Ya se sabían (la venta cambió por otra cosa, por ejemplo el envío): se conservan
      out.taxes = sale.prevTaxes;
      if (t.limited) limited = t.limited;
    } else {
      out.taxes = null;
      money.taxesError = t.error;
      if (t.limited) limited = t.limited;
    }
  }
  out.money = money;
  // Facturación: primero por su número (forma nueva); si no hay o falla, por la venta. Si Mercado Libre NO DEJA
  // verla con este acceso (403), no es una falla que se arregle reintentando: queda anotado y no se insiste.
  let b = billingId ? await api.getBillingInfoById(token, billingId, opts) : null;
  if (!b || !b.ok) {
    const byOrder = await api.getBillingInfo(token, sale.orderId, opts);
    if (byOrder.ok || !b) b = byOrder;
  }
  if (b.ok) out.billing = billingFromInfo(b.data);
  else if (b.kind === "forbidden" || b.kind === "auth") out.billing = { denied: true };
  else if (b.kind !== "not_found") note(b, "facturación");
  if (problems.length) { out.detailsAt = null; out.detailsError = problems.join(" | ").slice(0, 300); }
  return { data: out, limited };
}

// Guarda el detalle que se volvió a pedir de una venta que ya lo tenía: si el envío o la facturación fallaron, no se
// pisa lo que ya se sabía de eso; los impuestos y lo de Flex (money) se guardan igual, que van por su cuenta.
async function keepDetails(sale, d) {
  const { taxes, taxesAt, money } = d.data;
  const data = d.data.detailsAt ? d.data : { money, ...(taxesAt ? { taxes, taxesAt } : {}) };
  await prisma.mlSale.update({ where: { orderId: sale.orderId }, data });
}

/** Trae las ventas nuevas o cambiadas. Devuelve { ok, saved } o { ok: false, error }. No lanza. */
async function sync(rawCtx = {}, { days = null } = {}) {
  if (state.running) return { ok: false, error: "Ya se están trayendo las ventas" };
  const ctx = makeCtx(rawCtx);
  state.running = true;
  wanted = false;
  let saved = 0;
  try {
    const s = await mlPublish.session(ctx);
    if (!s.ok) throw new Error(s.error);
    const newest = await prisma.mlSale.findFirst({ orderBy: { lastUpdated: "desc" }, where: { lastUpdated: { not: null } } });
    const from = days || !newest
      ? new Date(ctx.now().getTime() - (days || FIRST_DAYS) * 86400000)
      : new Date(newest.lastUpdated.getTime() - OVERLAP_MS);

    const pending = [];
    const sold = new Set(); // publicaciones con una venta nueva o que cambió (por ejemplo, cancelada)
    const billingIds = new Map();
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await api.searchOrders(s.token, s.account.mlUserId, { from, offset: page * 50 }, { fetchImpl: ctx.fetchImpl });
      if (!r.ok) {
        if (r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
        throw new Error(`No se pudieron consultar las ventas: ${r.message}`);
      }
      const results = Array.isArray(r.data?.results) ? r.data.results : [];
      for (const o of results) {
        const sale = saleFromOrder(o);
        if (!sale) continue;
        const before = await prisma.mlSale.findUnique({ where: { orderId: sale.orderId } });
        if (before) sale.items = keepCosts(sale.items, before.items); // el costo guardado no se pisa
        await prisma.mlSale.upsert({ where: { orderId: sale.orderId }, create: sale, update: sale });
        saved++;
        // El envío y la facturación: si nunca se trajeron bien, o si la venta cambió desde entonces.
        const changed = !before || !before.detailsAt || (sale.lastUpdated && before.lastUpdated && sale.lastUpdated > before.lastUpdated) || before.status !== sale.status;
        // Con lo que ya se sabía (envío, impuestos): si Mercado Pago falla esta vez, no se pierde
        if (changed) pending.push({ ...sale, shipping: before?.shipping ?? null, money: before?.money ?? null, prevTaxes: before?.taxes ?? null });
        if (!before || before.status !== sale.status) for (const it of sale.items) if (it.itemId) sold.add(it.itemId);
        const bid = billingIdOf(o);
        if (bid) billingIds.set(sale.orderId, bid);
      }
      const total = num(r.data?.paging?.total);
      if (!results.length || (page + 1) * 50 >= total) break;
      await ctx.sleep?.(200);
    }
    // Antes de pedir envíos y facturación: que el motor de stock relea ya esas publicaciones.
    await markSold(sold);
    // Las que quedaron sin detalle de pasadas anteriores también cuentan.
    const stale = await prisma.mlSale.findMany({ where: { detailsAt: null, orderId: { notIn: pending.map((p) => p.orderId) } }, orderBy: { dateCreated: "desc" }, take: MAX_DETAILS });
    for (const sale of [...pending, ...stale].slice(0, MAX_DETAILS)) {
      const d = await details(s.token, sale, ctx, billingIds.get(sale.orderId) || null);
      await prisma.mlSale.update({ where: { orderId: sale.orderId }, data: d.data });
      if (d.limited) { await brake(ctx, d.limited.retryAfterMs); wanted = true; break; }
      await ctx.sleep?.(150);
    }
    if (pending.length + stale.length > MAX_DETAILS) wanted = true; // quedó detalle por traer
    // Envíos en movimiento que hace más de media hora que no se miran (con lo que sobre del cupo de esta pasada)
    const room = MAX_DETAILS - Math.min(MAX_DETAILS, pending.length + stale.length);
    let used = MAX_DETAILS - room;
    let braked = false;
    if (room > 0) {
      const old = await prisma.mlSale.findMany({
        where: { shippingId: { not: null }, detailsAt: { lt: new Date(ctx.now().getTime() - RECHECK_MS) }, dateCreated: { gte: new Date(ctx.now().getTime() - RECHECK_DAYS * 86400000) } },
        orderBy: { detailsAt: "asc" }, take: 300,
      });
      for (const sale of old.filter(moving).slice(0, room)) {
        const d = await details(s.token, sale, ctx);
        used++;
        // Si ahora falló, se conserva lo que ya se sabía (no se borra el envío por una falla pasajera)
        await keepDetails(sale, d);
        if (d.limited) { await brake(ctx, d.limited.retryAfterMs); braked = true; break; }
        await ctx.sleep?.(150);
      }
    }
    // Ventas pagadas sin los impuestos (las de antes del 11/12/2026, o Mercado Pago falló): de a poco, con lo que
    // sobre del cupo de esta pasada.
    if (used < MAX_DETAILS && !braked) {
      const retryBefore = new Date(ctx.now().getTime() - TAXES_RETRY_MS);
      const noTaxes = await prisma.mlSale.findMany({
        where: { status: "paid", taxes: null, OR: [{ taxesAt: null }, { taxesAt: { lt: retryBefore } }] },
        orderBy: { dateCreated: "desc" }, take: MAX_DETAILS - used,
      });
      // Devueltas (canceladas después de salir) y pagadas con plata devuelta (14/12/2026): lo devuelto, de Mercado Pago
      const recent = await prisma.mlSale.findMany({
        where: { status: { in: ["paid", "cancelled"] }, dateCreated: { gte: new Date(ctx.now().getTime() - returns.RETURN_DAYS * 86400000) }, OR: [{ taxesAt: null }, { taxesAt: { lt: retryBefore } }] },
        select: { orderId: true, status: true, shippingId: true, shipping: true, payments: true, money: true, taxes: true, dateCreated: true },
        orderBy: { dateCreated: "desc" }, take: 5000,
      });
      const refundDue = recent.filter((r) => !noTaxes.some((n) => n.orderId === r.orderId) && ((R.isReturnCase(r) && r.taxes == null) || R.needsRefundRead(r)));
      for (const sale of [...noTaxes, ...refundDue].slice(0, MAX_DETAILS - used)) {
        // prevTaxes: si Mercado Pago falla, no se borran los impuestos que ya se sabían
        const d = await details(s.token, { ...sale, prevTaxes: sale.taxes ?? null }, ctx);
        used++;
        await keepDetails(sale, d);
        if (d.limited) { await brake(ctx, d.limited.retryAfterMs); wanted = true; braked = true; break; }
        await ctx.sleep?.(150);
      }
    }
    // La devolución de las ventas devueltas (el envío de vuelta, cuántas vuelven, lo que costó), con lo que sobre del
    // cupo. Una falla acá no frena la carga de ventas: queda anotada en la venta y se reintenta.
    if (used < MAX_DETAILS && !braked) {
      try {
        const rr = await returns.refreshReturns(s.token, s.account.mlUserId, ctx, Math.min(20, MAX_DETAILS - used));
        if (rr.limited) { await brake(ctx, rr.limited.retryAfterMs); wanted = true; }
      } catch (err) {
        console.error("[mercadolibre] devoluciones:", err.message);
      }
    }
    await returns.undoCancelledAssorted(); // no lanza
    await freezeCosts();
    await flex.freezeDeliveries(ctx.now()); // no lanza
    state = { at: ctx.now(), ok: true, error: null, saved, running: false };
    return { ok: true, saved };
  } catch (err) {
    state = { at: ctx.now(), ok: false, error: String(err?.message || err).slice(0, 300), saved, running: false };
    return { ok: false, error: state.error };
  }
}

/**
 * Una venta nueva (o que cambió de estado) en publicaciones vinculadas: el motor de stock las relee en la
 * próxima pasada en vez de esperar su turno en el barrido (hasta ~25 minutos). Es lo que hace un aviso de
 * Mercado Libre de la publicación; sirve igual cuando los avisos no llegan. No toca el stock: lo hace el motor
 * con su lectura. Los surtidos van por su cuenta (mlAssorted). Una falla acá no frena la carga de ventas.
 */
async function markSold(itemIds) {
  if (!itemIds.size) return 0;
  try {
    const listings = await prisma.mlListing.findMany({ where: { itemId: { in: [...itemIds] } } });
    const poolIds = [...new Set(listings.map((l) => l.poolId).filter(Boolean))];
    if (!poolIds.length) return 0;
    const r = await prisma.mlPool.updateMany({ where: { id: { in: poolIds }, productId: { not: null }, assorted: false }, data: { dirty: true } });
    if (r.count) require("./mlWorker").kick();
    return r.count;
  } catch (err) {
    console.error("[mercadolibre] ventas: no se pudieron marcar las publicaciones para releer:", err.message);
    return 0;
  }
}

/** Llegó un aviso de venta (orders_v2): traer en la próxima vuelta. */
function noteOrder() { wanted = true; }

/**
 * Cada minuto desde el cron: trae si pasaron 10 minutos (3 si Mercado Libre no está mandando avisos), o si
 * hay un aviso pendiente (y pasó 1 minuto).
 */
async function tick(rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  if (!ctx.cfg.enabled || state.running) return null;
  const since = state.at ? ctx.now().getTime() - new Date(state.at).getTime() : Infinity;
  if (since < 55 * 1000) return null;
  const account = await prisma.mlAccount.findFirst({ select: { status: true, mode: true, lastWebhookAt: true } });
  if (account?.status !== "CONECTADA" || account.mode === "APAGADO") return null; // sin ruido en el estado
  const heard = account.lastWebhookAt && ctx.now().getTime() - new Date(account.lastWebhookAt).getTime() < WEBHOOK_FRESH_MS;
  if (!wanted && since < (heard ? EVERY_MS : EVERY_MS_NO_WEBHOOK)) return null;
  return sync(rawCtx);
}

// ── Mostrar ──

// A cada línea, su producto de la web (por la publicación vinculada) con el costo de hoy.
async function attachProducts(sales) {
  const itemIds = [...new Set(sales.flatMap((s) => (Array.isArray(s.items) ? s.items : []).map((it) => it.itemId)).filter(Boolean))];
  if (!itemIds.length) return sales;
  // Todas las publicaciones de esas ventas: la foto sirve aunque no esté vinculada (el dueño: "no me trae
  // foto, es más difícil darse cuenta del artículo").
  const allListings = await prisma.mlListing.findMany({ where: { itemId: { in: itemIds } } });
  const photoOf = (it) => (allListings.find((x) => x.itemId === it.itemId && x.variationId === (it.variationId || "") && x.thumbnail) || allListings.find((x) => x.itemId === it.itemId && x.thumbnail))?.thumbnail || null;
  const listings = allListings.filter((l) => l.poolId != null);
  const pools = await prisma.mlPool.findMany({ where: { id: { in: [...new Set(listings.map((l) => l.poolId))] }, productId: { not: null } } });
  const poolById = new Map(pools.map((p) => [p.id, p]));
  const products = await prisma.product.findMany({
    where: { id: { in: [...new Set(pools.map((p) => p.productId))] } },
    select: { id: true, name: true, sku: true, images: true, cost: true, currency: true, variants: { select: { id: true, sku: true, cost: true, combination: true, stock: true, stockUnlimited: true, active: true } } },
  });
  const productById = new Map(products.map((p) => [p.id, p]));
  const find = (it) => {
    const l = listings.find((x) => x.itemId === it.itemId && x.variationId === (it.variationId || "")) || listings.find((x) => x.itemId === it.itemId);
    const pool = l ? poolById.get(l.poolId) : null;
    const p = pool ? productById.get(pool.productId) : null;
    if (!p) return null;
    const v = pool.variantId ? (p.variants || []).find((x) => x.id === pool.variantId) : null;
    return {
      id: p.id, name: p.name, sku: v?.sku || p.sku, variantId: v?.id || null,
      variant: v && Array.isArray(v.combination) ? v.combination.map((c) => c?.value).filter(Boolean).join(" / ") : null,
      image: Array.isArray(p.images) ? p.images[0] || null : null,
      // Un pack: una venta de la publicación son varias unidades del producto (pool.unitsPerSale), así que
      // el costo de una unidad vendida en Mercado Libre es el del producto por esa cantidad.
      cost: (v?.cost ?? p.cost) != null ? Math.round((v?.cost ?? p.cost) * (pool.unitsPerSale || 1) * 100) / 100 : null, currency: p.currency || "ARS",
      unitsPerSale: pool.unitsPerSale || 1, assorted: !!pool.assorted,
      // Desde cuándo es surtido: las ventas anteriores al vínculo ya se descontaron a mano en su momento.
      assortedSince: pool.assorted && pool.linkedAt ? new Date(pool.linkedAt).toISOString() : null,
      // Surtido: las variantes del producto, para decir cuáles salieron en esta venta
      ...(pool.assorted ? { variants: (p.variants || []).filter((x) => x.active !== false).map((x) => ({
        id: x.id, label: (Array.isArray(x.combination) ? x.combination.map((c) => c?.value).filter(Boolean).join(" / ") : "") || x.sku || `Variante ${x.id}`,
        qty: x.stock, unlimited: !!x.stockUnlimited, // lo que hay hoy (solo para mostrar)
      })) } : {}),
    };
  };
  return sales.map((s) => ({ ...s, items: (Array.isArray(s.items) ? s.items : []).map((it) => ({ ...it, product: find(it), thumbnail: photoOf(it) })) }));
}

// assortedPending: una venta pagada con algún producto surtido al que todavía no se le descontó el stock.
// moneyView: el detalle de lo que queda, para el panel (ver MlSales.jsx). Antes: netPending = shippingCost == null.
// ── Si una venta suma en el Dashboard y, si no, por qué (07/12/2026, regla del dueño) ──
// Cuenta solo si TODOS sus productos están vinculados con uno de la web con costo en pesos, ya se sabe lo que te
// deja Mercado Libre y, en Flex, la zona de la moto. Lo usan summary (el Dashboard) y la lista de Órdenes (el filtro
// "sin contar" al que llevan los links del Dashboard, 14/12/2026): es la misma función para que los números coincidan.
// El costo es el guardado en la venta (ver freezeCosts); si todavía no se guardó (se vinculó recién), el del producto hoy.
const costOf = (it) => (it.cost != null ? it.cost : it.product && it.product.cost != null && (it.product.currency || "ARS") === "ARS" ? it.product.cost : null);
// Una devuelta (cancelada después de salir, 14/12/2026) también cuenta: lo que te deja (ver netOf) menos lo que no volvió
// bien a su costo. Hasta contestar «¿Llegó bien?» cuenta como si todo hubiera llegado bien (lo mismo que propone el botón);
// al contestar, se resta lo que no. Antes (hasta el 14/12/2026) no sumaba y aparecía en las «sin contar»: el dueño eligió
// que esa lista quede para lo que falta arreglar (vincular, costo, moto). Si todavía no se leyó la devolución, no suma.
function dashboardOf(s, leads) {
  const items = Array.isArray(s.items) ? s.items : [];
  const shipHere = isShipHere(s, leads);
  const delivery = flex.deliveryCostOf(s, { shipHere });
  const ret = R.isReturnCase(s);
  const back = ret ? R.comesBack(s) : null;
  // Unidades que cuestan: todas en una venta; en una devuelta, las perdidas (sin revisar: 0; null: no se sabe si vuelve)
  const units = items.map((it, i) => (!ret ? it.quantity : back === true ? R.lostOf(s, i) ?? 0 : R.lostOf(s, i)));
  const counts = (i) => units[i] == null || units[i] > 0;
  const why = [];
  if (!items.length) why.push("la venta no trae productos");
  if (ret && back === null) why.push(s.returnInfo?.error ? "no se pudo leer la devolución en Mercado Libre" : "falta leer la devolución en Mercado Libre");
  if (items.some((it, i) => counts(i) && costOf(it) == null && !it.product)) why.push("falta vincular un producto con la web");
  if (items.some((it, i) => counts(i) && costOf(it) == null && it.product)) why.push("falta el costo en pesos de un producto");
  if (netPendingOf(s)) why.push("Mercado Libre todavía no pasó lo que te deja");
  if (delivery == null) why.push("falta la zona de la moto");
  const cost = why.length ? null : round(items.reduce((a, it, i) => a + (units[i] ? costOf(it) * units[i] : 0), 0));
  return { ready: !why.length, why, net: netOf(s, { shipHere }), cost, delivery };
}

// Pagada (o devuelta) que no suma en el Dashboard: por qué (null si suma, o si no está pagada ni devuelta)
function uncountedWhy(s, leads) {
  if (s.status !== "paid" && !R.isReturnCase(s)) return null;
  const { why } = dashboardOf(s, leads);
  return why.length ? why : null;
}
// La devolución de una venta devuelta, para el panel (null si no es una devuelta). comesBack: vuelve la mercadería
// (true), se la quedó el comprador (false) o todavía no se sabe (null). pending: falta contestar «¿Llegó bien?».
function returnView(s) {
  if (!R.isReturnCase(s)) return null;
  const r = s.returnInfo && typeof s.returnInfo === "object" ? s.returnInfo : {};
  const back = R.comesBack(s);
  const items = Array.isArray(s.items) ? s.items : [];
  return {
    comesBack: back, readAt: r.at || null, error: r.error || null,
    status: r.ret?.status || null, shipmentStatus: r.ret?.shipmentStatus || null,
    createdAt: r.ret?.createdAt || null, closedAt: r.ret?.closedAt || null,
    shipCost: r.ret?.shipCost || null, shipmentId: r.ret?.shipmentId || null,
    check: r.check || null, pending: back === true && !r.check,
    lines: items.map((it, i) => ({ index: i, back: back === false ? 0 : R.returnQtyOf(s, i), lost: R.lostOf(s, i) })),
  };
}

const withNet = (s, leads = new Map()) => ({
  ...s, net: netOf(s, { shipHere: isShipHere(s, leads) }), netPending: netPendingOf(s),
  uncounted: uncountedWhy(s, leads),
  ret: returnView(s),
  moneyView: {
    ...shipMoney(s), shipHere: isShipHere(s, leads), together: s.shippingId ? leads.get(s.shippingId)?.together || 1 : 1,
    shipLead: isShipHere(s, leads) ? null : leads.get(s.shippingId).lead,
    taxLines: Array.isArray(s.money?.taxes?.lines) ? s.money.taxes.lines : [], taxesError: s.money?.taxesError || null,
    // Lo devuelto (14/12/2026): al comprador, y lo que Mercado Libre le devolvió a la tienda (comisión, envío). returnCharge:
    // lo que le cobraron a la tienda por el envío de vuelta (null: todavía no se sabe).
    refund: s.money?.refund ? { amount: num(s.money.refund.amount), fee: num(s.money.refund.fee), shipping: num(s.money.refund.shipping) } : null,
    returnCharge: R.returnChargeOf(s),
    cancelledBefore: R.cancelledBefore(s),
    // Flex: lo que se le paga a la moto (14/12/2026). deliveryCost: lo que se resta de la ganancia (0 si no es Flex o
    // va en otra venta del paquete; null si falta saber la zona).
    flex: flex.isFlex(s),
    delivery: s.delivery && !s.delivery.error ? { zoneId: s.delivery.zoneId ?? null, zoneName: s.delivery.zoneName, price: s.delivery.price, review: !!s.delivery.review, manual: !!s.delivery.manual, by: s.delivery.by || null } : null,
    deliveryError: s.delivery?.error || null,
    deliveryCost: flex.deliveryCostOf(s, { shipHere: isShipHere(s, leads) }),
  },
  assortedPending: s.status === "paid" && (Array.isArray(s.items) ? s.items : []).some((it) => it.product?.assorted && !Array.isArray(it.picked)
    && (!it.product.assortedSince || new Date(s.dateCreated) >= new Date(it.product.assortedSince))),
});

// ── Surtidos: qué variantes salieron en una venta ──
// Una publicación vinculada como "surtido" va con el producto entero (el cable que en Mercado Libre es una
// sola publicación y en la web tiene 5 colores): el sistema no sabe qué color se mandó, así que no descuenta
// solo. En el detalle de la venta el admin dice cuántas de cada variante salieron y recién ahí se descuenta.
// Queda anotado en la línea de la venta (items[i].picked) para no descontar dos veces; se puede deshacer.
const stockService = () => require("../stock.service");

async function loadAssortedLine(orderId, index) {
  if (!api.isId("order", String(orderId || ""))) return { error: "No existe esa venta", status: 404 };
  const row = await prisma.mlSale.findUnique({ where: { orderId: String(orderId) } });
  if (!row) return { error: "No existe esa venta", status: 404 };
  const i = parseInt(index, 10);
  const full = (await attachProducts([row]))[0];
  const item = Number.isInteger(i) ? full.items[i] : null;
  if (!item) return { error: "Esa línea no está en la venta", status: 404 };
  if (!item.product?.assorted) return { error: "Ese producto no está vinculado como surtido", status: 409 };
  return { row, i, item };
}

/** Descuenta de la web las variantes que salieron. picks: [{ variantId, qty }], que sumen lo vendido. */
async function deductAssorted(orderId, index, picks, actor) {
  const l = await loadAssortedLine(orderId, index);
  if (l.error) return { ok: false, ...l };
  const { row, i, item } = l;
  if (row.status !== "paid") return { ok: false, status: 409, error: "Solo se descuenta el stock de una venta pagada" };
  if (Array.isArray(item.picked)) return { ok: false, status: 409, error: "Esta venta ya tiene el stock descontado. Si te equivocaste, deshacelo primero." };
  const need = item.quantity * (item.product.unitsPerSale || 1);
  const byId = new Map(item.product.variants.map((v) => [v.id, v]));
  const clean = [];
  for (const p of Array.isArray(picks) ? picks : []) {
    const variantId = parseInt(p?.variantId, 10);
    const qty = Number(p?.qty);
    if (!qty) continue;
    if (!byId.has(variantId) || !Number.isInteger(qty) || qty < 0) return { ok: false, status: 400, error: "Revisá las cantidades: tienen que ser números enteros de las variantes de ese producto" };
    if (clean.some((c) => c.variantId === variantId)) return { ok: false, status: 400, error: "Una variante está repetida" };
    clean.push({ variantId, qty, label: byId.get(variantId).label });
  }
  const total = clean.reduce((a, c) => a + c.qty, 0);
  if (total !== need) return { ok: false, status: 400, error: `Tienen que sumar ${need} (cargaste ${total})` };

  const stock = stockService();
  const short = [];
  await stock.transaction(async (tx) => {
    // Dentro de la transacción y con la venta releída: dos clics a la vez no descuentan dos veces.
    const fresh = await tx.mlSale.findUnique({ where: { orderId: row.orderId } });
    const items = Array.isArray(fresh?.items) ? fresh.items : [];
    if (!items[i] || Array.isArray(items[i].picked)) throw Object.assign(new Error("ya"), { already: true });
    await stock.lockUnits(tx, clean.map((c) => ({ productId: item.product.id, variantId: c.variantId })));
    for (const c of clean) {
      const r = await stock.adjustStock({
        productId: item.product.id, variantId: c.variantId, delta: -c.qty, reason: stock.REASONS.VENTA_ML,
        ref: { type: "ml", id: row.orderId }, actor: actor || "Panel", note: `Venta surtida de Mercado Libre ${row.orderId}`, tx,
      });
      if (r.ok && r.shortfall > 0) short.push(`${c.label}: faltaban ${r.shortfall}`);
    }
    items[i] = { ...items[i], picked: clean, pickedAt: new Date().toISOString(), pickedBy: actor ? String(actor).slice(0, 120) : null };
    await tx.mlSale.update({ where: { orderId: row.orderId }, data: { items } });
  }).catch((err) => { if (!err.already) throw err; });
  const after = await prisma.mlSale.findUnique({ where: { orderId: row.orderId } });
  if (!Array.isArray(after.items?.[i]?.picked)) return { ok: false, status: 500, error: "No se pudo descontar el stock" };
  require("./mlAssorted").kick(); // que Mercado Libre reciba el número nuevo en la próxima vuelta
  return { ok: true, picked: after.items[i].picked, short };
}

/**
 * Deshace un descuento de surtido: devuelve el stock a esas variantes y deja la línea sin descontar. reason/note: para
 * cuando lo hace solo una venta cancelada antes de salir (mlReturns.undoCancelledAssorted, 14/12/2026).
 */
async function undoAssorted(orderId, index, actor, { reason = null, note = null } = {}) {
  const l = await loadAssortedLine(orderId, index);
  if (l.error) return { ok: false, ...l };
  const { row, i, item } = l;
  if (!Array.isArray(item.picked)) return { ok: false, status: 409, error: "Esta venta no tiene el stock descontado" };
  const stock = stockService();
  await stock.transaction(async (tx) => {
    const fresh = await tx.mlSale.findUnique({ where: { orderId: row.orderId } });
    const items = Array.isArray(fresh?.items) ? fresh.items : [];
    const picked = items[i]?.picked;
    if (!Array.isArray(picked)) return;
    await stock.lockUnits(tx, picked.map((c) => ({ productId: item.product.id, variantId: c.variantId })));
    for (const c of picked) {
      await stock.adjustStock({
        productId: item.product.id, variantId: c.variantId, delta: c.qty, reason: stock.REASONS[reason] || stock.REASONS.CAMBIO_ML,
        ref: { type: "ml", id: row.orderId }, actor: actor || "Panel", note: note || `Se deshizo el descuento de la venta surtida ${row.orderId}`, tx,
      });
    }
    const { picked: _p, pickedAt: _a, pickedBy: _b, ...rest } = items[i];
    items[i] = rest;
    await tx.mlSale.update({ where: { orderId: row.orderId }, data: { items } });
  });
  require("./mlAssorted").kick();
  return { ok: true };
}

/** Las ventas entre dos fechas (para intercalarlas en Órdenes), la más nueva primero. */
// page, status y sort (09/12/2026): para la pestaña «Ventas de Mercado Libre» de Órdenes, que las muestra solas
// y por páginas. status: "paid" | "cancelled" (cualquier otro valor: todas). sort: "asc" = más viejas primero.
// (status se renombra a saleStatus: status() es el estado de la sincronización, más abajo)
/**
 * uncounted (14/12/2026, el dueño: "esos botones me llevan a órdenes pero no me filtra por esas ventas"): solo las
 * pagadas que NO suman en el Dashboard, del período from–to con el mismo corte que summary (from incluido). Como
 * depende de los productos vinculados, se filtra acá y no en la base.
 */
async function list({ from, to, search, limit, page, status: saleStatus, sort, uncounted = false } = {}) {
  const where = {};
  // returned (14/12/2026): las devueltas (canceladas después de salir); se filtran acá, como uncounted
  const returned = !uncounted && saleStatus === "returned";
  if (saleStatus === "paid" || saleStatus === "cancelled") where.status = saleStatus;
  if (returned) { where.status = "cancelled"; where.shippingId = { not: null }; }
  const f = date(from); const t = date(to);
  if (uncounted) {
    where.status = { in: ["paid", "cancelled"] }; // las devueltas también pueden no sumar (14/12/2026)
    if (f || t) where.dateCreated = { ...(f ? { gte: f } : {}), ...(t ? { lte: t } : {}) };
  } else if (f || t) where.dateCreated = { ...(f ? { gt: f } : {}), ...(t ? { lte: t } : {}) };
  const text = String(search || "").trim().slice(0, 80);
  if (text) {
    where.OR = [
      { buyerName: { contains: text, mode: "insensitive" } },
      { buyerNickname: { contains: text, mode: "insensitive" } },
      { orderId: { contains: text } },
    ];
  }
  const take = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const orderBy = { dateCreated: sort === "asc" ? "asc" : "desc" };
  if (returned) {
    const [all, total] = await Promise.all([prisma.mlSale.findMany({ where, orderBy }), prisma.mlSale.count()]);
    const back = all.filter(R.isReturnCase);
    const rows = back.slice((pageNum - 1) * take, pageNum * take);
    const leads = await shipLeads(rows);
    return {
      sales: (await attachProducts(rows)).map((s) => withNet(s, leads)), total, sync: status(),
      pagination: { page: pageNum, limit: take, total: back.length, totalPages: Math.max(1, Math.ceil(back.length / take)) },
    };
  }
  if (uncounted) {
    const [all, total] = await Promise.all([prisma.mlSale.findMany({ where, orderBy }), prisma.mlSale.count()]);
    const leads = await shipLeads(all);
    const out = (await attachProducts(all)).map((s) => withNet(s, leads)).filter((s) => s.uncounted);
    return {
      sales: out.slice((pageNum - 1) * take, pageNum * take), total, sync: status(),
      uncountedNet: round(out.reduce((a, s) => a + s.net, 0)),
      pagination: { page: pageNum, limit: take, total: out.length, totalPages: Math.max(1, Math.ceil(out.length / take)) },
    };
  }
  // total: todas las traídas (el renglón de arriba); pagination: las que entran con el filtro
  const [rows, total, matching] = await Promise.all([
    prisma.mlSale.findMany({ where, orderBy, skip: (pageNum - 1) * take, take }),
    prisma.mlSale.count(),
    prisma.mlSale.count({ where }),
  ]);
  return {
    sales: await (async () => { const leads = await shipLeads(rows); return (await attachProducts(rows)).map((s) => withNet(s, leads)); })(), total, sync: status(),
    pagination: { page: pageNum, limit: take, total: matching, totalPages: Math.max(1, Math.ceil(matching / take)) },
  };
}

/** Una venta. refresh: si el envío sigue en movimiento, se vuelve a pedir a Mercado Libre antes de mostrarla. */
async function get(orderId, { refresh = false, ctx: rawCtx = {} } = {}) {
  if (!api.isId("order", String(orderId || ""))) return null;
  let row = await prisma.mlSale.findUnique({ where: { orderId: String(orderId) } });
  if (row && refresh) {
    const ctx = makeCtx(rawCtx);
    const shipDue = moving(row) && (!row.detailsAt || ctx.now().getTime() - new Date(row.detailsAt).getTime() > RECHECK_ON_OPEN_MS);
    // Una devuelta (14/12/2026): la devolución también se relee al abrirla, y lo devuelto si cambió un pago
    const retDue = returns.returnDue(row, ctx.now(), { openMs: RECHECK_ON_OPEN_MS });
    const refundDue = R.needsRefundRead(row);
    if (shipDue || retDue || refundDue) {
      try {
        const s = await mlPublish.session(ctx);
        if (s.ok) {
          if (shipDue || refundDue) {
            const d = await details(s.token, { ...row, prevTaxes: row.taxes }, ctx);
            if (d.limited) await brake(ctx, d.limited.retryAfterMs);
            await keepDetails(row, d);
          }
          if (retDue) {
            const d = await returns.fetchReturn(s.token, row, s.account.mlUserId, ctx);
            if (d.limited) await brake(ctx, d.limited.retryAfterMs);
            await returns.saveReturnInfo(row.orderId, d.data);
          }
          row = await prisma.mlSale.findUnique({ where: { orderId: row.orderId } });
        }
      } catch (err) {
        console.error("[mercadolibre] no se pudo refrescar la venta:", err.message); // se muestra lo guardado
      }
    }
  }
  if (!row) return null;
  // Flex sin el gasto de la moto todavía: se calcula al abrirla (si falla, lo hace la próxima carga de ventas).
  // Una devuelta también (la moto la llevó igual); antes, ninguna cancelada.
  if (flex.isFlex(row) && !row.delivery && !R.cancelledBefore(row)) {
    try { row = { ...row, delivery: await flex.fillOne(row) }; } catch (err) { console.error("[mercadolibre] gasto del envío Flex:", err.message); }
  }
  const full = (await attachProducts([row]))[0];
  const out = withNet(full, await shipLeads([row]));
  // Para elegir la zona a mano en el detalle
  if (flex.isFlex(row)) out.deliveryZones = await flex.zones().catch(() => null);
  // Devuelta que vuelve: qué se suma al stock con «¿Llegó bien?» y, si no, por qué (y si Mercado Libre ya sumó algo)
  if (out.ret?.comesBack === true) {
    try {
      out.ret.plan = await returns.stockPlan(full);
      if (!out.ret.check) out.ret.mlAdded = await returns.mlAddedSince(full, out.ret.plan);
    } catch (err) {
      console.error("[mercadolibre] devolución (qué vuelve al stock)", err.message);
      out.ret.planError = "No se pudo calcular qué vuelve al stock. Volvé a abrir la venta.";
    }
  }
  return out;
}

/**
 * Para el Dashboard (07/12/2026, regla del dueño): una venta pagada cuenta solo si TODOS sus productos están
 * vinculados con uno de la web que tiene costo en pesos y ya se sabe el envío. Si le falta algo no suma nada
 * de esa venta, y se informa cuántas quedaron afuera. El costo es el guardado en la venta (ver freezeCosts).
 * Desde el 14/12/2026 en Flex también se resta lo que se le paga a la moto (mlFlexDelivery): si todavía no se sabe la
 * zona, la venta no cuenta (como el costo).
 * from/to: Date. Devuelve { counted, revenue, net, cost, delivery, profit, skipped, skippedNet, returns, parts }.
 */
// Desde el 14/12/2026 también las devueltas (canceladas después de salir): lo que dejaron, menos lo que no volvió bien.
// revenue: lo cobrado menos lo devuelto al comprador. returns: cuántas de las que cuentan son devueltas.
async function summary({ from, to } = {}) {
  const where = { OR: [{ status: { not: "cancelled" } }, { shippingId: { not: null } }] };
  if (from || to) where.dateCreated = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  const rows = await attachProducts(await prisma.mlSale.findMany({ where }));
  const leads = await shipLeads(rows);
  const out = { counted: 0, revenue: 0, net: 0, cost: 0, delivery: 0, profit: 0, skipped: 0, skippedNet: 0, returns: 0 };
  // El desglose de lo que dejaron las que cuentan (14/12/2026): sold − refunded − fees − taxes + shipping = net
  const parts = { sold: 0, refunded: 0, fees: 0, taxes: 0, shipping: 0 };
  for (const s of rows) {
    const ret = R.isReturnCase(s);
    if (s.status !== "paid" && !ret) continue; // sin cobrar todavía, o cancelada antes de salir
    // Antes: ready = shippingCost != null && …; net = total − comisión − envío (sin impuestos ni Flex). Hasta el
    // 14/12/2026 sin el gasto de la moto en Flex. Desde el 14/12/2026 la cuenta está en dashboardOf.
    const { ready, net, cost, delivery } = dashboardOf(s, leads);
    if (!ready) { out.skipped++; out.skippedNet += net; continue; }
    if (ret) out.returns++;
    out.counted++; out.revenue += num(s.total) - num(s.money?.refund?.amount); out.net += net; out.cost += cost; out.delivery += delivery; out.profit += net - cost - delivery;
    const p = netParts(s, { shipHere: isShipHere(s, leads) });
    for (const k of Object.keys(parts)) parts[k] += p[k];
  }
  for (const k of ["revenue", "net", "cost", "delivery", "profit", "skippedNet"]) out[k] = round(out[k]);
  for (const k of Object.keys(parts)) parts[k] = round(parts[k]);
  return { ...out, parts };
}

// Ya salió de tus manos: la etiqueta no se imprime más. Mismo criterio que canPrintLabel del panel
// (frontend/src/utils/mlSales.js): si cambia uno, cambiar el otro.
const HANDED = new Set(["dropped_off", "picked_up", "in_hub", "in_packing_list", "in_warehouse"]);
function printable(row) {
  if (!row.shippingId) return false;
  const s = row.shipping;
  if (!s) return true; // todavía no se sabe: se deja probar
  return ["ready_to_ship", "handling", "pending"].includes(s.status) && !HANDED.has(s.substatus);
}
const shortId = (orderId) => `…${String(orderId).slice(-6)}`;

/**
 * Las etiquetas de una o varias ventas, como las baja Mercado Libre (09/12/2026, pedido del dueño):
 * - format "zip": un .zip con el .txt (ZPL) para la impresora térmica de 10x15 y un PDF con las etiquetas y la
 *   hoja de control completa de todas las ventas elegidas;
 * - format "pdf": solo ese PDF (para verlo o imprimirlo en hoja).
 * Varias ventas de un mismo carrito comparten el envío: va una sola etiqueta.
 * Nada se saltea en silencio: si alguna venta no tiene etiqueta (sin envío, ya despachada o no existe), no se
 * baja nada y el error dice cuál.
 * → { ok, buffer, format, count } o { ok: false, status, error }.
 * Antes: label(orderId) → solo el PDF de una venta.
 */
async function labels(orderIds, { format = "zip" } = {}, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : [orderIds]).map((v) => String(v || "")))];
  if (ids.length === 0) return { ok: false, status: 400, error: "Elegí al menos una venta" };
  if (ids.length > 50) return { ok: false, status: 400, error: "Hasta 50 ventas por vez (es el máximo de Mercado Libre)" };
  if (!ids.every((id) => api.isId("order", id))) return { ok: false, status: 400, error: "Venta inválida" };
  if (!["zip", "pdf"].includes(format)) return { ok: false, status: 400, error: "Formato inválido" };

  const rows = await prisma.mlSale.findMany({ where: { orderId: { in: ids } } });
  const byId = new Map(rows.map((r) => [r.orderId, r]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) return { ok: false, status: 404, error: ids.length === 1 ? "No existe esa venta" : `No existen las ventas ${missing.map(shortId).join(", ")}` };
  const noShip = rows.filter((r) => !r.shippingId);
  if (noShip.length) {
    return { ok: false, status: 400, error: ids.length === 1
      ? "Esta venta no tiene envío de Mercado Libre: se entrega en mano o lo acordás con el comprador."
      : `Sin envío de Mercado Libre (se entregan en mano): ${noShip.map((r) => shortId(r.orderId)).join(", ")}. Sacalas de la selección.` };
  }
  const handed = rows.filter((r) => !printable(r));
  if (handed.length) {
    return { ok: false, status: 409, error: ids.length === 1
      ? "La etiqueta solo se puede imprimir antes de despachar el paquete."
      : `Ya despachadas, su etiqueta no se imprime más: ${handed.map((r) => shortId(r.orderId)).join(", ")}. Sacalas de la selección.` };
  }
  const shipments = [...new Set(rows.map((r) => String(r.shippingId)))];

  const s = await mlPublish.session(ctx);
  if (!s.ok) return { ok: false, status: s.status || 400, error: s.error };
  const failed = async (r, what) => {
    if (r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
    return { ok: false, status: r.kind === "rejected" || r.kind === "not_found" || r.kind === "forbidden" ? 409 : 502, error: `Mercado Libre no entregó ${what}: ${r.message}` };
  };

  const pdf = await api.getShipmentLabels(s.token, shipments, { format: "pdf", fetchImpl: ctx.fetchImpl });
  if (!pdf.ok) return failed(pdf, shipments.length === 1 ? "la etiqueta" : "las etiquetas");
  if (format === "pdf") return { ok: true, buffer: pdf.buffer, format: "pdf", count: shipments.length };

  const zpl = await api.getShipmentLabels(s.token, shipments, { format: "zpl2", fetchImpl: ctx.fetchImpl });
  if (!zpl.ok) return failed(zpl, "las etiquetas para la impresora térmica");
  const zip = new JSZip();
  if (zpl.kind === "zip") {
    // Lo que manda Mercado Libre (el .txt) va tal cual, con su nombre
    const inner = await JSZip.loadAsync(zpl.buffer);
    let files = 0;
    for (const entry of Object.values(inner.files)) {
      if (entry.dir) continue;
      zip.file(entry.name.split("/").pop(), await entry.async("nodebuffer"));
      files++;
    }
    if (files === 0) return { ok: false, status: 502, error: "Mercado Libre mandó el .zip de las etiquetas vacío" };
  } else {
    zip.file("Etiquetas.txt", zpl.buffer);
  }
  zip.file(shipments.length === 1 ? "Etiqueta y hoja de control.pdf" : "Etiquetas y hoja de control.pdf", pdf.buffer);
  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return { ok: true, buffer, format: "zip", count: shipments.length };
}
/** La etiqueta de una venta en PDF (lo que hacía antes): { ok, buffer } o { ok: false, status, error }. */
function label(orderId, rawCtx = {}) {
  return labels([orderId], { format: "pdf" }, rawCtx);
}

module.exports = { saleFromOrder, shippingFromShipment, sellerShippingCost, billingFromInfo, netOf, netPendingOf, taxesFromPayment, mergeTaxes, flexFromCosts, sync, tick, noteOrder, list, get, label, labels, status, summary, freezeCosts, deductAssorted, undoAssorted, attachProducts };
