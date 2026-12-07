import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { mlApi, getImageUrl } from "../../services/api";
import { formatPrice } from "../../utils/formatPrice";
import LoadErrorRetry from "./LoadErrorRetry";

// Vincular de una vez las publicaciones de Mercado Libre que coinciden por SKU con un producto de la web
// (07/12/2026). Primero muestra la lista para revisar (nada se vincula al abrir); se vinculan solo las tildadas.
// Vincular no comparte stock: eso es "Activar", aparte. Ver backend/src/services/ml/mlBulkLink.js.
const errorText = (err, fallback) => err?.response?.data?.error || fallback;

export default function MlBulkLinkModal({ onClose, onDone }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [off, setOff] = useState(() => new Set()); // las que el admin destildó
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [showDoubts, setShowDoubts] = useState(false);

  const load = () => {
    setError("");
    setPlan(null);
    mlApi.linkBySkuPlan().then((r) => setPlan(r.data)).catch((err) => setError(errorText(err, "No se pudo armar la lista")));
  };
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const toggle = (id) => setOff((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const chosen = (plan?.matches || []).filter((m) => !off.has(m.poolId));

  // Una dudosa: el admin elige con cuál producto va y se vincula ahí mismo.
  const linkOne = async (a, u) => {
    setBusy(true);
    try {
      await mlApi.link(a.poolId, u.productId, u.variantId);
      toast.success("Vinculada");
      onDone?.();
      load();
    } catch (err) {
      toast.error(errorText(err, "No se pudo vincular"), { duration: 8000 });
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    setBusy(true);
    try {
      const r = (await mlApi.linkBySkuApply(chosen.map((m) => m.poolId))).data;
      setResult(r);
      if (r.linked) toast.success(`${r.linked} publicaci${r.linked === 1 ? "ón vinculada" : "ones vinculadas"}`);
      if (r.failed?.length) toast.error(`${r.failed.length} no se pudieron vincular`);
      onDone?.();
    } catch (err) {
      toast.error(errorText(err, "No se pudo vincular"), { duration: 8000 });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-start justify-center p-3 overflow-y-auto" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl my-6">
        <div className="flex items-start justify-between gap-4 p-5 border-b border-slate-100">
          <div>
            <h3 className="text-lg font-bold text-slate-900">Vincular las que coinciden por SKU</h3>
            <p className="text-xs text-slate-500">Revisá la lista: se vinculan solo las tildadas. Vincular no cambia el stock; para compartirlo después hay que Activar cada una.</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
        </div>

        <div className="p-5 space-y-4">
          {error && <LoadErrorRetry message={error} onRetry={load} />}
          {!plan && !error && <p className="text-sm text-slate-500">Comparando los SKU…</p>}

          {result && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 space-y-1">
              <b>{result.linked} vinculada{result.linked === 1 ? "" : "s"}.</b>
              {(result.failed || []).map((f) => <div key={f.poolId} className="text-red-700">{f.title || `Publicación ${f.poolId}`}: {f.error}</div>)}
              <div className="text-xs">Las ventas de esas publicaciones ya toman el costo del producto de la web.</div>
            </div>
          )}

          {plan && !result && (
            <>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="px-2 py-1 rounded-full bg-emerald-100 text-emerald-800 font-semibold">{plan.matches.length} coinciden</span>
                <span className="px-2 py-1 rounded-full bg-amber-100 text-amber-800 font-semibold">{plan.ambiguous.length} dudosas</span>
                <span className="px-2 py-1 rounded-full bg-slate-100 text-slate-600 font-semibold">{plan.unmatched} con un SKU que no está en la web</span>
                <span className="px-2 py-1 rounded-full bg-slate-100 text-slate-600 font-semibold">{plan.noSku} sin SKU</span>
              </div>

              {plan.matches.length === 0 && <p className="text-sm text-slate-600">No hay ninguna publicación sin vincular cuyo SKU coincida, sin dudas, con un producto de la web. Las demás se vinculan a mano con el botón Vincular de cada una, o con «Crear en la web».</p>}

              {plan.matches.length > 0 && (
                <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 max-h-[50vh] overflow-y-auto">
                  {plan.matches.map((m) => (
                    <label key={m.poolId} className={`flex items-center gap-3 p-3 cursor-pointer ${off.has(m.poolId) ? "opacity-50" : ""}`}>
                      <input type="checkbox" checked={!off.has(m.poolId)} onChange={() => toggle(m.poolId)} className="w-4 h-4 shrink-0" />
                      {m.listing.thumbnail ? <img src={m.listing.thumbnail} alt="" className="w-12 h-12 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-12 h-12 rounded-lg bg-slate-100 shrink-0" />}
                      <div className="flex-1 min-w-0 grid sm:grid-cols-2 gap-x-4 gap-y-1 text-sm">
                        <div className="min-w-0">
                          <div className="text-[11px] font-semibold text-yellow-700">En Mercado Libre</div>
                          <div className="font-medium text-slate-800 truncate">{m.listing.title}</div>
                          <div className="text-xs text-slate-500">{m.listing.itemId} · SKU {m.listing.sku}{m.listing.price != null ? ` · ${formatPrice(m.listing.price)}` : ""}{m.listing.quantity != null ? ` · stock ${m.listing.quantity}` : ""}{m.listing.status === "paused" ? " · pausada" : ""}</div>
                          {m.listing.permalink && <a href={m.listing.permalink} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="text-xs text-blue-600 underline">Ver la publicación</a>}
                        </div>
                        <div className="min-w-0 flex items-center gap-2">
                          {m.unit.image ? <img src={getImageUrl(m.unit.image)} alt="" className="w-12 h-12 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-12 h-12 rounded-lg bg-slate-100 shrink-0" />}
                          <div className="min-w-0">
                            <div className="text-[11px] font-semibold text-blue-700">En la web</div>
                            <div className="font-medium text-slate-800 truncate">{m.unit.name}</div>
                            <div className="text-xs text-slate-500">SKU {m.unit.sku} · stock {m.unit.stockUnlimited ? "∞" : m.unit.qty}</div>
                            {m.unit.slug && <a href={`/producto/${m.unit.slug}`} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="text-xs text-blue-600 underline">Ver en la web</a>}
                          </div>
                        </div>
                      </div>
                    </label>
                  ))}
                </div>
              )}

              {plan.ambiguous.length > 0 && (
                <div>
                  <button type="button" onClick={() => setShowDoubts((v) => !v)} className="text-sm font-semibold text-amber-800 underline">{showDoubts ? "Ocultar" : "Ver"} las {plan.ambiguous.length} dudosas (se vinculan a mano)</button>
                  {showDoubts && (
                    <ul className="mt-2 border border-amber-200 rounded-xl divide-y divide-amber-100 max-h-[45vh] overflow-y-auto text-sm">
                      {plan.ambiguous.map((a) => (
                        <li key={a.poolId} className="p-3 space-y-2">
                          <div className="flex items-center gap-3">
                            {a.listing.thumbnail ? <img src={a.listing.thumbnail} alt="" className="w-12 h-12 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-12 h-12 rounded-lg bg-slate-100 shrink-0" />}
                            <div className="min-w-0">
                              <div className="font-medium text-slate-800">{a.listing.title}</div>
                              <div className="text-xs text-slate-500">{a.listing.itemId} · SKU {a.listing.sku}{a.listing.price != null ? ` · ${formatPrice(a.listing.price)}` : ""}{a.listing.status === "paused" ? " · pausada" : ""}</div>
                              {a.listing.permalink && <a href={a.listing.permalink} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 underline">Ver la publicación</a>}
                              <div className="text-xs text-amber-800">{a.reason}</div>
                            </div>
                          </div>
                          {(a.options || []).map((u) => (
                            <div key={`${u.productId}:${u.variantId ?? ""}`} className="ml-6 flex items-center gap-3 rounded-lg border border-slate-200 bg-white p-2">
                              {u.image ? <img src={getImageUrl(u.image)} alt="" className="w-11 h-11 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-11 h-11 rounded-lg bg-slate-100 shrink-0" />}
                              <div className="flex-1 min-w-0">
                                <div className="text-sm text-slate-800 truncate">{u.name}</div>
                                <div className="text-xs text-slate-500">SKU {u.sku} · stock {u.stockUnlimited ? "∞" : u.qty}{u.linked ? <span className="text-amber-700"> · ya vinculado con otra publicación</span> : null}</div>
                                {u.slug && <a href={`/producto/${u.slug}`} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 underline">Ver en la web</a>}
                              </div>
                              {!u.linked && <button type="button" disabled={busy} onClick={() => linkOne(a, u)} className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold disabled:opacity-50 shrink-0">Es este</button>}
                            </div>
                          ))}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 p-5 border-t border-slate-100">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700">{result ? "Cerrar" : "Ahora no"}</button>
          {plan && !result && plan.matches.length > 0 && (
            <button type="button" onClick={apply} disabled={busy || !chosen.length} className="px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold disabled:opacity-50">
              {busy ? "Vinculando…" : `Vincular las ${chosen.length} tildadas`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
