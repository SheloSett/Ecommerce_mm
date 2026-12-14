// Diagnóstico de SOLO LECTURA (14/12/2026): cómo anotan Mercado Libre y Mercado Pago una venta cancelada, con reclamo
// o devuelta, para que la página reste lo que de verdad se devolvió y lo que cobraron por el envío de vuelta, y para
// saber si Mercado Libre le vuelve a sumar la unidad a la publicación (el motor de stock la copiaría a la web). Muestra
// la venta, el pago (devoluciones), la facturación de ML, los envíos (el de ida y el de vuelta, con sus costos), los
// reclamos y la devolución, lo guardado en la base y lo que hizo el motor de stock esos días. No escribe nada.
// No muestra datos del comprador. El acceso, igual que diagnostico-cobro-ml.js.
//
// En el VPS (números de venta o de paquete, o un pedazo del apodo del comprador para buscar sus ventas):
//   cd ~/Ecommerce_mm && docker exec -i igwtstore_backend node - 2000016517359757 2000019935816154 GIAMARI < backend/scripts/diagnostico-devolucion-ml.js
// «canceladas» lista todas las canceladas de la base, con lo que hizo el motor de stock (14/12/2026):
//   cd ~/Ecommerce_mm && docker exec -i igwtstore_backend node - canceladas GIAMARI < backend/scripts/diagnostico-devolucion-ml.js
const prisma = require("./src/lib/prisma");
const { open } = require("./src/utils/secretBox");
const { getAccessToken } = require("./src/services/ml/mlAuth");
const { mlConfig } = require("./src/services/ml/mlConfig");
const { netOf } = require("./src/services/ml/mlSales");

const ML = "https://api.mercadolibre.com";
const MP = "https://api.mercadopago.com";
let token = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getOnce(url, headers) {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...headers }, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* se muestra el texto */ }
    return { status: res.status, data, text };
  } catch (err) {
    return { status: 0, data: null, text: String(err?.message || err) };
  }
}
// Con 429 (Mercado Libre pide bajar el ritmo) espera y prueba de nuevo, hasta 3 veces (la 1.ª corrida, 14/12/2026,
// perdió la devolución del OTG x7 por un 429).
async function get(url, headers = {}) {
  let r = await getOnce(url, headers);
  for (let i = 1; r.status === 429 && i <= 3; i++) { await sleep(5000 * i); r = await getOnce(url, headers); }
  return r;
}
const j = (v) => JSON.stringify(v);
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));
const failed = (r) => `ERROR ${r.status} ${cut(r.text, 200)}`;
// Sin datos del comprador: se sacan nombres, documentos, teléfonos y direcciones antes de mostrar un JSON entero.
const PRIVATE = /^(first_name|last_name|nickname|email|phone|doc_number|identification|receiver_name|receiver_phone|address_line|street_name|street_number|comment|zip_code|billing_info|buyer|receiver_address|sender_address|destination|origin|agency|contact|user_id)$/i;
const clean = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (PRIVATE.test(k) ? "(oculto)" : x)));
const show = (v, n = 1500) => cut(j(clean(v)), n);

async function payment(pid) {
  const r = await get(`${MP}/v1/payments/${pid}`);
  if (r.status !== 200 || !r.data) return console.log(`    mercadopago ${pid}: ${failed(r)}`);
  const p = r.data;
  console.log(`    mercadopago ${pid}: estado ${p.status}/${p.status_detail} monto ${p.transaction_amount} devuelto ${p.transaction_amount_refunded} envio ${p.shipping_amount} cambiado ${p.date_last_updated}`);
  for (const f of p.refunds || []) console.log(`      devolucion: ${show(f, 400)}`);
  for (const c of Array.isArray(p.charges_details) ? p.charges_details : []) {
    console.log(`      cargo: ${c.name} | ${c.type} | ${j(c.amounts)} | ${c.accounts?.from}->${c.accounts?.to}`);
  }
}

async function shipment(label, sid) {
  const s = await get(`${ML}/shipments/${sid}`, { "x-format-new": "true" });
  if (s.status === 200 && s.data) {
    const d = s.data;
    console.log(`  ${label} ${sid}: estado ${d.status}/${d.substatus ?? "—"} logistica ${d.logistic_type || d.logistic?.type} modo ${d.mode || d.logistic?.mode} tipo ${d.type ?? "—"} creado ${d.date_created} tags ${j(d.tags || [])}`);
    if (d.status_history) console.log(`    historia: ${show(d.status_history, 500)}`);
  } else console.log(`  ${label} ${sid}: ${failed(s)}`);
  const c = await get(`${ML}/shipments/${sid}/costs`);
  console.log(`    costos: ${c.status === 200 ? show(c.data, 1200) : failed(c)}`);
}

async function claims(o) {
  const ids = new Set((o.mediations || []).map((m) => String(m.id)).filter(Boolean));
  for (const q of [`resource=order&resource_id=${o.id}`, `resource_id=${o.id}`, `resource=order&resource_id=${o.pack_id || o.id}`]) {
    const r = await get(`${ML}/post-purchase/v1/claims/search?${q}`);
    const list = Array.isArray(r.data?.data) ? r.data.data : [];
    console.log(`  buscar reclamos (${q}): ${r.status === 200 ? `${list.length} -> ${j(list.map((c) => c.id))}` : failed(r)}`);
    for (const c of list) ids.add(String(c.id));
  }
  for (const id of ids) {
    const c = await get(`${ML}/post-purchase/v1/claims/${id}`);
    if (c.status === 200 && c.data) {
      const d = c.data;
      console.log(`  RECLAMO ${id}: tipo ${d.type} etapa ${d.stage} estado ${d.status} motivo ${d.reason_id} recurso ${d.resource}/${d.resource_id} creado ${d.date_created} cambiado ${d.last_updated}`);
      console.log(`    resolucion: ${show(d.resolution, 600)}`);
      console.log(`    relacionados: ${show(d.related_entities, 300)}  acciones: ${show((d.players || []).map((p) => ({ role: p.role, type: p.type, actions: (p.available_actions || []).map((a) => a.action) })), 600)}`);
    } else console.log(`  RECLAMO ${id}: ${failed(c)}`);
    const det = await get(`${ML}/post-purchase/v1/claims/${id}/detail`);
    console.log(`    detalle: ${det.status === 200 ? show(det.data, 600) : failed(det)}`);
    for (const path of [`/post-purchase/v2/claims/${id}/returns`, `/post-purchase/v1/claims/${id}/returns`]) {
      const ret = await get(`${ML}${path}`);
      console.log(`    devolucion (${path}): ${ret.status === 200 ? show(ret.data, 1500) : failed(ret)}`);
      if (ret.status !== 200 || !ret.data) continue;
      const ships = Array.isArray(ret.data.shipments) ? ret.data.shipments : Array.isArray(ret.data) ? ret.data.flatMap((x) => x.shipments || []) : [];
      for (const s of ships) if (s?.shipment_id) await shipment("envio de vuelta", s.shipment_id);
      break;
    }
  }
}

async function base(orderId) {
  const row = await prisma.mlSale.findUnique({ where: { orderId: String(orderId) } });
  if (!row) return console.log("  base: esta venta no está guardada");
  console.log(`  base: estado ${row.status} total ${row.total} comision ${row.saleFee} impuestos ${row.taxes} envio vendedor ${row.shippingCost} envio ${j(row.shipping?.status ?? null)}/${j(row.shipping?.substatus ?? null)} -> la página dice que te deja ${netOf(row)}`);
  console.log(`    plata: ${show(row.money, 600)}  moto: ${show(row.delivery, 200)}`);
  const items = Array.isArray(row.items) ? row.items : [];
  for (const it of items) console.log(`    item ${it.itemId}${it.variationId ? `:${it.variationId}` : ""} x${it.quantity} ${cut(it.title, 40)}${Array.isArray(it.picked) ? ` surtido descontado ${j(it.picked)}` : ""}`);
  // Lo que hizo el motor de stock con esas publicaciones desde la venta hasta 60 días después
  const from = row.dateCreated;
  const to = new Date(from.getTime() + 60 * 24 * 3600 * 1000);
  const listings = await prisma.mlListing.findMany({ where: { itemId: { in: items.map((it) => String(it.itemId)) } } });
  const poolIds = [...new Set(listings.filter((l) => items.some((it) => String(it.itemId) === l.itemId && String(it.variationId || "") === l.variationId)).map((l) => l.poolId).filter(Boolean))];
  for (const poolId of poolIds) {
    const pool = await prisma.mlPool.findUnique({ where: { id: poolId } });
    console.log(`    pozo ${poolId} ${pool?.key}: producto ${pool?.productId ?? "sin vincular"}${pool?.variantId ? ` variante ${pool.variantId}` : ""} activo ${pool?.active}`);
    const cycles = await prisma.mlCycle.findMany({ where: { poolId, createdAt: { gte: from, lte: to } }, orderBy: { createdAt: "asc" }, take: 40 });
    for (const c of cycles) console.log(`      motor ${c.createdAt.toISOString()} ${c.kind} ML ${c.readQty} vendidas ${c.readSold} web ${c.webBefore}->${c.webAfter} delta ${c.delta} ${cut(c.detail || c.result || "", 120)}`);
    if (pool?.productId) {
      const moves = await prisma.stockMovement.findMany({
        where: { productId: pool.productId, variantId: pool.variantId ?? null, createdAt: { gte: from, lte: to }, reason: { in: ["VENTA_ML", "CAMBIO_ML", "VINCULO_ML"] } },
        orderBy: { createdAt: "asc" }, take: 40,
      });
      for (const m of moves) console.log(`      stock ${m.createdAt.toISOString()} ${m.reason} ${m.delta > 0 ? "+" : ""}${m.delta} (${m.before}->${m.after}) ${cut(m.note || "", 80)}`);
    }
  }
}

// «canceladas»: todas las ventas canceladas de la base (sin pedirle nada a Mercado Libre), con el estado del envío
// (entregado = la mandaron y volvió) y, si la publicación compartía stock, lo que leyó el motor desde un día antes de
// la cancelación hasta 3 días después: si aparece "otros +N", Mercado Libre le volvió a sumar las unidades.
const ar = (d) => (d ? new Date(new Date(d).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ") : "—");
async function cancelledList() {
  const rows = await prisma.mlSale.findMany({ where: { status: "cancelled" }, orderBy: { dateCreated: "desc" } });
  console.log(`\nCANCELADAS (${rows.length}), hora argentina:`);
  for (const row of rows) {
    const items = Array.isArray(row.items) ? row.items : [];
    console.log(`\n  ${row.orderId}${row.packId ? ` paquete ${row.packId}` : ""} vendida ${ar(row.dateCreated)} cambiada ${ar(row.lastUpdated)} envio ${row.shipping?.status ?? "—"} ${row.shipping?.logisticType ?? ""} total ${row.total}`);
    const listings = await prisma.mlListing.findMany({ where: { itemId: { in: items.map((it) => String(it.itemId)) } } });
    for (const it of items) {
      const l = listings.find((x) => x.itemId === String(it.itemId) && x.variationId === String(it.variationId || ""));
      const pool = l?.poolId ? await prisma.mlPool.findUnique({ where: { id: l.poolId } }) : null;
      console.log(`    x${it.quantity} ${cut(it.title, 45)}${Array.isArray(it.picked) ? ` | surtido descontado ${j(it.picked)}` : ""} | ${pool?.productId ? `producto ${pool.productId}${pool.active ? " compartiendo stock" : " sin activar"}` : "sin vincular"}`);
      if (!pool?.active || !row.lastUpdated) continue;
      const from = new Date(row.lastUpdated.getTime() - 24 * 3600 * 1000);
      const to = new Date(row.lastUpdated.getTime() + 3 * 24 * 3600 * 1000);
      const cycles = await prisma.mlCycle.findMany({ where: { poolId: pool.id, createdAt: { gte: from, lte: to }, kind: { in: ["APLICA", "LECTURA", "REVISAR", "VINCULO"] } }, orderBy: { createdAt: "asc" }, take: 20 });
      for (const c of cycles) console.log(`      motor ${ar(c.createdAt)} ${c.kind} ML ${c.readQty} web ${c.webBefore}->${c.webAfter} ${cut(c.detail || c.result || "", 110)}`);
      if (!cycles.length) console.log("      motor: sin cambios esos días");
    }
  }
}

async function order(id, seenShipments) {
  const r = await get(`${ML}/orders/${id}`);
  if (r.status !== 200 || !r.data) return console.log(`venta ${id}: ${failed(r)}`);
  const o = r.data;
  console.log(`\nVENTA ${o.id} paquete ${o.pack_id} estado ${o.status}/${o.status_detail ?? "—"} total ${o.total_amount} pagado ${o.paid_amount} creada ${o.date_created} cerrada ${o.date_closed} cambiada ${o.last_updated}`);
  console.log(`  tags ${j(o.tags || [])} cancelacion ${show(o.cancel_detail, 400)} mediaciones ${j((o.mediations || []).map((m) => m.id))}`);
  for (const it of o.order_items || []) console.log(`  item ${it.item?.id}${it.item?.variation_id ? `:${it.item.variation_id}` : ""} ${cut(it.item?.title, 35)} x${it.quantity} precio ${it.unit_price} comision ${it.sale_fee}`);
  for (const p of o.payments || []) {
    console.log(`  pago ${p.id} ${p.status}/${p.status_detail ?? "—"} monto ${p.transaction_amount} devuelto ${p.transaction_amount_refunded} envio ${p.shipping_cost} cambiado ${p.date_last_modified}`);
    await payment(p.id);
  }
  const b = await get(`${ML}/billing/integration/group/ML/order/details?order_ids=${o.id}`);
  console.log(`  facturacion ML: ${b.status === 200 ? show(b.data, 3000) : failed(b)}`);
  const sid = o.shipping?.id;
  if (sid && !seenShipments.has(String(sid))) {
    seenShipments.add(String(sid));
    await shipment("envio", sid);
  }
  await claims(o);
  await base(o.id);
}

(async () => {
  const args = process.argv.slice(2).map(String);
  if (!args.length) { console.log("Pasá uno o más números de venta o de paquete, o un pedazo del apodo del comprador"); process.exit(1); }
  if (mlConfig().tokenSource === "publicador") {
    const t = await getAccessToken();
    if (!t.ok) { console.log(`Sin acceso a Mercado Libre: ${t.message}`); process.exit(1); }
    token = t.token;
  } else {
    const account = await prisma.mlAccount.findUnique({ where: { id: 1 } });
    if (!account?.accessToken) { console.log("Mercado Libre no está conectado"); process.exit(1); }
    if (!account.tokenExpiresAt || account.tokenExpiresAt.getTime() < Date.now() + 2 * 60 * 1000) {
      console.log("El acceso a Mercado Libre se está renovando: probá de nuevo en 5 minutos");
      process.exit(1);
    }
    token = open("ml.access_token", account.accessToken);
  }
  // Cuántas ventas guardadas hay de cada estado (para saber cuántos casos raros hay)
  const byStatus = await prisma.mlSale.groupBy({ by: ["status"], _count: { _all: true } });
  console.log(`Ventas guardadas por estado: ${byStatus.map((s) => `${s.status} ${s._count._all}`).join(", ")}`);
  const ids = [];
  for (const a of args) {
    if (/^\d{6,20}$/.test(a)) { ids.push(a); continue; }
    if (a.toLowerCase() === "canceladas") { await cancelledList(); continue; }
    const found = await prisma.mlSale.findMany({ where: { buyerNickname: { contains: a, mode: "insensitive" } }, select: { orderId: true, dateCreated: true, status: true }, orderBy: { dateCreated: "desc" }, take: 5 });
    console.log(`Comprador «${a}»: ${found.length ? found.map((f) => `${f.orderId} (${f.dateCreated.toISOString().slice(0, 10)}, ${f.status})`).join(", ") : "ninguna venta"}`);
    ids.push(...found.map((f) => f.orderId));
  }
  const seen = new Set();
  for (const id of ids) {
    const r = await get(`${ML}/orders/${id}`);
    if (r.status === 200) { await order(id, seen); continue; }
    const p = await get(`${ML}/packs/${id}`);
    if (p.status !== 200 || !Array.isArray(p.data?.orders)) { console.log(`\n${id}: no es una venta (${r.status}) ni un paquete (${p.status})`); continue; }
    console.log(`\nPAQUETE ${id}: ${p.data.orders.length} ventas`);
    for (const o of p.data.orders) await order(String(o.id), seen);
  }
  await prisma.$disconnect();
  process.exit(0);
})().catch((err) => { console.error("Falló:", err?.message || err); process.exit(1); });
