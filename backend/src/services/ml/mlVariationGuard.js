// Freno de las publicaciones con variaciones del modelo viejo (los colores adentro de la publicación),
// 11/12/2026. Para cambiarle el stock a un color, Mercado Libre pide la lista de todos los colores y borra
// el que no va (mlApi.putVariationQuantity los manda todos y después controla). Si igual alguna vez la
// publicación queda sin uno de sus colores, se frenan TODAS las escrituras y activaciones de publicaciones
// con variaciones hasta revisarlo a mano, y se avisa por email (mlSync.writeIfNeeded).
//
// Queda en site_config (clave mlVariationWritesStopped) para que un reinicio no lo saque. Para volver a
// habilitarlo, una vez revisado en Mercado Libre:
//   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db -c "DELETE FROM site_config WHERE key = 'mlVariationWritesStopped';"
const prisma = require("../../lib/prisma");

const KEY = "mlVariationWritesStopped";

/** { at, reason } si está frenado; null si no. */
async function variationWritesStopped(db = prisma) {
  const row = await db.siteConfig.findUnique({ where: { key: KEY } });
  if (!row) return null;
  try {
    const v = JSON.parse(row.value);
    return { at: v?.at || null, reason: String(v?.reason || "frenado") };
  } catch (err) {
    // Dañado: sigue frenado (lo seguro), y queda en el log
    console.error(`[mercadolibre] ${KEY} dañado, sigue frenado:`, err.message);
    return { at: null, reason: "frenado (el registro está dañado)" };
  }
}

async function stopVariationWrites(reason, now = new Date(), db = prisma) {
  const value = JSON.stringify({ at: now.toISOString(), reason: String(reason).slice(0, 500) });
  await db.siteConfig.upsert({ where: { key: KEY }, update: { value }, create: { key: KEY, value } });
}

module.exports = { variationWritesStopped, stopVariationWrites, KEY };
