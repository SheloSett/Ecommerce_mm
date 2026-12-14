// Diagnóstico de SOLO LECTURA (14/12/2026): los cambios de stock que vinieron de Mercado Libre SIN una venta que los
// explique («otros» en la bitácora del motor), que el motor copió a la web. Para encontrar quién le cambia el stock a
// las publicaciones: el OTG (producto 218) se activó el 10/12 a las 17:57 con 520 y a las 21:00 Mercado Libre volvió a
// tener 35 (lo que tenía antes de activar); el motor bajó la web de 520 a 35. Si varios cambian a la misma hora, es
// algo automático (otro programa con el acceso a Mercado Libre); si no, alguien a mano. Solo mira la base. No escribe nada.
//
// En el VPS (los días para atrás, 30 si no se pasa nada):
//   cd ~/Ecommerce_mm && docker exec -i igwtstore_backend node - 30 < backend/scripts/diagnostico-cambios-ml.js
const prisma = require("./src/lib/prisma");

const ar = (d) => new Date(new Date(d).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));

(async () => {
  const days = Math.min(Math.max(parseInt(process.argv[2], 10) || 30, 1), 120);
  const since = new Date(Date.now() - days * 24 * 3600 * 1000);
  const cycles = await prisma.mlCycle.findMany({
    where: { createdAt: { gte: since }, OR: [{ kind: "LECTURA" }, { kind: "APLICA", detail: { contains: "otros " } }] },
    orderBy: { createdAt: "asc" },
  });
  // Solo los que cambiaron algo por «otros» (no los «otros 0») y las lecturas de cambios grandes en espera
  const odd = cycles.filter((c) => c.kind === "LECTURA" || !/otros 0\b/.test(c.detail || ""));
  const pools = await prisma.mlPool.findMany({ where: { id: { in: [...new Set(odd.map((c) => c.poolId))] } } });
  const poolById = new Map(pools.map((p) => [p.id, p]));
  const products = await prisma.product.findMany({ where: { id: { in: [...new Set(pools.map((p) => p.productId).filter(Boolean))] } }, select: { id: true, name: true } });
  const nameOf = new Map(products.map((p) => [p.id, p.name]));

  console.log(`Cambios de Mercado Libre sin venta que los explique, últimos ${days} días (hora argentina): ${odd.length}`);
  for (const c of odd) {
    const pool = poolById.get(c.poolId);
    const name = pool?.productId ? nameOf.get(pool.productId) || `producto ${pool.productId}` : "sin vincular";
    console.log(`  ${ar(c.createdAt)} ${c.kind.padEnd(7)} pozo ${c.poolId} ${cut(name, 40)} | web ${c.webBefore ?? "—"}->${c.webAfter ?? "—"} | ${cut(c.detail || c.result || "", 110)}`);
  }
  // Por hora del día: si se juntan en una misma hora, es algo programado
  const byHour = {};
  for (const c of odd.filter((x) => x.kind === "APLICA")) { const h = ar(c.createdAt).slice(11, 13); byHour[h] = (byHour[h] || 0) + 1; }
  console.log(`\nAplicados por hora: ${Object.keys(byHour).sort().map((h) => `${h}h ${byHour[h]}`).join(", ") || "ninguno"}`);
  // Por día y hora exacta (minuto): varios pozos en el mismo minuto = un programa
  const byMinute = {};
  for (const c of odd.filter((x) => x.kind === "APLICA")) { const m = ar(c.createdAt); byMinute[m] = (byMinute[m] || 0) + 1; }
  const crowded = Object.entries(byMinute).filter(([, n]) => n > 1);
  console.log(`Minutos con más de un cambio: ${crowded.length ? crowded.map(([m, n]) => `${m} (${n})`).join(", ") : "ninguno"}`);
  await prisma.$disconnect();
  process.exit(0);
})().catch((err) => { console.error("Falló:", err?.message || err); process.exit(1); });
