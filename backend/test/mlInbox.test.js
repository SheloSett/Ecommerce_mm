// Preguntas, mensajes y reclamos de Mercado Libre en el panel (09/12/2026): lo que se ve, lo que se avisa por
// WhatsApp (una sola vez y sin ráfaga de cosas viejas), contestar sin mandar dos veces, y que una consulta que
// falla nunca se muestre como "no hay". Base y Mercado Libre simulados. Correr con: npm test
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");

process.env.SECRETS_KEY = crypto.randomBytes(32).toString("base64");

const root = path.join(__dirname, "..");
const stub = (resolved, exportsObj) => { require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }; };
const { makeFakePrisma } = require("./helpers/fakeMlDb");
const { FakeMl } = require("./helpers/fakeMl");

let db;
let clock;
const fake = makeFakePrisma(() => db, () => clock.now());
stub(require.resolve("@prisma/client", { paths: [root] }), { PrismaClient: function FakePrismaClient() { return fake; } });
stub(require.resolve("../src/services/errorAlerts.service"), { reportError: () => {} });

const { seal } = require("../src/utils/secretBox");
const inbox = require("../src/services/ml/mlInbox");

const SELLER = "123456789";
const BUYER = "55667788";
const T0 = Date.parse("2026-12-09T15:00:00Z");
const cfg = { enabled: true, expectedUserId: SELLER, tokenSource: "propia", webhookToken: "w".repeat(32) };
let ml;
let sentWhatsapp;
const ctx = (extra = {}) => ({ cfg, fetchImpl: ml.fetch, now: () => clock.now(), sleep: null, notify: (batch) => { sentWhatsapp.push(batch); }, ...extra });
const iso = (offsetMs) => new Date(T0 + offsetMs).toISOString();
const flush = () => new Promise((r) => setImmediate(r));

const question = (id, extra = {}) => ({ id, seller_id: Number(SELLER), item_id: "MLA2340672061", text: `¿Pregunta ${id}?`, status: "UNANSWERED", date_created: iso(-30 * 60 * 1000), from: { id: 999 }, ...extra });
const msg = (from, to, text, offsetMs) => ({ id: `x${offsetMs}`, from: { user_id: Number(from) }, to: { user_id: Number(to) }, text, message_date: { created: iso(offsetMs) } });
const claimOf = (id, extra = {}) => ({
  id, resource: "order", resource_id: 2000001111222333, status: "opened", stage: "claim", type: "mediations", reason_id: "PDD9549",
  players: [{ role: "complainant", type: "buyer", user_id: Number(BUYER) }, { role: "respondent", type: "seller", user_id: Number(SELLER), available_actions: [{ action: "send_message_to_complainant", mandatory: false }] }],
  date_created: iso(-60 * 60 * 1000), last_updated: iso(-60 * 60 * 1000), ...extra,
});

function reset(mode = "OBSERVAR") {
  inbox._reset();
  clock = { t: T0, now() { return new Date(this.t); } };
  sentWhatsapp = [];
  db = { mlAccount: [], mlListing: [], mlSale: [], siteConfig: [] };
  ml = new FakeMl({ userId: SELLER }).setupInbox();
  ml.clock = () => clock.now();
  const { access, refresh } = ml.issueTokens();
  db.mlAccount.push({ id: 1, mlUserId: SELLER, status: "CONECTADA", mode, pauseLevel: 0,
    accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000) });
  db.mlListing.push({ id: 1, itemId: "MLA2340672061", variationId: "", title: "Tapa Trasera Moto G", permalink: "https://articulo.mercadolibre.com.ar/MLA-2340672061-tapa", thumbnail: "https://http2.mlstatic.com/tapa.jpg", price: 29999, quantity: 7, status: "active" });
  db.mlSale.push({ id: 1, orderId: "2000001111222333", packId: null, status: "paid", dateCreated: new Date(T0 - 86400000), buyerId: BUYER, buyerNickname: "COMPRADOR1", buyerName: "Ana Pérez",
    total: 59998, items: [{ itemId: "MLA2340672061", title: "Tapa Trasera Moto G", quantity: 2, unitPrice: 29999 }], shipping: { status: "ready_to_ship" } });
}
const later = (msAhead) => { clock.t += msAhead; };

describe("lo que manda Mercado Libre", () => {
  test("mensajes sin leer: las conversaciones con algo sin leer; algo con otra forma es null, no 'no hay'", () => {
    const data = { results: [
      { resource: `/packs/2000009999888777/sellers/${SELLER}`, count: 2 },
      { resource: "/packs/2000009999888778/sellers/111111", count: 1 },
      { resource: `/packs/2000009999888779/sellers/${SELLER}`, count: 0 },
    ] };
    assert.equal(inbox.unreadFrom(data, SELLER), null); // algo sin leer con otra forma: error, no "no hay"
    data.results.splice(1, 1);
    assert.deepEqual(inbox.unreadFrom(data, SELLER), [{ pack: "2000009999888777", count: 2 }]);
    assert.equal(inbox.unreadFrom({ error: "x" }, SELLER), null);
    assert.equal(inbox.unreadFrom(null, SELLER), null);
  });

  test("una conversación: lo mío y lo del comprador, en orden, con el comprador y el límite de caracteres", () => {
    const c = inbox.convoFrom({
      messages: [msg(BUYER, SELLER, "¿Cuándo llega?", -1000), msg(SELLER, BUYER, "Hola!", -5000)],
      conversation_status: { status: "active" }, seller_max_message_length: 350,
    }, SELLER);
    assert.equal(c.buyerId, BUYER);
    assert.deepEqual(c.messages.map((m) => [m.mine, m.text]), [[true, "Hola!"], [false, "¿Cuándo llega?"]]);
    assert.equal(c.limit, 350);
    assert.equal(c.status, "active");
  });

  test("reclamos: solo los que son contra la cuenta", () => {
    assert.equal(inbox.claimFrom(claimOf(5001), SELLER).id, "5001");
    assert.equal(inbox.claimFrom(claimOf(5001), SELLER).orderId, "2000001111222333");
    const ajeno = claimOf(5002, { players: [{ role: "respondent", user_id: 111111 }] });
    assert.equal(inbox.claimFrom(ajeno, SELLER), null);
    assert.equal(inbox.claimMessagesFrom({ algo: 1 }), null);
    assert.deepEqual(inbox.claimMessagesFrom([]), []);
  });

  test("el WhatsApp junta todo en un mensaje, con el link a la pestaña que corresponde", () => {
    const text = inbox.whatsappText([
      { kind: "message", title: "Mensaje de JUAN", body: "«Hola»" },
      { kind: "message", title: "Mensaje de ANA", body: "«¿Llega hoy?»" },
    ], { frontendUrl: "https://tienda" });
    assert.match(text, /^Mercado Libre: 2 mensajes de compradores/);
    assert.match(text, /Mensaje de JUAN: «Hola»/);
    assert.match(text, /https:\/\/tienda\/admin\/mercadolibre\/preguntas\?tab=mensajes$/);
    const many = inbox.whatsappText(Array.from({ length: 7 }, (_, i) => ({ kind: "question", title: "Pregunta", body: `q${i}` })), { frontendUrl: "https://tienda" });
    assert.match(many, /7 preguntas nuevas/);
    assert.match(many, /y 2 más/);
    assert.match(many, /preguntas$/);
  });
});

describe("mirar Mercado Libre", () => {
  beforeEach(() => reset());

  test("la primera mirada solo aprende lo que había: muestra todo y no avisa nada", async () => {
    ml.questions.push(question(1001));
    ml.unread.push({ pack: "2000001111222333", count: 1 });
    ml.convos.set("2000001111222333", { messages: [msg(BUYER, SELLER, "¿Cuándo despachan?", -60000)], conversation_status: { status: "active" } });
    ml.claims.push(claimOf(5001));
    const r = await inbox.look(ctx());
    assert.equal(r.ok, true);
    await flush();
    assert.deepEqual(sentWhatsapp, []);
    const v = inbox.inbox();
    assert.deepEqual(inbox.counts(), { questions: 1, messages: 1, claims: 1, total: 3, unknown: false });
    const q = v.parts.questions.items[0];
    assert.equal(q.title, "Tapa Trasera Moto G");
    assert.equal(q.quantity, 7);
    const c = v.parts.messages.items[0];
    assert.equal(c.last.text, "¿Cuándo despachan?");
    assert.equal(c.sale.buyerNickname, "COMPRADOR1");
    assert.equal(v.parts.claims.items[0].detail.problem, "El producto no funciona");
    // Mirar la conversación no la da por leída en Mercado Libre
    assert.ok(ml.calls.some((x) => x.path.includes("/messages/packs/2000001111222333/") && x.path.includes("mark_as_read=false")));
    assert.deepEqual(ml.markedRead, []);
  });

  test("lo nuevo se avisa una sola vez, junto, y lo viejo (más de un día) no", async () => {
    await inbox.look(ctx());
    later(3 * 60 * 1000);
    ml.questions.push(question(1002), question(1003, { date_created: iso(-3 * 86400000) }));
    ml.unread.push({ pack: "2000001111222333", count: 1 });
    ml.convos.set("2000001111222333", { messages: [msg(BUYER, SELLER, "¿Me pasás la factura?", -1000)], conversation_status: { status: "active" } });
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 1);
    assert.deepEqual(sentWhatsapp[0].map((n) => n.kind), ["question", "message"]);
    assert.equal(sentWhatsapp[0][1].title, "Mensaje de COMPRADOR1");
    assert.match(sentWhatsapp[0][0].body, /Pregunta 1002.*Tapa Trasera/);
    // Otra mirada sin novedades: nada
    later(6 * 60 * 1000);
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 1);
  });

  test("como mucho un WhatsApp cada 5 minutos: lo que llega en el medio sale después, junto", async () => {
    await inbox.look(ctx());
    later(2 * 60 * 1000);
    ml.questions.push(question(1002));
    await inbox.look(ctx());
    await flush();
    later(2 * 60 * 1000);
    ml.questions.push(question(1003));
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 1);
    later(4 * 60 * 1000);
    ml.questions.push(question(1004));
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 2);
    assert.deepEqual(sentWhatsapp[1].map((n) => n.ref), ["1003", "1004"]);
  });

  test("lo ya avisado queda en la base: después de reiniciar no se repite", async () => {
    await inbox.look(ctx());
    later(3 * 60 * 1000);
    ml.questions.push(question(1002));
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 1);
    inbox._reset(); // reinicio del servidor
    later(10 * 60 * 1000);
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 1);
  });

  test("si Mercado Libre frena a mitad de una parte, lo de esa parte se avisa una sola vez (en la vuelta que termina bien)", async () => {
    const A = "2000001111222333";
    const B = "2000001111222444";
    await inbox.look(ctx());
    later(3 * 60 * 1000);
    ml.unread.push({ pack: A, count: 1 }, { pack: B, count: 1 });
    ml.convos.set(A, { messages: [msg(BUYER, SELLER, "¿Cuándo llega?", -1000)], conversation_status: { status: "active" } });
    ml.convos.set(B, { messages: [msg(BUYER, SELLER, "¿Tiene factura?", -1000)], conversation_status: { status: "active" } });
    ml.convoFail = { [B]: 429 };
    await inbox.look(ctx());
    await flush();
    assert.equal(inbox.inbox().parts.messages.ok, false);
    assert.deepEqual(sentWhatsapp, []);
    ml.convoFail = {};
    later(10 * 60 * 1000);
    await inbox.look(ctx());
    await flush();
    later(10 * 60 * 1000);
    await inbox.look(ctx());
    await flush();
    assert.deepEqual(sentWhatsapp.flat().map((n) => n.ref), [A, B]);
  });

  test("lo que esperaba su WhatsApp no se pierde si el servidor se reinicia, y sale aunque Mercado Libre esté en Apagado", async () => {
    await inbox.look(ctx());
    later(3 * 60 * 1000);
    ml.questions.push(question(1002));
    await inbox.look(ctx());
    await flush();
    later(60 * 1000);
    ml.questions.push(question(1003));
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 1); // 1003 espera: no pasaron 5 minutos
    inbox._reset(); // reinicio del servidor
    db.mlAccount[0].mode = "APAGADO";
    later(5 * 60 * 1000);
    await inbox.tick(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 2);
    assert.deepEqual(sentWhatsapp[1].map((n) => n.ref), ["1003"]);
  });

  test("el menú marca '!' si algo no se pudo consultar; Apagado o desconectado no es un problema", async () => {
    ml.inboxFail.unread = 500;
    await inbox.look(ctx());
    assert.equal(inbox.counts().unknown, true);
    delete ml.inboxFail.unread;
    later(3 * 60 * 1000);
    await inbox.look(ctx());
    assert.equal(inbox.counts().unknown, false);
    db.mlAccount[0].mode = "APAGADO";
    later(3 * 60 * 1000);
    await inbox.tick(ctx());
    assert.match(inbox.inbox().parts.messages.error, /Apagado/);
    assert.equal(inbox.counts().unknown, false);
    db.mlAccount[0].mode = "OBSERVAR";
    db.mlAccount[0].status = "RECONECTAR";
    later(3 * 60 * 1000);
    await inbox.tick(ctx());
    assert.match(inbox.inbox().parts.messages.error, /volver a vincular/);
    assert.equal(inbox.counts().unknown, true);
  });

  test("si una parte falla, las otras se ven y esa dice el error (nunca 'no hay')", async () => {
    ml.questions.push(question(1001));
    ml.claims.push(claimOf(5001));
    ml.inboxFail.unread = 500;
    await inbox.look(ctx());
    const v = inbox.inbox();
    assert.equal(v.parts.questions.items.length, 1);
    assert.equal(v.parts.claims.items.length, 1);
    assert.equal(v.parts.messages.ok, false);
    assert.equal(v.parts.messages.items, null);
    assert.match(v.parts.messages.error, /No se pudieron consultar los mensajes/);
  });

  test("si falla después de haber andado, se conserva la lista anterior con su hora", async () => {
    ml.questions.push(question(1001));
    await inbox.look(ctx());
    const firstAt = inbox.inbox().parts.questions.at;
    later(3 * 60 * 1000);
    ml.inboxFail.questions = 500;
    await inbox.look(ctx());
    const p = inbox.inbox().parts.questions;
    assert.equal(p.ok, false);
    assert.equal(p.items.length, 1);
    assert.equal(p.at, firstAt);
    assert.match(p.error, /preguntas/);
  });

  test("Mercado Libre pide bajar el ritmo: se frena la cuenta y no se sigue consultando", async () => {
    ml.inboxFail.questions = 429;
    await inbox.look(ctx());
    const v = inbox.inbox();
    assert.equal(v.parts.questions.ok, false);
    assert.equal(v.parts.messages.ok, false);
    assert.ok(db.mlAccount[0].pausedUntil > clock.now());
    assert.ok(!ml.calls.some((x) => x.path.startsWith("/messages/unread")));
  });

  test("en modo Apagado no se consulta nada y el panel dice por qué", async () => {
    reset("APAGADO");
    await inbox.tick(ctx());
    const v = inbox.inbox();
    assert.match(v.parts.questions.error, /Apagado/);
    assert.equal(v.parts.questions.items, null);
    assert.equal(ml.calls.length, 0);
  });

  test("cada 2 minutos; un aviso de Mercado Libre adelanta la próxima mirada", async () => {
    assert.ok(await inbox.tick(ctx()));
    later(30 * 1000);
    assert.equal(await inbox.tick(ctx()), null);
    inbox.noteChange();
    assert.ok(await inbox.tick(ctx()));
  });
});

describe("contestar una pregunta", () => {
  beforeEach(async () => {
    reset();
    ml.questions.push(question(1001));
    await inbox.look(ctx());
  });

  test("se publica y sale de la lista", async () => {
    const r = await inbox.answer("1001", "  Hola! Sí, es compatible.  ", "mama", ctx());
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(ml.answers, [{ question_id: 1001, text: "Hola! Sí, es compatible." }]);
    assert.equal(inbox.counts().questions, 0);
  });

  test("vacía o muy larga: no se manda", async () => {
    assert.equal((await inbox.answer("1001", "   ", "x", ctx())).status, 400);
    assert.equal((await inbox.answer("1001", "a".repeat(2001), "x", ctx())).status, 400);
    assert.deepEqual(ml.answers, []);
  });

  test("ya respondida en Mercado Libre: lo dice y la saca de la lista", async () => {
    ml.questions[0].status = "ANSWERED";
    const r = await inbox.answer("1001", "Hola!", "x", ctx());
    assert.equal(r.status, 409);
    assert.match(r.error, /ya se respondió/);
    assert.equal(inbox.counts().questions, 0);
  });

  test("una pregunta de otra cuenta no se toca", async () => {
    ml.questions.push(question(1009, { seller_id: 111111 }));
    const r = await inbox.answer("1009", "Hola!", "x", ctx());
    assert.equal(r.status, 403);
    assert.deepEqual(ml.answers, []);
  });

  test("Mercado Libre la rechaza: dice el motivo y que no se publicó", async () => {
    ml.inboxFail.answer = 400;
    const r = await inbox.answer("1001", "Llamame al 11 5555 5555", "x", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /no aceptó la respuesta y no se mandó/);
    assert.equal(inbox.counts().questions, 1);
  });

  test("se corta pero había entrado: cuenta como respondida (no invita a mandarla de nuevo)", async () => {
    ml.inboxFail.answer = "timeout-after";
    const r = await inbox.answer("1001", "Hola!", "x", ctx());
    assert.deepEqual(r, { ok: true });
  });

  test("se corta y no entró: dice que no se sabe y que se fije antes de reenviar", async () => {
    ml.inboxFail.answer = "timeout";
    const r = await inbox.answer("1001", "Hola!", "x", ctx());
    assert.equal(r.ok, false);
    assert.equal(r.unknown, true);
    assert.match(r.error, /no se sabe si la respuesta llegó/);
  });
});

describe("respuesta sugerida por la IA", () => {
  beforeEach(() => {
    reset();
    ml.setupPublishing();
    ml.addUp("MLAU1", 7).addItem("MLA2340672061", { up: "MLAU1", title: "Tapa Trasera Moto G" });
    ml.descriptions.set("MLA2340672061", "Tapa trasera de reemplazo color negro.");
    ml.questions.push(question(1001, { text: "¿Viene en azul?" }));
    ml.questions.push(question(900, { status: "ANSWERED", text: "¿Es original?", answer: { text: "Hola! Es alternativa." } }));
  });

  test("le pasa a la IA la ficha, la descripción y lo que ya se respondió en la publicación", async () => {
    let asked;
    const r = await inbox.suggest("1001", ctx({ ai: async (args) => { asked = args; return { ok: true, text: "Hola! Solo en negro.", missing: null }; } }));
    assert.deepEqual(r, { ok: true, text: "Hola! Solo en negro.", missing: null, warnings: [] });
    assert.equal(asked.question, "¿Viene en azul?");
    assert.match(asked.ficha, /TÍTULO: Tapa Trasera Moto G/);
    assert.match(asked.ficha, /STOCK DISPONIBLE: 7/);
    assert.match(asked.ficha, /color negro/);
    assert.match(asked.ficha, /P: ¿Es original\?\nR: Hola! Es alternativa\./);
    assert.deepEqual(ml.answers, []); // sugerir no publica nada
  });

  test("si no se pudo leer la descripción, lo avisa", async () => {
    ml.descriptions.clear();
    ml.publishingFailDescription = true;
    const realFetch = ml.fetch;
    const fetchImpl = async (url, init) => (String(url).endsWith("/description") ? new Response("{}", { status: 500 }) : realFetch(url, init));
    const r = await inbox.suggest("1001", ctx({ fetchImpl, ai: async () => ({ ok: true, text: "Hola!", missing: "el color" }) }));
    assert.equal(r.ok, true);
    assert.equal(r.missing, "el color");
    assert.match(r.warnings[0], /No se pudo leer la descripción/);
  });

  test("la IA falla: error claro, sin texto inventado", async () => {
    const r = await inbox.suggest("1001", ctx({ ai: async () => ({ ok: false, error: "La IA está saturada o sin saldo: probá en un rato" }) }));
    assert.equal(r.ok, false);
    assert.match(r.error, /saturada/);
  });
});

describe("mensajes de una venta", () => {
  const PACK = "2000001111222333";
  beforeEach(async () => {
    reset();
    ml.unread.push({ pack: PACK, count: 1 });
    ml.convos.set(PACK, { messages: [msg(BUYER, SELLER, "¿Cuándo llega?", -60000)], conversation_status: { status: "active" }, seller_max_message_length: 350 });
    await inbox.look(ctx());
  });

  test("leerla no la marca como leída; trae comprador y venta", async () => {
    const c = await inbox.conversation(PACK, ctx());
    assert.equal(c.ok, true);
    assert.equal(c.buyerId, BUYER);
    assert.equal(c.canSend, true);
    assert.equal(c.sale.orderId, PACK);
    assert.equal(c.unread, 1);
    assert.deepEqual(ml.markedRead, []);
  });

  test("contestar: llega al comprador, se da por leída y sale del contador", async () => {
    const r = await inbox.send(PACK, "Hola! Sale mañana.", "mama", ctx(), iso(-60000));
    assert.equal(r.ok, true);
    assert.deepEqual(ml.sent.map((x) => [x.to.user_id, x.text]), [[BUYER, "Hola! Sale mañana."]]);
    assert.deepEqual(ml.markedRead, [PACK]);
    assert.equal(inbox.counts().messages, 0);
    assert.equal(r.conversation.messages.at(-1).text, "Hola! Sale mañana.");
  });

  test("más largo que lo que acepta Mercado Libre: no se manda y dice el límite", async () => {
    const r = await inbox.send(PACK, "a".repeat(351), "x", ctx());
    assert.equal(r.status, 400);
    assert.match(r.error, /hasta 350 caracteres/);
    assert.deepEqual(ml.sent, []);
  });

  test("conversación bloqueada por Mercado Libre: no deja escribir y dice por qué", async () => {
    ml.convos.get(PACK).conversation_status = { status: "blocked", substatus: "blocked_by_time" };
    const c = await inbox.conversation(PACK, ctx());
    assert.equal(c.canSend, false);
    assert.match(c.cantSendReason, /blocked_by_time/);
    const r = await inbox.send(PACK, "Hola", "x", ctx());
    assert.equal(r.status, 409);
    assert.deepEqual(ml.sent, []);
  });

  test("se corta pero había llegado: cuenta como mandado", async () => {
    ml.inboxFail.send = "timeout-after";
    const r = await inbox.send(PACK, "Hola! Ya salió.", "x", ctx());
    assert.equal(r.ok, true);
    assert.equal(ml.sent.length, 1);
  });

  test("Mercado Libre lo rechaza: dice el motivo y sigue en el contador", async () => {
    ml.inboxFail.send = 400;
    const r = await inbox.send(PACK, "Hola", "x", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /no aceptó el mensaje y no se mandó/);
    assert.equal(inbox.counts().messages, 1);
  });

  test("una conversación larga se trae entera (Mercado Libre la da de a 20) y el último mensaje es el de verdad", async () => {
    const long = Array.from({ length: 45 }, (_, i) => msg(i % 2 ? SELLER : BUYER, i % 2 ? BUYER : SELLER, `mensaje ${i}`, -100000 + i * 1000));
    long.push(msg(BUYER, SELLER, "el último", -1000));
    ml.convos.get(PACK).messages = long;
    const c = await inbox.conversation(PACK, ctx());
    assert.equal(c.messages.length, 46);
    assert.equal(c.messages.at(-1).text, "el último");
    assert.equal(c.partial, null);
    // En la lista también
    inbox._reset();
    ml.unread = [{ pack: PACK, count: 3 }];
    await inbox.look(ctx());
    assert.equal(inbox.inbox().parts.messages.items[0].last.text, "el último");
  });

  test("si una parte de la conversación no llega, lo dice (no la muestra como completa)", async () => {
    ml.convos.get(PACK).messages = Array.from({ length: 30 }, (_, i) => msg(BUYER, SELLER, `m${i}`, -100000 + i * 1000));
    ml.pageFail = 20;
    const c = await inbox.conversation(PACK, ctx());
    assert.equal(c.ok, true);
    assert.equal(c.messages.length, 20);
    assert.match(c.partial, /No se pudieron traer todos los mensajes/);
    // En la lista: no inventa cuál es el último
    inbox._reset();
    ml.unread = [{ pack: PACK, count: 2 }];
    await inbox.look(ctx());
    const item = inbox.inbox().parts.messages.items[0];
    assert.equal(item.last, null);
    assert.match(item.lastError, /No se pudo leer el último mensaje/);
  });

  test("marcar como leída sin contestar", async () => {
    const r = await inbox.markRead(PACK, iso(-60000), ctx());
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(ml.markedRead, [PACK]);
    assert.equal(inbox.counts().messages, 0);
  });

  test("si el comprador escribió mientras estaba abierta, no la marca como leída (no se esconde lo que no se vio)", async () => {
    ml.convos.get(PACK).messages.push(msg(BUYER, SELLER, "¿Hola?", -1000));
    const r = await inbox.markRead(PACK, iso(-60000), ctx());
    assert.equal(r.status, 409);
    assert.match(r.error, /Llegó un mensaje nuevo del comprador/);
    assert.deepEqual(ml.markedRead, []);
    assert.equal(inbox.counts().messages, 1);
    // Con el último a la vista, sí
    assert.deepEqual(await inbox.markRead(PACK, iso(-1000), ctx()), { ok: true });
  });

  test("si no se pudo leer entera, no la marca como leída", async () => {
    ml.convos.get(PACK).messages = Array.from({ length: 30 }, (_, i) => msg(BUYER, SELLER, `m${i}`, -100000 + i * 1000));
    ml.pageFail = 20;
    const r = await inbox.markRead(PACK, iso(0), ctx());
    assert.equal(r.status, 409);
    assert.deepEqual(ml.markedRead, []);
  });

  test("contestar cuando el comprador escribió mientras tanto: se manda, pero sigue sin leer y lo dice", async () => {
    ml.convos.get(PACK).messages.push(msg(BUYER, SELLER, "Ah, y otra cosa", -1000));
    const r = await inbox.send(PACK, "Hola! Sale mañana.", "x", ctx(), iso(-60000));
    assert.equal(r.ok, true);
    assert.equal(r.newFromBuyer, 1);
    assert.equal(ml.sent.length, 1);
    assert.deepEqual(ml.markedRead, []);
    assert.equal(inbox.counts().messages, 1);
  });

  test("se corta y el mensaje no aparece: dice que no se sabe (aunque ya hubiera uno igual de antes)", async () => {
    ml.convos.get(PACK).messages.unshift({ ...msg(SELLER, BUYER, "Gracias!", -120000), id: "viejo" });
    ml.inboxFail.send = "timeout";
    const r = await inbox.send(PACK, "Gracias!", "x", ctx(), iso(-60000));
    assert.equal(r.ok, false);
    assert.equal(r.unknown, true);
    assert.match(r.error, /no se sabe si el mensaje llegó/);
  });
});

describe("reclamos", () => {
  beforeEach(() => {
    reset();
    ml.claims.push(claimOf(5001));
    ml.claimMsgs.set("5001", [{ sender_role: "complainant", receiver_role: "respondent", message: "No anda", date_created: iso(-3600000), attachments: [{}] }]);
  });

  test("el reclamo con lo que dice Mercado Libre, sus mensajes y la venta", async () => {
    const r = await inbox.claim("5001", ctx());
    assert.equal(r.ok, true);
    assert.equal(r.claim.detail.problem, "El producto no funciona");
    assert.deepEqual(r.messages.map((m) => [m.from, m.text, m.files]), [["complainant", "No anda", 1]]);
    assert.equal(r.sale.buyerNickname, "COMPRADOR1");
    assert.deepEqual(r.receivers, ["complainant"]);
  });

  test("si los mensajes no se pueden leer, lo dice (no muestra 'sin mensajes')", async () => {
    ml.inboxFail.claimMessages = 500;
    const r = await inbox.claim("5001", ctx());
    assert.equal(r.messages, null);
    assert.match(r.messagesError, /No se pudieron leer los mensajes/);
  });

  test("escribirle al comprador; a Mercado Libre solo si se pasa a mediación", async () => {
    assert.deepEqual(await inbox.claimReply("5001", "complainant", "Hola! Te cambiamos el producto.", "x", ctx()), { ok: true });
    assert.deepEqual(ml.claimSent, [{ id: "5001", receiver_role: "complainant", message: "Hola! Te cambiamos el producto." }]);
    assert.equal((await inbox.claimReply("5001", "otro", "Hola", "x", ctx())).status, 400);
  });

  test("un reclamo que no es contra la tienda no se toca", async () => {
    ml.claims.push(claimOf(5002, { players: [{ role: "respondent", user_id: 111111 }] }));
    const r = await inbox.claimReply("5002", "complainant", "Hola", "x", ctx());
    assert.equal(r.status, 403);
    assert.deepEqual(ml.claimSent, []);
  });

  test("si no se puede leer lo que dice Mercado Libre del reclamo, se ve el error y se reintenta", async () => {
    ml.inboxFail.claimDetail = 500;
    await inbox.look(ctx());
    let c = inbox.inbox().parts.claims.items[0];
    assert.equal(c.detail, null);
    assert.match(c.detailError, /No se pudo leer lo que dice Mercado Libre del reclamo/);
    const r = await inbox.claim("5001", ctx());
    assert.equal(r.ok, true);
    assert.equal(r.claim.detail, null);
    assert.match(r.detailError, /No se pudo leer/);
    delete ml.inboxFail.claimDetail;
    later(11 * 60 * 1000);
    await inbox.look(ctx());
    c = inbox.inbox().parts.claims.items[0];
    assert.equal(c.detail.problem, "El producto no funciona");
    assert.equal(c.detailError, null);
  });

  test("hubo movimiento en un reclamo y no se pudieron leer los mensajes: queda a la vista y se avisa cuando se puede", async () => {
    await inbox.look(ctx());
    later(6 * 60 * 1000);
    ml.claims[0].last_updated = iso(5 * 60 * 1000);
    ml.claimMsgs.get("5001").push({ sender_role: "complainant", receiver_role: "respondent", message: "¿Me responden?", date_created: iso(5 * 60 * 1000) });
    ml.inboxFail.claimMessages = 500;
    await inbox.look(ctx());
    await flush();
    assert.match(inbox.inbox().parts.claims.items[0].watchError, /no se pudieron leer los mensajes nuevos/);
    assert.deepEqual(sentWhatsapp, []);
    delete ml.inboxFail.claimMessages;
    later(3 * 60 * 1000);
    await inbox.look(ctx());
    await flush();
    assert.equal(inbox.inbox().parts.claims.items[0].watchError, null);
    assert.equal(sentWhatsapp.length, 1);
    assert.equal(sentWhatsapp[0][0].body, "¿Me responden?");
  });

  test("un mensaje nuevo del comprador en un reclamo se avisa", async () => {
    await inbox.look(ctx());
    later(6 * 60 * 1000);
    ml.claims[0].last_updated = iso(5 * 60 * 1000);
    ml.claimMsgs.get("5001").push({ sender_role: "complainant", receiver_role: "respondent", message: "¿Me responden?", date_created: iso(5 * 60 * 1000) });
    await inbox.look(ctx());
    await flush();
    assert.equal(sentWhatsapp.length, 1);
    assert.equal(sentWhatsapp[0][0].title, "El comprador escribió en un reclamo");
    assert.equal(sentWhatsapp[0][0].body, "¿Me responden?");
  });
});
