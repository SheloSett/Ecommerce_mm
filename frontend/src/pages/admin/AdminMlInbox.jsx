import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import AdminLayout from "../../components/AdminLayout";
import LoadErrorRetry from "../../components/admin/LoadErrorRetry";
import { MlQuestionCard, MlConversationModal, MlClaimModal, MlSaleLine } from "../../components/admin/MlInbox";
import { mlApi } from "../../services/api";
import { useBadges } from "../../context/BadgeContext";
import { ago, partView, claimStage, tabFrom } from "../../utils/mlInbox";

// Mercado Libre → Preguntas y mensajes (09/12/2026). Pedido del dueño: contestar desde la tienda las preguntas,
// los mensajes de los compradores y los reclamos, sin entrar a Mercado Libre. El servidor mira cada 2 minutos
// (backend/src/services/ml/mlInbox.js); esta pantalla pide lo último cada minuto y "Actualizar" consulta ya.
// Regla del panel: si algo no se pudo consultar, se dice (nunca se muestra como "no hay").

const TAB_LABEL = { preguntas: "Preguntas", mensajes: "Mensajes", reclamos: "Reclamos" };
const PART = { preguntas: "questions", mensajes: "messages", reclamos: "claims" };
const EMPTY = {
  preguntas: "No hay preguntas sin responder.",
  mensajes: "No hay mensajes de compradores sin leer.",
  reclamos: "No hay reclamos abiertos.",
};
const errorText = (err, fallback) => err?.response?.data?.error || fallback;

export default function AdminMlInbox() {
  const [params, setParams] = useSearchParams();
  const tab = tabFrom(`?${params.toString()}`);
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [openPack, setOpenPack] = useState(null);
  const [openClaim, setOpenClaim] = useState(null);
  const { fetchBadges } = useBadges();

  const load = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true);
    try {
      const r = await mlApi.inbox(refresh);
      setData(r.data);
      setLoadError("");
    } catch (err) {
      setLoadError(errorText(err, "No se pudieron traer las preguntas y mensajes"));
    } finally {
      if (refresh) setRefreshing(false);
    }
  }, []);
  useEffect(() => {
    load(true);
    const t = setInterval(() => load(false), 60000);
    return () => clearInterval(t);
  }, [load]);
  const changed = () => { load(false); fetchBadges(); };

  const counts = data?.counts;
  const view = partView(data?.parts?.[PART[tab]]);

  return (
    <AdminLayout title="Preguntas y mensajes de Mercado Libre">
      <div className="space-y-4 max-w-3xl">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 flex flex-wrap items-center gap-3">
          <div className="text-xs text-slate-500 flex-1 min-w-[12rem]">
            Se actualiza solo cada 2 minutos.{data?.lastLook ? ` Última consulta a Mercado Libre: ${ago(data.lastLook)}.` : ""}
            {" "}Lo nuevo también llega por el WhatsApp de avisos.
          </div>
          <button type="button" onClick={() => load(true)} disabled={refreshing} className="px-3 py-2 rounded-xl bg-slate-800 text-white text-xs font-semibold disabled:opacity-50">
            {refreshing ? "Consultando Mercado Libre…" : "Actualizar"}
          </button>
        </div>

        <div className="flex flex-wrap gap-2">
          {Object.keys(TAB_LABEL).map((t) => {
            const n = counts ? counts[PART[t]] : 0;
            return (
              <button
                key={t}
                type="button"
                onClick={() => setParams(t === "preguntas" ? {} : { tab: t }, { replace: true })}
                className={`px-3 py-2 rounded-xl text-sm font-semibold whitespace-nowrap flex items-center gap-2 ${tab === t ? "bg-slate-800 text-white" : "bg-white border border-slate-200 text-slate-700 hover:bg-slate-50"}`}
              >
                {TAB_LABEL[t]}
                {n > 0 && <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-red-500 text-white text-[11px] font-bold flex items-center justify-center">{n > 99 ? "99+" : n}</span>}
              </button>
            );
          })}
        </div>

        {loadError && !data && <LoadErrorRetry message={loadError} onRetry={() => load(true)} />}
        {loadError && data && <LoadErrorRetry compact message={`${loadError}. Lo que ves es de la consulta anterior.`} onRetry={() => load(true)} />}
        {!data && !loadError && <p className="text-sm text-slate-500">Consultando Mercado Libre…</p>}

        {data && view.state === "loading" && <p className="text-sm text-slate-500">Todavía no se consultó Mercado Libre. Tocá Actualizar.</p>}
        {data && view.state === "error" && <LoadErrorRetry message={`No se pudo consultar: ${view.error}`} onRetry={() => load(true)} />}
        {data && view.state === "ok" && (
          <>
            {view.stale && (
              <p className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900">
                No se pudo actualizar ({view.error}). Lo que ves es de {ago(view.at) || "antes"}.
              </p>
            )}
            {view.items.length === 0 && <p className="text-sm text-slate-500 bg-white rounded-2xl border border-slate-200 p-4">{EMPTY[tab]}</p>}

            {tab === "preguntas" && (
              <div className="space-y-3">
                {view.items.length > 0 && <p className="text-xs text-slate-500">Primero las que más esperan. La IA propone una respuesta con los datos de la publicación: revisala antes de mandar.</p>}
                {view.items.map((q) => <MlQuestionCard key={q.id} q={q} onAnswered={changed} />)}
                {data.parts.questions.total > view.items.length && (
                  <p className="text-xs text-slate-500">Hay {data.parts.questions.total - view.items.length} más en Mercado Libre: aparecen a medida que se contestan estas.</p>
                )}
              </div>
            )}

            {tab === "mensajes" && (
              <div className="space-y-2">
                {view.items.map((m) => (
                  <button key={m.pack} type="button" onClick={() => setOpenPack(m.pack)} className="w-full text-left bg-white rounded-2xl border border-slate-200 shadow-sm p-4 hover:border-slate-300">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <MlSaleLine sale={m.sale} />
                        {m.last
                          ? <p className="text-sm text-slate-900 line-clamp-2 break-words">«{m.last.text || "(archivo adjunto)"}»</p>
                          : <p className="text-xs text-red-600">{m.lastError || "No se pudo leer el último mensaje"}: abrila para verla.</p>}
                        {m.last?.at && <p className="text-[11px] text-slate-500">{ago(m.last.at)}</p>}
                      </div>
                      <span className="shrink-0 min-w-[22px] h-[22px] px-1.5 rounded-full bg-red-500 text-white text-xs font-bold flex items-center justify-center">{m.count}</span>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {tab === "reclamos" && (
              <div className="space-y-2">
                {view.items.map((c) => (
                  <button key={c.id} type="button" onClick={() => setOpenClaim(c.id)} className="w-full text-left bg-white rounded-2xl border border-slate-200 shadow-sm p-4 hover:border-slate-300 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700">{claimStage(c.stage)}</span>
                      <span className="text-[11px] text-slate-500">Abierto {ago(c.created)}</span>
                    </div>
                    <p className="text-sm text-slate-900">{c.detail?.problem || c.detail?.title || "Reclamo de un comprador"}</p>
                    {c.detailError && <p className="text-xs text-red-600">{c.detailError}</p>}
                    {c.watchError && <p className="text-xs text-red-600 font-semibold">{c.watchError}</p>}
                    <MlSaleLine sale={c.sale} />
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {openPack && <MlConversationModal pack={openPack} onClose={() => setOpenPack(null)} onChanged={changed} />}
      {openClaim && <MlClaimModal claimId={openClaim} onClose={() => setOpenClaim(null)} onChanged={changed} />}
    </AdminLayout>
  );
}
