import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import LoadErrorRetry from "./LoadErrorRetry";
import { since } from "../../utils/mlTexts";

// Activar de una vez los vínculos donde la web y Mercado Libre ya muestran lo mismo (09/12/2026). Primero la
// lista para revisar (nada se activa al abrir); se activan solo las tildadas, quedando ese número en los dos
// lados. Cada una vuelve a leer Mercado Libre al activarse: si cambió en el medio, no se activa y lo dice.
// Las de números distintos se activan una por una con su botón, eligiendo el número. Ver
// backend/src/services/ml/mlBulkActivate.js.
const CHUNK = 15; // el servidor acepta hasta 15 por pedido
const errorText = (err, fallback) => err?.response?.data?.error || fallback;

function Row({ r, children }) {
  return (
    <div className="flex items-center gap-3 p-3 text-sm">
      {children}
      {r.thumbnail ? <img src={r.thumbnail} alt="" className="w-11 h-11 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-11 h-11 rounded-lg bg-slate-100 shrink-0" />}
      <div className="flex-1 min-w-0">
        <div className="font-medium text-slate-800 truncate">{r.title}</div>
        <div className="text-xs text-slate-500 truncate">
          Web: {r.unitName}
          {r.itemId ? <> · {r.permalink ? <a href={r.permalink} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="text-blue-600 underline">{r.itemId}</a> : r.itemId}</> : null}
          {r.paused ? " · pausada" : ""}
        </div>
      </div>
    </div>
  );
}

const numbers = (r) => (r.unitsPerSale > 1
  ? `web ${r.web} (${r.target} packs de ${r.unitsPerSale}) · Mercado Libre ${r.ml}`
  : `web ${r.web} · Mercado Libre ${r.ml}`);

export default function MlBulkActivateModal({ onClose, onDone }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [off, setOff] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null); // { done, total }
  const [result, setResult] = useState(null); // { activated, failed: [{ title, error }] }
  const [show, setShow] = useState({ differ: false, skipped: false });

  const load = () => {
    setError("");
    setPlan(null);
    mlApi.activateMatchingPlan().then((r) => setPlan(r.data)).catch((err) => setError(errorText(err, "No se pudo armar la lista")));
  };
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const toggle = (id) => setOff((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const chosen = (plan?.match || []).filter((m) => !off.has(m.poolId));
  const titleOf = new Map((plan?.match || []).map((m) => [m.poolId, m.title]));

  const apply = async () => {
    setBusy(true);
    const ids = chosen.map((m) => m.poolId);
    let activated = 0;
    const failed = [];
    setProgress({ done: 0, total: ids.length });
    try {
      for (let i = 0; i < ids.length; i += CHUNK) {
        const part = ids.slice(i, i + CHUNK);
        try {
          const r = (await mlApi.activateMatchingApply(part)).data;
          activated += r.activated || 0;
          for (const x of r.results || []) if (!x.ok) failed.push({ title: titleOf.get(x.poolId) || `Vínculo ${x.poolId}`, error: x.error });
        } catch (err) {
          // Si se corta un pedido, las de esa tanda quedan como "no se sabe": se ven al volver a abrir la lista.
          for (const id of part) failed.push({ title: titleOf.get(id) || `Vínculo ${id}`, error: errorText(err, "No llegó la respuesta: fijate en la lista si quedó activada") });
        }
        setProgress({ done: Math.min(ids.length, i + CHUNK), total: ids.length });
      }
      setResult({ activated, failed });
      if (activated) toast.success(`${activated} ${activated === 1 ? "vínculo activado" : "vínculos activados"}`);
      if (failed.length) toast.error(`${failed.length} no se ${failed.length === 1 ? "activó" : "activaron"}`);
      onDone?.();
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-start justify-center p-3 overflow-y-auto" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl my-6">
        <div className="flex items-start justify-between gap-4 p-5 border-b border-slate-100">
          <div>
            <h3 className="text-lg font-bold text-slate-900">Activar las que coinciden</h3>
            <p className="text-xs text-slate-500">Vínculos sin activar donde la web y Mercado Libre ya tienen el mismo número. Se activan solo las tildadas y queda ese número en los dos lados. En los packs, Mercado Libre tiene que mostrar la web dividida por las unidades del pack.</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
        </div>

        <div className="p-5 space-y-4">
          {error && <LoadErrorRetry message={error} onRetry={load} />}
          {!plan && !error && <p className="text-sm text-slate-500">Comparando los números…</p>}
          {plan?.mode === "APAGADO" && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">Mercado Libre está en Apagado: para activar, pasalo a Observar o Activo en Configuración.</div>
          )}

          {result && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 space-y-1">
              <b>{result.activated} {result.activated === 1 ? "activado" : "activados"}.</b>
              {result.failed.map((f, i) => <div key={i} className="text-red-700">{f.title}: {f.error}</div>)}
              {plan?.mode === "OBSERVAR" && <div className="text-xs">Mercado Libre está en Observar: el stock se empieza a compartir cuando pases a Activo.</div>}
            </div>
          )}

          {plan && !result && (
            <>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="px-2 py-1 rounded-full bg-emerald-100 text-emerald-800 font-semibold">{plan.match.length} coinciden</span>
                <span className="px-2 py-1 rounded-full bg-amber-100 text-amber-800 font-semibold">{plan.differ.length} con números distintos</span>
                <span className="px-2 py-1 rounded-full bg-slate-100 text-slate-600 font-semibold">{plan.skipped.length} no se pueden de una vez</span>
              </div>

              {plan.match.length === 0 && <p className="text-sm text-slate-600">No hay vínculos sin activar donde los dos lados tengan el mismo número.</p>}
              {plan.match.length > 0 && (
                <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-[45vh] overflow-y-auto">
                  {plan.match.map((m) => (
                    <label key={m.poolId} className={`block cursor-pointer ${off.has(m.poolId) ? "opacity-50" : ""}`}>
                      <Row r={m}>
                        <input type="checkbox" checked={!off.has(m.poolId)} onChange={() => toggle(m.poolId)} disabled={busy} className="w-4 h-4 shrink-0" />
                      </Row>
                      <div className="px-3 pb-2 -mt-2 pl-[5.5rem] text-xs text-emerald-700">Queda {m.unitsPerSale > 1 ? `${m.web} en la web (${m.target} packs)` : m.web} · leído {since(m.readAt)}</div>
                    </label>
                  ))}
                </div>
              )}

              {plan.differ.length > 0 && (
                <div>
                  <button type="button" onClick={() => setShow((s) => ({ ...s, differ: !s.differ }))} className="text-sm font-semibold text-amber-800 underline">
                    {show.differ ? "Ocultar" : "Ver"} las {plan.differ.length} con números distintos (se activan una por una, eligiendo el número)
                  </button>
                  {show.differ && (
                    <div className="mt-2 border border-amber-200 rounded-xl divide-y divide-amber-100 max-h-[40vh] overflow-y-auto">
                      {plan.differ.map((d) => (
                        <div key={d.poolId}>
                          <Row r={d} />
                          <div className="px-3 pb-2 -mt-2 pl-[4.25rem] text-xs text-amber-800">{numbers(d)}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {plan.skipped.length > 0 && (
                <div>
                  <button type="button" onClick={() => setShow((s) => ({ ...s, skipped: !s.skipped }))} className="text-sm font-semibold text-slate-600 underline">
                    {show.skipped ? "Ocultar" : "Ver"} las {plan.skipped.length} que no se pueden activar de una vez
                  </button>
                  {show.skipped && (
                    <div className="mt-2 border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-[40vh] overflow-y-auto">
                      {plan.skipped.map((s) => (
                        <div key={s.poolId}>
                          <Row r={s} />
                          <div className="px-3 pb-2 -mt-2 pl-[4.25rem] text-xs text-slate-500">{s.reason}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 p-5 border-t border-slate-100">
          {progress && <span className="text-xs text-slate-500 mr-auto">Activando {progress.done} de {progress.total}…</span>}
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700">{result ? "Cerrar" : "Ahora no"}</button>
          {plan && !result && plan.match.length > 0 && (
            <button type="button" onClick={apply} disabled={busy || !chosen.length || plan.mode === "APAGADO"} className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-50">
              {busy ? "Activando…" : `Activar las ${chosen.length} tildadas`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
