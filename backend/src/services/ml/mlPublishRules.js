// Reglas de la casa para publicar en Mercado Libre, las mismas que usa el publicador
// (igwt-publicador-ml/equipo/domain.py y lector.py). Funciones puras: ni base ni red.
//
// - Publicación Clásica (gold_special), con retiro en persona y sin envío gratis.
// - El nombre va como family_name (Mercado Libre arma el título con eso y no acepta "title" junto).
// - Un color (o variante) = una publicación, todas con el mismo nombre: Mercado Libre las muestra
//   juntas. Cada una lleva su COLOR, sin MAIN_COLOR, y SELLER_SKU = SKU del producto + "-" + código.
// - Descripción: el membrete de IGWTStore arriba, el cierre "¿POR QUÉ COMPRARNOS?" abajo, sin emojis
//   y sin nombrar a TecnoVip.
// - Marca, modelo y estado obligatorios; IVA 21 %, impuesto interno 0 %; medidas y peso del paquete
//   (el producto más 2 cm de largo y de ancho y 1 cm de alto).
// - Hasta 10 fotos por publicación. Las R36s nunca por debajo de $119.990.

const HEADER = "IGWTStore te trae lo mejor / ¡IMPORTADORES DIRECTOS!";
const FOOTER = "¿POR QUÉ COMPRARNOS?";
const CLOSING = `Producto nuevo. Hacemos facturas A y B.

¿POR QUÉ COMPRARNOS?
- MercadoLíder Platinum: la máxima reputación de la plataforma
- Vendemos tecnología desde 2005
- Emitimos factura A y B
- Retiro en persona: estamos en el límite de Caballito, Boedo y Almagro, punto estratégico de la Ciudad`;

const TITLE_LIMIT = 60;
const LISTING_PHOTOS = 10;
// La placa de confianza de IGWT ("te trae lo mejor / ¡IMPORTADORES DIRECTOS! / Desde 2005...") va siempre
// como ÚLTIMA foto de cada publicación (pedido del dueño, 01/12/2026). Es la misma que arma el publicador
// (gen_fotos.py confianza). La sirve la web: frontend/public/ml/confianza-igwt.jpg. Así quedan
// PRODUCT_PHOTOS lugares para las fotos del producto.
const TRUST_PHOTO_PATH = "/ml/confianza-igwt.jpg";
const PRODUCT_PHOTOS = LISTING_PHOTOS - 1;
// Dirección pública de la placa, o null si la web no tiene una dirección https (Mercado Libre la tiene que
// poder bajar: en una copia local no se agrega).
function trustPhotoUrl(env = process.env) {
  const base = String(env.FRONTEND_URL || "").trim().replace(/\/+$/, "");
  return /^https:\/\/[^\s/]+$/.test(base) ? `${base}${TRUST_PHOTO_PATH}` : null;
}
const VARIANT_LIMIT = 20;
const R36_MIN_PRICE = 119990;
const PACKAGE = ["SELLER_PACKAGE_LENGTH", "SELLER_PACKAGE_WIDTH", "SELLER_PACKAGE_HEIGHT", "SELLER_PACKAGE_WEIGHT"];
function packageMeasure(value, unit) {
  const match = String(value ?? "").trim().match(/^(\d+(?:[.,]\d+)?)\s*(cm|g)$/);
  return match && match[2] === unit ? Number(match[1].replace(",", ".")) : null;
}

// ML exige enteros para el envío. Redondear al armar el pedido conserva la medida real en la ficha.
function mlPackageValue(id, value) {
  if (!PACKAGE.includes(id)) return value;
  const unit = id === "SELLER_PACKAGE_WEIGHT" ? "g" : "cm";
  const n = packageMeasure(value, unit);
  return n > 0 ? Math.ceil(n) + " " + unit : value;
}
const PACKAGE_LABELS = {
  SELLER_PACKAGE_LENGTH: "el largo del paquete",
  SELLER_PACKAGE_WIDTH:  "el ancho del paquete",
  SELLER_PACKAGE_HEIGHT: "el alto del paquete",
  SELLER_PACKAGE_WEIGHT: "el peso del paquete",
};
// Regla del dueño (10/11/2026): el paquete es el producto más 2 cm de largo y de ancho, y 1 cm de alto.
const MARGIN = { SELLER_PACKAGE_LENGTH: 2, SELLER_PACKAGE_WIDTH: 2, SELLER_PACKAGE_HEIGHT: 1 };
// Los completa el panel o una persona; a la IA no se le piden.
const OWN_ATTRIBUTES = new Set([
  "BRAND", "MODEL", "ITEM_CONDITION", "VALUE_ADDED_TAX", "IMPORT_DUTY", "SELLER_SKU", "GTIN", "EMPTY_GTIN_REASON",
  ...PACKAGE,
]);
const EMOJI = /[\u{1F000}-\u{1FAFF}☀-➿️]/u;

function descriptionWith(body) {
  return `${HEADER.replace(" / ", "\n")}\n\n${String(body || "").trim()}\n\n${CLOSING}`;
}

const round1 = (n) => Math.round(n * 10) / 10;
const positive = (v, limit) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= limit ? v : 0);

/**
 * Medidas del paquete a partir de las del producto en la página (cm y kg): largo y ancho + 2 cm, alto
 * + 1 cm, peso en gramos. Lo que la página no tiene queda afuera (no se estima nada).
 */
function packageFromProduct(product) {
  const out = {};
  const dims = { SELLER_PACKAGE_LENGTH: product?.length, SELLER_PACKAGE_WIDTH: product?.width, SELLER_PACKAGE_HEIGHT: product?.height };
  for (const [field, value] of Object.entries(dims)) {
    const n = positive(value, 300);
    if (n) out[field] = `${round1(n + MARGIN[field])} cm`;
  }
  const kg = positive(product?.weight, 100);
  if (kg) out.SELLER_PACKAGE_WEIGHT = `${Math.max(1, Math.round(kg * 1000))} g`;
  return out;
}

function skuCode(value) {
  return String(value || "").replace(/[^A-Za-z0-9]+/g, "").toUpperCase().slice(0, 20) || "VAR";
}

/**
 * Lo que se manda a Mercado Libre: una publicación por variante, o una sola.
 * units: [{ variantId, value, qty }] (value "" si el producto no tiene variantes).
 */
function listingParts({ sku, attributes, units, variantAttribute = "COLOR" }) {
  if (units.length === 1 && !units[0].value) {
    const attrs = { ...attributes };
    if (sku) attrs.SELLER_SKU = String(sku).slice(0, 60);
    return [{ unit: units[0], value: "", qty: units[0].qty, attributes: attrs }];
  }
  return units.map((u) => {
    const attrs = { ...attributes };
    if (variantAttribute === "COLOR") delete attrs.MAIN_COLOR; // un color por publicación
    attrs[variantAttribute] = u.value;
    attrs.SELLER_SKU = `${sku || "IGWT"}-${skuCode(u.value)}`.slice(0, 60);
    return { unit: u, value: u.value, qty: u.qty, attributes: attrs };
  });
}

function itemBody({ title, category, price, qty, pictures, attributes }) {
  return {
    family_name: title,
    category_id: category,
    price,
    currency_id: "ARS",
    available_quantity: qty,
    buying_mode: "buy_it_now",
    condition: "new",
    listing_type_id: "gold_special",
    pictures: pictures.map((source) => ({ source })),
    attributes: Object.entries(attributes).filter(([, v]) => v !== "" && v != null).map(([id, value]) => ({ id, value_name: String(mlPackageValue(id, value)) })),
    // Política comercial fija: sin envío gratis, con retiro en persona.
    shipping: { local_pick_up: true, free_shipping: false },
  };
}

// Las fotos de Cloudinary se piden en JPG (Mercado Libre no siempre acepta WebP).
function jpgUrl(url) {
  let u = String(url || "");
  if (!/^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//.test(u)) return u;
  u = /\bf_(webp|avif|gif|auto)\b/.test(u) ? u.replace(/\bf_(webp|avif|gif|auto)\b/, "f_jpg") : u.replace("/image/upload/", "/image/upload/f_jpg/");
  return u.replace(/\.(webp|avif|gif)(\?|$)/i, ".jpg$2");
}

/**
 * Lo que impide publicar, en palabras para el panel. data: { title, category, price, description,
 * attributes, units: [{ value, qty }], photos: [url], checks: { facts, photos, package } }.
 */
function publishProblems(data) {
  const problems = [];
  const checks = data.checks || {};
  for (const [flag, label] of [["facts", "los datos son del producto real"], ["photos", "las fotos son reales y sin logos, textos ni datos de contacto"], ["package", "las medidas y el peso del paquete"]]) {
    if (checks[flag] !== true) problems.push(`Falta confirmar: ${label}.`);
  }
  const title = String(data.title || "");
  if (!title.trim()) problems.push("Falta el título.");
  if (title.length > TITLE_LIMIT) problems.push(`El título tiene más de ${TITLE_LIMIT} caracteres.`);
  if (!/^MLA\d{1,12}$/.test(String(data.category || ""))) problems.push("Falta la categoría.");
  if (!(Number.isFinite(data.price) && data.price >= 1)) problems.push("Falta el precio.");
  const photos = Array.isArray(data.photos) ? data.photos : [];
  if (!photos.length) problems.push("Falta al menos una foto.");
  // Antes: hasta LISTING_PHOTOS. Ahora uno menos: el último lugar es de la placa de IGWT.
  if (photos.length > PRODUCT_PHOTOS) problems.push(`Mercado Libre admite ${LISTING_PHOTOS} fotos y la última es la de IGWT: elegí hasta ${PRODUCT_PHOTOS} del producto (hay ${photos.length}).`);

  const units = Array.isArray(data.units) ? data.units : [];
  if (!units.length) problems.push("No hay nada para publicar: todas las variantes están sin stock o ya están en Mercado Libre.");
  if (units.length > VARIANT_LIMIT) problems.push(`Son hasta ${VARIANT_LIMIT} variantes por vez.`);
  const multi = units.length > 1 || (units.length === 1 && units[0].value);
  const seen = new Set();
  units.forEach((u, i) => {
    const name = u.value ? `«${u.value}»` : multi ? `${i + 1}` : "";
    if (multi && !u.value) problems.push(`Falta el nombre de la variante ${i + 1}.`);
    if (u.value && seen.has(u.value.toLowerCase())) problems.push(`La variante ${name} está repetida.`);
    if (u.value) seen.add(u.value.toLowerCase());
    if (!(Number.isInteger(u.qty) && u.qty >= 1 && u.qty <= 99999)) problems.push(multi ? `Falta el stock de la variante ${name}.` : "Se necesita stock mayor que cero para publicar.");
  });

  const desc = String(data.description || "");
  if (!(desc.startsWith(HEADER) || desc.startsWith(HEADER.replace(" / ", "\n"))) || !desc.includes(FOOTER)) {
    problems.push("La descripción tiene que empezar con el membrete de IGWTStore e incluir el cierre ¿POR QUÉ COMPRARNOS?.");
  }
  if (EMOJI.test(desc) || EMOJI.test(title)) problems.push("Quitá los emojis.");
  if (/tecnovip/i.test(title + desc)) problems.push("La marca TecnoVip ya no se usa.");

  const attrs = data.attributes || {};
  for (const [field, label] of [["BRAND", "la marca"], ["MODEL", "el modelo"], ["ITEM_CONDITION", "el estado del producto"]]) {
    if (!String(attrs[field] || "").trim()) problems.push(`Falta ${label}.`);
  }
  if (String(attrs.VALUE_ADDED_TAX || "").replace(/\s/g, "").replace(/%$/, "") !== "21") problems.push("El IVA tiene que ser 21 %.");
  if (String(attrs.IMPORT_DUTY || "").replace(/\s/g, "").replace(/%$/, "") !== "0") problems.push("El impuesto interno tiene que ser 0 %.");
  for (const field of PACKAGE) {
    const unit = field.endsWith("WEIGHT") ? "g" : "cm";
    const n = packageMeasure(attrs[field], unit);
    if (!(n > 0 && n <= 100000)) problems.push(`Completá ${PACKAGE_LABELS[field]} en ${unit}.`);
  }
  // Por el título, el nombre en la página o el SKU: un título cambiado no la saca de la regla.
  if (/r36/i.test([title, data.productName, data.sku].filter(Boolean).join(" ")) && data.price < R36_MIN_PRICE) {
    problems.push("Las consolas R36s no pueden bajar de $119.990.");
  }
  return problems;
}

// Lo que dice Mercado Libre al rechazar algo, en palabras para el panel (el original va atrás).
const TRANSLATIONS = [
  [/title.*(length|long|characters)|max.*title/i, "El título es demasiado largo."],
  [/title|family_name/i, "Mercado Libre no acepta el título: revisalo."],
  [/price/i, "Mercado Libre no acepta el precio."],
  [/picture|image/i, "Mercado Libre no acepta alguna de las fotos."],
  [/(missing|required).*attribute|attribute.*(missing|required)/i, "Falta completar una característica obligatoria de la categoría."],
  [/attribute/i, "Hay una característica con un valor que Mercado Libre no acepta."],
  [/category/i, "La categoría elegida no admite esta publicación."],
  [/available_quantity|stock/i, "Mercado Libre no acepta el stock indicado."],
  [/shipping|dimension|package/i, "Revisá las medidas y el peso del paquete."],
  [/gtin|universal/i, "Mercado Libre pide el código de barras del producto."],
  [/description/i, "Mercado Libre no acepta la descripción."],
];
function translate(message) {
  const m = String(message || "").slice(0, 300);
  const hit = TRANSLATIONS.find(([re]) => re.test(m));
  return hit ? `${hit[1]} Mercado Libre dijo: ${m}` : m;
}

/**
 * Un rechazo de Mercado Libre (4xx que no es 408 ni 429) es un "no" seguro: no se creó nada.
 * r es lo que devuelve mlApi.call. Devuelve { reasons, warningsOnly }, o null si el resultado es
 * desconocido (corte, 5xx, 429…).
 */
function rejection(r) {
  if (!r || r.ok || r.kind !== "rejected" || !(r.status >= 400 && r.status < 500) || r.status === 408) return null;
  const body = r.data && typeof r.data === "object" ? r.data : {};
  const causes = Array.isArray(body.cause) ? body.cause.filter((c) => c && typeof c === "object") : [];
  const reasons = causes.filter((c) => c.type === "error" && c.message).map((c) => translate(c.message));
  const warningsOnly = body.error === "validation_error" && causes.length > 0 && reasons.length === 0;
  return { reasons: reasons.length ? reasons : [translate(body.message || r.message || "Mercado Libre rechazó el pedido.")], warningsOnly };
}

module.exports = {
  packageMeasure, mlPackageValue,
  HEADER, FOOTER, CLOSING, TITLE_LIMIT, LISTING_PHOTOS, PRODUCT_PHOTOS, TRUST_PHOTO_PATH, trustPhotoUrl, VARIANT_LIMIT, PACKAGE, MARGIN, OWN_ATTRIBUTES,
  descriptionWith, packageFromProduct, skuCode, listingParts, itemBody, jpgUrl, publishProblems, translate, rejection,
};
