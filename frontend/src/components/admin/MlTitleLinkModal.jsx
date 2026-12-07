import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { mlApi, getImageUrl } from "../../services/api";
import { formatPrice } from "../../utils/formatPrice";
import LoadErrorRetry from "./LoadErrorRetry";

// Vincular publicaciones de Mercado Libre con productos de la web por NOMBRE PARECIDO (07/12/2026). Los SKU son
// distintos en los dos lados (de 780 publicaciones solo 6 coincidían), así que acá se proponen pares por el
// nombre para revisar con las dos fotos. Nada viene tildado: el nombre puede engañar. Se vinculan solo los
// tildados; no comparte stock (eso es Activar). Ver backend/src/services/ml/mlBulkLink.js (planByTitle).
const errorText = (err, fallback) => err?.response?.data?.error || fallback;
const PAGE = 40;

export default function MlTitleLinkModal({ onClose, onDone }) {
  const [state, setState] = useState("active");
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [on, setOn] = useState(() => new Set());       // publicaciones tildadas
  const [choice, setChoice] = useState({});            // poolId → índice de la opción elegida
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const load = (st = state) => {
    setError("");
    setPlan(null);
    setOn(new Set());
    setChoice({});
    setLimit(PAGE);
    mlApi.linkByTitlePlan(st).then((r) => setPlan(r.data)).catch((err) => setError(errorText(err, "No se pudo armar la lista")));
  };
  useEffect(() => { load("active"); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const toggle = (id) => setOn((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const optionOf = (p) => p.options[choice[p.poolId] || 0] || p.options[0];
  const pairs = plan?.pairs || [];
  const chosen = pairs.filter((p) => on.has(p.poolId));
  // El mismo producto tildado en dos publicaciones: se avisa antes de mandar
  const keys = chosen.map((p) => `${optionOf(p).productId}:${optionOf(p).variantId ?? ""}`);
  const repeated = keys.some((k, i) => keys.indexOf(k) !== i);

  const apply = async () => {
    setBusy(true);
    try {
      const r = (await mlApi.linkByTitleApply(chosen.map((p) => ({ poolId: p.poolId, productId: optionOf(p).productId, variantId: optionOf(p).variantId })))).data;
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
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl my-6">
        <div className="flex items-start justify-between gap-4 p-5 border-b border-slate-100">
          <div>
            <h3 className="text-lg font-bold text-slate-900">Vincular por nombre parecido</h3>
            <p className="text-xs text-slate-500">Son propuestas: mirá las dos fotos y tildá solo los que son el mismo artículo. Vincular no cambia el stock; para compartirlo después hay que Activar cada una.</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
        </div>

        <div className="p-5 space-y-4">
          {error && <LoadErrorRetry message={error} onRetry={() => load()} />}
          {!plan && !error && <p className="text-sm text-slate-500">Comparando los nombres…</p>}

          {result && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 space-y-1">
              <b>{result.linked} vinculada{result.linked === 1 ? "" : "s"}.</b>
              {(result.failed || []).map((f) => <div key={f.poolId} className="text-red-700">{pairs.find((p) => p.poolId === f.poolId)?.listing.title || `Publicación ${f.poolId}`}: {f.error}</div>)}
              <button type="button" onClick={() => { setResult(null); load(); }} className="text-sm font-semibold underline">Seguir con las que quedan</button>
            </div>
          )}

          {plan && !result && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="px-2 py-1 rounded-full bg-blue-100 text-blue-800 font-semibold">{pairs.length} con un producto parecido</span>
                <span className="px-2 py-1 rounded-full bg-slate-100 text-slate-600 font-semibold">{plan.without} sin ningún parecido en la web</span>
                <span className="ml-auto text-slate-500">Publicaciones:</span>
                {[["active", "Solo activas"], ["all", "También pausadas"]].map(([id, label]) => (
                  <button key={id} type="button" disabled={busy} onClick={() => { setState(id); load(id); }}
                    className={`px-3 py-1 rounded-full font-semibold border ${state === id ? "bg-slate-800 text-white border-slate-800" : "bg-white text-slate-600 border-slate-200"}`}>{label}</button>
                ))}
              </div>

              {pairs.length === 0 && <p className="text-sm text-slate-600">No hay publicaciones sin vincular con un producto de nombre parecido. Las que quedan se vinculan a mano con Vincular, o con «Crear en la web».</p>}

              {pairs.length > 0 && (
                <div className="border border-slate-200 rounded-xl divide-y divide-slate-100">
                  {pairs.slice(0, limit).map((p) => {
                    const u = optionOf(p);
                    return (
                      <div key={p.poolId} className={`p-3 grid sm:grid-cols-[auto_1fr_1fr] gap-3 items-center ${on.has(p.poolId) ? "bg-emerald-50/60" : ""}`}>
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input type="checkbox" checked={on.has(p.poolId)} onChange={() => toggle(p.poolId)} className="w-5 h-5" />
                          <span className="text-xs text-slate-500 sm:hidden">Es el mismo</span>
                        </label>
                        <div className="flex items-center gap-3 min-w-0">
                          {p.listing.thumbnail ? <img src={p.listing.thumbnail} alt="" className="w-20 h-20 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-20 h-20 rounded-lg bg-slate-100 shrink-0" />}
                          <div className="min-w-0">
                            <div className="text-[11px] font-semibold text-yellow-700">En Mercado Libre</div>
                            <div className="text-sm font-medium text-slate-800">{p.listing.title}</div>
                            <div className="text-xs text-slate-500">{p.listing.itemId}{p.listing.sku ? ` · SKU ${p.listing.sku}` : ""}{p.listing.price != null ? ` · ${formatPrice(p.listing.price)}` : ""}{p.listing.quantity != null ? ` · stock ${p.listing.quantity}` : ""}{p.listing.status === "paused" ? " · pausada" : ""}</div>
                            {p.listing.permalink && <a href={p.listing.permalink} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 underline">Ver la publicación</a>}
                          </div>
                        </div>
                        <div className="flex items-center gap-3 min-w-0">
                          {u.image ? <img src={getImageUrl(u.image)} alt="" className="w-20 h-20 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-20 h-20 rounded-lg bg-slate-100 shrink-0" />}
                          <div className="min-w-0 flex-1">
                            <div className="text-[11px] font-semibold text-blue-700">En la web · nombre parecido {u.score} %</div>
                            <div className="text-sm font-medium text-slate-800">{u.name}</div>
                            <div className="text-xs text-slate-500">{u.sku ? `SKU ${u.sku} · ` : ""}stock {u.stockUnlimited ? "∞" : u.qty}</div>
                            {u.slug && <a href={`/producto/${u.slug}`} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 underline">Ver en la web</a>}
                            {p.options.length > 1 && (
                              <select value={choice[p.poolId] || 0} onChange={(e) => setChoice((c) => ({ ...c, [p.poolId]: Number(e.target.value) }))}
                                className="mt-1 block w-full rounded-lg border border-slate-300 text-xs py-1">
                                {p.options.map((o, i) => <option key={`${o.productId}:${o.variantId ?? ""}`} value={i}>{i === 0 ? "Más parecido: " : "Otra opción: "}{o.name} ({o.score} %)</option>)}
                              </select>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {(plan.needVariants || []).length > 0 && (
                <details className="rounded-xl border border-amber-200 bg-amber-50 p-3">
                  <summary className="text-sm font-semibold text-amber-900 cursor-pointer">{plan.needVariants.length} color{plan.needVariants.length === 1 ? "" : "es"} de publicaciones con variantes: primero hay que crear las variantes en la web</summary>
                  <p className="text-xs text-amber-900 mt-2">En Mercado Libre son colores (o medidas) adentro de una misma publicación, y en la web el producto parecido no tiene variantes. Un producto no se puede vincular con varios colores: entrá al producto, creale las variantes con su stock y volvé a abrir esta lista. Cada color se va a proponer con la suya.</p>
                  <ul className="mt-2 divide-y divide-amber-100 max-h-72 overflow-y-auto">
                    {plan.needVariants.map((n) => (
                      <li key={n.poolId} className="py-2 flex items-center gap-3 text-sm">
                        {n.listing.thumbnail ? <img src={n.listing.thumbnail} alt="" className="w-11 h-11 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-11 h-11 rounded-lg bg-slate-100 shrink-0" />}
                        <div className="min-w-0 flex-1">
                          <div className="text-slate-800">{n.listing.title}</div>
                          <div className="text-xs text-slate-500">{n.listing.itemId} · en la web: <b>{n.product.name}</b>{n.product.sku ? ` (SKU ${n.product.sku})` : ""}</div>
                        </div>
                        <a href={`/admin/productos?search=${encodeURIComponent(n.product.sku || n.product.name)}`} target="_blank" rel="noopener noreferrer" className="text-xs font-semibold text-blue-700 underline shrink-0">Abrir el producto</a>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {pairs.length > limit && <button type="button" onClick={() => setLimit((n) => n + PAGE)} className="text-sm font-semibold text-blue-700 underline">Ver más ({pairs.length - limit} más)</button>}
              {repeated && <p className="text-xs text-red-600 font-semibold">Tildaste el mismo producto de la web para más de una publicación: solo se va a vincular con la primera.</p>}
            </>
          )}
        </div>

        <div className="sticky bottom-0 bg-white rounded-b-2xl flex justify-end gap-2 p-5 border-t border-slate-100">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700">{result ? "Cerrar" : "Ahora no"}</button>
          {plan && !result && pairs.length > 0 && (
            <button type="button" onClick={apply} disabled={busy || !chosen.length} className="px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold disabled:opacity-50">
              {busy ? "Vinculando…" : `Vincular los ${chosen.length} tildados`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
