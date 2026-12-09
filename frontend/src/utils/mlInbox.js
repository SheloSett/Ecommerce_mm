// Textos y estados de la pantalla de preguntas, mensajes y reclamos de Mercado Libre (09/12/2026).
// Funciones puras, con tests (mlInbox.test.js). El servidor: backend/src/services/ml/mlInbox.js.

/** "recién", "hace 5 min", "hace 3 h", "hace 2 días". */
export function ago(iso, now = new Date()) {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(t)) return "";
  const min = Math.floor((now.getTime() - t) / 60000);
  if (min < 1) return "recién";
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.floor(h / 24);
  return `hace ${d} ${d === 1 ? "día" : "días"}`;
}

/**
 * Cómo mostrar una parte (preguntas, mensajes o reclamos) según lo que mandó el servidor:
 *   loading  todavía no se consultó nunca
 *   error    no se pudo consultar y no hay nada anterior: NO es "no hay" (va el aviso con Reintentar)
 *   ok       la lista (stale: true si la última consulta falló y lo que se ve es de antes)
 */
export function partView(part) {
  if (!part || (part.ok == null && !Array.isArray(part.items))) return { state: "loading", items: [] };
  if (!Array.isArray(part.items)) return { state: "error", items: [], error: part.error || "No se pudo consultar Mercado Libre" };
  return { state: "ok", items: part.items, stale: part.ok === false, error: part.ok === false ? part.error : null, at: part.at };
}

const STAGES = { claim: "Reclamo abierto", dispute: "En mediación: interviene Mercado Libre", recontact: "Reabierto", none: "Reclamo", stale: "Sin movimiento" };
export const claimStage = (stage) => STAGES[stage] || "Reclamo";

/** Quién tiene que hacer algo, según lo que dice Mercado Libre del reclamo. */
export function claimTurn(actionResponsible) {
  const v = String(actionResponsible || "").toLowerCase();
  if (["seller", "respondent"].includes(v)) return { text: "Te toca a vos", tone: "red" };
  if (["buyer", "complainant"].includes(v)) return { text: "Espera respuesta del comprador", tone: "slate" };
  if (["mediator", "meli", "mercadolibre"].includes(v)) return { text: "Lo está viendo Mercado Libre", tone: "amber" };
  return null;
}

const ROLES = { complainant: "Comprador", respondent: "Vos", mediator: "Mercado Libre" };
export const senderLabel = (role) => ROLES[role] || "Mercado Libre";

export const TABS = ["preguntas", "mensajes", "reclamos"];
export function tabFrom(search) {
  const t = new URLSearchParams(search || "").get("tab");
  return TABS.includes(t) ? t : "preguntas";
}

/** Contador de caracteres para lo que se escribe: { count, left, over }. */
export function chars(text, limit) {
  const count = String(text || "").trim().length;
  return { count, left: limit - count, over: count > limit };
}

/** El carrito o la venta de una conversación (para abrirla desde el detalle de una venta). */
export const packOf = (sale) => (sale?.packId ? String(sale.packId) : sale?.orderId ? String(sale.orderId) : null);
