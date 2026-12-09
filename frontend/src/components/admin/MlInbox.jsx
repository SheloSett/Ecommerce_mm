import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import { formatPrice } from "../../utils/formatPrice";
import LoadErrorRetry from "./LoadErrorRetry";
import { ago, claimStage, claimTurn, senderLabel, chars } from "../../utils/mlInbox";

// Preguntas, mensajes y reclamos de Mercado Libre (09/12/2026). Las piezas de la pantalla
// (pages/admin/AdminMlInbox.jsx); la conversación también se abre desde el detalle de una venta (MlSales.jsx).

const ANSWER_MAX = 2000;
const errorText = (err, fallback) => err?.response?.data?.error || fallback;
// Una escritura que falló. Si se cortó y no se sabe si llegó, el aviso dura más (dice que se fije antes de reenviar).
const writeFailed = (err, fallback) => toast.error(errorText(err, fallback), { duration: err?.response?.data?.unknown ? 15000 : 8000 });
const when = (iso) => (iso ? new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "");
const saleLink = (orderId) => `https://www.mercadolibre.com.ar/ventas/${orderId}/detalle`;
const TONE = { red: "bg-red-100 text-red-700", amber: "bg-amber-100 text-amber-800", slate: "bg-slate-100 text-slate-600" };

/** Quién compró y qué, en una línea. */
export function MlSaleLine({ sale }) {
  if (!sale) return <span className="text-xs text-slate-400">La venta todavía no se trajo a la tienda</span>;
  const who = sale.buyerNickname || sale.buyerName || "Comprador";
  return (
    <span className="text-xs text-slate-600">
      <span className="font-semibold text-slate-800">{who}</span>
      {sale.buyerName && sale.buyerNickname ? ` (${sale.buyerName})` : ""}
      {sale.titles?.length ? ` · ${sale.titles.join(", ")}` : ""}
      {sale.total ? ` · ${formatPrice(sale.total)}` : ""}
    </span>
  );
}

const Files = ({ n }) => (n > 0 ? <div className="text-[11px] opacity-80 mt-1">Adjuntó {n} {n === 1 ? "archivo" : "archivos"}: se ven en Mercado Libre</div> : null);

function Modal({ title, subtitle, onClose, children }) {
  // Se cierra con un clic en el fondo, no al soltar ahí el mouse después de seleccionar texto adentro.
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    // stopPropagation: abierta desde el detalle de una venta, cerrar esta no cierra también la de abajo
    <div
      className="fixed inset-0 z-[60] bg-black/40 flex items-start justify-center p-3 overflow-y-auto"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { e.stopPropagation(); if (downOnBackdrop.current && e.target === e.currentTarget) onClose(); downOnBackdrop.current = false; }}
    >
      <div className="w-full max-w-2xl bg-white rounded-2xl shadow-xl my-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-100 bg-yellow-50 rounded-t-2xl">
          <div className="min-w-0">
            <h3 className="font-bold text-slate-800">{title}</h3>
            {subtitle}
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 text-xl" title="Cerrar">✕</button>
        </div>
        <div className="p-5 space-y-4">{children}</div>
      </div>
    </div>
  );
}

/** Una pregunta sin responder: la respuesta se escribe a mano o la sugiere la IA, y se revisa antes de mandar. */
export function MlQuestionCard({ q, onAnswered }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(null); // "ai" | "send"
  const [hint, setHint] = useState(null); // { missing, warnings } de la última sugerencia
  const c = chars(text, ANSWER_MAX);

  const suggest = async () => {
    setBusy("ai");
    setHint(null);
    try {
      const r = await mlApi.suggestAnswer(q.id);
      setText(r.data.text || "");
      setHint({ missing: r.data.missing || null, warnings: r.data.warnings || [] });
    } catch (err) {
      toast.error(errorText(err, "No se pudo sugerir la respuesta"), { duration: 8000 });
      if (err?.response?.status === 409) onAnswered?.(q.id);
    } finally {
      setBusy(null);
    }
  };
  const send = async () => {
    setBusy("send");
    try {
      await mlApi.answerQuestion(q.id, text);
      toast.success("Respondida en Mercado Libre");
      onAnswered?.(q.id);
    } catch (err) {
      writeFailed(err, "No se pudo responder");
      if (err?.response?.status === 409) onAnswered?.(q.id); // ya estaba respondida: sale de la lista
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-3">
      <div className="flex gap-3">
        {q.thumbnail
          ? <img src={q.thumbnail} alt="" className="w-14 h-14 rounded-lg object-contain bg-white border border-slate-200 shrink-0" />
          : <div className="w-14 h-14 rounded-lg bg-slate-100 shrink-0" />}
        <div className="min-w-0 flex-1">
          {q.permalink
            ? <a href={q.permalink} target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-slate-800 hover:underline">{q.title || q.itemId}</a>
            : <span className="text-sm font-medium text-slate-800">{q.title || q.itemId || "Publicación"}</span>}
          <div className="text-xs text-slate-500">
            {[q.price != null ? formatPrice(q.price) : null, q.quantity != null ? `${q.quantity} en stock en Mercado Libre` : null, q.itemId].filter(Boolean).join(" · ")}
          </div>
        </div>
      </div>
      <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
        <p className="text-sm text-slate-900 whitespace-pre-wrap break-words">{q.text}</p>
        <p className="text-[11px] text-slate-500 mt-1">Preguntó {ago(q.date)}</p>
      </div>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={3}
        placeholder="Escribí la respuesta, o pedile una a la IA y revisala"
        className="input text-sm w-full"
        disabled={busy === "send"}
      />
      {hint?.missing && (
        <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-2">
          La IA no encontró en la publicación: <b>{hint.missing}</b>. Averigualo y corregí la respuesta antes de mandarla.
        </p>
      )}
      {hint?.warnings?.map((w) => <p key={w} className="text-xs text-amber-800">{w}</p>)}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={suggest} disabled={!!busy} className="px-3 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200 disabled:opacity-50">
          {busy === "ai" ? "La IA está escribiendo…" : "Sugerir respuesta con IA"}
        </button>
        <button type="button" onClick={send} disabled={!!busy || !c.count || c.over} className="px-3 py-2 rounded-xl bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 disabled:opacity-50">
          {busy === "send" ? "Mandando…" : "Responder"}
        </button>
        <span className={`ml-auto text-[11px] ${c.over ? "text-red-600 font-semibold" : "text-slate-400"}`}>{c.count}/{ANSWER_MAX}</span>
      </div>
    </div>
  );
}

/** La conversación con el comprador de una venta (pack: el carrito, o la venta si es suelta). */
export function MlConversationModal({ pack, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(null); // "send" | "read"
  const endRef = useRef(null);
  const load = () => {
    setError("");
    mlApi.conversation(pack).then((r) => setData(r.data)).catch((err) => setError(errorText(err, "No se pudo leer la conversación")));
  };
  useEffect(() => { load(); }, [pack]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { endRef.current?.scrollIntoView({ block: "nearest" }); }, [data]);

  const limit = data?.limit || 350;
  const c = chars(text, limit);
  // El último mensaje que se ve: si después escribió el comprador, la conversación no se da por leída.
  const lastSeenAt = data?.messages?.at(-1)?.at || null;
  const send = async () => {
    setBusy("send");
    try {
      const r = await mlApi.sendMessage(pack, text, lastSeenAt);
      setText("");
      if (r.data.newFromBuyer > 0) toast("Mensaje enviado. El comprador escribió mientras tanto: leelo abajo.", { duration: 10000 });
      else toast.success("Mensaje enviado al comprador");
      if (r.data.conversation) setData(r.data.conversation); else load();
      onChanged?.();
    } catch (err) {
      writeFailed(err, "No se pudo mandar el mensaje");
    } finally {
      setBusy(null);
    }
  };
  const markRead = async () => {
    setBusy("read");
    try {
      await mlApi.markRead(pack, lastSeenAt);
      toast.success("Marcada como leída");
      setData((d) => ({ ...d, unread: 0 }));
      onChanged?.();
    } catch (err) {
      toast.error(errorText(err, "No se pudo marcar como leída"), { duration: 8000 });
      if (err?.response?.status === 409) load(); // llegó algo nuevo: se muestra
    } finally {
      setBusy(null);
    }
  };

  const sale = data?.sale;
  return (
    <Modal
      title={`Mensajes con ${sale?.buyerNickname || "el comprador"}`}
      subtitle={data && <div className="mt-0.5"><MlSaleLine sale={sale} /></div>}
      onClose={onClose}
    >
      {error && <LoadErrorRetry message={error} onRetry={load} />}
      {!data && !error && <p className="text-sm text-slate-500">Cargando…</p>}
      {data && (
        <>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            {sale?.orderId && <a href={saleLink(sale.orderId)} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline">Abrir la venta en Mercado Libre</a>}
            {data.unread > 0 && (
              <button type="button" onClick={markRead} disabled={!!busy} className="ml-auto px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 font-semibold hover:bg-slate-200 disabled:opacity-50" title="Si no hace falta contestar: sale del contador del menú (en Mercado Libre también queda leída)">
                {busy === "read" ? "Marcando…" : "Marcar como leída sin contestar"}
              </button>
            )}
          </div>
          <div className="max-h-[50vh] overflow-y-auto space-y-2 rounded-xl bg-slate-50 border border-slate-100 p-3">
            {data.messages.length === 0 && <p className="text-xs text-slate-500">Todavía no hay mensajes en esta venta.</p>}
            {data.messages.map((m, i) => (
              <div key={m.id || i} className={`flex ${m.mine ? "justify-end" : "justify-start"}`}>
                <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${m.mine ? "bg-slate-800 text-white rounded-br-sm" : "bg-white border border-slate-200 text-slate-900 rounded-bl-sm"}`}>
                  <div className="whitespace-pre-wrap break-words">{m.text || (m.files ? "" : "(sin texto)")}</div>
                  <Files n={m.files} />
                  <div className={`text-[10px] mt-1 ${m.mine ? "text-slate-300" : "text-slate-400"}`}>{m.mine ? "Vos" : "Comprador"} · {when(m.at)}</div>
                </div>
              </div>
            ))}
            <div ref={endRef} />
          </div>
          {data.partial && <p className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900">{data.partial}</p>}
          {data.canSend ? (
            <div className="space-y-2">
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="Escribile al comprador" className="input text-sm w-full" disabled={busy === "send"} />
              <div className="flex items-center gap-2">
                <span className={`text-[11px] ${c.over ? "text-red-600 font-semibold" : "text-slate-400"}`}>
                  {c.count}/{limit}{c.over ? ` · Mercado Libre acepta hasta ${limit} caracteres` : ""}
                </span>
                <button type="button" onClick={send} disabled={!!busy || !c.count || c.over} className="ml-auto px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50">
                  {busy === "send" ? "Mandando…" : "Mandar"}
                </button>
              </div>
              <p className="text-[11px] text-slate-400">Mercado Libre no deja pasar teléfonos, emails ni links en los mensajes.</p>
            </div>
          ) : (
            <p className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900">{data.cantSendReason || "No se puede escribir en esta conversación."}</p>
          )}
        </>
      )}
    </Modal>
  );
}

/** Un reclamo: lo que dice Mercado Libre, los mensajes y para escribir. Lo demás (devolver la plata, etc.), en Mercado Libre. */
export function MlClaimModal({ claimId, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const [to, setTo] = useState("complainant");
  const [busy, setBusy] = useState(false);
  const load = () => {
    setError("");
    mlApi.claim(claimId).then((r) => setData(r.data)).catch((err) => setError(errorText(err, "No se pudo leer el reclamo")));
  };
  useEffect(() => { load(); }, [claimId]); // eslint-disable-line react-hooks/exhaustive-deps

  const c = chars(text, 2000);
  const send = async () => {
    setBusy(true);
    try {
      await mlApi.claimReply(claimId, to, text);
      setText("");
      toast.success(to === "mediator" ? "Mensaje enviado a Mercado Libre" : "Mensaje enviado al comprador");
      load();
      onChanged?.();
    } catch (err) {
      writeFailed(err, "No se pudo mandar el mensaje");
    } finally {
      setBusy(false);
    }
  };

  const claim = data?.claim;
  const d = claim?.detail;
  const turn = claimTurn(d?.actionResponsible);
  return (
    <Modal
      title={`Reclamo ${claimId}`}
      subtitle={data && <div className="mt-0.5"><MlSaleLine sale={data.sale} /></div>}
      onClose={onClose}
    >
      {error && <LoadErrorRetry message={error} onRetry={load} />}
      {!data && !error && <p className="text-sm text-slate-500">Cargando…</p>}
      {data && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2 py-0.5 rounded-full font-semibold bg-red-100 text-red-700">{claimStage(claim.stage)}</span>
            {turn && <span className={`px-2 py-0.5 rounded-full font-semibold ${TONE[turn.tone]}`}>{turn.text}</span>}
            <span className="text-slate-500">Abierto {ago(claim.created)}</span>
            {claim.orderId && <a href={saleLink(claim.orderId)} target="_blank" rel="noopener noreferrer" className="ml-auto text-blue-600 underline">Abrir en Mercado Libre</a>}
          </div>
          {d ? (
            <div className="rounded-xl border border-slate-200 p-3 space-y-1 text-sm">
              {d.title && <div className="font-semibold text-slate-800">{d.title}</div>}
              {d.problem && <div className="text-slate-700">{d.problem}</div>}
              {d.description && <div className="text-xs text-slate-600 whitespace-pre-wrap">{d.description}</div>}
              {d.due && <div className="text-xs text-red-700">Plazo: {when(d.due)}</div>}
            </div>
          ) : data.detailError && <LoadErrorRetry compact message={data.detailError} onRetry={load} />}

          <div className="space-y-2">
            <h4 className="text-xs font-bold uppercase text-slate-500">Mensajes</h4>
            {data.messages === null
              ? <LoadErrorRetry compact message={data.messagesError || "No se pudieron leer los mensajes"} onRetry={load} />
              : data.messages.length === 0
                ? <p className="text-xs text-slate-500">Todavía nadie escribió en este reclamo.</p>
                : (
                  <div className="max-h-[40vh] overflow-y-auto space-y-2 rounded-xl bg-slate-50 border border-slate-100 p-3">
                    {data.messages.map((m, i) => {
                      const mine = m.from === "respondent";
                      return (
                        <div key={i} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                          <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${mine ? "bg-slate-800 text-white" : m.from === "mediator" ? "bg-amber-50 border border-amber-200 text-slate-900" : "bg-white border border-slate-200 text-slate-900"}`}>
                            <div className="whitespace-pre-wrap break-words">{m.text}</div>
                            <Files n={m.files} />
                            <div className={`text-[10px] mt-1 ${mine ? "text-slate-300" : "text-slate-400"}`}>{senderLabel(m.from)} · {when(m.at)}</div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
          </div>

          <div className="space-y-2">
            {data.receivers.length > 1 && (
              <div className="flex gap-2 text-xs">
                {data.receivers.map((r) => (
                  <button key={r} type="button" onClick={() => setTo(r)} className={`px-3 py-1.5 rounded-lg font-semibold ${to === r ? "bg-slate-800 text-white" : "bg-slate-100 text-slate-700"}`}>
                    {r === "mediator" ? "A Mercado Libre" : "Al comprador"}
                  </button>
                ))}
              </div>
            )}
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder={to === "mediator" ? "Escribile a Mercado Libre" : "Escribile al comprador"} className="input text-sm w-full" disabled={busy} />
            <div className="flex items-center gap-2">
              <span className={`text-[11px] ${c.over ? "text-red-600 font-semibold" : "text-slate-400"}`}>{c.count}/2000</span>
              <button type="button" onClick={send} disabled={busy || !c.count || c.over} className="ml-auto px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50">
                {busy ? "Mandando…" : "Mandar"}
              </button>
            </div>
            <p className="text-[11px] text-slate-400">Devolver la plata, aceptar una devolución o subir pruebas se hace en Mercado Libre (botón de arriba).</p>
          </div>
        </>
      )}
    </Modal>
  );
}
