// Textos del panel de Mercado Libre (MercadoLibreSectionContent.jsx, AdminMercadoLibre.jsx).
// Ver backend/src/services/ml/.

export const MODES = [
  { id: "APAGADO",  label: "Apagado",   help: "No lee ni escribe nada en Mercado Libre." },
  { id: "OBSERVAR", label: "Observar",  help: "Lee Mercado Libre y anota lo que haría, sin cambiar ningún stock." },
  { id: "ACTIVO",   label: "Activo",    help: "Los vínculos activados comparten stock entre la página y Mercado Libre." },
];

const ACCOUNT_STATUS = {
  CONECTADA:    { text: "Conectada", tone: "ok" },
  DESCONECTADA: { text: "Sin conectar", tone: "off" },
  RECONECTAR:   { text: "Hay que volver a conectar", tone: "bad" },
};
export function accountStatus(status) {
  return ACCOUNT_STATUS[status] || { text: status || "Sin conectar", tone: "off" };
}

// Estado de un pozo (una publicación o grupo de publicaciones de Mercado Libre) en el panel.
export function poolStatus(pool) {
  if (!pool?.productId) return { text: "Sin vincular", tone: "off" };
  switch (pool.status) {
    case "REVISAR": return { text: "Para revisar", tone: "bad" };
    case "ERROR":   return { text: "Con error", tone: "bad" };
    case "ROTO":    return { text: "Vínculo roto", tone: "bad" };
    case "CERRADO": return { text: "Publicación cerrada", tone: "warn" };
    default:        return pool.active ? { text: "Compartiendo stock", tone: "ok" } : { text: "Vinculado (sin activar)", tone: "warn" };
  }
}

// ¿Coinciden los números de los dos lados? (solo tiene sentido si está vinculado y se leyó Mercado Libre)
export function numbersMatch(pool) {
  if (!pool?.unit || pool.mlQty == null) return null;
  if (pool.assorted) return null; // un surtido no comparte stock: no hay nada que comparar
  // "Se consigue del proveedor" (10/12/2026): Mercado Libre muestra lo del depósito + el colchón.
  // Un ∞ de los de siempre no tiene número para comparar.
  const buffer = pool.unit.stockUnlimited && Number.isInteger(pool.unit.depotBuffer) ? pool.unit.depotBuffer : null;
  if (pool.unit.stockUnlimited && buffer == null) return null;
  // Un pack: Mercado Libre cuenta packs (la página dividida por las unidades del pack, para abajo)
  const k = Number.isInteger(pool.unitsPerSale) && pool.unitsPerSale > 1 ? pool.unitsPerSale : 1;
  // Antes: Math.floor(pool.unit.qty / k) === pool.mlQty (el depósito puede quedar negativo: cuenta 0)
  return Math.floor(Math.max(0, pool.unit.qty) / k) + (buffer ?? 0) === pool.mlQty;
}

const CYCLE_KINDS = {
  OBSERVA:  "Observado",
  APLICA:   "Copiado a la página",
  ESCRIBE:  "Escrito en Mercado Libre",
  REVISAR:  "Para revisar",
  ERROR:    "Error",
  VINCULO:  "Vínculo activado",
  LECTURA:  "Lectura",
  REPUBLICADA: "Publicada de nuevo",
};
export function cycleKind(kind) {
  return CYCLE_KINDS[kind] || kind || "";
}

// Número que el admin escribe al activar o resolver: entero de 0 a 99999. Devuelve el número o null.
export function parseStockNumber(text) {
  const s = String(text ?? "").trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  return parseInt(s, 10);
}

// "hace 5 min", "hace 2 h", "hace 3 días" (o "nunca").
export function since(date, now = new Date()) {
  if (!date) return "nunca";
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return "nunca";
  const secs = Math.max(0, Math.round((now - d) / 1000));
  if (secs < 60) return "recién";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `hace ${mins} min`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `hace ${hours} h`;
  return `hace ${Math.round(hours / 24)} días`;
}

// ─── En la página y no en Mercado Libre ────────────────────────────────────

// Por qué se sugiere una publicación para un producto de la página.
export function matchSource(candidate) {
  if (candidate?.by === "sku") return { text: "Mismo SKU", tone: "ok" };
  if (candidate?.by === "ia") return { text: candidate.confidence === "alta" ? "La IA cree que es el mismo" : "La IA cree que puede ser", tone: "ai" };
  return { text: "Título parecido", tone: "off" };
}

// Filtros de la lista: "parecido" (tiene una publicación sugerida), "sin" (no tiene), con stock y texto.
// keep: productos que se quedan aunque ya no cumplan "Con una publicación parecida" (01/12/2026: al descartar
// la última sugerencia con "No es", el producto desaparecía justo cuando el dueño lo quería publicar).
export function filterMissing(products, { filter = "todos", withStock = false, q = "", keep = null } = {}) {
  const text = String(q || "").trim().toLowerCase();
  return (products || []).filter((p) => {
    const has = (p.candidates?.length || 0) > 0;
    if (filter === "parecido" && !has && !keep?.has(p.productId)) return false;
    if (filter === "sin" && has) return false;
    if (withStock && !p.stockUnlimited && !(p.qty > 0)) return false;
    if (!text) return true;
    return Boolean(p.name?.toLowerCase().includes(text) || p.sku?.toLowerCase().includes(text)
      || p.candidates?.some((c) => c.listings?.some((l) => l.title?.toLowerCase().includes(text))));
  });
}

// Estado de la búsqueda con IA para mostrar al lado del botón (null si no hay nada que decir).
export function aiSearchText(ai) {
  if (!ai) return null;
  if (!ai.available) return "Para usar la IA falta cargar su clave en el servidor.";
  if (ai.running) return ai.total ? `Buscando con IA… ${ai.done} de ${ai.total} productos` : "Buscando con IA…";
  if (ai.error) return `La última búsqueda se cortó: ${ai.error}`;
  if (!ai.finishedAt) return null;
  const found = ai.found === 1 ? "1 con una publicación parecida" : `${ai.found} con una publicación parecida`;
  const rest = ai.remaining > 0 ? ` Quedan ${ai.remaining} por revisar: apretá de nuevo.` : "";
  return ai.total ? `La IA revisó ${ai.total} productos: ${found}.${rest}` : "No había productos nuevos para revisar.";
}

// ─── Publicar en Mercado Libre ──────────────────────────────────────────────

// Precio como lo escribe una persona: "32.999,50", "$ 32.999", "32999.5". Devuelve el número o null.
export function parsePrice(text) {
  let s = String(text ?? "").replace(/[$\s]/g, "");
  if (!s) return null;
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 100000000 ? n : null;
}

// Medidas del paquete: "12 cm" ↔ "12".
export function measureNumber(text) {
  const m = String(text || "").trim().replace(",", ".").match(/^(\d+(?:\.\d+)?)/);
  return m ? m[1] : "";
}
export function parsePackageNumber(value) {
  const text = String(value ?? "").trim().replace(",", ".");
  return /^\d*\.?\d*$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : 0;
}
export function packageRoundingHint(value, unit) {
  const n = parsePackageNumber(value);
  return Number.isInteger(n) ? "" : `Mercado Libre recibirá ${Math.ceil(n)} ${unit}.`;
}
export function measureText(value, unit) {
  const n = parsePackageNumber(value);
  return n > 0 ? `${n} ${unit}` : "";
}

export const PACKAGE_FIELDS = [
  { id: "SELLER_PACKAGE_LENGTH", label: "Largo", unit: "cm" },
  { id: "SELLER_PACKAGE_WIDTH",  label: "Ancho", unit: "cm" },
  { id: "SELLER_PACKAGE_HEIGHT", label: "Alto",  unit: "cm" },
  { id: "SELLER_PACKAGE_WEIGHT", label: "Peso",  unit: "g" },
];

// Lo que se manda al publicar, armado con lo que quedó en la ventana. own trae las características
// propias (marca, modelo…) y las medidas del paquete como número: SELLER_PACKAGE_LENGTH: "12".
export function publishPayload({ category, title, description, price, variantAttribute, own, attributes, units, photos, checks }) {
  const packageIds = new Set(PACKAGE_FIELDS.map((f) => f.id));
  const attrs = {};
  for (const [id, value] of Object.entries(own || {})) {
    if (!packageIds.has(id) && String(value || "").trim()) attrs[id] = String(value).trim();
  }
  for (const f of PACKAGE_FIELDS) {
    const text = measureText(own?.[f.id], f.unit);
    if (text) attrs[f.id] = text;
  }
  for (const a of attributes || []) if (String(a.value || "").trim()) attrs[a.id] = String(a.value).trim();
  return {
    category, title: String(title || "").trim(), description, price: parsePrice(price), variantAttribute: variantAttribute || "",
    attributes: attrs,
    units: (units || []).filter((u) => u.include).map((u) => (u.unlimited ? { variantId: u.variantId, qty: Number(u.qty) } : { variantId: u.variantId })),
    photos: (photos || []).filter((p) => p.selected).map((p) => p.url),
    checks: { facts: !!checks?.facts, photos: !!checks?.photos, package: !!checks?.package },
  };
}

// "Mercado Libre se queda con $5.200 (14 % + $1.000 fijo): te quedan $24.800 por venta, antes del envío."
export function feeText(fees) {
  if (!fees) return null;
  const money = (n) => `$${Number(n).toLocaleString("es-AR", { maximumFractionDigits: 2 })}`;
  const parts = [fees.percent != null ? `${fees.percent} %` : null, fees.fixed ? `${money(fees.fixed)} fijo` : null].filter(Boolean).join(" + ");
  return `Mercado Libre se queda con ${money(fees.fee)}${parts ? ` (${parts})` : ""}: te quedan ${money(fees.net)} por venta, antes del envío.`;
}

// «Publicar de nuevo» (11/12/2026): una publicación que Mercado Libre cerró (por ejemplo por propiedad intelectual)
// no se reactiva: se crea otra. El botón aparece si ninguna publicación del pozo está activa, pausada o en revisión.
// Las de colores adentro (modelo viejo) no: esas se publican a mano. El servidor vuelve a mirar en Mercado Libre.
const LIVE_LISTING = new Set(["active", "paused", "under_review"]);
export function canRelist(pool) {
  const listings = pool?.listings || [];
  if (!listings.length || listings.some((l) => l.variationId)) return false;
  return !listings.some((l) => LIVE_LISTING.has(l.status));
}

// El estado de una publicación, en palabras (antes se veía «sin_ver» o «closed» tal cual).
const LISTING_STATE = { paused: "pausada", closed: "cerrada", under_review: "en revisión", inactive: "inactiva", sin_ver: "ya no aparece (cerrada o borrada)" };
export function listingStateText(status) {
  if (!status || status === "active") return "";
  return LISTING_STATE[status] || status;
}
