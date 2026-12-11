// Diagnóstico de SOLO LECTURA (11/12/2026): qué devuelven Mercado Libre y Mercado Pago del cobro de una venta, para
// armar «lo que te deja» igual que el «Detalle de cobro» de Mercado Libre (impuestos, retenciones, lo que entra por
// el envío en Flex). No escribe nada. El acceso: con ML_TOKEN_SOURCE=publicador se lo pide al publicador (como el
// backend); si no, usa el guardado SIN renovarlo, para no pisarse con el backend.
// No muestra datos del comprador.
//
// En el VPS (números de venta o de paquete, como aparecen en la dirección del detalle de la venta):
//   cd ~/Ecommerce_mm && docker exec -i igwtstore_backend node - 2000016589953321 < backend/scripts/diagnostico-cobro-ml.js
const prisma = require("./src/lib/prisma");
const { open } = require("./src/utils/secretBox");
const { getAccessToken } = require("./src/services/ml/mlAuth");
const { mlConfig } = require("./src/services/ml/mlConfig");

const ML = "https://api.mercadolibre.com";
const MP = "https://api.mercadopago.com";
let token = null;

async function get(url, headers = {}) {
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
const j = (v) => JSON.stringify(v);
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));
const failed = (r) => `ERROR ${r.status} ${cut(r.text, 200)}`;

async function payment(pid) {
  const r = await get(`${MP}/v1/payments/${pid}`);
  if (r.status !== 200 || !r.data) return console.log(`  mercadopago ${pid}: ${failed(r)}`);
  const p = r.data;
  console.log(`  mercadopago ${pid}: estado ${p.status}/${p.status_detail} monto ${p.transaction_amount} envio ${p.shipping_amount} impuestos ${p.taxes_amount} cupon ${p.coupon_amount} liberacion ${p.money_release_date}`);
  console.log(`    detalle: ${j(p.transaction_details)}`);
  console.log(`    fee_details: ${j(p.fee_details)}`);
  for (const c of Array.isArray(p.charges_details) ? p.charges_details : []) {
    console.log(`    cargo: ${c.name} | ${c.type} | ${j(c.amounts)} | ${c.accounts?.from}->${c.accounts?.to}${c.metadata && Object.keys(c.metadata).length ? ` | ${cut(j(c.metadata), 150)}` : ""}`);
  }
  if (p.taxes) console.log(`    taxes: ${cut(j(p.taxes), 300)}`);
}

async function order(id, seenShipments) {
  const r = await get(`${ML}/orders/${id}`);
  if (r.status !== 200 || !r.data) return console.log(`venta ${id}: ${failed(r)}`);
  const o = r.data;
  console.log(`\nVENTA ${o.id} paquete ${o.pack_id} estado ${o.status} total ${o.total_amount} pagado ${o.paid_amount} taxes ${j(o.taxes)} envio ${o.shipping?.id}`);
  for (const it of o.order_items || []) {
    console.log(`  item ${cut(it.item?.title, 35)} x${it.quantity} precio ${it.unit_price} sale_fee ${it.sale_fee} tipo ${it.listing_type_id}`);
  }
  for (const p of o.payments || []) {
    console.log(`  pago ${p.id} ${p.status} monto ${p.transaction_amount} total ${p.total_paid_amount} envio ${p.shipping_cost} impuestos ${p.taxes_amount} comision ${p.marketplace_fee} cupon ${p.coupon_amount}`);
    await payment(p.id);
  }
  const b = await get(`${ML}/billing/integration/group/ML/order/details?order_ids=${o.id}`);
  console.log(`  facturacion ML: ${b.status === 200 ? cut(b.text, 1500) : failed(b)}`);
  const sid = o.shipping?.id;
  if (sid && !seenShipments.has(String(sid))) {
    seenShipments.add(String(sid));
    const s = await get(`${ML}/shipments/${sid}`, { "x-format-new": "true" });
    if (s.status === 200 && s.data) {
      const d = s.data;
      console.log(`  envio ${sid}: logistica ${d.logistic_type || d.logistic?.type} modo ${d.mode || d.logistic?.mode} opcion ${j(d.shipping_option ? { cost: d.shipping_option.cost, list_cost: d.shipping_option.list_cost } : d.lead_time?.cost)}`);
    } else console.log(`  envio ${sid}: ${failed(s)}`);
    const c = await get(`${ML}/shipments/${sid}/costs`);
    console.log(`  costos del envio: ${c.status === 200 ? cut(c.text, 1200) : failed(c)}`);
  }
}

(async () => {
  const ids = process.argv.slice(2).filter((x) => /^\d{6,20}$/.test(x));
  if (!ids.length) { console.log("Pasá uno o más números de venta o de paquete"); process.exit(1); }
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
