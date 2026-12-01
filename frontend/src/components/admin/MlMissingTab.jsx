import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import { matchSource, filterMissing, aiSearchText } from "../../utils/mlTexts";
import MlPublishModal from "./MlPublishModal";
import LoadErrorRetry from "./LoadErrorRetry";

// Productos → Mercado Libre → "En la página y no en Mercado Libre": los productos de la página que
// todavía no tienen una publicación vinculada, con las publicaciones que pueden ser el mismo artículo
// con otro nombre (mismo SKU, título parecido o lo que encontró la IA). "Es esta" vincula (sin activar:
// el stock se empieza a compartir desde la pestaña Publicaciones). Ver backend/src/services/ml/mlMissing.js.
// "Publicar en Mercado Libre" abre MlPublishModal.jsx (la publica, la vincula y la activa).

const TONE = {
  ok:  "bg-emerald-100 text-emerald-700",
  ai:  "bg-violet-100 text-violet-700",
  off: "bg-slate-100 text-slate-600",
};
const FILTERS = [
  { id: "todos",    label: "Todos" },
  { id: "parecido", label: "Con una publicación parecida" },
  { id: "sin",      label: "Sin parecido" },
];
const PAGE = 40;

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}

function Candidate({ product, c, busy, onLink, onDismiss }) {
  const choices = product.variants.filter((v) => !v.linked);
  const [variantId, setVariantId] = useState(c.variantId && choices.some((v) => v.id === c.variantId) ? String(c.variantId) : "");
  const src = matchSource(c);
  const first = c.listings[0];
  const needsVariant = product.variants.length > 0;
  return (
    <div className="rounded-xl border border-slate-200 p-3 space-y-2">
      <div className="flex gap-3">
        {first?.thumbnail
          ? <img src={first.thumbnail} alt="" className="w-12 h-12 rounded-lg object-cover border border-slate-100 shrink-0" />
          : <div className="w-12 h-12 rounded-lg bg-slate-100 shrink-0" />}
        <div className="min-w-0 flex-1 text-sm">
          {c.listings.map((l) => (
            <div key={`${l.itemId}:${l.variationId || ""}`}>
              <span className="font-medium text-slate-800">{l.title}</span>
              <span className="text-xs text-slate-400"> · {l.permalink ? <a href={l.permalink} target="_blank" rel="noopener noreferrer" className="hover:underline">{l.itemId}</a> : l.itemId}
                {l.sku ? ` · SKU ${l.sku}` : ""}{l.quantity != null ? ` · stock ${l.quantity}` : ""}{l.status === "paused" ? " · pausada" : ""}</span>
            </div>
          ))}
          <span className={`inline-block mt-1 px-2 py-0.5 rounded-full text-xs font-semibold ${TONE[src.tone]}`}>{src.text}</span>
          {c.reason && <div className="text-xs text-slate-500 mt-1">{c.reason}</div>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {needsVariant && (
          <select value={variantId} onChange={(e) => setVariantId(e.target.value)}
            className="rounded-lg border border-slate-300 px-2 py-1.5 text-xs">
            <option value="">¿Qué variante es?</option>
            {choices.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        )}
        <button type="button" disabled={busy || (needsVariant && !variantId)} onClick={() => onLink(c, variantId ? Number(variantId) : null)}
          className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 disabled:opacity-50">
          Es esta
        </button>
        <button type="button" disabled={busy} onClick={() => onDismiss(c)}
          className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
          No es
        </button>
      </div>
    </div>
  );
}

// Exportada: la usa también MlPublishLauncher (publicar desde la ficha o el listado, 01/12/2026).
export function ProductCard({ p, busy, canPublish, onLink, onDismiss, onSkip, onPublish }) {
  const pendingVariants = p.variants.filter((v) => !v.linked);
  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-3">
      <div className="flex gap-3">
        {p.image
          ? <img src={p.image} alt="" className="w-14 h-14 rounded-lg object-cover border border-slate-100 shrink-0" />
          : <div className="w-14 h-14 rounded-lg bg-slate-100 shrink-0" />}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-slate-800">{p.name}</div>
          <div className="text-xs text-slate-500">
            {p.sku ? `SKU ${p.sku} · ` : ""}Stock: {p.stockUnlimited ? "ilimitado" : p.qty}
            {!p.active && " · no publicado en la página"}
            {p.visibility === "MAYORISTA" && " · solo mayoristas"}
          </div>
          {p.variants.length > 0 && (
            <div className="text-xs text-slate-500 mt-0.5">
              {p.linkedUnits > 0 ? `${p.linkedUnits} de ${p.totalUnits} variantes ya vinculadas. ` : ""}
              Faltan: {pendingVariants.map((v) => v.name).join(", ")}
            </div>
          )}
        </div>
      </div>

      {p.candidates.length > 0 ? (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-slate-500 uppercase">¿Es alguna de estas publicaciones?</div>
          {p.candidates.map((c) => (
            <Candidate key={c.poolId} product={p} c={c} busy={busy}
              onLink={(cand, variantId) => onLink(p, cand, variantId)} onDismiss={(cand) => onDismiss(p, cand)} />
          ))}
        </div>
      ) : (
        <p className="text-sm text-slate-500">
          No encontramos una publicación parecida en Mercado Libre{p.aiCheckedAt ? " (la IA tampoco)" : ""}.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {canPublish && (
          <button type="button" disabled={busy} onClick={() => onPublish(p)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-50 ${p.candidates.length ? "border border-slate-300 text-slate-700 hover:bg-slate-50" : "bg-yellow-400 hover:bg-yellow-500 text-slate-900"}`}>
            {p.candidates.length ? "No está: publicarlo" : "Publicar en Mercado Libre"}
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => onSkip(p, true)}
          className="text-xs text-slate-500 hover:text-slate-700 hover:underline disabled:opacity-50">
          No va en Mercado Libre
        </button>
      </div>
    </div>
  );
}

export default function MlMissingTab({ connected, mode, listingsAt, onLinked }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState("todos");
  const [withStock, setWithStock] = useState(true);
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [showSkipped, setShowSkipped] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [kept, setKept] = useState(() => new Set()); // productos que quedan en la vista tras "No es"
  const [publishing, setPublishing] = useState(null); // producto con la ventana de publicar abierta
  const wasRunning = useRef(false);

  // Una carga que falla no se guarda como "lista vacía": queda el error con Reintentar y lo que ya estaba.
  // `loads` sube en cada intento para que el sondeo de la búsqueda con IA siga aunque falle una vez (antes
  // quedaba en "Buscando…" para siempre: revisión de errores silenciosos del 01/12/2026).
  const [loadError, setLoadError] = useState("");
  const [loads, setLoads] = useState(0);
  const load = useCallback(async () => {
    try {
      const res = await mlApi.missing();
      setData(res.data);
      setLoadError("");
    } catch (err) {
      const text = errorText(err, "No se pudo cargar la lista");
      setLoadError(text);
      toast.error(text, { id: "ml-faltantes" });
    } finally {
      setLoads((n) => n + 1);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  // Mientras la IA busca, mirar el avance cada unos segundos; al terminar, avisar.
  useEffect(() => {
    const running = !!data?.ai?.running;
    if (wasRunning.current && !running && data?.ai) {
      if (data.ai.error) toast.error(data.ai.error);
      else toast.success(aiSearchText(data.ai) || "Listo");
    }
    wasRunning.current = running;
    if (!running) return undefined;
    const t = setTimeout(load, loadError ? 10000 : 4000);
    return () => clearTimeout(t);
  }, [data, loads, loadError, load]);

  const startAi = async () => {
    try {
      await mlApi.missingAi();
      setData((d) => ({ ...d, ai: { ...(d?.ai || {}), running: true, done: 0, total: 0, error: null } }));
      setTimeout(load, 1500);
    } catch (err) {
      toast.error(errorText(err, "No se pudo empezar la búsqueda"));
    }
  };

  const busyRun = async (productId, fn) => {
    setBusyId(productId);
    try {
      await fn();
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const link = (p, c, variantId) => busyRun(p.productId, async () => {
    try {
      await mlApi.link(c.poolId, p.productId, variantId);
      toast.success("Vinculado. Para compartir el stock, activalo en la pestaña Publicaciones.");
      onLinked?.();
    } catch (err) {
      toast.error(errorText(err, "No se pudo vincular"));
    }
  });
  // "No es": se saca esa sugerencia ahí mismo, sin volver a cargar la lista. Antes recargaba, y el producto
  // sin sugerencias se reordenaba (o salía del filtro "Con una publicación parecida"): desaparecía de la
  // vista justo cuando había que publicarlo (01/12/2026). Queda en su lugar hasta cambiar de filtro.
  const dismiss = async (p, c) => {
    setBusyId(p.productId);
    try {
      await mlApi.dismissMatch(p.productId, c.poolId);
      setKept((k) => new Set(k).add(p.productId));
      setData((d) => d && ({
        ...d,
        products: d.products.map((x) => (x.productId === p.productId ? { ...x, candidates: x.candidates.filter((cc) => cc.poolId !== c.poolId) } : x)),
      }));
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"));
    } finally {
      setBusyId(null);
    }
  };
  const skip = (p, value) => busyRun(p.productId, async () => {
    try {
      await mlApi.skipProduct(p.productId, value);
      toast.success(value ? "Listo: no se muestra más acá" : "Vuelve a aparecer en la lista");
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"));
    }
  });

  const shown = useMemo(() => filterMissing(data?.products, { filter, withStock, q, keep: kept }), [data, filter, withStock, q, kept]);
  useEffect(() => { setLimit(PAGE); setKept(new Set()); }, [filter, withStock, q]);

  if (!data) return loadError ? <LoadErrorRetry message={loadError} onRetry={load} /> : <p className="text-sm text-slate-500">Cargando…</p>;

  const products = data.products || [];
  const withCandidates = products.filter((p) => p.candidates.length > 0).length;
  const ai = data.ai;
  const aiText = aiSearchText(ai);
  const canAi = connected && ai?.available && !ai?.running && data.openListings > 0;

  return (
    <div className="space-y-4">
      {loadError && <LoadErrorRetry message={loadError} detail="Lo que ves es de la última vez que se pudo cargar." onRetry={load} />}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-3">
        <p className="text-sm text-slate-600">
          Productos de la página que todavía no tienen una publicación vinculada en Mercado Libre. Si ya está
          publicado con otro nombre, apretá <b>Es esta</b> para vincularlo.
        </p>
        <div className="text-xs text-slate-500">
          {products.length} sin vincular · {withCandidates} con una publicación parecida · {data.onMl ?? 0} ya vinculados
        </div>
        {connected && mode === "APAGADO" && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            Mercado Libre está en modo Apagado: para publicar, el dueño lo pasa a Observar o Activo en Configuración → Mercado Libre.
          </div>
        )}
        {!listingsAt && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            Todavía no se trajeron las publicaciones de Mercado Libre: hacelo desde la pestaña Publicaciones para poder compararlas.
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={startAi} disabled={!canAi}
            className="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold disabled:opacity-50">
            {ai?.running ? "Buscando…" : "Buscar parecidos con IA"}
          </button>
          <span className="text-xs text-slate-500 flex-1 min-w-[12rem]">
            {aiText || "La IA compara los productos sin parecido con las publicaciones sin vincular, por si están con otro nombre."}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 items-center">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" onClick={() => setFilter(f.id)}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${filter === f.id ? "bg-slate-800 text-white border-slate-800" : "bg-white text-slate-600 border-slate-200"}`}>
            {f.label}
          </button>
        ))}
        <label className="flex items-center gap-1.5 text-xs text-slate-600">
          <input type="checkbox" checked={withStock} onChange={(e) => setWithStock(e.target.checked)} />
          Solo con stock
        </label>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar…"
          className="ml-auto w-full sm:w-64 rounded-xl border border-slate-300 px-3 py-1.5 text-sm" />
      </div>

      {shown.length === 0 && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 text-sm text-slate-500">
          {products.length === 0 ? "Todos los productos de la página están vinculados con Mercado Libre." : "Ningún producto con este filtro."}
        </div>
      )}

      <div className="space-y-3">
        {shown.slice(0, limit).map((p) => (
          <ProductCard key={p.productId} p={p} busy={busyId === p.productId} canPublish={connected && mode !== "APAGADO"} onLink={link} onDismiss={dismiss} onSkip={skip} onPublish={setPublishing} />
        ))}
      </div>
      {shown.length > limit && (
        <button type="button" onClick={() => setLimit((n) => n + PAGE)}
          className="w-full px-4 py-2 rounded-xl border border-slate-300 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50">
          Ver más ({shown.length - limit})
        </button>
      )}

      {publishing && (
        <MlPublishModal product={publishing} onClose={() => { setPublishing(null); load(); }} onDone={() => onLinked?.()} />
      )}

      {data.skipped?.length > 0 && (
        <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2">
          <button type="button" onClick={() => setShowSkipped((v) => !v)} className="text-sm font-semibold text-slate-700 hover:underline">
            {data.skipped.length} {data.skipped.length === 1 ? "producto marcado" : "productos marcados"} "No va en Mercado Libre" {showSkipped ? "▲" : "▼"}
          </button>
          {showSkipped && data.skipped.map((s) => (
            <div key={s.productId} className="flex items-center justify-between gap-2 text-sm border-t border-slate-100 pt-2">
              <span className="text-slate-700">{s.name}{s.skipBy ? <span className="text-xs text-slate-400"> · {s.skipBy}</span> : null}</span>
              <button type="button" disabled={busyId === s.productId} onClick={() => skip(s, false)}
                className="text-xs text-blue-600 hover:underline disabled:opacity-50 whitespace-nowrap">Volver a mostrar</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
