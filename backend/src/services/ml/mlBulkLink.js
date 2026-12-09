// Vincular de una vez las publicaciones de Mercado Libre que coinciden por SKU con un producto de la web
// (07/12/2026, pedido del dueño). Sin vínculo una venta de Mercado Libre no tiene costo, ni entra en la
// ganancia, ni comparte stock; y vincular de a una las 136 activas es mucho.
//
// plan() NO toca nada: arma la lista para que el admin la revise. apply() vincula solo las que el admin dejó
// tildadas y que siguen siendo una coincidencia clara. Vincular no comparte stock: eso es "Activar", aparte.
//
// Coincidencia clara = la publicación tiene UN solo SKU, ese SKU es de UN solo producto o variante de la web
// que todavía no está vinculado, y no hay otra publicación sin vincular con ese mismo SKU. Todo lo demás va a
// "dudosas" con su motivo, para vincular a mano.
const prisma = require("../../lib/prisma");
const mlPools = require("./mlPools");
const { linkableUnits, normSku, wordsOf, similarity } = require("./mlListings");

const keyOf = (u) => `${u.productId}:${u.variantId ?? ""}`;

async function plan() {
  const [pools, listings, units] = await Promise.all([
    prisma.mlPool.findMany({}),
    prisma.mlListing.findMany({ where: { status: { in: ["active", "paused"] } } }),
    linkableUnits(),
  ]);
  const linked = new Set(pools.filter((p) => p.productId).map((p) => keyOf(p)));
  const unitsBySku = new Map();
  for (const u of units) {
    if (u.assorted) continue; // "surtido" se elige a mano
    const sku = normSku(u.sku);
    if (!sku) continue;
    if (!unitsBySku.has(sku)) unitsBySku.set(sku, []);
    unitsBySku.get(sku).push(u);
  }
  const byPool = new Map();
  for (const l of listings) {
    if (!l.poolId) continue;
    if (!byPool.has(l.poolId)) byPool.set(l.poolId, []);
    byPool.get(l.poolId).push(l);
  }
  // Publicaciones sin vincular, con su SKU (si tienen uno solo)
  const open = [];
  for (const p of pools) {
    const ls = byPool.get(p.id);
    if (p.productId || !ls) continue;
    const skus = [...new Set(ls.map((l) => normSku(l.sku)).filter(Boolean))];
    const main = ls.find((l) => l.status === "active") || ls[0];
    open.push({ pool: p, skus, isVariation: ls.some((l) => l.variationId), listing: { itemId: main.itemId, title: main.title, sku: main.sku, thumbnail: main.thumbnail, price: main.price ?? null, quantity: main.quantity ?? null, status: main.status, permalink: main.permalink, count: ls.length } });
  }
  const poolsBySku = new Map();
  for (const o of open) if (o.skus.length === 1) poolsBySku.set(o.skus[0], (poolsBySku.get(o.skus[0]) || 0) + 1);

  const out = { matches: [], ambiguous: [], unmatched: 0, noSku: 0 };
  for (const o of open) {
    // options: los productos de la web con ese SKU, para elegir ahí mismo con cuál va (07/12/2026: "las dudosas
    // no veo foto ni con cuál hay dudas")
    const doubt = (reason, options = []) => out.ambiguous.push({
      poolId: o.pool.id, listing: o.listing, reason,
      options: options.map((u) => ({ productId: u.productId, variantId: u.variantId, name: u.name, sku: u.sku, qty: u.qty, stockUnlimited: u.stockUnlimited, image: u.image || null, slug: u.slug || null, linked: linked.has(keyOf(u)) })),
    });
    if (!o.skus.length) { out.noSku++; continue; }
    if (o.skus.length > 1) { doubt("La publicación tiene variantes con SKU distintos: se vinculan de a una."); continue; }
    const found = unitsBySku.get(o.skus[0]) || [];
    if (!found.length) { out.unmatched++; continue; }
    if (found.length > 1) { doubt(`Ese SKU está en ${found.length} productos o variantes de la web: elegí cuál es.`, found); continue; }
    if (o.isVariation && found[0].variantId == null) { doubt("Es un color adentro de una publicación y el producto de la web con ese SKU no tiene variantes: creale las variantes en la web y vinculá cada color con la suya."); continue; }
    if (linked.has(keyOf(found[0]))) { doubt("El producto de la web con ese SKU ya está vinculado con otra publicación.", found); continue; }
    if (poolsBySku.get(o.skus[0]) > 1) { doubt("Hay más de una publicación sin vincular con ese SKU: elegí cuál va con este producto.", found); continue; }
    const u = found[0];
    out.matches.push({ poolId: o.pool.id, listing: o.listing, unit: { productId: u.productId, variantId: u.variantId, name: u.name, sku: u.sku, qty: u.qty, stockUnlimited: u.stockUnlimited, image: u.image || null, slug: u.slug || null } });
  }
  const byTitle = (a, b) => (a.listing.title || "").localeCompare(b.listing.title || "", "es");
  out.matches.sort(byTitle);
  out.ambiguous.sort(byTitle);
  return out;
}

/** Vincula las publicaciones pedidas que siguen siendo una coincidencia clara. poolIds: las que tildó el admin. */
async function apply(poolIds, actor) {
  const wanted = new Set((Array.isArray(poolIds) ? poolIds : []).map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0));
  if (!wanted.size) return { ok: false, error: "No elegiste ninguna publicación", status: 400 };
  const fresh = await plan(); // se vuelve a calcular: la lista que vio el admin puede haber cambiado
  const byId = new Map(fresh.matches.map((m) => [m.poolId, m]));
  const result = { ok: true, linked: 0, failed: [] };
  for (const id of wanted) {
    const m = byId.get(id);
    if (!m) { result.failed.push({ poolId: id, error: "Ya no es una coincidencia clara (cambió desde que abriste la lista)" }); continue; }
    const r = await mlPools.linkPool(id, { productId: m.unit.productId, variantId: m.unit.variantId }, actor);
    if (r.ok) result.linked++;
    else result.failed.push({ poolId: id, title: m.listing.title, error: r.error });
  }
  return result;
}

// ── Por nombre parecido ──
// Con los SKU distintos en los dos lados (07/12/2026: de 780 publicaciones, 6 coincidían por SKU), la otra pista
// es el nombre. Acá NADA es una coincidencia clara: son propuestas para que el admin mire las dos fotos y tilde
// las que son el mismo artículo. Cada publicación trae hasta 3 productos parecidos, el mejor primero.
const MIN_SCORE = 0.5;

/** state: "active" (solo publicaciones activas, por defecto) o "all". No toca nada. */
async function planByTitle({ state = "active" } = {}) {
  const [pools, listings, units] = await Promise.all([
    prisma.mlPool.findMany({}),
    prisma.mlListing.findMany({ where: { status: { in: state === "all" ? ["active", "paused"] : ["active"] } } }),
    linkableUnits(),
  ]);
  const linked = new Set(pools.filter((p) => p.productId).map((p) => keyOf(p)));
  const free = units.filter((u) => !u.assorted && !linked.has(keyOf(u))).map((u) => ({ u, words: wordsOf(u.name) }));
  const byPool = new Map();
  for (const l of listings) {
    if (!l.poolId) continue;
    if (!byPool.has(l.poolId)) byPool.set(l.poolId, []);
    byPool.get(l.poolId).push(l);
  }
  // Una publicación con los colores ADENTRO (variaciones: cada color es un pozo con su variationId) solo se
  // puede vincular con una VARIANTE de la web. Si el producto de la web no tiene variantes, vincular tres
  // colores con el mismo producto no cierra (el dueño lo encontró con el parlante, 07/12/2026): no se propone
  // el par y va a needVariants, con el producto de la web al que hay que crearle las variantes.
  const whole = units.filter((u) => u.variantId == null && !u.assorted).map((u) => ({ u, words: wordsOf(u.name) }));
  const out = { pairs: [], without: 0, needVariants: [] };
  for (const p of pools) {
    const ls = byPool.get(p.id);
    if (p.productId || !ls) continue;
    const main = ls.find((l) => l.status === "active") || ls[0];
    const words = wordsOf(ls.map((l) => l.title).join(" "));
    const isVariation = ls.some((l) => l.variationId);
    const options = (isVariation ? free.filter(({ u }) => u.variantId != null) : free)
      .map(({ u, words: w }) => ({ u, score: similarity(words, w) }))
      .filter((x) => x.score >= MIN_SCORE)
      .sort((a, b) => b.score - a.score || a.u.name.localeCompare(b.u.name, "es"))
      .slice(0, 3)
      .map(({ u, score }) => ({ productId: u.productId, variantId: u.variantId, name: u.name, sku: u.sku, qty: u.qty, stockUnlimited: u.stockUnlimited, image: u.image || null, slug: u.slug || null, score: Math.round(score * 100) }));
    const listing = { itemId: main.itemId, title: main.title, sku: main.sku, thumbnail: main.thumbnail, price: main.price ?? null, quantity: main.quantity ?? null, status: main.status, permalink: main.permalink };
    if (!options.length) {
      const base = isVariation
        ? whole.map(({ u, words: w }) => ({ u, score: similarity(words, w) })).filter((x) => x.score >= MIN_SCORE).sort((a, b) => b.score - a.score)[0]
        : null;
      if (base) out.needVariants.push({ poolId: p.id, listing, product: { productId: base.u.productId, name: base.u.name, sku: base.u.sku, image: base.u.image || null, slug: base.u.slug || null } });
      else out.without++;
      continue;
    }
    out.pairs.push({ poolId: p.id, listing, options });
  }
  out.pairs.sort((a, b) => b.options[0].score - a.options[0].score || (a.listing.title || "").localeCompare(b.listing.title || "", "es"));
  out.needVariants.sort((a, b) => (a.listing.title || "").localeCompare(b.listing.title || "", "es"));
  return out;
}

/** Vincula los pares que tildó el admin: [{ poolId, productId, variantId }]. Cada producto, con una sola publicación. */
async function applyPairs(pairs, actor) {
  const list = (Array.isArray(pairs) ? pairs : []).map((x) => ({ poolId: parseInt(x?.poolId, 10), productId: parseInt(x?.productId, 10), variantId: x?.variantId == null || x.variantId === "" ? null : parseInt(x.variantId, 10) }))
    .filter((x) => Number.isInteger(x.poolId) && x.poolId > 0 && Number.isInteger(x.productId) && x.productId > 0);
  if (!list.length) return { ok: false, error: "No elegiste ningún par", status: 400 };
  const pools = await prisma.mlPool.findMany({});
  const taken = new Set(pools.filter((p) => p.productId).map((p) => keyOf(p)));
  const variationPools = new Set((await prisma.mlListing.findMany({ where: { poolId: { in: list.map((x) => x.poolId) } } })).filter((l) => l.variationId).map((l) => l.poolId));
  const result = { ok: true, linked: 0, failed: [] };
  for (const pair of list) {
    const key = keyOf(pair);
    const pool = pools.find((p) => p.id === pair.poolId);
    if (!pool) { result.failed.push({ poolId: pair.poolId, error: "No existe esa publicación" }); continue; }
    if (pool.productId) { result.failed.push({ poolId: pair.poolId, error: "Esa publicación ya está vinculada" }); continue; }
    if (variationPools.has(pair.poolId) && pair.variantId == null) { result.failed.push({ poolId: pair.poolId, error: "Es un color adentro de una publicación: se vincula con una variante de la web. Creá las variantes en ese producto primero." }); continue; }
    if (taken.has(key)) { result.failed.push({ poolId: pair.poolId, error: "Ese producto ya está vinculado con otra publicación (elegiste el mismo dos veces, o se vinculó recién)" }); continue; }
    const r = await mlPools.linkPool(pair.poolId, { productId: pair.productId, variantId: pair.variantId }, actor);
    if (r.ok) { result.linked++; taken.add(key); }
    else result.failed.push({ poolId: pair.poolId, error: r.error });
  }
  return result;
}

module.exports = { plan, apply, planByTitle, applyPairs };
