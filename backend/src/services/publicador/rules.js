// Reglas de la ficha del publicador (01/12/2026): qué datos acepta y qué le falta para publicar. Es la copia de
// trastienda (igwt-publicador-ml/equipo/domain.py: product_data, publish_problems, listings, gtin_ok, several,
// package_proposal), con lo que suma la tienda: los datos para la web y en qué canales sale (Mercado Libre, la
// web o los dos). Funciones puras, sin base ni red, para poder probar cada caso.
const ml = require("../ml/mlPublishRules");

const HEADER = ml.HEADER; // "IGWTStore te trae lo mejor / ¡IMPORTADORES DIRECTOS!"
const FOOTER = ml.FOOTER; // "¿POR QUÉ COMPRARNOS?"
const CLOSING = ml.CLOSING;
const BLANK = `${HEADER}\n\n\n${FOOTER}\n`;
const TITLE_LIMIT = 60;
const LISTING_PHOTOS = ml.LISTING_PHOTOS; // 10 por publicación (la última es la placa de IGWT: ver PHOTO_ROOM)
const PHOTO_ROOM = ml.PRODUCT_PHOTOS;     // 9 del producto
const MAX_PHOTOS = 30;                    // por ficha
const MAX_VARIANTS = 20;
const PACKAGE = ml.PACKAGE;
const PACKAGE_LABELS = {
  SELLER_PACKAGE_LENGTH: "el largo del paquete",
  SELLER_PACKAGE_WIDTH: "el ancho del paquete",
  SELLER_PACKAGE_HEIGHT: "el alto del paquete",
  SELLER_PACKAGE_WEIGHT: "el peso del paquete",
};
const MARGIN = { SELLER_PACKAGE_LENGTH: 2, SELLER_PACKAGE_WIDTH: 2, SELLER_PACKAGE_HEIGHT: 1 };
const R36_MIN_PRICE = 119990;
const EMOJI = /[\u{1F000}-\u{1FAFF}☀-➿️]/u;
const SKU_RE = /^[A-Za-z0-9_-]{1,60}$/;
const VISIBILITIES = ["AMBOS", "MINORISTA", "MAYORISTA"];

class Problem extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// La ficha con la que nace (igual que la pantalla de trastienda) más lo de la web.
function defaultData(sku) {
  return {
    title: `Producto ${sku}`,
    category: "",
    price: 0,
    stock: 0,
    description: BLANK,
    attributes: { BRAND: "Genérica", MODEL: sku, ITEM_CONDITION: "Nuevo", VALUE_ADDED_TAX: "21 %", IMPORT_DUTY: "0 %" },
    facts_verified: false,
    photos_verified: false,
    package_verified: false,
    stock_verified: false,
    channels: { ml: true, web: true },
    web: { cost: 0, price: 0, wholesalePrice: 0, visibility: "AMBOS", categoryId: null, supplierId: null, active: true },
  };
}

// Los valores de una característica que admite varios ("Windows, macOS, Linux"). Corta en ", " (con espacio),
// ";" o renglón: una coma decimal como "3,5" queda entera.
function several(value) {
  return String(value || "").split(/\s*[;\n]\s*|,\s+/).map((p) => p.trim()).filter(Boolean);
}

// Código de barras (EAN-8, UPC-A, EAN-13 o GTIN-14) con el dígito verificador bien.
function gtinOk(code) {
  if (!/^(\d{8}|\d{12,14})$/.test(String(code || ""))) return false;
  const digits = String(code);
  const body = digits.slice(0, -1);
  const check = Number(digits.slice(-1));
  let total = 0;
  [...body].reverse().forEach((d, i) => { total += Number(d) * (i % 2 === 0 ? 3 : 1); });
  return (10 - (total % 10)) % 10 === check;
}

function text(value, name, max, required = false) {
  if (value == null) value = "";
  if (typeof value !== "string") throw new Problem(`${name} inválido.`);
  const v = value.replace(/\r/g, "").replace(/\u0000/g, "");
  if (v.length > max) throw new Problem(`${name} es demasiado largo.`);
  if (required && !v.trim()) throw new Problem(`Falta ${name.toLowerCase()}.`);
  return v;
}
function integer(value, name, min = 0, max = 1000000) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (n === "" || n == null) return 0;
  if (!Number.isInteger(n) || n < min || n > max) throw new Problem(`${name} inválido.`);
  return n;
}
function money(value, name) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (n === "" || n == null) return 0;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1e9) throw new Problem(`${name} inválido.`);
  return Math.round(n * 100) / 100;
}

const ALLOWED = new Set([
  "title", "category", "price", "stock", "description", "attributes", "facts_verified", "photos_verified",
  "package_verified", "stock_verified", "skip_photos", "variants", "variant_attribute", "prep_days", "channels", "web", "source",
]);

/**
 * Lo que se guarda de una ficha, validado (la lista blanca de trastienda más channels y web). photoIds: las fotos
 * que tiene la ficha (las de skip_photos y variantes tienen que ser de ahí). Tira Problem con el motivo.
 */
function productData(raw, photoIds = []) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Problem("Ficha inválida.");
  for (const k of Object.keys(raw)) if (!ALLOWED.has(k)) throw new Problem("La ficha contiene campos no permitidos.");
  const ids = new Set(photoIds);
  const out = {
    title: text(raw.title, "Título", 160, true).trim(),
    category: text(raw.category, "Categoría", 20).trim(),
    price: money(raw.price, "Precio"),
    stock: integer(raw.stock, "Stock"),
    description: text(raw.description, "Descripción", 15000),
    attributes: {},
    facts_verified: raw.facts_verified === true,
    photos_verified: raw.photos_verified === true,
    package_verified: raw.package_verified === true,
    stock_verified: raw.stock_verified === true,
  };
  if (raw.source != null) {
    const s = raw.source;
    if (s.supplier !== "impotekno" || typeof s.code !== "string" || !s.code.trim() || s.code.length > 60
        || typeof s.readAt !== "string" || !Number.isFinite(Date.parse(s.readAt))) throw new Problem("Origen del proveedor inválido.");
    out.source = { supplier: s.supplier, code: s.code, listPrice: money(s.listPrice, "Precio de lista"),
      cost: money(s.cost, "Costo del proveedor"), readAt: s.readAt };
  }
  if (out.category && !/^MLA\d{1,12}$/.test(out.category)) throw new Problem("Categoría inválida.");

  const attrs = raw.attributes && typeof raw.attributes === "object" && !Array.isArray(raw.attributes) ? raw.attributes : {};
  const keys = Object.keys(attrs);
  if (keys.length > 100) throw new Problem("Demasiadas características.");
  for (const k of keys) {
    if (!/^[A-Z][A-Z0-9_]{0,79}$/.test(k)) throw new Problem("Característica inválida.");
    const v = text(attrs[k] == null ? "" : String(attrs[k]), "Característica", 250).trim();
    if (v) out.attributes[k] = v;
  }
  // El código de barras escrito en "por qué no tiene" es el código; con código, no va el motivo.
  const typed = (out.attributes.EMPTY_GTIN_REASON || "").replace(/\s/g, "");
  if (/^\d{8,14}$/.test(typed) && !out.attributes.GTIN) out.attributes.GTIN = typed;
  if (out.attributes.GTIN) delete out.attributes.EMPTY_GTIN_REASON;

  if (Array.isArray(raw.skip_photos)) {
    const skip = [...new Set(raw.skip_photos.filter((id) => ids.has(id)))];
    if (skip.length) out.skip_photos = skip;
  }
  if (raw.prep_days != null && raw.prep_days !== "" && raw.prep_days !== 0) {
    out.prep_days = integer(raw.prep_days, "Días de preparación", 1, 30);
  }

  if (Array.isArray(raw.variants) && raw.variants.length) {
    if (raw.variants.length > MAX_VARIANTS) throw new Problem(`Hasta ${MAX_VARIANTS} variantes.`);
    const attribute = text(raw.variant_attribute || "COLOR", "Atributo de la variante", 80);
    if (!/^[A-Z][A-Z0-9_]{0,79}$/.test(attribute)) throw new Problem("Atributo de la variante inválido.");
    const names = new Set();
    const taken = new Set();
    out.variants = raw.variants.map((v) => {
      const value = text(v?.value, "Nombre de la variante", 60).trim();
      if (value && names.has(value.toLowerCase())) throw new Problem("Hay dos variantes con el mismo nombre.");
      if (value) names.add(value.toLowerCase());
      const photos = Array.isArray(v?.photos) ? [...new Set(v.photos.filter((id) => ids.has(id)))] : [];
      for (const p of photos) {
        if (taken.has(p)) throw new Problem("Cada foto puede estar en una sola variante.");
        taken.add(p);
      }
      return { value, stock: integer(v?.stock ?? 0, "Stock"), price: money(v?.price ?? 0, "Precio"), photos };
    });
    out.variant_attribute = attribute;
    out.stock = out.variants.reduce((s, v) => s + v.stock, 0);
  }

  const ch = raw.channels && typeof raw.channels === "object" ? raw.channels : {};
  out.channels = { ml: ch.ml !== false, web: ch.web !== false };
  const w = raw.web && typeof raw.web === "object" ? raw.web : {};
  const visibility = VISIBILITIES.includes(w.visibility) ? w.visibility : "AMBOS";
  const categoryId = w.categoryId == null || w.categoryId === "" ? null : integer(w.categoryId, "Categoría de la web", 1, 1e9);
  const supplierId = w.supplierId == null || w.supplierId === "" ? null : integer(w.supplierId, "Proveedor", 1, 1e9);
  out.web = {
    cost: money(w.cost, "Costo"), price: money(w.price, "Precio minorista"), wholesalePrice: money(w.wholesalePrice, "Precio mayorista"),
    visibility, categoryId, supplierId, active: w.active !== false,
  };
  return out;
}

// Las fotos que van a las publicaciones: todas menos las apartadas (el papel, por ejemplo).
function shown(data, photos) {
  const skip = new Set(data.skip_photos || []);
  return photos.filter((p) => !skip.has(p.id));
}

const variantCode = (value) => String(value || "").replace(/[^A-Za-z0-9]+/g, "").toUpperCase().slice(0, 20) || "VAR";

/**
 * Lo que se manda a Mercado Libre: una publicación por variante, o una sola. Las fotos que no son de ninguna
 * variante (el envase, una tabla de medidas) van en todas. photos: [{ id, url }] en orden.
 */
function listings(data, photos, sku) {
  const visible = shown(data, photos);
  const variants = data.variants || [];
  if (!variants.length) {
    return [{ value: "", stock: data.stock, price: data.price, photos: visible, attributes: { ...data.attributes, SELLER_SKU: data.attributes.SELLER_SKU || sku } }];
  }
  const attribute = data.variant_attribute || "COLOR";
  const assigned = new Set(variants.flatMap((v) => v.photos));
  const common = visible.filter((p) => !assigned.has(p.id));
  return variants.map((v) => {
    const own = new Set(v.photos);
    const attributes = { ...data.attributes };
    if (attribute === "COLOR") delete attributes.MAIN_COLOR; // un color por publicación
    attributes[attribute] = v.value;
    attributes.SELLER_SKU = `${sku}-${variantCode(v.value)}`.slice(0, 60);
    return { value: v.value, stock: v.stock, price: v.price || data.price, photos: [...visible.filter((p) => own.has(p.id)), ...common], attributes };
  });
}

/**
 * "Le faltan N cosas": lo que impide publicar, en el orden de trastienda (domain.publish_problems) más lo de la
 * web. photos: [{ id }] de la ficha, en orden.
 */
function publishProblems(data, photos) {
  const problems = [];
  const visible = shown(data, photos);
  const channels = data.channels || { ml: true, web: true };
  const toMl = channels.ml !== false;
  const toWeb = channels.web !== false;
  if (!toMl && !toWeb) problems.push("Elegí dónde publicarlo: Mercado Libre, la web o los dos.");

  for (const [flag, label] of [["facts_verified", "datos reales del producto"], ["photos_verified", "fotos reales y sin contenido prohibido"], ["package_verified", "medidas y peso del paquete medidos"], ["stock_verified", "stock real"]]) {
    if (!data[flag]) problems.push(`Falta verificar: ${label}.`);
  }
  const attrs = data.attributes || {};
  for (const code of several(attrs.GTIN || "")) {
    if (!gtinOk(code)) problems.push(`El código de barras ${code} no da bien: revisá los números.`);
  }
  if (!visible.length) problems.push("Falta al menos una foto para publicar.");
  if (toMl && data.price < 1) problems.push("Falta el precio.");
  if (toMl && !data.category) problems.push("Falta categoría.");

  const variants = data.variants || [];
  if (variants.length) {
    const have = new Set(visible.map((p) => p.id));
    const common = [...have].filter((id) => !variants.some((v) => v.photos.includes(id))).length;
    if (variants.length < 2) problems.push("Hay una sola variante: agregá otra o quitá las variantes del paso Fotos.");
    variants.forEach((v, i) => {
      const name = `«${v.value || `Variante ${i + 1}`}»`;
      const own = v.photos.filter((id) => have.has(id)).length;
      if (!v.value) problems.push(`Falta el nombre de la variante ${i + 1}.`);
      if (!own) problems.push(`La variante ${name} no tiene ninguna foto propia.`);
      else if (toMl && own + common > PHOTO_ROOM) problems.push(`La variante ${name} tiene ${own + common} fotos entre propias y compartidas. Dejá hasta ${PHOTO_ROOM} para reservar lugar para la placa de IGWT.`);
      if (v.stock < 1) problems.push(`Cargá el stock de la variante ${name}.`);
    });
  } else {
    if (toMl && visible.length > PHOTO_ROOM) {
      const excess = visible.length - PHOTO_ROOM;
      problems.push(`Hay ${visible.length} fotos seleccionadas. El publicador admite ${PHOTO_ROOM} fotos del producto para Mercado Libre y reserva un lugar para la placa de IGWT. Marcá «No publicarla» en ${excess === 1 ? "1 foto" : excess + " fotos"} más.`);
    }
    if (data.stock < 1) problems.push("Se necesita stock mayor que cero para publicar.");
  }

  const desc = data.description || "";
  if (toMl) {
    if (!(desc.startsWith(HEADER) || desc.startsWith(HEADER.replace(" / ", "\n"))) || !desc.includes(FOOTER)) {
      problems.push("La descripción debe empezar con el membrete IGWTStore e incluir el cierre ¿POR QUÉ COMPRARNOS?.");
    }
  }
  if (EMOJI.test(desc)) problems.push("Quitá los emojis de la descripción.");
  if (`${data.title || ""}${desc}`.toLowerCase().includes("tecnovip")) problems.push("La marca TecnoVip ya no se usa.");
  if (toMl) {
    for (const [field, label] of [["BRAND", "la marca"], ["MODEL", "el modelo"], ["ITEM_CONDITION", "el estado del producto"]]) {
      if (!attrs[field]) problems.push(`Falta ${label}.`);
    }
    if (String(attrs.VALUE_ADDED_TAX || "").replace(/\s/g, "").replace(/%+$/, "") !== "21") problems.push("El IVA debe ser 21%.");
    if (String(attrs.IMPORT_DUTY || "").replace(/\s/g, "").replace(/%+$/, "") !== "0") problems.push("El impuesto interno debe ser 0%.");
    for (const field of PACKAGE) {
      const unit = field.endsWith("WEIGHT") ? "g" : "cm";
      const n = ml.packageMeasure(attrs[field], unit);
      if (!(Number.isFinite(n) && n > 0 && n <= 100000)) problems.push(`Completá ${PACKAGE_LABELS[field]} con un valor positivo en ${unit}.`);
    }
  }
  const prices = [data.price, ...variants.map((v) => v.price).filter(Boolean)];
  if (String(data.title || "").toLowerCase().includes("r36") && Math.min(...prices) < R36_MIN_PRICE) {
    problems.push("Las consolas R36s no pueden bajar de $119.990.");
  }

  if (toWeb) {
    const w = data.web || {};
    if (!(w.cost > 0)) problems.push("Falta el costo para la web.");
    if (w.visibility !== "MAYORISTA" && !(w.price > 0)) problems.push("Falta el precio minorista de la web.");
    if (w.visibility !== "MINORISTA" && !(w.wholesalePrice > 0)) problems.push("Falta el precio mayorista de la web.");
  }
  return problems;
}

// A qué paso manda cada problema (igual que trastienda, app.js stepOf; los de la web van a Precio).
function stepOf(problem) {
  const p = String(problem).toLowerCase();
  if (p.startsWith("falta verificar") || p.startsWith("elegí dónde")) return "revisar";
  if (p.includes("foto") || (p.includes("variante") && !p.includes("stock"))) return "fotos";
  if (/precio|stock|paquete|r36|costo/.test(p)) return "precio";
  return "datos";
}

function size(value, limit) {
  const n = typeof value === "string" && /^\d+(?:[.,]\d+)?$/.test(value.trim()) ? Number(value.trim().replace(",", ".")) : value;
  return Number.isFinite(n) && n > 0 && n <= limit ? n : 0;
}
const fmt = (n) => String(Math.round(n * 100) / 100);

/**
 * Las medidas del paquete a partir de lo que anotó el equipo en el papel. product y pack: { length, width,
 * height (cm), weight (g) }, 0 si no está escrito. Primero lo anotado del paquete; si solo está el producto,
 * se le suma el margen de la casa (+2/+2/+1 cm). El peso nunca se estima ni lleva margen. Lo que falta, no va.
 */
function packageProposal(product = {}, pack = {}) {
  const out = {};
  const keys = { SELLER_PACKAGE_LENGTH: "length", SELLER_PACKAGE_WIDTH: "width", SELLER_PACKAGE_HEIGHT: "height", SELLER_PACKAGE_WEIGHT: "weight" };
  for (const field of PACKAGE) {
    const key = keys[field];
    const [unit, limit] = key === "weight" ? ["g", 100000] : ["cm", 300];
    const written = size(pack?.[key], limit);
    const bare = size(product?.[key], limit);
    // Igual que trastienda: el peso del producto solo no se usa para el paquete (sin margen ni estimación).
    if (written) out[field] = { value: `${fmt(written)} ${unit}`, source: "paper" };
    else if (bare && MARGIN[field]) out[field] = { value: `${fmt(bare + MARGIN[field])} ${unit}`, source: "margin" };
  }
  return out;
}

module.exports = {
  Problem, HEADER, FOOTER, CLOSING, BLANK, TITLE_LIMIT, LISTING_PHOTOS, PHOTO_ROOM, MAX_PHOTOS, MAX_VARIANTS, PACKAGE,
  PACKAGE_LABELS, MARGIN, R36_MIN_PRICE, SKU_RE, defaultData, several, gtinOk, productData, shown, listings,
  publishProblems, stepOf, packageProposal, variantCode,
};
