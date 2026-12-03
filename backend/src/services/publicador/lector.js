// Claude en el publicador (01/12/2026): leer las fotos y armar la ficha, identificar el producto para buscar su
// categoría, separar las fotos por color y proponer títulos. Es el lector de trastienda
// (igwt-publicador-ml/equipo/lector.py: _ask, identify, draft, sort_photos, pick, titles) con las mismas
// instrucciones base (prompts.js, más las reglas locales de compatibilidad) y el mismo post-proceso. Las fotos van por URL de Cloudinary con
// el tamaño de trastienda (1568 px JPEG 85 para leer; 768 px JPEG 80 para separar colores).
//
// Clave: ANTHROPIC_API_KEY (la misma de la tienda). Las funciones tiran rules.Problem con el mensaje para la
// persona (los de trastienda); nunca el detalle del proveedor.
const AnthropicLib = require("@anthropic-ai/sdk");
const Anthropic = AnthropicLib.Anthropic || AnthropicLib.default || AnthropicLib;
const P = require("./prompts");
const rules = require("./rules");
const { getClient, MODEL } = require("../ml/mlPublishAi");

const MAX_PHOTOS = 6;
const SORT_MAX = 40;
const { Problem } = rules;

const MEASURES = {
  type: "object",
  properties: { largo_cm: { type: "number" }, ancho_cm: { type: "number" }, alto_cm: { type: "number" }, peso_g: { type: "number" } },
  required: ["largo_cm", "ancho_cm", "alto_cm", "peso_g"],
  additionalProperties: false,
};
const SCHEMA = {
  type: "object",
  properties: {
    datos_del_equipo: {
      type: "object",
      properties: { texto: { type: "string" }, unidades: { type: "integer" }, producto: MEASURES, paquete: MEASURES, fotos_del_papel: { type: "array", items: { type: "integer" } } },
      required: ["texto", "unidades", "producto", "paquete", "fotos_del_papel"],
      additionalProperties: false,
    },
    tipo_de_producto: { type: "string" },
    confianza: { type: "string", enum: ["alta", "media", "baja"] },
    titulo: { type: "string" },
    descripcion: { type: "string" },
    marca: { type: "string" },
    modelo: { type: "string" },
    color: { type: "string" },
    codigo_de_barras: { type: "string" },
    atributos: {
      type: "array",
      items: { type: "object", properties: { id: { type: "string" }, valor: { type: "string" }, confirmado: { type: "boolean" } }, required: ["id", "valor", "confirmado"], additionalProperties: false },
    },
    dudas: { type: "array", items: { type: "string" } },
    fotos_con_problemas: {
      type: "array",
      items: { type: "object", properties: { foto: { type: "integer" }, motivo: { type: "string" } }, required: ["foto", "motivo"], additionalProperties: false },
    },
  },
  required: ["datos_del_equipo", "fotos_con_problemas", "tipo_de_producto", "confianza", "titulo", "descripcion", "marca", "modelo", "color", "codigo_de_barras", "atributos", "dudas"],
  additionalProperties: false,
};
const IDENTIFY_SCHEMA = {
  type: "object",
  properties: { tipo_de_producto: { type: "string" }, busqueda: { type: "string" } },
  required: ["tipo_de_producto", "busqueda"],
  additionalProperties: false,
};
const SORT_SCHEMA = {
  type: "object",
  properties: {
    colores: { type: "array", items: { type: "object", properties: { color: { type: "string" }, fotos: { type: "array", items: { type: "integer" } } }, required: ["color", "fotos"], additionalProperties: false } },
    comunes: { type: "array", items: { type: "integer" } },
    fotos_del_papel: { type: "array", items: { type: "integer" } },
  },
  required: ["colores", "comunes", "fotos_del_papel"],
  additionalProperties: false,
};
const TITLES_SCHEMA = {
  type: "object",
  properties: { titulos: { type: "array", items: { type: "string" } } },
  required: ["titulos"],
  additionalProperties: false,
};

const EMOJI = /[\u{1F000}-\u{1FAFF}\u2600-\u27BF\uFE0F]/gu;
function clean(value, limit) {
  return (typeof value === "string" ? value : "").replace(EMOJI, "").replace(/\r/g, "").replace(/\u0000/g, "").trim().slice(0, limit);
}
function title(value) {
  let t = clean(value, 200).split(/\s+/).filter(Boolean).join(" ");
  if (t.length > rules.TITLE_LIMIT) t = t.slice(0, rules.TITLE_LIMIT + 1).replace(/\s+\S*$/, "").slice(0, rules.TITLE_LIMIT);
  return t;
}
const isInt = (n) => Number.isInteger(n);

// La foto de Cloudinary con el tamaño que pide trastienda (sin bajarla acá: Claude la toma de la URL).
function sized(url, side, quality) {
  const m = String(url || "").match(/^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.*)$/);
  return m ? `${m[1]}c_limit,w_${side},h_${side},q_${quality},f_jpg/${m[2]}` : url;
}
const imageBlock = (url, side = 1568, quality = 85) => ({ type: "image", source: { type: "url", url: sized(url, side, quality) } });

/** Un pedido con respuesta en JSON (el _ask de trastienda). Devuelve { data, model }. */
async function ask(client, system, schema, effort, content) {
  if (!client) throw new Problem("Para usar a Claude falta cargar su clave (ANTHROPIC_API_KEY) en el servidor.", 503);
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL(),
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system,
      output_config: { effort, format: { type: "json_schema", schema } },
      messages: [{ role: "user", content }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new Problem("La clave de Claude no es válida. Avisale al dueño.", 503);
    if (err instanceof Anthropic.RateLimitError) throw new Problem("Claude está muy ocupado. Probá de nuevo en unos minutos.", 503);
    if (err instanceof Anthropic.APIConnectionError) throw new Problem("No se pudo conectar con Claude. Probá de nuevo.", 503);
    if (err instanceof Anthropic.APIError) {
      // Nunca se reenvía el detalle del proveedor: queda el número en el log y se explica en palabras.
      console.error("[publicador] Claude", err.status ?? "?", err.request_id || err.requestID || "");
      if (/credit balance/i.test(String(err.message || ""))) throw new Problem("La cuenta de Claude se quedó sin saldo. Avisale al dueño.", 503);
      if ((err.status || 0) >= 500) throw new Problem("Claude no está disponible ahora. Probá más tarde.", 503);
      throw new Problem("Claude no pudo procesar estas fotos.", 503);
    }
    console.error("[publicador] Claude:", err?.constructor?.name || "Error");
    throw new Problem("No se pudo conectar con Claude. Probá de nuevo.", 503);
  }
  if (response.stop_reason === "refusal") throw new Problem("Claude no quiso procesar estas fotos. Completá la ficha a mano.");
  if (response.stop_reason === "max_tokens") throw new Problem("La respuesta de Claude quedó incompleta. Probá de nuevo.", 503);
  const text = (response.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Problem("Claude respondió en un formato inesperado. Probá de nuevo.", 503);
  return { data, model: response.model };
}

function photosContent(urls, text) {
  const list = urls.slice(0, MAX_PHOTOS);
  if (!list.length) throw new Problem("Subí al menos una foto antes de pedir el borrador.");
  return [...list.map((u) => imageBlock(u)), { type: "text", text }];
}

/** Primera mirada: qué es, para buscar su categoría. Devuelve { productType, query }. */
async function identify(client, urls, notes = "") {
  const text = String(notes || "").trim() ? `Nota del equipo:\n${String(notes).trim()}` : "Sin nota del equipo.";
  const { data } = await ask(client, P.IDENTIFY, IDENTIFY_SCHEMA, "low", photosContent(urls, text));
  return { productType: clean(data.tipo_de_producto, 120), query: clean(data.busqueda, 120).split(/\s+/).filter(Boolean).join(" ") };
}

const PACKAGE_LINE = /paquete|embala/i;
const MEASURE_WORD = /medida|peso|tamaño|dimens/i;
const DOUBT_WORDS = /\b(a|por|sin) confirmar\b|según (los datos d)?el equipo|no se pudo (confirmar|verificar)/i;
const measures = (raw) => {
  const r = raw && typeof raw === "object" ? raw : {};
  return { length: r.largo_cm, width: r.ancho_cm, height: r.alto_cm, weight: r.peso_g };
};

// Solo dimensiones del artículo entero: por ejemplo MAX_HEIGHT y PACKAGE_HEIGHT son otros datos.
const PRODUCT_MEASURES = {
  HEIGHT: "height", WIDTH: "width", LENGTH: "length", WEIGHT: "weight",
};
function productMeasure(spec, product) {
  const key = PRODUCT_MEASURES[spec.id.replace(/^(?:ITEM|PRODUCT)_/, "")];
  const value = product[key];
  if (!Number.isFinite(value) || value <= 0) return "";
  const units = key === "weight" ? { g: 1, kg: 0.001, mg: 1000 } : { cm: 1, mm: 10, m: 0.01 };
  const base = Object.keys(units)[0];
  if (spec.number) {
    // Un campo sin unidad sólo es inequívoco si la etiqueta la indica.
    const unit = spec.name?.match(/\b(cm|mm|m|kg|mg|g)\b/i)?.[1]?.toLowerCase();
    return unit && units[unit] ? String(Number((value * units[unit]).toPrecision(12))) : "";
  }
  const unit = spec.units?.length ? Object.keys(units).find((u) => spec.units.includes(u)) : base;
  return unit ? `${Number((value * units[unit]).toPrecision(12))} ${unit}` : "";
}

const fold = (text) => text.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function categoryValue(spec, value) {
  if (!spec.values?.length || spec.units) return value;
  const parts = spec.multiple ? rules.several(value) : [value];
  const matches = parts.map((part) => spec.values.find((v) => fold(v) === fold(part)) || (spec.allowCustom ? part : "")).filter(Boolean);
  return [...new Set(matches)].join(", ");
}

/**
 * La ficha a partir de las fotos (el draft de trastienda). category: nombre de la categoría de ML; attributes: las
 * de la categoría [{ id, name, required, values, multiple }]; colors: nombres si se publica en varios colores.
 */
async function draft(client, { sku, urls, notes = "", category = null, attributes = [], colors = [] }) {
  let request = `Código interno del producto: ${sku}.`;
  if (colors.length) {
    request += `\n\nEste producto se publica en varios colores (${colors.join(", ")}), cada uno con sus fotos. No pongas un color en el título, dejá "color" vacío y en la descripción nombrá los colores disponibles.`;
  }
  if (String(notes || "").trim()) request += `\n\nNota del equipo:\n${String(notes).trim()}`;
  const allowed = new Map(attributes.map((a) => [a.id, a]));
  if (category && allowed.size) {
    request += `\n\nCategoría de Mercado Libre: ${category}. Completá también las características opcionales confirmadas, aunque ya cites el dato en la descripción. Usá las medidas del producto para Altura, Ancho, Largo y Peso. Si el papel indica tres dimensiones sin etiquetas, leelas en orden largo × ancho × alto y anotá en dudas que se revise el orden. Cuando la nota enumera varios colores disponibles, no elijas uno como principal salvo que puedas identificar el de esta unidad. Para afirmar o negar que es a prueba de agua hace falta una indicación explícita del equipo o del fabricante.\nCaracterísticas de la categoría:`;
    for (const a of allowed.values()) {
      request += `\n- ${a.id} | ${a.name}`;
      if (a.required) request += " | obligatoria";
      if (a.multiple) request += " | admite varios valores: poné todos los confirmados, separados por coma y espacio";
      if (a.units?.length) request += ` | unidades: ${a.units.join(", ")}`;
      if (!a.units && a.values?.length) request += a.allowCustom
        ? ` | sugerencias (también admite otros valores confirmados): ${a.values.join(", ")}`
        : ` | opciones: ${a.values.join(", ")}`;
    }
  }
  request += "\n\nPrepará el borrador de la ficha a partir de estas fotos.";
  const content = photosContent(urls, request);
  const { data, model } = await ask(client, P.SYSTEM, SCHEMA, "high", content);

  // Las medidas del paquete no van en la descripción: van en sus campos.
  const body = clean(data.descripcion, 12000).split("\n")
    .filter((line) => !(PACKAGE_LINE.test(line) && MEASURE_WORD.test(line) && /\d/.test(line)))
    .join("\n");
  const t = title(data.titulo);
  if (!t || !body.trim()) throw new Problem("Claude no pudo armar un borrador con estas fotos.", 503);

  const attrs = {
    BRAND: clean(data.marca, 100) || "Genérica",
    MODEL: clean(data.modelo, 100) || sku,
    ITEM_CONDITION: "Nuevo",
    VALUE_ADDED_TAX: "21 %",
    IMPORT_DUTY: "0 %",
    SELLER_SKU: sku,
  };
  const color = colors.length ? "" : clean(data.color, 60);
  if (color && !allowed.size) attrs.COLOR = color;
  const doubts = (Array.isArray(data.dudas) ? data.dudas : []).filter((d) => typeof d === "string").map((d) => clean(d, 400));
  // El código leído en la caja vale solo si su dígito verificador da bien.
  const barcode = clean(data.codigo_de_barras, 40).replace(/\D/g, "");
  if (barcode && rules.gtinOk(barcode)) attrs.GTIN = barcode;
  else if (barcode) doubts.push(`El código de barras leído en la foto (${barcode}) no da bien: copialo del envase.`);
  for (const item of Array.isArray(data.atributos) ? data.atributos : []) {
    if (!item || typeof item !== "object" || !allowed.has(item.id)) continue;
    if (item.confirmado !== true || (colors.length && (item.id === "COLOR" || item.id === "MAIN_COLOR"))) continue;
    const spec = allowed.get(item.id);
    const value = categoryValue(spec, clean(item.valor, 200));
    if (value) attrs[spec.id] = value;
  }
  const team = data.datos_del_equipo || {};
  const product = measures(team.producto);
  for (const spec of allowed.values()) {
    const measured = productMeasure(spec, product);
    if (measured) attrs[spec.id] = measured;
    if (!attrs[spec.id] && color && (spec.id === "COLOR" || spec.id === "MAIN_COLOR")) {
      const isSingle = !/[,;/]|\s+y\s+/i.test(color);
      const value = (spec.multiple || isSingle) && categoryValue(spec, color);
      if (value) attrs[spec.id] = value;
    }
    if (spec.required && !attrs[spec.id]) doubts.push(`Mercado Libre pide «${spec.name}» y no se pudo confirmar con las fotos.`);
  }
  if (DOUBT_WORDS.test(body)) doubts.unshift("La descripción quedó con una frase de duda: corregila antes de publicar.");

  const shown = content.length - 1;

  const paperPhotos = [...new Set((Array.isArray(team.fotos_del_papel) ? team.fotos_del_papel : []).filter((n) => isInt(n) && n >= 1 && n <= shown))].sort((a, b) => a - b);
  const photoIssues = (Array.isArray(data.fotos_con_problemas) ? data.fotos_con_problemas : [])
    .filter((i) => i && isInt(i.foto) && i.foto >= 1 && i.foto <= shown && clean(i.motivo, 200))
    .map((i) => ({ photo: i.foto, reason: clean(i.motivo, 200) }))
    .filter((i) => !paperPhotos.includes(i.photo));
  const units = team.unidades;
  return {
    stock: isInt(units) && units > 0 && units <= 100000 ? units : 0,
    package: rules.packageProposal(product, measures(team.paquete)),
    paperText: clean(team.texto, 1500),
    paperPhotos,
    photoIssues,
    title: t,
    description: `${rules.HEADER.replace(" / ", "\n")}\n\n${body}\n\n${rules.CLOSING}`,
    attributes: attrs,
    doubts: doubts.filter(Boolean).slice(0, 20),
    productType: clean(data.tipo_de_producto, 120),
    confidence: ["alta", "media", "baja"].includes(data.confianza) ? data.confianza : "baja",
    photosRead: shown,
    model,
  };
}

/**
 * Qué fotos muestran qué color y cuáles son del papel escrito a mano (sort_photos de trastienda). Los números de
 * foto empiezan en 1. colors queda vacío si el producto viene en un solo color.
 */
async function sortPhotos(client, urls) {
  if (urls.length < 2 || urls.length > SORT_MAX) throw new Problem(`Hacen falta entre 2 y ${SORT_MAX} fotos para separar por color.`);
  const content = [];
  urls.forEach((u, i) => {
    content.push({ type: "text", text: `Foto ${i + 1}:` });
    content.push(imageBlock(u, 768, 80));
  });
  content.push({ type: "text", text: `Separá estas ${urls.length} fotos por color.` });
  const { data } = await ask(client, P.SORT, SORT_SCHEMA, "medium", content);
  const seen = new Set();
  const numbers = (raw) => (Array.isArray(raw) ? raw : []).filter((n) => {
    if (!isInt(n) || n < 1 || n > urls.length || seen.has(n)) return false;
    seen.add(n);
    return true;
  });
  const paper = numbers(data.fotos_del_papel);
  const colors = new Map();
  for (const raw of Array.isArray(data.colores) ? data.colores : []) {
    if (!raw || typeof raw !== "object") continue;
    const words = clean(raw.color, 40).split(/\s+/).filter(Boolean).join(" ");
    const name = words ? words[0].toUpperCase() + words.slice(1).toLowerCase() : "";
    const photos = numbers(raw.fotos);
    if (name && photos.length) colors.set(name, [...(colors.get(name) || []), ...photos]);
  }
  return { colors: colors.size > 1 ? [...colors].map(([value, photos]) => ({ value, photos })) : [], paper };
}

/**
 * Qué fotos mira el borrador cuando hay más de las que puede leer: primero el papel, después una de cada color,
 * después el resto en orden. Índices desde 0.
 */
function pick(total, split, limit = MAX_PHOTOS) {
  if (!split) return Array.from({ length: Math.min(total, limit) }, (_, i) => i);
  const first = [...split.paper.map((n) => n - 1), ...split.colors.map((c) => c.photos[0] - 1)];
  return [...new Set([...first, ...Array.from({ length: total }, (_, i) => i)])].slice(0, limit);
}

/** Hasta tres títulos con lo ya confirmado y las búsquedas frecuentes de la categoría. */
async function titles(client, current, facts, words) {
  let request = `Título actual: ${current}\n\nDatos confirmados:\n`;
  request += Object.entries(facts).filter(([, v]) => v).map(([k, v]) => `- ${k}: ${v}`).join("\n") || "(ninguno)";
  request += "\n\nBúsquedas más frecuentes de la categoría:\n";
  request += words.map((w) => `- ${w}`).join("\n") || "(sin datos)";
  const { data } = await ask(client, P.TITLES, TITLES_SCHEMA, "low", [{ type: "text", text: request }]);
  const out = [];
  for (const t of Array.isArray(data.titulos) ? data.titulos : []) {
    const v = title(t);
    if (v && !out.includes(v) && v !== current) out.push(v);
  }
  return out.slice(0, 3);
}

module.exports = { identify, draft, sortPhotos, pick, titles, sized, getClient, SCHEMA, SORT_SCHEMA, TITLES_SCHEMA, IDENTIFY_SCHEMA };
