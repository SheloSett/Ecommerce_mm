// Ayudas de pantalla del publicador (01/12/2026): las mismas de trastienda (equipo/static/app.js) para que la
// ficha se comporte igual. Funciones puras, con tests en publicador.test.js.

// Mercado Libre distingue los números puros de las medidas que se envían con su unidad.
export function attributeWithUnit(spec, raw) {
  if (!spec?.defaultUnit) return raw;
  const parts = spec.multiple ? several(raw) : [raw];
  const values = parts.map((value) => /^[+-]?\d+(?:[.,]\d+)?$/.test(String(value).trim()) ? withUnit(value, spec.defaultUnit) : value);
  return values.some((value, i) => value !== parts[i]) ? values.join(", ") : raw;
}

export function attributeError(spec, raw) {
  if (spec.multiple) {
    for (const part of several(raw)) {
      const error = attributeError({ ...spec, multiple: false }, part);
      if (error) return error;
    }
    return "";
  }
  const value = String(attributeWithUnit(spec, raw) ?? "").trim();
  if (!value) return "";
  if (spec.allowCustom === false && spec.values?.length && !spec.values.some((v) => v.localeCompare(value, "es", { sensitivity: "base" }) === 0)) {
    return spec.required ? "Elegí una de las opciones disponibles." : "Elegí una de las opciones disponibles o dejá el campo vacío.";
  }
  if (spec.number) return /^[+-]?\d+(?:[.,]\d+)?$/.test(value) ? "" : "Escribí sólo el número.";
  if (!Array.isArray(spec.units)) return "";
  const exampleUnit = spec.defaultUnit || spec.units[0];
  const example = exampleUnit ? ` Por ejemplo, 7 ${exampleUnit}.` : "";
  const match = value.match(/^([+-]?\d+(?:[.,]\d+)?)\s*([^\d\s.,+-].*)$/u);
  if (!match) return "Escribí el número y la unidad." + example;
  if (spec.units.length && !spec.units.includes(match[2])) return "Usá una de estas unidades: " + spec.units.join(", ") + ".";
  if (/^(?:(?:ITEM|PRODUCT)_)?(?:WIDTH|HEIGHT|LENGTH|WEIGHT)$/.test(spec.id) && Number(match[1].replace(",", ".")) <= 0) return "La medida debe ser mayor que cero.";
  return "";
}

export const STEPS = [
  { id: "fotos", label: "Fotos" },
  { id: "datos", label: "Datos" },
  { id: "precio", label: "Precio y paquete" },
  { id: "revisar", label: "Revisar y publicar" },
];

// A qué paso manda cada problema (stepOf de trastienda; los de la web y "Elegí dónde publicarlo" van a Precio,
// que es donde están el costo, los precios de la web y los canales).
export function stepOf(problem) {
  const p = String(problem || "").toLowerCase();
  if (p.startsWith("elegí dónde")) return "precio";
  if (p.startsWith("falta verificar")) return "revisar";
  if (p.includes("foto") || (p.includes("variante") && !p.includes("stock"))) return "fotos";
  if (/precio|stock|paquete|r36|costo/.test(p)) return "precio";
  return "datos";
}

// Los problemas agrupados por paso (los de "falta verificar" no se cuentan en Revisar: son los tildes).
export function problemsByStep(problems = []) {
  const out = { fotos: [], datos: [], precio: [], revisar: [] };
  for (const p of problems) out[stepOf(p)].push(p);
  return out;
}

export function faltanText(n) {
  if (!n) return "Completo";
  return n === 1 ? "Falta 1 cosa" : `Faltan ${n} cosas`;
}

export function estadoText(state, problems = 0) {
  if (state === "published") return "Publicado";
  if (state === "partial" || state === "uncertain") return "Hay que revisar";
  if (state === "publishing") return "Publicando…";
  if (!problems) return "Listo para publicar";
  return problems === 1 ? "Le falta 1 cosa" : `Le faltan ${problems} cosas`;
}

// El paso con el que se abre la ficha (trastienda): publicada → Revisar; sin fotos → Fotos; si no, el primero
// con problemas de Fotos, Datos o Precio, y si no hay, Revisar.
export function firstStep(ficha) {
  if (!ficha) return "fotos";
  if (["published", "partial", "uncertain", "publishing"].includes(ficha.state)) return "revisar";
  if (!ficha.photos?.length) return "fotos";
  const by = problemsByStep(ficha.problems);
  if (by.fotos.length) return "fotos";
  if (by.datos.length) return "datos";
  if (by.precio.length) return "precio";
  return "revisar";
}

// Agrega al título las palabras de una búsqueda frecuente que todavía no tenga (chips de trastienda).
export function addWords(title, phrase) {
  const have = new Set(String(title || "").toLowerCase().split(/\s+/).filter(Boolean));
  const extra = String(phrase || "").split(/\s+/).filter((w) => w && !have.has(w.toLowerCase()));
  return { title: extra.length ? `${String(title || "").trim()} ${extra.join(" ")}`.trim() : title, added: extra.length };
}

// "12 cm" → 12; "350 g" → 350; otra cosa → "".
export function measure(value, unit) {
  const m = String(value || "").trim().replace(",", ".").match(new RegExp(`^(\\d+(?:\\.\\d+)?)\\s*${unit}$`));
  return m ? m[1] : "";
}
export function withUnit(value, unit) {
  const v = String(value ?? "").trim().replace(",", ".");
  return v ? `${v} ${unit}` : "";
}

// Un número escrito a mano, como se escribe acá (01/12/2026, el dueño no podía poner centavos):
// "29999,50" → 29999.5 · "29.999,50" → 29999.5 · "29.999" → 29999 (punto de miles) · "29999.5" → 29999.5 ·
// "29999," (a mitad de escribir) → 29999. Lo que no se entiende, o negativo, da 0. Hasta 2 decimales.
export function parseDecimal(text) {
  let t = String(text ?? "").trim().replace(/[\s$]/g, "");
  if (!t) return 0;
  if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, "");
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
}
// Y al revés, para mostrarlo en la casilla: 29999.5 → "29999,5"; 0 → "".
export function showDecimal(n) {
  return Number(n) ? String(Number(n)).replace(".", ",") : "";
}

// Valores de una característica de varios valores ("A, B; C").
export function several(value) {
  return String(value || "").split(/\s*[;\n]\s*|,\s+/).map((p) => p.trim()).filter(Boolean);
}

// Búsqueda de Mercado Libre para "Mirá a cuánto se vende hoy" (listado.mercadolibre.com.ar/palabras-con-guiones).
export function mlSearchLink(title) {
  const q = String(title || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return q ? `https://listado.mercadolibre.com.ar/${q}` : null;
}
