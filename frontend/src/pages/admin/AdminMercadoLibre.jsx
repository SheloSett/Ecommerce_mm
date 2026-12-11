import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import AdminLayout from "../../components/AdminLayout";
import MlMissingTab from "../../components/admin/MlMissingTab";
import MlCreateWebModal from "../../components/admin/MlCreateWebModal";
import LoadErrorRetry from "../../components/admin/LoadErrorRetry";
import MlBulkLinkModal from "../../components/admin/MlBulkLinkModal";
import MlBulkActivateModal from "../../components/admin/MlBulkActivateModal";
import MlTitleLinkModal from "../../components/admin/MlTitleLinkModal";
import MlRelistModal from "../../components/admin/MlRelistModal";
import { mlApi, getImageUrl } from "../../services/api";
import { poolStatus, numbersMatch, cycleKind, parseStockNumber, since, accountStatus, canRelist, listingStateText } from "../../utils/mlTexts";
import { movementDate } from "../../utils/stockMovements";
import { formatPrice } from "../../utils/formatPrice";
import { stockSheetHtml } from "../../utils/mlStockSheet";
import { isCounted, mlUnitStockLabel, DEFAULT_DEPOT_BUFFER } from "../../utils/depotStock";

// Productos → Mercado Libre: las publicaciones de la cuenta, cada una vinculada (o no) a un producto o
// variante de la página. Las publicaciones que Mercado Libre agrupa (mismo producto, distinta
// condición de venta) comparten stock y aparecen juntas. Vincular no cambia nada: el stock se
// empieza a compartir al "Activar", eligiendo qué número queda. Ver backend/src/services/ml/.
// La otra pestaña, "En la página y no en Mercado Libre", está en components/admin/MlMissingTab.jsx.

const TONE = {
  ok:   "bg-emerald-100 text-emerald-700",
  warn: "bg-amber-100 text-amber-700",
  bad:  "bg-red-100 text-red-700",
  off:  "bg-slate-100 text-slate-600",
};
const FILTERS = [
  { id: "todos",     label: "Todas" },
  { id: "sin",       label: "Sin vincular" },
  { id: "vinculado", label: "Vinculadas" },
  { id: "activo",    label: "Compartiendo stock" },
  { id: "problema",  label: "Con problemas" },
];

// De a cuántas publicaciones se muestran (con "Ver más")
const PAGE = 50;
// Estado de un pozo en Mercado Libre: activo si alguna de sus publicaciones lo está. "other": cerradas, en revisión
// o que ya no aparecen (el chip «Cerradas», 11/12/2026: antes solo se veían en «Todas»).
function mlStateOf(p) {
  if (p.listings.some((l) => l.status === "active")) return "active";
  if (p.listings.some((l) => l.status === "paused")) return "paused";
  return "other";
}

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}

function Modal({ title, onClose, children }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-sm"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[85vh] flex flex-col">
        <div className="flex items-start justify-between gap-4 p-5 border-b border-slate-100">
          <h3 className="text-lg font-bold text-slate-900">{title}</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
        </div>
        <div className="p-5 overflow-y-auto space-y-4">{children}</div>
      </div>
    </div>
  );
}

// Elegir el producto o la variante de la página para un pozo.
function LinkModal({ pool, onClose, onDone }) {
  const [q, setQ] = useState("");
  const [found, setUnits] = useState([]); // lo que devolvió el buscador
  const [searchError, setSearchError] = useState("");
  const [busy, setBusy] = useState(false);
  // Packs (09/12/2026): cuántas unidades del producto de la web son una venta de esta publicación.
  const [perSaleText, setPerSaleText] = useState("1");
  // Surtido: la publicación se entrega con variantes mezcladas. Se vincula con el producto entero, elijas la
  // variante que elijas (el dueño no encontraba la opción cuando solo estaba en el buscador).
  const [assortedPick, setAssortedPick] = useState(false);
  const perSale = Math.max(1, parseInt(perSaleText, 10) || 1);

  useEffect(() => {
    const t = setTimeout(() => {
      if (q.trim().length < 2) { setUnits([]); setSearchError(""); return; }
      // Si la búsqueda falla se avisa: antes quedaba como "Sin resultados".
      mlApi.units(q.trim()).then((res) => { setUnits(res.data.units || []); setSearchError(""); })
        .catch((err) => { setUnits([]); setSearchError(errorText(err, "No se pudo buscar")); });
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const link = async (u) => {
    setBusy(true);
    try {
      // Surtido solo tiene sentido en un producto con variantes: ahí va el producto entero (sin variante).
      const asAssorted = !!u.assorted || (assortedPick && u.variantId != null);
      await mlApi.link(pool.id, u.productId, asAssorted ? null : u.variantId, { unitsPerSale: perSale, assorted: asAssorted });
      toast.success(asAssorted ? "Vinculado como surtido: cuenta para el costo; el stock se descuenta a mano en cada venta." : "Vinculado. Para compartir stock, apretá Activar.");
      onDone();
    } catch (err) {
      toast.error(errorText(err, "No se pudo vincular"));
    } finally {
      setBusy(false);
    }
  };

  // Con foto y link para ver el producto antes de vincular (el dueño: "si no, no me doy cuenta").
  const Row = ({ u, hint }) => (
    <div className="flex items-center gap-3 rounded-xl border border-slate-200 px-3 py-2">
      {u.image ? <img src={getImageUrl(u.image)} alt="" className="w-14 h-14 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-14 h-14 rounded-lg bg-slate-100 shrink-0" />}
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-slate-800">{u.name}</div>
        <div className="text-xs text-slate-500">
          {u.sku ? `SKU ${u.sku} · ` : ""}{u.stockUnlimited ? (isCounted(u) ? `stock ilimitado, depósito ${Math.max(0, u.qty)}` : "stock ilimitado") : `stock ${u.qty}`}{hint ? ` · ${hint}` : ""}
          {u.linked ? <span className="text-amber-600"> · ya vinculado a otra publicación</span> : null}
        </div>
        {u.slug && <a href={`/producto/${u.slug}`} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 underline">Ver en la web</a>}
      </div>
      <button type="button" disabled={busy} onClick={() => link(u)} className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold disabled:opacity-50 shrink-0">Vincular</button>
    </div>
  );
  const first = pool.listings[0];

  return (
    <Modal title="Vincular con un producto de la página" onClose={onClose}>
      <div className="flex items-center gap-3 rounded-xl bg-yellow-50 border border-yellow-200 p-3">
        {first?.thumbnail ? <img src={first.thumbnail} alt="" className="w-16 h-16 rounded-lg object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-16 h-16 rounded-lg bg-slate-100 shrink-0" />}
        <div className="min-w-0">
          <div className="text-[11px] font-semibold text-yellow-800">La publicación de Mercado Libre</div>
          <div className="text-sm font-medium text-slate-800">{first?.title}</div>
          <div className="text-xs text-slate-500">{first?.itemId}{first?.sku ? ` · SKU ${first.sku}` : ""}{first?.price != null ? ` · ${formatPrice(first.price, first.currency || "ARS")}` : ""}</div>
          {first?.permalink && <a href={first.permalink} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 underline">Ver la publicación</a>}
        </div>
      </div>
      <div className="rounded-xl border border-slate-200 p-3 space-y-1">
        <label className="flex items-center gap-2 text-sm text-slate-700">
          ¿Cuántas unidades del producto de la web son una venta de esta publicación?
          <input type="number" min="1" max="1000" value={perSaleText} onChange={(e) => setPerSaleText(e.target.value)} className="w-20 rounded-lg border border-slate-300 px-2 py-1 text-sm" />
        </label>
        <p className="text-xs text-slate-500">Dejá 1 si es el mismo artículo. Si la publicación es un pack (por ejemplo "Pack X5"), poné 5 y vinculala con el producto suelto: cada venta cuenta y descuenta 5 de la web.</p>
        <label className="flex items-start gap-2 text-sm text-slate-700 pt-1">
          <input type="checkbox" checked={assortedPick} onChange={(e) => setAssortedPick(e.target.checked)} className="w-4 h-4 mt-0.5" />
          <span>Se entrega <b>surtido</b> (colores o modelos mezclados)<span className="block text-xs text-slate-500">Queda vinculada con el producto entero, elijas la variante que elijas. Cuenta para el costo, pero el stock no se descuenta solo: en cada venta hay que decir qué variantes salieron.</span></span>
        </label>
      </div>
      {pool.suggestions?.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-slate-500 uppercase">Sugeridos</div>
          {pool.suggestions.map((u) => <Row key={`${u.productId}:${u.variantId ?? ""}`} u={u} hint={u.by === "sku" ? "mismo SKU" : "título parecido"} />)}
        </div>
      )}
      <div className="space-y-2">
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nombre o SKU…"
          className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm" />
        {found.map((u) => <Row key={`${u.productId}:${u.variantId ?? ""}:${u.assorted ? "s" : ""}`} u={u} />)}
        {searchError && <p className="text-xs text-red-600">{searchError}</p>}
        {q.trim().length >= 2 && found.length === 0 && !searchError && <p className="text-xs text-slate-400">Sin resultados.</p>}
      </div>
    </Modal>
  );
}

// Activar o resolver: qué número queda en los dos lados.
function NumberModal({ pool, mode, onClose, onDone }) {
  const [choice, setChoice] = useState(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState(null); // números de este momento (null mientras se leen)
  const [liveError, setLiveError] = useState(null);

  useEffect(() => {
    let alive = true;
    mlApi.peek(pool.id)
      .then((res) => { if (alive) setLive(res.data); })
      .catch((err) => { if (alive) setLiveError(errorText(err, "No se pudo leer Mercado Libre")); });
    return () => { alive = false; };
  }, [pool.id]);

  // Si Mercado Libre vendió mientras el vínculo estaba frenado, "el de la página" ya las descuenta.
  const web = live ? live.webAfterSales : pool.unit?.qty;
  const ml = live ? live.ml : null;
  // "Se consigue del proveedor" (10/12/2026): el número es lo del depósito y Mercado Libre muestra eso +
  // el colchón. "El de Mercado Libre" no se ofrece (incluye el colchón: pasarlo al depósito inventaría).
  const buffer = live ? live.buffer ?? null : (isCounted(pool.unit) ? pool.unit.depotBuffer : null);
  const counted = buffer != null;
  // Un ∞ de los de siempre: acá mismo se escribe lo del depósito y pasa a "se consigue del proveedor" con el
  // colchón de siempre (pedido del dueño: "no me hagas tener que irme a la publicación"). Antes solo decía
  // "cargale lo del depósito en el producto o sacale el ilimitado" y la opción no se podía usar.
  const plainUnlimited = live ? Boolean(live.unlimited) : Boolean(pool.unit?.stockUnlimited && !isCounted(pool.unit));
  const k = live?.unitsPerSale > 1 ? live.unitsPerSale : 1;
  const mlFor = (n, b = buffer) => (n == null ? "…" : Math.floor(Math.max(0, n) / k) + b);
  const typedNumber = parseStockNumber(typed);

  const submit = async () => {
    const usesTyped = choice === "number" || choice === "depot";
    const number = usesTyped ? parseStockNumber(typed) : null;
    if (usesTyped && number === null) { toast.error("Escribí un número entero, de 0 a 99999"); return; }
    setBusy(true);
    try {
      const fn = mode === "resolve" ? mlApi.resolve : mlApi.activate;
      // Antes: fn(pool.id, choice, number)
      const res = choice === "depot"
        ? await fn(pool.id, "number", number, { countDepot: true })
        : await fn(pool.id, choice, number);
      // Antes: siempre "quedan N en los dos lados"
      toast.success(res.data.buffer != null
        ? `Listo: quedan ${res.data.number} en el depósito y Mercado Libre va a mostrar ${res.data.mlWill}`
        : `Listo: quedan ${res.data.number} en los dos lados`);
      onDone();
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"));
    } finally {
      setBusy(false);
    }
  };

  // Antes: const Option = ({ id, children }) => (...) definido ACÁ adentro. Cada vez que el modal se
  // redibujaba, React lo tomaba como un componente nuevo y volvía a crear el cuadro de "Otro número": se
  // perdía el foco en cada tecla (revisión del 30/11/2026). Ahora es ChoiceOption, afuera, y se usa directo
  // (un envoltorio definido acá tendría el mismo problema).
  const pick = { choice, onPick: setChoice };

  return (
    <Modal title={mode === "resolve" ? "Resolver la diferencia" : "Empezar a compartir stock"} onClose={onClose}>
      <p className="text-sm text-slate-600"><b>{pool.unit?.name}</b> ↔ {pool.listings[0]?.title}</p>
      {mode === "resolve" && (pool.review?.reason || pool.lastError) && (
        <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">{pool.review?.reason || pool.lastError}</div>
      )}
      {plainUnlimited ? (
        <p className="text-sm text-slate-600">En la página está en ilimitado (∞). Si se consigue del proveedor, escribí cuánto hay en el depósito: la web lo sigue vendiendo igual, Mercado Libre muestra eso + {DEFAULT_DEPOT_BUFFER} (el colchón) y cuando se termina llega el WhatsApp.</p>
      ) : counted ? (
        <p className="text-sm text-slate-600">Se consigue del proveedor. ¿Cuánto hay en el depósito? Se carga en la página, y Mercado Libre muestra eso + {buffer} (el colchón).</p>
      ) : (
        <p className="text-sm text-slate-600">¿Qué número queda? Se carga en los dos lados.</p>
      )}
      {live?.unitsPerSale > 1 && (
        <div className="rounded-xl bg-violet-50 border border-violet-200 px-3 py-2 text-xs text-violet-900">
          Es un pack de {live.unitsPerSale}. Los números de acá son en <b>unidades sueltas de la web</b>; a Mercado Libre se le carga ese número dividido {live.unitsPerSale} (para abajo). Con {web ?? "…"} en la web quedan {web != null ? Math.floor(web / live.unitsPerSale) : "…"} packs.
        </div>
      )}
      {liveError && <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">{liveError}</div>}
      {plainUnlimited ? (
        <div className="space-y-2">
          <ChoiceOption id="depot" {...pick}>
            Hay en el depósito:
            <input type="text" inputMode="numeric" value={typed} autoFocus aria-label="Hay en el depósito"
              onFocus={() => setChoice("depot")} onChange={(e) => { setChoice("depot"); setTyped(e.target.value); }}
              className="mt-1 ml-1 w-28 rounded-lg border border-slate-300 px-2 py-1 text-sm" />
            <span className="block text-xs text-slate-500">
              Mercado Libre va a mostrar {typedNumber == null ? "…" : mlFor(typedNumber, DEFAULT_DEPOT_BUFFER)}. El colchón se cambia en la ficha del producto.
            </span>
          </ChoiceOption>
          <p className="text-xs text-slate-500">Si no se consigue del proveedor, sacale el ilimitado en el producto y activalo con su número.</p>
        </div>
      ) : (
      <div className="space-y-2">
        <ChoiceOption id="web" {...pick}>
          {/* Antes: {web ?? "…"}: con stock ilimitado en la página quedaba "…" como si estuviera cargando */}
          {/* Antes: "ilimitado (sacale el ilimitado para compartir stock)". Un ∞ ahora tiene su propia ventana (plainUnlimited). */}
          {counted ? "Lo del depósito de la página" : "El de la página"}: <b>{web ?? "…"}</b>
          {counted && <span className="block text-xs text-slate-500">Mercado Libre va a mostrar {mlFor(web)}</span>}
          {live?.missedSales > 0 && (
            <span className="block text-xs text-slate-500">
              {live.web} menos {live.missedSales === 1 ? "1 venta" : `${live.missedSales} ventas`} en Mercado Libre mientras estaba frenado
            </span>
          )}
        </ChoiceOption>
        {!counted && (
          <ChoiceOption id="ml" {...pick}>
            El de Mercado Libre ahora: <b>{ml ?? "…"}</b>
            {live?.unitsPerSale > 1 && <span className="block text-xs text-slate-500">Son {ml} packs de {live.unitsPerSale}: la página quedaría en <b>{live.mlUnits}</b> unidades.</span>}
          </ChoiceOption>
        )}
        <ChoiceOption id="number" {...pick}>
          {counted ? "Otro número para el depósito (por ejemplo, el que contaste):" : "Otro número (por ejemplo, el que contaste):"}
          <input type="text" inputMode="numeric" value={typed} onFocus={() => setChoice("number")} onChange={(e) => setTyped(e.target.value)}
            className="mt-1 w-28 rounded-lg border border-slate-300 px-2 py-1 text-sm" />
        </ChoiceOption>
      </div>
      )}
      <p className="text-xs text-slate-500">Ojo: de acá en adelante cada cambio se carga en un solo lado. Si entran 5 unidades y se suman en la página y también en Mercado Libre, el stock sube 10.</p>
      <button type="button" disabled={!choice || busy || (!live && !liveError) || (choice === "depot" && typedNumber == null)} onClick={submit}
        className="w-full px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50">
        {busy ? "Guardando…" : "Confirmar"}
      </button>
    </Modal>
  );
}

// Una opción de la ventana de Activar / Resolver (afuera de NumberModal a propósito: ver ahí).
function ChoiceOption({ id, choice, onPick, children }) {
  return (
    <label className={`flex items-start gap-3 rounded-xl border px-3 py-2 cursor-pointer ${choice === id ? "border-blue-500 bg-blue-50" : "border-slate-200"}`}>
      <input type="radio" name="choice" checked={choice === id} onChange={() => onPick(id)} className="mt-1" />
      <div className="text-sm">{children}</div>
    </label>
  );
}

// Si la bitácora no se pudo traer, lo dice (antes mostraba "Todavía no hay movimientos", justo lo que se mira
// en modo Observar: revisión de errores silenciosos del 01/12/2026).
function CyclesModal({ pool, onClose }) {
  const [cycles, setCycles] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    setCycles(null);
    mlApi.cycles(pool.id).then((res) => setCycles(res.data.cycles || [])).catch((err) => setError(errorText(err, "No se pudo cargar la bitácora")));
  }, [pool.id]);
  useEffect(() => { load(); }, [load]);
  return (
    <Modal title="Bitácora" onClose={onClose}>
      {error && <LoadErrorRetry message={error} onRetry={load} />}
      {!cycles && !error && <p className="text-sm text-slate-500">Cargando…</p>}
      {cycles?.length === 0 && <p className="text-sm text-slate-500">Todavía no hay movimientos.</p>}
      {cycles?.map((c) => (
        <div key={c.id} className="border-b border-slate-100 pb-2 text-sm">
          <div className="flex justify-between gap-2">
            <span className="font-semibold text-slate-700">{cycleKind(c.kind)}{c.result ? ` · ${c.result}` : ""}</span>
            <span className="text-xs text-slate-400 whitespace-nowrap">{movementDate(c.createdAt)}</span>
          </div>
          {c.detail && <div className="text-xs text-slate-500">{c.detail}</div>}
          {(c.webBefore != null || c.webAfter != null) && <div className="text-xs text-slate-500">Página: {c.webBefore ?? "?"} → {c.webAfter ?? "?"}</div>}
        </div>
      ))}
    </Modal>
  );
}

export default function AdminMercadoLibre() {
  const [status, setStatus] = useState(null);
  const [pools, setPools] = useState(null);
  const [filter, setFilter] = useState("todos");
  // ?q=MLA… llega desde una venta de Mercado Libre con un producto sin vincular (07/12/2026): abre buscando esa
  // publicación, en cualquier estado, para vincularla o crearla en la web.
  const [firstParams] = useSearchParams();
  const [q, setQ] = useState(() => firstParams.get("q") || "");
  // Estado de la publicación en Mercado Libre (30/11/2026: al traer las 875 publicaciones, la mayoría pausadas
  // viejas, el dueño dijo "trajo una cantidad impresionante"). De entrada solo las activas, y de a PAGE.
  const [mlState, setMlState] = useState(() => (firstParams.get("q") ? "all" : "active"));
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => { setLimit(PAGE); }, [filter, q, mlState]);
  const [modal, setModal] = useState(null); // { type, pool }
  const [busyId, setBusyId] = useState(null);
  // La pestaña va en la dirección (?tab=faltan) para que el menú de la izquierda pueda abrir cada una.
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "faltan" ? "faltan" : "publicaciones";
  const setTab = (id) => setParams(id === "faltan" ? { tab: "faltan" } : {}, { replace: true });

  // Una carga que falla no se guarda como "no hay publicaciones": queda el error con Reintentar y lo que ya
  // estaba en pantalla. `loads` sube en cada intento (bien o mal) para que el sondeo de "Trayendo…" siga
  // aunque falle una vez (antes se cortaba y el botón quedaba en "Trayendo…" hasta recargar).
  const [loadError, setLoadError] = useState("");
  const [loads, setLoads] = useState(0);
  const load = useCallback(async () => {
    try {
      const [s, p] = await Promise.all([mlApi.status(), mlApi.pools()]);
      setStatus(s.data);
      setPools(p.data.pools || []);
      setLoadError("");
    } catch (err) {
      const text = errorText(err, "No se pudo cargar Mercado Libre");
      setLoadError(text);
      toast.error(text, { id: "ml-carga" });
    } finally {
      setLoads((n) => n + 1);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  // Mientras se traen las publicaciones, mirar cada unos segundos hasta que termine (más espaciado si falla).
  useEffect(() => {
    if (!status?.refreshing) return undefined;
    const t = setTimeout(load, loadError ? 10000 : 4000);
    return () => clearTimeout(t);
  }, [status?.refreshing, loads, loadError, load]);

  const refresh = async () => {
    try {
      await mlApi.refresh();
      toast.success("Trayendo las publicaciones de Mercado Libre…");
      setStatus((s) => ({ ...s, refreshing: true }));
    } catch (err) {
      toast.error(errorText(err, "No se pudo empezar"));
    }
  };

  const act = async (pool, fn, okText) => {
    setBusyId(pool.id);
    try {
      await fn(pool.id);
      toast.success(okText);
      await load();
    } catch (err) {
      toast.error(errorText(err, "No se pudo"));
    } finally {
      setBusyId(null);
    }
  };

  const matches = useMemo(() => {
    const text = q.trim().toLowerCase();
    // Primero lo que necesita atención: problemas, después sin vincular o sin activar, al final lo que anda.
    const rank = (p) => (p.productId && p.status !== "OK" ? 0 : !p.productId || !p.active ? 1 : 2);
    return (pools || []).filter((p) => {
      if (filter === "sin" && p.productId) return false;
      if (filter === "vinculado" && !p.productId) return false;
      if (filter === "activo" && !(p.productId && p.active && p.status === "OK")) return false;
      if (filter === "problema" && !(p.productId && p.status !== "OK")) return false;
      if (!text) return true;
      return p.listings.some((l) => l.title?.toLowerCase().includes(text) || l.sku?.toLowerCase().includes(text) || l.itemId.toLowerCase().includes(text))
        || [p.unit?.name, p.unit?.sku, p.unit?.productSku].some((v) => v?.toLowerCase().includes(text));
    }).sort((a, b) => rank(a) - rank(b));
  }, [pools, filter, q]);
  const shown = useMemo(() => matches.filter((p) => {
    // Un vínculo con problemas sigue visible aunque se haya quedado sin publicaciones.
    const needsLook = p.productId && (p.status !== "OK" || !p.listings.length);
    return mlState === "all" || mlStateOf(p) === mlState || needsLook;
  }), [matches, mlState]);
  const stateCounts = useMemo(() => {
    const c = { active: 0, paused: 0, other: 0, all: matches.length };
    for (const p of matches) { const s = mlStateOf(p); if (s in c) c[s]++; }
    return c;
  }, [matches]);

  // Hoja para contar stock: la lista que está en pantalla (con sus filtros), completa, con los dos números.
  const printSheet = () => {
    const names = { todos: "Todas", sin: "Sin vincular", vinculado: "Vinculadas", activo: "Compartiendo stock", problema: "Con problemas" };
    const states = { active: "activas", paused: "pausadas", other: "cerradas", all: "todas" };
    const html = stockSheetHtml(shown, { title: `${names[filter] || "Todas"} · ${states[mlState] || ""}${q.trim() ? ` · búsqueda "${q.trim()}"` : ""}` });
    const w = window.open("", "_blank");
    if (!w) { toast.error("El navegador bloqueó la ventana: permití las ventanas emergentes para imprimir."); return; }
    w.document.write(html);
    w.document.close();
  };

  const account = accountStatus(status?.status);

  return (
    <AdminLayout title="Mercado Libre">
      <div className="space-y-4">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-slate-600 space-y-0.5">
            <div>
              Cuenta: <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${TONE[account.tone]}`}>{account.text}</span>
              {status && <> · Modo: <b>{status.mode === "ACTIVO" ? "Activo" : status.mode === "OBSERVAR" ? "Observar" : "Apagado"}</b></>}
            </div>
            <div className="text-xs text-slate-500">
              Publicaciones traídas {since(status?.listingsAt)}{status?.listingsResult ? ` (${status.listingsResult})` : ""}
              {status?.mode !== "ACTIVO" && status?.status === "CONECTADA" && <> · <Link to="/admin/configuracion" className="text-blue-600 hover:underline">el modo se cambia en Configuración</Link></>}
            </div>
          </div>
          <button type="button" onClick={() => setModal({ type: "bulk" })}
            className="px-4 py-2 rounded-xl border border-blue-300 text-blue-700 hover:bg-blue-50 text-sm font-semibold">
            Vincular las que coinciden por SKU
          </button>
          <button type="button" onClick={() => setModal({ type: "byTitle" })}
            className="px-4 py-2 rounded-xl border border-blue-300 text-blue-700 hover:bg-blue-50 text-sm font-semibold">
            Vincular por nombre parecido
          </button>
          <button type="button" onClick={() => setModal({ type: "activateMatching" })}
            className="px-4 py-2 rounded-xl border border-emerald-300 text-emerald-700 hover:bg-emerald-50 text-sm font-semibold">
            Activar las que coinciden
          </button>
          <button type="button" onClick={refresh} disabled={status?.refreshing || status?.status !== "CONECTADA"}
            className="px-4 py-2 rounded-xl bg-yellow-400 hover:bg-yellow-500 text-slate-900 text-sm font-semibold disabled:opacity-50">
            {status?.refreshing ? "Trayendo…" : "Traer publicaciones"}
          </button>
        </div>

        <div className="flex gap-1 border-b border-slate-200">
          {[["publicaciones", "Publicaciones de Mercado Libre"], ["faltan", "En la página y no en Mercado Libre"]].map(([id, label]) => (
            <button key={id} type="button" onClick={() => setTab(id)}
              className={`px-3 py-2 text-sm font-semibold border-b-2 -mb-px ${tab === id ? "border-blue-600 text-blue-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
              {label}
            </button>
          ))}
        </div>

        {tab === "faltan" && <MlMissingTab connected={status?.status === "CONECTADA"} mode={status?.mode} listingsAt={status?.listingsAt} onLinked={load} />}

        {tab === "publicaciones" && <>
        <div className="flex flex-wrap gap-2 items-center">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" onClick={() => setFilter(f.id)}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${filter === f.id ? "bg-slate-800 text-white border-slate-800" : "bg-white text-slate-600 border-slate-200"}`}>
              {f.label}
            </button>
          ))}
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar…"
            className="ml-auto w-full sm:w-64 rounded-xl border border-slate-300 px-3 py-1.5 text-sm" />
        </div>
        {/* En Mercado Libre: activas (de entrada), pausadas, cerradas o todas */}
        <div className="flex flex-wrap gap-2 items-center text-xs">
          <span className="text-slate-500">En Mercado Libre:</span>
          {[["active", "Activas"], ["paused", "Pausadas"], ["other", "Cerradas"], ["all", "Todas"]].map(([id, label]) => (
            <button key={id} type="button" onClick={() => setMlState(id)}
              className={`px-3 py-1 rounded-full font-semibold border ${mlState === id ? "bg-yellow-100 text-yellow-900 border-yellow-300" : "bg-white text-slate-600 border-slate-200"}`}>
              {label} ({stateCounts[id]})
            </button>
          ))}
          {pools && <span className="ml-auto text-slate-500">{shown.length} en la lista</span>}
          {pools && shown.length > 0 && (
            <button type="button" onClick={printSheet} className="px-3 py-1 rounded-full font-semibold border border-slate-300 bg-white text-slate-700 hover:bg-slate-50">
              Imprimir para contar stock
            </button>
          )}
        </div>

        {loadError && <LoadErrorRetry message={loadError} detail={pools ? "Lo que ves es de la última vez que se pudo cargar." : null} onRetry={load} />}
        {!pools && !loadError && <p className="text-sm text-slate-500">Cargando…</p>}
        {pools?.length === 0 && (
          <div className="bg-white rounded-2xl border border-slate-200 p-6 text-sm text-slate-500">
            Todavía no hay publicaciones. Apretá <b>Traer publicaciones</b> (con la cuenta conectada).
          </div>
        )}

        <div className="space-y-3">
          {/* Antes: shown.map, las 800 juntas. Ahora de a PAGE con "Ver más". */}
          {shown.slice(0, limit).map((p) => {
            const st = poolStatus(p);
            const match = numbersMatch(p);
            const busy = busyId === p.id;
            return (
              <div key={p.id} className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-3">
                <div className="flex gap-3">
                  {p.listings[0]?.thumbnail
                    ? <img src={p.listings[0].thumbnail} alt="" className="w-14 h-14 rounded-lg object-cover border border-slate-100" />
                    : <div className="w-14 h-14 rounded-lg bg-slate-100" />}
                  <div className="min-w-0 flex-1">
                    {p.listings.map((l) => (
                      <div key={`${l.itemId}:${l.variationId || ""}`} className="text-sm">
                        <span className="font-medium text-slate-800">{l.title}</span>
                        <span className="text-xs text-slate-400"> · {l.permalink ? <a href={l.permalink} target="_blank" rel="noopener noreferrer" className="hover:underline">{l.itemId}</a> : l.itemId}
                          {l.sku ? ` · SKU ${l.sku}` : ""}{listingStateText(l.status) ? ` · ${listingStateText(l.status)}` : ""}</span>
                        {/* Precio en Mercado Libre (30/11/2026: "no veo foto ni precio ni stock") */}
                        {l.price != null && <span className="ml-1 text-xs font-semibold text-slate-600">· {formatPrice(l.price, l.currency || "ARS")}</span>}
                      </div>
                    ))}
                    <span className={`inline-block mt-1 px-2 py-0.5 rounded-full text-xs font-semibold ${TONE[st.tone]}`}>{st.text}</span>
                    {p.productId && (p.unitsPerSale > 1 || p.assorted) && (
                      <span className="inline-block mt-1 ml-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-violet-100 text-violet-800" title={p.assorted ? "Cuenta para el costo y la ganancia. El stock se descuenta a mano en cada venta." : "Una venta de esta publicación descuenta esas unidades de la web."}>
                        {/* "Pack" solo si de verdad son varias unidades: un surtido de a uno no es un pack */}
                        {p.unitsPerSale > 1 ? `Pack: 1 venta = ${p.unitsPerSale} de la web${p.assorted ? " · surtido" : ""}` : "Surtido"}
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div className="rounded-xl bg-slate-50 px-3 py-2">
                    <div className="text-xs text-slate-500">Mercado Libre</div>
                    {/* Antes solo p.mlQty, que existe recién cuando el motor lee el pozo (Observar o Activo): en
                        Apagado o sin vincular se veía "—". Ahora, si no hay lectura, el stock que trajo "Traer
                        publicaciones" (las publicaciones de un pozo comparten stock: alcanza con una). */}
                    <div className="font-bold text-slate-800">{p.mlQty ?? p.listings.find((l) => Number.isInteger(l.quantity))?.quantity ?? "—"}</div>
                    {p.mlQty == null && p.listings.some((l) => Number.isInteger(l.quantity)) && (
                      <div className="text-[11px] text-slate-400">al traer las publicaciones</div>
                    )}
                  </div>
                  <div className={`rounded-xl px-3 py-2 ${match === false ? "bg-amber-50" : "bg-slate-50"}`}>
                    <div className="text-xs text-slate-500 truncate">{p.unit ? p.unit.name : "Página: sin vincular"}</div>
                    {/* Antes: p.unit.stockUnlimited ? "∞" : p.unit.qty */}
                    <div className="font-bold text-slate-800">{p.unit ? mlUnitStockLabel(p.unit) : "—"}</div>
                    {isCounted(p.unit) && <div className="text-[11px] text-slate-400">se consigue: Mercado Libre muestra + {p.unit.depotBuffer}</div>}
                  </div>
                </div>

                {p.lastError && <div className="text-xs text-red-600">{p.lastError}</div>}
                {p.pendingWrite != null && <div className="text-xs text-slate-500">Escribiendo {p.pendingWrite} en Mercado Libre…</div>}

                <div className="flex flex-wrap gap-2">
                  {!p.productId && (
                    <button type="button" onClick={() => setModal({ type: "link", pool: p })}
                      className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700">Vincular</button>
                  )}
                  {/* En Mercado Libre y no en la página: crearlo en la web con los datos de la publicación (01/12/2026) */}
                  {!p.productId && p.listings.length > 0 && (
                    <button type="button" onClick={() => setModal({ type: "createWeb", pool: p })}
                      title="No está en la web: crearlo con los datos de esta publicación"
                      className="px-3 py-1.5 rounded-lg border border-blue-300 text-blue-700 text-xs font-semibold hover:bg-blue-50">🌐 Crear en la web</button>
                  )}
                  {p.productId && !p.active && p.status === "OK" && p.assorted && (
                    <button type="button" disabled={busyId === p.id}
                      onClick={() => {
                        if (!confirm(`Mercado Libre va a pasar a mostrar la suma del stock de todas las variantes de la web (hoy ${p.unit?.qty ?? "?"}), y se va a mantener al día.\n\nLo que se venda en Mercado Libre lo seguís descontando vos en cada venta, diciendo qué mandaste.\n\n¿Activar?`)) return;
                        act(p, (id) => mlApi.activate(id, "web"), "Listo: Mercado Libre recibe el stock de la web en un par de minutos");
                      }}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-50">
                      Pasar el stock de la web a Mercado Libre
                    </button>
                  )}
                  {p.productId && p.assorted && (
                    <span className="self-center text-xs text-slate-500">
                      Surtido: {p.active ? "Mercado Libre recibe la suma de las variantes de la web. " : ""}lo vendido en Mercado Libre se descuenta en cada venta («¿qué mandaste?»).
                    </span>
                  )}
                  {p.productId && !p.active && p.status === "OK" && !p.assorted && (
                    <button type="button" onClick={() => setModal({ type: "activate", pool: p })}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700">Activar</button>
                  )}
                  {(p.status === "REVISAR" || p.status === "ERROR") && (
                    <button type="button" onClick={() => setModal({ type: "resolve", pool: p })}
                      className="px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-semibold hover:bg-amber-600">Resolver</button>
                  )}
                  {/* Una que Mercado Libre cerró (por ejemplo por propiedad intelectual) no se reactiva: se publica otra (11/12/2026) */}
                  {canRelist(p) && (
                    <button type="button" onClick={() => setModal({ type: "relist", pool: p })}
                      title="Crear otra publicación igual, corrigiendo título, descripción, marca y fotos"
                      className="px-3 py-1.5 rounded-lg bg-yellow-400 text-slate-900 text-xs font-semibold hover:bg-yellow-500">🔁 Publicar de nuevo</button>
                  )}
                  {["ERROR", "CERRADO", "ROTO"].includes(p.status) && (
                    <button type="button" disabled={busy} onClick={() => act(p, mlApi.check, "Se vuelve a revisar en un momento")}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Reintentar</button>
                  )}
                  {p.productId && p.active && (
                    <button type="button" disabled={busy}
                      onClick={() => window.confirm("¿Dejar de compartir el stock de este producto? Los dos lados quedan con el número de ahora.") && act(p, mlApi.deactivate, "Ya no comparte stock")}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Desactivar</button>
                  )}
                  {p.productId && !p.active && (
                    <button type="button" disabled={busy} onClick={() => act(p, mlApi.unlink, "Desvinculado")}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Desvincular</button>
                  )}
                  {p.productId && (
                    <button type="button" onClick={() => setModal({ type: "cycles", pool: p })}
                      className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50">Bitácora</button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {shown.length > limit && (
          <button type="button" onClick={() => setLimit((n) => n + PAGE)}
            className="w-full py-2 rounded-xl border border-slate-200 bg-white text-sm font-semibold text-slate-600 hover:bg-slate-50">
            Ver más ({shown.length - limit} más)
          </button>
        )}
        {pools?.length > 0 && shown.length === 0 && (
          <p className="text-sm text-slate-500">No hay publicaciones con estos filtros. {matches.length > 0 &&
            <button type="button" onClick={() => setMlState("all")} className="text-blue-700 underline">Ver coincidencias en todos los estados ({matches.length})</button>}</p>
        )}
        </>}
      </div>

      {modal?.type === "link" && <LinkModal pool={modal.pool} onClose={() => setModal(null)} onDone={() => { setModal(null); load(); }} />}
      {modal?.type === "relist" && <MlRelistModal pool={modal.pool} onClose={() => setModal(null)} onDone={() => { setModal(null); load(); }} />}
      {modal?.type === "createWeb" && <MlCreateWebModal pool={modal.pool} onClose={() => setModal(null)} onDone={() => { setModal(null); load(); }} />}
      {(modal?.type === "activate" || modal?.type === "resolve") && (
        <NumberModal pool={modal.pool} mode={modal.type} onClose={() => setModal(null)} onDone={() => { setModal(null); load(); }} />
      )}
      {modal?.type === "byTitle" && <MlTitleLinkModal onClose={() => setModal(null)} onDone={load} />}
      {modal?.type === "bulk" && <MlBulkLinkModal onClose={() => setModal(null)} onDone={load} />}
      {modal?.type === "activateMatching" && <MlBulkActivateModal onClose={() => setModal(null)} onDone={load} />}
      {modal?.type === "cycles" && <CyclesModal pool={modal.pool} onClose={() => setModal(null)} />}
    </AdminLayout>
  );
}
