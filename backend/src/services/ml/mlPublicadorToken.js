// Acceso a Mercado Libre prestado por el publicador (igwt-publicador-ml, mismo VPS).
//
// Mientras la tienda y el publicador convivan, los dos usan la MISMA aplicación de Mercado Libre. Su
// refresh token es de un solo uso: si lo renovaran los dos, uno dejaría sin acceso al otro. Por eso lo
// renueva solo el publicador, y la tienda le pide un access token vigente por la red interna del VPS
// (GET http://igwt-equipo-web:8080/internal/ml-token, con la clave ML_PUBLICADOR_KEY). La tienda no
// guarda ese token en la base: lo tiene en memoria hasta poco antes de que venza.
//
// Se usa con ML_TOKEN_SOURCE=publicador (ver mlConfig.js). Cuando el publicador se apague, se vuelve al
// modo propio (conexión OAuth de la tienda, mlAuth.js).
const http = require("http");

const TIMEOUT_MS = 10 * 1000;
const MAX_BYTES = 16 * 1024;
const MARGIN_MS = 2 * 60 * 1000; // se pide otro si al que hay le quedan menos de 2 minutos

let cached = null;   // { token, expiresAt (ms), userId }
let inFlight = null; // un solo pedido a la vez

// GET a la red interna con el encabezado Host del panel (el publicador solo atiende a su dominio).
function internalGet(url, headers, { timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES } = {}) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      resolve({ ok: false, kind: "rejected", message: "Dirección del publicador inválida" });
      return;
    }
    if (u.protocol !== "http:") {
      resolve({ ok: false, kind: "rejected", message: "El publicador se llama por la red interna (http)" });
      return;
    }
    const req = http.request(
      { hostname: u.hostname, port: u.port || 80, path: u.pathname, method: "GET", headers, timeout: timeoutMs },
      (res) => {
        let size = 0;
        const chunks = [];
        res.on("data", (c) => {
          size += c.length;
          if (size > maxBytes) {
            resolve({ ok: false, kind: "bad_response", message: "La respuesta del publicador es demasiado grande" });
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          let data = null;
          try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { data = null; }
          resolve({ ok: res.statusCode === 200, status: res.statusCode, data });
        });
        res.on("error", () => resolve({ ok: false, kind: "transient", message: "Se cortó la respuesta del publicador" }));
      },
    );
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, kind: "transient", message: "El publicador no respondió a tiempo" }); });
    req.on("error", () => resolve({ ok: false, kind: "transient", message: "No se pudo hablar con el publicador" }));
    req.end();
  });
}

async function fetchToken(cfg, now, getImpl) {
  const r = await getImpl(`${cfg.publicadorUrl}/internal/ml-token`, {
    Host: cfg.publicadorHost,
    "X-Internal-Key": cfg.publicadorKey,
    Accept: "application/json",
  });
  if (!r.ok) {
    if (r.kind) return r;
    if (r.status === 404) return { ok: false, kind: "not_connected", message: "El publicador no tiene habilitado el acceso para la tienda (revisar las claves)" };
    if (r.status === 503) return { ok: false, kind: "not_connected", message: "El publicador no tiene acceso a Mercado Libre en este momento" };
    return { ok: false, kind: "transient", message: `El publicador respondió ${r.status}` };
  }
  const d = r.data || {};
  const token = typeof d.access_token === "string" && /^[\x21-\x7e]{10,500}$/.test(d.access_token) ? d.access_token : null;
  const userId = String(d.user_id ?? "");
  const expiresAt = Number(d.expires_at) * 1000;
  if (!token || !Number.isFinite(expiresAt)) return { ok: false, kind: "bad_response", message: "El publicador respondió algo inesperado" };
  if (userId !== cfg.expectedUserId) {
    return { ok: false, kind: "not_connected", message: "El acceso del publicador no es de la cuenta de la tienda" };
  }
  // expires_at del publicador ya viene con 5 minutos de margen; si igual está vencido, se usa por un
  // ratito (el publicador lo renueva en el próximo pedido).
  cached = { token, userId, expiresAt: Math.max(expiresAt, now().getTime() + MARGIN_MS + 1000) };
  return { ok: true, token };
}

/**
 * Token vigente prestado por el publicador. force: pedir uno nuevo aunque el guardado en memoria no
 * esté por vencer (después de un 401). getImpl: para los tests.
 */
async function getPublicadorToken({ cfg, now = () => new Date(), force = false, getImpl = internalGet } = {}) {
  if (!force && cached && cached.expiresAt - now().getTime() > MARGIN_MS) return { ok: true, token: cached.token };
  if (force) cached = null;
  if (!inFlight) {
    inFlight = fetchToken(cfg, now, getImpl).finally(() => { inFlight = null; });
  }
  return inFlight;
}

function forgetPublicadorToken() {
  cached = null;
}

module.exports = { getPublicadorToken, forgetPublicadorToken, internalGet };
