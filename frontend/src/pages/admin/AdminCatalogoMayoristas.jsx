import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import AdminLayout from "../../components/AdminLayout";
import PublicadorNav from "../../components/PublicadorNav";
import { pubApi } from "../../services/api";
import { formatPrice } from "../../utils/formatPrice";

const PAGE_SIZE = 24;
const folded = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const errorText = (err) => err?.response?.data?.error || "No se pudo consultar el catálogo. Probá de nuevo.";
const dateText = (value) => value ? new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short", timeStyle: "short", timeZone: "America/Argentina/Buenos_Aires",
}).format(new Date(value)) : "Sin lectura todavía";

export default function AdminCatalogoMayoristas() {
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [catalog, setCatalog] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const query = params.get("q") || "";
  const rubro = params.get("rubro") || "";
  const filter = params.get("fichas") || "todos";
  const page = Math.max(1, Number.parseInt(params.get("pagina"), 10) || 1);
  const compact = params.get("vista") === "lista";
  const [busy, setBusy] = useState("");
  const alive = useRef(true);
  const creating = useRef(false);
  const resultsTop = useRef(null);
  const navigationState = { supplierCatalog: location.pathname + location.search };

  function changeFilters(values, { resetPage = true, replace = true } = {}) {
    setParams((old) => {
      const next = new URLSearchParams(old);
      for (const [key, value] of Object.entries(values)) value && value !== "todos" ? next.set(key, value) : next.delete(key);
      if (resetPage) next.delete("pagina");
      return next;
    }, { replace });
  }
  function goPage(value) {
    changeFilters({ pagina: value === 1 ? "" : String(value) }, { resetPage: false, replace: false });
    resultsTop.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function refresh() {
    setLoading(true);
    try {
      const { data } = await pubApi.supplierCatalog();
      if (!alive.current) return;
      setCatalog(data);
      setError("");
    } catch (err) {
      if (alive.current) setError(errorText(err));
    } finally {
      if (alive.current) setLoading(false);
    }
  }
  useEffect(() => { alive.current = true; refresh(); return () => { alive.current = false; }; }, []);

  const rubros = useMemo(() => [...new Set((catalog?.items || []).map((i) => i.rubro).filter(Boolean))].sort(), [catalog]);
  const filtered = useMemo(() => {
    const words = folded(query).trim().split(/\s+/).filter(Boolean);
    return (catalog?.items || []).filter((i) => (!rubro || i.rubro === rubro)
      && (filter !== "nuevos" || !i.ficha) && (filter !== "fichas" || !!i.ficha)
      && words.every((w) => folded(`${i.title} ${i.code} ${i.sku}`).includes(w)));
  }, [catalog, query, rubro, filter]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const shown = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  async function open(item) {
    if (item.ficha) { navigate(`/admin/publicador/${item.ficha.id}`, { state: navigationState }); return; }
    if (creating.current) return;
    creating.current = true;
    setBusy(item.code);
    try {
      const { data } = await pubApi.supplierDraft(item.code);
      toast.success(data.created ? "Ficha creada. Revisá los datos, las fotos y el stock." : "Este producto ya tenía una ficha.");
      navigate(`/admin/publicador/${data.ficha.id}?paso=fotos`, { state: navigationState });
    } catch (err) {
      toast.error(errorText(err), { duration: 7000 });
    } finally {
      creating.current = false;
      if (alive.current) setBusy("");
    }
  }

  return (
    <AdminLayout title="Catálogo de mayoristas">
      <div className="space-y-5">
        <PublicadorNav />
        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h1 className="text-xl font-bold text-slate-800">Jorgito · Impotekno</h1>
              <p className="text-base text-slate-600 mt-1">Elegí un producto y prepará su ficha para venderlo en la web o en Mercado Libre.</p>
            </div>
            <button type="button" onClick={refresh} disabled={loading || !!busy}
              className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              {loading ? "Consultando…" : "Actualizar lista"}
            </button>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm text-slate-600">
            <span><b className="text-slate-800">{catalog?.items.length ?? "—"}</b> productos en catálogo</span>
            <span>Lectura: <b>{dateText(catalog?.readAt)}</b></span>
            <span>Revisión diaria: 8 y 16 h</span>
          </div>
          <p className="text-sm text-slate-600">El costo incluye nuestro {Math.round((catalog?.supplier.discount ?? 0.12) * 100)} % de descuento.
            El precio sugerido para ML es costo × 2 + IVA, redondeado hacia arriba.</p>
        </section>

        <div className="rounded-xl border border-blue-200 bg-blue-50 text-blue-900 p-4 text-sm">
          Crear una ficha guarda un borrador con la foto y el costo del proveedor. Antes de publicar, revisá los datos y cargá
          las unidades que realmente podés vender: la disponibilidad del mayorista no es stock propio.
        </div>
        {(error || catalog?.warning) && <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 text-amber-900 p-4 text-sm">
          {error || catalog.warning}{error && catalog ? " La lista visible corresponde a la consulta anterior." : ""}
        </div>}

        <div className="grid sm:grid-cols-3 gap-3">
          <label className="text-sm font-semibold text-slate-700">Buscar producto o código
            <input type="search" value={query} onChange={(e) => changeFilters({ q: e.target.value })} placeholder="Por ejemplo, destornillador o K-104"
              className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-base font-normal" />
          </label>
          <label className="text-sm font-semibold text-slate-700">Rubro
            <select value={rubro} onChange={(e) => changeFilters({ rubro: e.target.value })} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-base font-normal">
              <option value="">Todos los rubros</option>{rubros.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          <label className="text-sm font-semibold text-slate-700">Fichas
            <select value={filter} onChange={(e) => changeFilters({ fichas: e.target.value })} className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-base font-normal">
              <option value="todos">Todos los productos</option><option value="nuevos">Sin ficha</option><option value="fichas">Con ficha creada</option>
            </select>
          </label>
        </div>

        {!catalog && loading ? <p role="status" className="text-slate-600">Cargando el catálogo…</p> : catalog && <>
          <div ref={resultsTop} className="scroll-mt-20 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3">
            <div>
              <p className="text-sm text-slate-600" aria-live="polite">{filtered.length} producto{filtered.length === 1 ? "" : "s"}{filtered.length ? ` · Página ${current} de ${pages}` : ""}</p>
              {(query || rubro || filter !== "todos") && <button type="button" onClick={() => changeFilters({ q: "", rubro: "", fichas: "" })}
                className="mt-1 text-sm font-semibold text-emerald-700 hover:underline">Limpiar filtros</button>}
            </div>
            <div className="flex gap-1" role="group" aria-label="Vista del catálogo">
              {[[false, "Tarjetas"], [true, "Lista"]].map(([value, label]) => <button type="button" key={label} aria-pressed={compact === value}
                onClick={() => changeFilters({ vista: value ? "lista" : "" }, { resetPage: false })}
                className={`px-3 py-2 rounded-lg text-sm font-semibold ${compact === value ? "bg-slate-800 text-white" : "text-slate-600 hover:bg-slate-50"}`}>{label}</button>)}
            </div>
            {pages > 1 && <nav aria-label="Páginas al comienzo del catálogo" className="flex items-center gap-2">
              <button type="button" disabled={current === 1} onClick={() => goPage(current - 1)} className="px-3 py-2 rounded-lg border border-slate-300 text-sm font-semibold disabled:opacity-50">Anterior</button>
              <button type="button" disabled={current === pages} onClick={() => goPage(current + 1)} className="px-3 py-2 rounded-lg border border-slate-300 text-sm font-semibold disabled:opacity-50">Siguiente</button>
            </nav>}
          </div>
          {!filtered.length && <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-slate-600">
            {catalog.items.length ? "No hay productos que coincidan con estos filtros." : "Todavía no hay productos disponibles en el catálogo."}
          </div>}
          <div className={compact ? "space-y-3" : "grid sm:grid-cols-2 xl:grid-cols-3 gap-4"}>
            {shown.map((item) => <article key={item.code} className={`bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden ${compact ? "grid grid-cols-[80px_minmax(0,1fr)] sm:grid-cols-[120px_minmax(0,1fr)]" : "flex flex-col"}`}>
              <div className={`bg-white flex items-center justify-center ${compact ? "h-28 sm:h-36 p-2" : "aspect-[4/3] p-4"}`}>
                {item.photo ? <img src={item.photo} alt={item.title} loading="lazy" referrerPolicy="no-referrer" className="w-full h-full object-contain" />
                  : <span className="text-sm text-slate-500">Sin foto del proveedor</span>}
              </div>
              <div className={compact ? "p-3 sm:p-4 grid lg:grid-cols-[minmax(0,1fr)_210px_190px] gap-3 items-center" : "p-4 space-y-3 flex flex-col flex-1"}>
                <div><p className="text-sm text-slate-500">{item.code}{item.rubro ? ` · ${item.rubro}` : ""}</p>
                  <h2 className="font-semibold text-base text-slate-800 mt-1 break-words">{item.title}</h2>
                  {item.product && <p className="text-sm text-blue-700 mt-2">Ya hay un producto en la web con este código.</p>}
                </div>
                <dl className="text-sm space-y-1">
                  <div className="flex justify-between gap-2"><dt className="text-slate-500">Precio de lista</dt><dd>{formatPrice(item.listPrice)}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-slate-700">Nuestro costo</dt><dd className="font-bold text-slate-800">{formatPrice(item.cost)}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-slate-700">Sugerido para ML</dt><dd className="font-semibold text-emerald-700">{formatPrice(item.suggestedPrice)}</dd></div>
                </dl>
                <div className="mt-auto pt-2">
                  <button type="button" onClick={() => open(item)}
                    disabled={!!busy || (!item.ficha && (!catalog.canImport || !!error || loading || !item.photo))}
                    className="w-full px-4 py-3 rounded-xl bg-emerald-600 text-white text-sm font-bold hover:bg-emerald-700 disabled:opacity-50">
                    {busy === item.code ? "Preparando la ficha…" : item.ficha ? "Abrir ficha" : "Crear ficha para revisar"}
                  </button>
                </div>
              </div>
            </article>)}
          </div>
          {pages > 1 && <nav aria-label="Páginas del catálogo" className="flex justify-center items-center gap-4">
            <button type="button" disabled={current === 1} onClick={() => goPage(current - 1)} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold disabled:opacity-50">Anterior</button>
            <span className="text-sm">{current} / {pages}</span>
            <button type="button" disabled={current === pages} onClick={() => goPage(current + 1)} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold disabled:opacity-50">Siguiente</button>
          </nav>}
        </>}
      </div>
    </AdminLayout>
  );
}
