// "Buscar con IA" en Productos → Mercado Libre → "En la página y no en Mercado Libre".
//
// Para los productos de la página que no tienen candidato por SKU ni por título, le pide a Claude que
// busque entre las publicaciones sin vincular las que son el mismo artículo con otro nombre. Lo que
// encuentra queda como sugerencia (ml_product_notes.aiHints, ver mlMissing.js): nada se vincula solo.
//
// - Clave: ANTHROPIC_API_KEY en backend/.env (la misma del alta de productos con IA). Modelo: ML_AI_MODEL,
//   o claude-opus-5-5.
// - Una búsqueda a la vez, de a 30 productos por pedido y hasta 300 por búsqueda. La lista de
//   publicaciones va en la parte fija del pedido, con caché: los pedidos siguientes la leen a un décimo
//   del precio.
// - Solo viajan nombres, SKU, variantes, el comienzo de la descripción y los títulos de las
//   publicaciones: ningún dato de clientes.
// - La respuesta se valida: solo se guardan productos de ese pedido y publicaciones de la lista.
const AnthropicLib = require("@anthropic-ai/sdk");
const Anthropic = AnthropicLib.Anthropic || AnthropicLib.default || AnthropicLib;

const mlMissing = require("./mlMissing");

const MODEL = () => String(process.env.ML_AI_MODEL || "").trim() || "claude-opus-5-5";
const CHUNK = 30;
const PER_RUN = 300;
const REASON_MAX = 160;

const INSTRUCTIONS = `Comparás el catálogo de una tienda de tecnología de Argentina (IGWTStore) con sus propias publicaciones de Mercado Libre. Muchas veces el mismo artículo tiene nombres distintos en los dos lados.

Para cada producto de la página, indicá qué publicaciones de la lista son EL MISMO artículo: misma marca y mismo modelo. Un color o variante del mismo modelo también cuenta, porque en Mercado Libre cada color suele ser una publicación aparte.

No cuentan como el mismo artículo:
- otro modelo de la misma marca o de la misma línea (por ejemplo "Pro" contra el común, o "Max" contra "Plus");
- otra capacidad, potencia, medida o largo (64 GB contra 128 GB, 20 W contra 35 W, 1 m contra 2 m);
- un accesorio, repuesto o funda para ese producto;
- un pack o combo de varias unidades contra una sola unidad, o al revés.

Confianza "alta": estás seguro de que es el mismo artículo. "media": es probable, pero el título deja una duda que una persona tiene que mirar. Si dudás más que eso, no lo pongas. Si ninguna publicación corresponde, dejá la lista vacía: es lo más común.

En "reason" escribí una frase corta en castellano que explique por qué es el mismo (por ejemplo "Mismo modelo LP40, el título de Mercado Libre agrega 'TWS'"). Usá solo los identificadores que aparecen en los datos (W… para los productos, L… para las publicaciones).`;

const SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          product: { type: "string" },
          matches: {
            type: "array",
            items: {
              type: "object",
              properties: {
                listing:    { type: "string" },
                confidence: { type: "string", enum: ["alta", "media"] },
                reason:     { type: "string" },
              },
              required: ["listing", "confidence", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: ["product", "matches"],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
};

const oneLine = (s, max) => {
  const t = String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

function catalogText(open) {
  return open.map((p) => {
    const sku = p.skus.length ? ` | SKU ${p.skus.slice(0, 3).map((s) => oneLine(s, 40)).join(", ")}` : "";
    return `L${p.id}: ${p.titles.slice(0, 3).map((t) => oneLine(t, 200)).join(" / ")}${sku}`;
  }).join("\n");
}

function productsText(products) {
  return products.map((p) => {
    const parts = [`W${p.productId}: ${oneLine(p.name, 200)}`];
    if (p.sku) parts.push(`SKU ${oneLine(p.sku, 40)}`);
    if (p.variants.length) parts.push(`variantes: ${p.variants.slice(0, 12).map((v) => oneLine(v, 40)).join(", ")}`);
    if (p.description) parts.push(oneLine(p.description, 200));
    return parts.join(" | ");
  }).join("\n");
}

// Mensaje para el panel según el error de la API (nunca el detalle crudo: puede traer datos de la cuenta).
function errorMessage(err) {
  if (err instanceof Anthropic.AuthenticationError) return "La clave de la IA (ANTHROPIC_API_KEY) no es válida";
  if (err instanceof Anthropic.PermissionDeniedError) return "La clave de la IA no tiene permiso para este modelo";
  if (err instanceof Anthropic.RateLimitError) return "La IA está saturada o sin saldo: probá en un rato";
  if (err instanceof Anthropic.BadRequestError) return "La IA rechazó el pedido";
  if (err instanceof Anthropic.APIConnectionError) return "No se pudo conectar con la IA";
  if (err instanceof Anthropic.APIError) return `La IA respondió con un error (${err.status ?? "?"})`;
  return "Error inesperado con la IA";
}

/**
 * Un pedido a Claude con un grupo de productos. Devuelve { ok, results: Map(productId → [{ poolId,
 * confidence, reason }]) } con lo ya validado, o { ok: false, error }.
 */
async function askClaude(client, catalog, products, openIds) {
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL(),
      max_tokens: 16000,
      // Si el modelo declinara por política, la API reintenta sola con otro modelo.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      system: [
        { type: "text", text: INSTRUCTIONS },
        { type: "text", text: `Publicaciones de Mercado Libre sin vincular:\n${catalog}`, cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: `Productos de la página:\n${productsText(products)}` }],
    });
  } catch (err) {
    console.error("[mercadolibre] IA:", err?.constructor?.name || "Error", err?.status ?? "");
    return { ok: false, error: errorMessage(err) };
  }
  if (response.stop_reason === "refusal") return { ok: false, error: "La IA no quiso responder este grupo" };
  if (response.stop_reason === "max_tokens") return { ok: false, error: "La respuesta de la IA quedó cortada" };
  const text = (response.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "La IA respondió algo que no se pudo leer" };
  }
  return { ok: true, results: validate(data, products, openIds) };
}

// Solo productos del pedido y publicaciones de la lista; sin repetidos, sin las que el admin ya
// descartó, y como mucho 4 por producto.
function validate(data, products, openIds) {
  const asked = new Map(products.map((p) => [p.productId, new Set(p.dismissed)]));
  const out = new Map();
  for (const r of Array.isArray(data?.results) ? data.results : []) {
    const m = typeof r?.product === "string" ? r.product.trim().match(/^W(\d{1,9})$/) : null;
    const productId = m ? Number(m[1]) : null;
    if (!productId || !asked.has(productId)) continue;
    const dismissed = asked.get(productId);
    const list = out.get(productId) || [];
    for (const x of Array.isArray(r.matches) ? r.matches : []) {
      const lm = typeof x?.listing === "string" ? x.listing.trim().match(/^L(\d{1,9})$/) : null;
      const poolId = lm ? Number(lm[1]) : null;
      if (!poolId || !openIds.has(poolId) || dismissed.has(poolId) || list.some((h) => h.poolId === poolId)) continue;
      const confidence = x.confidence === "alta" ? "alta" : x.confidence === "media" ? "media" : null;
      if (!confidence) continue;
      list.push({ poolId, confidence, reason: oneLine(x.reason, REASON_MAX) || null });
    }
    out.set(productId, list.slice(0, 4));
  }
  return out;
}

// ─── Una búsqueda a la vez ──────────────────────────────────────────────────

let state = { running: false, done: 0, total: 0, found: 0, remaining: 0, startedAt: null, finishedAt: null, error: null, by: null };
let running = null;
let defaultClient = null;

function getClient() {
  const key = String(process.env.ANTHROPIC_API_KEY || "").trim();
  if (!key) return null;
  if (!defaultClient) defaultClient = new Anthropic({ apiKey: key, timeout: 180 * 1000, maxRetries: 2 });
  return defaultClient;
}

function aiStatus() {
  return { available: !!String(process.env.ANTHROPIC_API_KEY || "").trim(), ...state };
}

async function run({ client, now, force }) {
  const { products, remaining, open } = await mlMissing.forAiSearch({ force, limit: PER_RUN });
  state.total = products.length;
  state.remaining = remaining;
  if (!products.length) return;
  // Sin publicaciones para comparar no hay nada que buscar: quedan revisados igual.
  if (!open.length) {
    for (const p of products) await mlMissing.saveAiHints(p.productId, [], now());
    state.done = products.length;
    return;
  }
  const catalog = catalogText(open);
  const openIds = new Set(open.map((p) => p.id));
  for (let i = 0; i < products.length; i += CHUNK) {
    const chunk = products.slice(i, i + CHUNK);
    const r = await askClaude(client, catalog, chunk, openIds);
    if (!r.ok) {
      state.error = r.error;
      return;
    }
    for (const p of chunk) {
      const hints = r.results.get(p.productId) || [];
      await mlMissing.saveAiHints(p.productId, hints, now());
      if (hints.length) state.found++;
    }
    state.done += chunk.length;
  }
}

/**
 * Empieza una búsqueda en segundo plano (si ya hay una, no empieza otra). Devuelve { ok, started,
 * promise } — el panel no espera: mira el avance con aiStatus().
 */
function startAiSearch({ actor = null, force = false, client = null, now = () => new Date() } = {}) {
  if (running) return { ok: true, started: false, promise: running };
  const c = client || getClient();
  if (!c) return { ok: false, status: 503, error: "Falta ANTHROPIC_API_KEY en el servidor" };
  state = { running: true, done: 0, total: 0, found: 0, remaining: 0, startedAt: now(), finishedAt: null, error: null, by: actor ? String(actor).slice(0, 120) : null };
  running = run({ client: c, now, force: !!force })
    .catch((err) => {
      console.error("[mercadolibre] búsqueda con IA:", err);
      state.error = "Error inesperado en la búsqueda con IA";
    })
    .finally(() => {
      state.running = false;
      state.finishedAt = now();
      running = null;
    });
  return { ok: true, started: true, promise: running };
}

module.exports = { startAiSearch, aiStatus, catalogText, productsText, validate, SCHEMA, MODEL };
