import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import LoadErrorRetry from "./LoadErrorRetry";
import { since } from "../../utils/mlTexts";

// Activar de una vez los vínculos sin activar (09/12/2026). Primero la lista para revisar (nada se activa al
// abrir); se activan solo las tildadas.
// - Las que coinciden vienen tildadas: sin escribir nada queda el número que ya coincide (y cada una vuelve a
//   leer Mercado Libre: si cambió en el medio, no se activa y lo dice). Con un número escrito, queda ese.
// - Las de números distintos se activan escribiendo el número que queda (o tocando "el de la web" / "el de
//   Mercado Libre"): el dueño pidió poder escribirlo a mano siempre.
// El número es siempre en unidades de la web; en los packs, Mercado Libre muestra ese número dividido por el pack.
// Ver backend/src/services/ml/mlBulkActivate.js.
const CHUNK = 15; // el servidor acepta hasta 15 por pedido
const errorText = (err, fallback) => err?.response?.data?.error || fallback;
const validNum = (s) => /^\d{1,5}$/.test(String(s ?? "").trim());

function Row({ r, children, extra }) {
  return (
    <div className="p-3 text-sm space-y-2">
      <div className="flex items-center gap-3">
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
      {extra}
    </div>
  );
}

// Casillero del número que queda (en unidades de la web).
function NumberBox({ value, placeholder, onChange, disabled, unitsPerSale }) {
  const bad = value !== "" && !validNum(value);
  const packs = unitsPerSale > 1 && validNum(value) ? Math.floor(Number(value) / unitsPerSale) : null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="text-xs text-slate-600">Queda{unitsPerSale > 1 ? " en la web" : ""}:</span>
      <input value={value} placeholder={placeholder} inputMode="numeric" disabled={disabled} onChange={(e) => onChange(e.target.value)}
        className={`w-20 rounded-lg border px-2 py-1 text-sm ${bad ? "border-red-400 bg-red-50" : "border-slate-300"}`} />
      {packs !== null && <span className="text-xs text-slate-500">= {packs} packs en ML</span>}
    </span>
  );
}

export default function MlBulkActivateModal({ onClose, onDone }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [off, setOff] = useState(() => new Set());       // coinciden que el admin destildó
  const [picked, setPicked] = useState(() => new Set()); // distintas que el admin tildó
  const [nums, setNums] = useState({});                  // poolId → número escrito
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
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

  const flip = (setter, id) => setter((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const typed = (id) => String(nums[id] ?? "").trim();
  const setNum = (id, value, differ = false) => {
    setNums((prev) => ({ ...prev, [id]: value }));
    // En las distintas, escribir un número válido la tilda; borrarlo la destilda.
    if (differ) setPicked((prev) => { const next = new Set(prev); if (validNum(value)) next.add(id); else next.delete(id); return next; });
  };

  const matchChosen = (plan?.match || []).filter((m) => !off.has(m.poolId));
  const differChosen = (plan?.differ || []).filter((d) => picked.has(d.poolId) && validNum(typed(d.poolId)));
  const items = [
    ...matchChosen.map((m) => (typed(m.poolId) ? { poolId: m.poolId, number: typed(m.poolId) } : { poolId: m.poolId })),
    ...differChosen.map((d) => ({ poolId: d.poolId, number: typed(d.poolId) })),
  ];
  const badNumbers = matchChosen.some((m) => typed(m.poolId) && !validNum(typed(m.poolId)));
  const titleOf = new Map([...(plan?.match || []), ...(plan?.differ || [])].map((m) => [m.poolId, m.title]));

  const apply = async () => {
    setBusy(true);
    let activated = 0;
    const failed = [];
    setProgress({ done: 0, total: items.length });
    try {
      for (let i = 0; i < items.length; i += CHUNK) {
        const part = items.slice(i, i + CHUNK);
        try {
          const r = (await mlApi.activateMatchingApply(part)).data;
          activated += r.activated || 0;
          for (const x of r.results || []) if (!x.ok) failed.push({ title: titleOf.get(x.poolId) || `Vínculo ${x.poolId}`, error: x.error });
        } catch (err) {
          // Si se corta un pedido, las de esa tanda quedan como "no se sabe": se ven al volver a abrir la lista.
          for (const it of part) failed.push({ title: titleOf.get(it.poolId) || `Vínculo ${it.poolId}`, error: errorText(err, "No llegó la respuesta: fijate en la lista si quedó activada") });
        }
        setProgress({ done: Math.min(items.length, i + CHUNK), total: items.length });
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
            <p className="text-xs text-slate-500">Se activan solo las tildadas y desde ahí comparten stock. Si no escribís nada, queda el número que ya coincide; si escribís un número, queda ese en los dos lados. En los packs el número es en unidades de la web.</p>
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
                    <div key={m.poolId} className={off.has(m.poolId) ? "opacity-50" : ""}>
                      <Row r={m} extra={(
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-7">
                          <NumberBox value={nums[m.poolId] ?? ""} placeholder={String(m.web)} disabled={busy || off.has(m.poolId)} unitsPerSale={m.unitsPerSale} onChange={(v) => setNum(m.poolId, v)} />
                          <span className="text-xs text-emerald-700">
                            Hoy: {m.unitsPerSale > 1 ? `${m.web} en la web (${m.target} packs)` : m.web} en los dos lados · leído {since(m.readAt)}
                          </span>
                        </div>
                      )}>
                        <input type="checkbox" checked={!off.has(m.poolId)} onChange={() => flip(setOff, m.poolId)} disabled={busy} className="w-4 h-4 shrink-0" aria-label="Activar" />
                      </Row>
                    </div>
                  ))}
                </div>
              )}

              {plan.differ.length > 0 && (
                <div>
                  <button type="button" onClick={() => setShow((s) => ({ ...s, differ: !s.differ }))} className="text-sm font-semibold text-amber-800 underline">
                    {show.differ ? "Ocultar" : "Ver"} las {plan.differ.length} con números distintos (escribí el número que queda para activarlas)
                  </button>
                  {show.differ && (
                    <div className="mt-2 border border-amber-200 rounded-xl divide-y divide-amber-100 max-h-[45vh] overflow-y-auto">
                      {plan.differ.map((d) => {
                        const mlUnits = d.ml * d.unitsPerSale;
                        return (
                          <div key={d.poolId}>
                            <Row r={d} extra={(
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-7">
                                <span className="text-xs text-amber-800">
                                  Web {d.web} · Mercado Libre {d.ml}{d.unitsPerSale > 1 ? ` (${d.ml} packs = ${mlUnits} u.)` : ""}
                                </span>
                                <button type="button" disabled={busy} onClick={() => setNum(d.poolId, String(d.web), true)}
                                  className="px-2 py-0.5 rounded-md border border-slate-300 text-xs text-slate-700 hover:bg-slate-50">El de la web ({d.web})</button>
                                <button type="button" disabled={busy} onClick={() => setNum(d.poolId, String(mlUnits), true)}
                                  className="px-2 py-0.5 rounded-md border border-slate-300 text-xs text-slate-700 hover:bg-slate-50">El de Mercado Libre ({mlUnits})</button>
                                <NumberBox value={nums[d.poolId] ?? ""} placeholder="—" disabled={busy} unitsPerSale={d.unitsPerSale} onChange={(v) => setNum(d.poolId, v, true)} />
                              </div>
                            )}>
                              <input type="checkbox" checked={picked.has(d.poolId)} disabled={busy || !validNum(typed(d.poolId))}
                                onChange={() => flip(setPicked, d.poolId)} className="w-4 h-4 shrink-0" aria-label="Activar" />
                            </Row>
                          </div>
                        );
                      })}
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
                        <Row key={s.poolId} r={s} extra={<div className="pl-14 text-xs text-slate-500">{s.reason}</div>} />
                      ))}
                    </div>
                  )}
                </div>
              )}
              {badNumbers && <p className="text-sm text-red-600">Revisá los números marcados en rojo: tienen que ser enteros, de 0 a 99999.</p>}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 p-5 border-t border-slate-100">
          {progress && <span className="text-xs text-slate-500 mr-auto">Activando {progress.done} de {progress.total}…</span>}
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700">{result ? "Cerrar" : "Ahora no"}</button>
          {plan && !result && (plan.match.length > 0 || plan.differ.length > 0) && (
            <button type="button" onClick={apply} disabled={busy || !items.length || badNumbers || plan.mode === "APAGADO"} className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-50">
              {busy ? "Activando…" : `Activar las ${items.length} tildadas`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
