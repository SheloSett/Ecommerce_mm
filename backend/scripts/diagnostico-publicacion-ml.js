// Diagnóstico de SOLO LECTURA (11/12/2026): cómo quedó una publicación en Mercado Libre y cómo la ve la base.
// Para «Publicar de nuevo» el Pack X20: la nueva (MLA4307632956) salió con la foto de la etiqueta Samsung de
// principal aunque en la ventana se había sacado, y Mercado Libre la frenó por la marca. ¿Quedó agrupada en el mismo
// «producto de la tienda» (user product) que la cerrada y heredó sus fotos? Muestra fotos, agrupación, marca y lo
// anotado en la base. No escribe nada. El acceso, igual que diagnostico-cobro-ml.js.
//
// En el VPS (números de publicación, con o sin MLA):
//   cd ~/Ecommerce_mm && docker exec -i igwtstore_backend node - MLA2375911729 MLA4307632956 < backend/scripts/diagnostico-publicacion-ml.js
const prisma = require("./src/lib/prisma");
const { open } = require("./src/utils/secretBox");
const { getAccessToken } = require("./src/services/ml/mlAuth");
const { mlConfig } = require("./src/services/ml/mlConfig");

const ML = "https://api.mercadolibre.com";
let token = null;

async function get(url) {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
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
const attr = (item, id) => (item.attributes || []).find((a) => a.id === id);
const attrText = (a) => (a ? `${a.value_name ?? ""}${a.value_id ? ` (id ${a.value_id})` : ""}` : "—");

async function item(id) {
  const r = await get(`${ML}/items/${id}`);
  if (r.status !== 200 || !r.data) return console.log(`\n${id}: ${failed(r)}`);
  const it = r.data;
  console.log(`\nPUBLICACION ${it.id} estado ${it.status} ${j(it.sub_status || [])} creada ${it.date_created} cambiada ${it.last_updated}`);
  console.log(`  titulo: ${it.title}`);
  console.log(`  family_name: ${it.family_name ?? "—"}`);
  console.log(`  user_product_id: ${it.user_product_id ?? "—"}  catalogo: ${it.catalog_product_id ?? "—"} (catalog_listing ${it.catalog_listing ?? "—"})  categoria ${it.category_id}`);
  console.log(`  marca: ${attrText(attr(it, "BRAND"))}  modelo: ${attrText(attr(it, "MODEL"))}  sku: ${attrText(attr(it, "SELLER_SKU"))}  gtin: ${attrText(attr(it, "GTIN"))}`);
  console.log(`  tags: ${j(it.tags || [])}`);
  if (it.warnings?.length) console.log(`  avisos: ${cut(j(it.warnings), 800)}`);
  console.log(`  fotos (${(it.pictures || []).length}), la primera es la principal:`);
  for (const p of it.pictures || []) console.log(`    ${p.id}  ${p.secure_url || p.url || ""}`);
  return it;
}

async function userProduct(upId) {
  const r = await get(`${ML}/user-products/${upId}`);
  if (r.status !== 200 || !r.data) return console.log(`\nPRODUCTO DE LA TIENDA ${upId}: ${failed(r)}`);
  const up = r.data;
  console.log(`\nPRODUCTO DE LA TIENDA ${upId}: nombre ${up.name ?? "—"} familia ${up.family_id ?? "—"}`);
  if (Array.isArray(up.pictures)) {
    console.log(`  fotos del producto (${up.pictures.length}):`);
    for (const p of up.pictures) console.log(`    ${p.id}  ${p.secure_url || p.url || ""}`);
  } else console.log(`  (no trae fotos) claves: ${Object.keys(up).join(", ")}`);
  const brand = (up.attributes || []).find((a) => a.id === "BRAND");
  if (brand) console.log(`  marca del producto: ${j(brand.values || brand.value_name)}`);
  const items = await get(`${ML}/users/${up.user_id}/items/search?user_product_id=${upId}`);
  console.log(`  publicaciones de este producto: ${items.status === 200 ? j(items.data?.results || []) : failed(items)}`);
}

(async () => {
  const ids = process.argv.slice(2).map((x) => String(x).toUpperCase()).map((x) => (/^\d{6,15}$/.test(x) ? `MLA${x}` : x)).filter((x) => /^MLA\d{6,15}$/.test(x));
  if (!ids.length) { console.log("Pasá uno o más números de publicación (por ejemplo MLA4307632956)"); process.exit(1); }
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
  const ups = new Set();
  for (const id of ids) {
    const it = await item(id);
    if (it?.user_product_id) ups.add(it.user_product_id);
  }
  for (const up of ups) await userProduct(up);

  console.log("\nEN LA BASE:");
  const rows = await prisma.mlListing.findMany({ where: { itemId: { in: ids } } });
  for (const l of rows) console.log(`  ${l.itemId} pozo ${l.poolId} up ${l.userProductId} estado ${l.status} sku ${l.sku}`);
  const poolIds = [...new Set(rows.map((l) => l.poolId).filter(Boolean))];
  const pools = await prisma.mlPool.findMany({ where: { id: { in: poolIds } } });
  for (const p of pools) console.log(`  pozo ${p.id} ${p.key} producto ${p.productId ?? "—"} activo ${p.active} estado ${p.status} error ${cut(p.lastError ?? "—", 150)}`);
  const cycles = await prisma.mlCycle.findMany({ where: { poolId: { in: poolIds }, kind: { in: ["REPUBLICADA", "VINCULO"] } }, orderBy: { id: "desc" }, take: 10 });
  for (const c of cycles) console.log(`  bitácora pozo ${c.poolId}: ${c.kind} ${c.result ?? ""} ${cut(c.detail ?? "", 150)} (${c.createdAt.toISOString()})`);
  await prisma.$disconnect();
  process.exit(0);
})().catch((err) => { console.error("Falló:", err?.message || err); process.exit(1); });
