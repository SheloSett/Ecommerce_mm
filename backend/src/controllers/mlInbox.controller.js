// Preguntas, mensajes y reclamos de Mercado Libre en el panel (/api/ml/inbox, 09/12/2026). Ver
// services/ml/mlInbox.js. Permiso: Órdenes o Productos.
const { actorOf } = require("../services/stock.service");
const mlInbox = require("../services/ml/mlInbox");

// Cada acción devuelve { ok, ... } o { ok:false, status, error }: acá solo se traduce a HTTP.
const reply = (res, r) => (r.ok ? res.json(r) : res.status(r.status || 400).json({ error: r.error, unknown: r.unknown || undefined }));

function handler(what, fn) {
  return async (req, res) => {
    try {
      reply(res, await fn(req));
    } catch (err) {
      console.error(`[mercadolibre] ${what}:`, err);
      res.status(500).json({ error: `No se pudo ${what}` });
    }
  };
}

module.exports = {
  // Lo último que se vio (sin consultar a Mercado Libre); ?refresh=1 consulta antes.
  inbox: handler("leer las preguntas y mensajes", async (req) => ({
    ok: true,
    ...(req.query.refresh === "1" ? await mlInbox.refresh() : mlInbox.inbox()),
  })),
  suggest: handler("sugerir la respuesta", (req) => mlInbox.suggest(req.params.id)),
  answer: handler("responder la pregunta", (req) => mlInbox.answer(req.params.id, req.body?.text, actorOf(req.user))),
  conversation: handler("leer la conversación", (req) => mlInbox.conversation(req.params.pack)),
  // lastSeenAt: el último mensaje que tenía en pantalla (lo que llegó después no se da por leído)
  send: handler("mandar el mensaje", (req) => mlInbox.send(req.params.pack, req.body?.text, actorOf(req.user), {}, req.body?.lastSeenAt || null)),
  markRead: handler("marcar la conversación como leída", (req) => mlInbox.markRead(req.params.pack, req.body?.lastSeenAt || null)),
  claim: handler("leer el reclamo", (req) => mlInbox.claim(req.params.id)),
  claimReply: handler("escribir en el reclamo", (req) => mlInbox.claimReply(req.params.id, req.body?.to, req.body?.text, actorOf(req.user))),
};
