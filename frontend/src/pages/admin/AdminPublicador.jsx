import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import AdminLayout from "../../components/AdminLayout";
import { pubApi } from "../../services/api";
import { estadoText } from "../../utils/publicador";
import { formatPrice } from "../../utils/formatPrice";
import { upperKeepingCursor } from "../../utils/upperInput";

// Productos → 🚀 Publicar producto (01/12/2026): el publicador de trastienda adentro de la tienda. Las fichas
// (productos en preparación) y "Publicar producto nuevo": código, fotos y nota; Claude lee las fotos y deja la
// ficha armada para revisarla en 4 pasos (AdminPublicadorFicha). Textos y comportamiento copiados de
// trastienda (equipo/static/app.js: newProduct, Inicio, Productos).

const FILTERS = [
  { id: "todos", label: "Todos" },
  { id: "terminar", label: "Por terminar" },
  { id: "listos", label: "Listos" },
  { id: "revisar", label: "Para revisar" },
  { id: "publicados", label: "Publicados" },
];
const MAX_FILES = 30;

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}

function haceCuanto(date) {
  const ms = Date.now() - new Date(date).getTime();
  const min = Math.round(ms / 60000);
  if (min < 1) return "recién";
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.round(h / 24);
  return d === 1 ? "ayer" : `hace ${d} días`;
}

// Achica la foto antes de mandarla (como trastienda: hasta 2400 px, JPEG .92): sube más rápido desde el celular.
export function shrink(file, side = 2400, quality = 0.92) {
  return new Promise((resolve) => {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { resolve(file); return; }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const g = canvas.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => resolve(blob ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file), "image/jpeg", quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}

// Una foto elegida: el archivo y su vista previa (una URL local del navegador, se libera al sacarla o al cerrar)
const fileKey = (f) => `${f.name}:${f.size}:${f.lastModified}`;

function NewProductModal({ onClose }) {
  const navigate = useNavigate();
  const [sku, setSku] = useState("");
  // Antes (hasta el 18/12/2026) cada vez que se elegían fotos se reemplazaban las de antes y solo se veía el nombre
  // de una (el dueño: «si vuelvo a abrir para seleccionar más, se pisa»). Ahora se suman, sin repetir, y se ven.
  const [picked, setPicked] = useState([]); // [{ key, file, url }]
  const files = picked.map((p) => p.file);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState("");
  const inputRef = useRef(null);
  const urls = useRef(new Set());
  useEffect(() => () => { for (const u of urls.current) URL.revokeObjectURL(u); }, []);
  const addFiles = (list) => {
    const seen = new Set(picked.map((p) => p.key));
    const added = [];
    for (const file of list) {
      const key = fileKey(file);
      if (seen.has(key)) continue; // la misma foto elegida otra vez: no se repite
      seen.add(key);
      const url = URL.createObjectURL(file);
      urls.current.add(url);
      added.push({ key, file, url });
    }
    if (added.length) setPicked((prev) => [...prev, ...added]);
  };
  const removeFile = (key) => {
    const gone = picked.find((p) => p.key === key);
    if (gone) { URL.revokeObjectURL(gone.url); urls.current.delete(gone.url); }
    setPicked((prev) => prev.filter((p) => p.key !== key));
  };

  const submit = async () => {
    if (!sku.trim()) { toast.error("Poné el código del producto."); return; }
    if (files.length > MAX_FILES) { toast.error(`Elegí hasta ${MAX_FILES} fotos.`); return; }
    setBusy("Creando la ficha…");
    let ficha;
    try {
      ficha = (await pubApi.create(sku.trim().toUpperCase())).data.ficha;
    } catch (err) {
      toast.error(errorText(err, "No se pudo crear la ficha"));
      setBusy("");
      return;
    }
    if (ficha.inWeb) toast(`Ojo: en la web ya hay un producto con ese código (${ficha.inWeb.name}). Al publicar se usa ese.`, { icon: "ℹ️", duration: 8000 });
    if (ficha.inMl) toast(`En tu cuenta de Mercado Libre figura ${ficha.inMl.itemId} con el código ${ficha.inMl.sku}. Revisala antes de publicar.`, { icon: "ℹ️", duration: 10000 });
    if (ficha.possibleMl?.length) toast(`Revisá tus publicaciones en Mercado Libre: encontramos códigos parecidos (${ficha.possibleMl.map((p) => p.sku).join(", ")}). Podés verlas en Datos.`, { duration: 12000 });
    let version = ficha.version;
    for (let i = 0; i < files.length; i++) {
      setBusy(`Subiendo foto ${i + 1} de ${files.length}…`);
      try {
        const small = await shrink(files[i]);
        version = (await pubApi.addPhoto(ficha.id, small, version)).data.ficha.version;
      } catch (err) {
        toast.error(`${errorText(err, "No se pudo subir una foto")} La ficha quedó creada: seguí desde ahí.`, { duration: 8000 });
        navigate(`/admin/publicador/${ficha.id}?paso=fotos`);
        return;
      }
    }
    // La ficha se abre en Fotos y Claude la lee sola (con la nota)
    if (files.length) {
      try { sessionStorage.setItem(`pub-auto:${ficha.id}`, JSON.stringify({ notes })); } catch { /* sin almacenamiento: se lee a mano */ }
    }
    navigate(`/admin/publicador/${ficha.id}?paso=fotos`);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start sm:items-center justify-center p-3 overflow-y-auto" onClick={busy ? undefined : onClose}>
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-xl p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div>
          <h2 className="text-lg font-bold text-slate-800">Publicar producto nuevo</h2>
          <p className="text-sm text-slate-500">Elegí las fotos. Claude las mira y deja armada la ficha para que la revises.</p>
        </div>
        <label className="block text-sm font-semibold text-slate-700">Código del producto (el de la bolsa o etiqueta)
          {/* Antes: setSku(e.target.value.toUpperCase()): al escribir en el medio el cursor saltaba al final */}
          <input value={sku} onChange={(e) => setSku(upperKeepingCursor(e.target))} placeholder="Por ejemplo GP178" maxLength={60}
            className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm uppercase" autoFocus />
        </label>
        <div>
          <div className="text-sm font-semibold text-slate-700">Fotos del producto (si viene en varios colores, subilos todos)</div>
          {/* El campo de archivos queda escondido: se vacía después de cada elección para poder sumar más (y la misma otra vez) */}
          <input ref={inputRef} type="file" multiple accept="image/jpeg,image/png,image/webp" className="hidden"
            onChange={(e) => { addFiles([...e.target.files]); e.target.value = ""; }} />
          {picked.length > 0 && (
            <div className="mt-2 grid grid-cols-4 sm:grid-cols-5 gap-2">
              {picked.map((p, i) => (
                <div key={p.key} className="relative aspect-square rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
                  <img src={p.url} alt={`Foto ${i + 1}`} className="w-full h-full object-cover" />
                  <button type="button" disabled={!!busy} onClick={() => removeFile(p.key)} aria-label={`Sacar la foto ${i + 1}`}
                    className="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/60 text-white text-sm leading-none flex items-center justify-center hover:bg-black/80 disabled:opacity-50">×</button>
                </div>
              ))}
            </div>
          )}
          <div className="mt-2 flex items-center gap-3">
            <button type="button" disabled={!!busy} onClick={() => inputRef.current?.click()}
              className="px-3 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              {picked.length ? "+ Agregar más fotos" : "Elegir fotos"}
            </button>
            {picked.length > 0 && <span className={`text-xs ${files.length > MAX_FILES ? "text-red-600" : "text-slate-500"}`}>{files.length} foto{files.length === 1 ? "" : "s"}{files.length > MAX_FILES ? ` (hasta ${MAX_FILES}: sacá algunas)` : ""}</span>}
          </div>
        </div>
        <label className="block text-sm font-semibold text-slate-700">Contale qué es (opcional, ayuda mucho)
          <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000}
            placeholder="Por ejemplo: correa flotante de muñeca para cámaras de acción"
            className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm font-normal" />
        </label>
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-end gap-2">
          {busy && <span className="text-xs text-slate-500 sm:mr-auto">{busy}</span>}
          <button type="button" onClick={onClose} disabled={!!busy} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Cancelar</button>
          <button type="button" onClick={submit} disabled={!!busy}
            className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50">
            {files.length ? "Subir y leer las fotos" : "Crear ficha"}
          </button>
        </div>
      </div>
    </div>
  );
}

const ML_STATUS = { paused: "pausada", closed: "finalizada", under_review: "en revisión", inactive: "inactiva" };
// El motivo que manda el servidor (o el de axios si no llegó a contestar)
const failText = (err) => err?.response?.data?.error || "no se pudo consultar (" + (err?.response ? "error " + err.response.status : "sin conexión con el servidor") + ")";

function ChannelPrices({ f, mlPrices, stale }) {
  if (f.state === "draft") return f.price ? `Borrador: ${formatPrice(f.price)}` : "Sin precio";
  return <>
    {f.webPrices?.length ? f.webPrices.map((p) => <div key={p.audience}>Web {p.audience.toLowerCase()}: {stale ? "Sin actualizar" : formatPrice(p.min, p.currency) + (p.max !== p.min ? " – " + formatPrice(p.max, p.currency) : "")}</div>)
      : <div>Web: {stale || f.productId ? "Sin datos" : "Sin producto asociado"}</div>}
    {/* Sin precio dice por qué (16/12/2026: antes «No disponible» en todas y sin motivo) */}
    {f.mlIds?.length ? f.mlIds.map((id) => {
      const p = mlPrices[id];
      return <div key={id}>ML{f.mlIds.length > 1 ? " " + id : ""}: {p?.amount != null ? <>{formatPrice(p.amount, p.currency)}{ML_STATUS[p.status] ? " (" + ML_STATUS[p.status] + ")" : ""}</>
        : p?.error ? <span className="text-red-600">{p.error}</span> : "Consultando…"}</div>;
    }) : <div>ML: Sin publicación asociada</div>}
  </>;
}

function Card({ f, onOpen, onRemove, deleting, mlPrices, stale }) {
  const progress = Math.max(0, Math.min(1, (14 - f.problems) / 14));
  const tone = f.state === "published" ? "bg-emerald-100 text-emerald-700" : f.state === "partial" || f.state === "uncertain" ? "bg-red-100 text-red-700" : f.problems ? "bg-amber-100 text-amber-800" : "bg-blue-100 text-blue-700";
  return (
    <article className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <button type="button" onClick={onOpen} className="block w-full text-left hover:bg-slate-50">
      <div className="aspect-square bg-slate-100">
        {f.cover ? <img src={f.cover} alt="" className="w-full h-full object-cover" /> : <div className="w-full h-full flex items-center justify-center text-slate-400 text-sm">Sin fotos</div>}
      </div>
      <div className="p-3 space-y-1">
        <div className="text-[11px] font-semibold text-slate-400">{f.sku}</div>
        <div className="text-sm font-semibold text-slate-800 line-clamp-2 min-h-[2.5rem]">{f.title}</div>
        <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold ${tone}`}>{estadoText(f.state, f.problems)}</span>
        {f.state === "draft" && <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${progress * 100}%` }} /></div>}
        <div className="text-xs text-slate-500"><ChannelPrices f={f} mlPrices={mlPrices} stale={stale} /></div>
        <div className="text-[11px] text-slate-400">{(f.updatedBy || "").split(/[\s@]/)[0]} · {haceCuanto(f.updatedAt)}</div>
      </div>
      </button>
      {f.state === "draft" && !f.productId && <button type="button" disabled={deleting} onClick={() => onRemove(f)} className="mx-3 mb-3 text-xs font-semibold text-red-700 hover:underline disabled:opacity-50">Eliminar borrador</button>}
    </article>
  );
}

export default function AdminPublicador() {
  const navigate = useNavigate();
  const [fichas, setFichas] = useState(null);
  const [filter, setFilter] = useState("todos");
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);

  const [mlPrices, setMlPrices] = useState({});
  const [stale, setStale] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const removed = useRef(new Set());
  useEffect(() => {
    let closed = false;
    let loading = false;
    async function refresh() {
      if (closed || loading || document.hidden) return;
      loading = true;
      try {
        const { data } = await pubApi.list();
        if (closed) return;
        const rows = data.fichas.filter((f) => !removed.current.has(f.id));
        setFichas(rows);
        setStale(false);
        const ids = [...new Set(rows.flatMap((f) => f.mlIds || []))];
        for (let i = 0; i < ids.length && !closed; i += 20) {
          const batch = ids.slice(i, i + 20);
          let got;
          try { got = (await pubApi.mlPrices(batch)).data; }
          catch (err) {
            const error = failText(err);
            if (!closed) setMlPrices((prev) => ({ ...prev, ...Object.fromEntries(ids.slice(i).map((id) => [id, { error }])) }));
            break;
          }
          const prices = got?.prices || {};
          const missing = got?.missing || {};
          if (!closed) setMlPrices((prev) => ({ ...prev, ...Object.fromEntries(batch.map((id) => [id, prices[id] || { error: missing[id] || "Mercado Libre no la devolvió" }])) }));
        }
      } catch {
        if (!closed) { setStale(true); setMlPrices((prev) => Object.fromEntries(Object.keys(prev).map((id) => [id, { error: "sin actualizar" }]))); }
      } finally { loading = false; }
    }
    refresh();
    const timer = setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { closed = true; clearInterval(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, []);

  async function removeDraft(f) {
    if (deleting || !window.confirm(`¿Eliminar el borrador ${f.sku} y sus fotos del publicador?`)) return;
    setDeleting(f.id);
    try {
      await pubApi.remove(f.id, f.version);
      removed.current.add(f.id);
      setFichas((rows) => rows.filter((row) => row.id !== f.id));
      toast.success("Borrador eliminado");
    } catch (err) { toast.error(errorText(err, "No se pudo eliminar el borrador")); }
    finally { setDeleting(null); }
  }

  const renderCard = (f) => <Card key={f.id} f={f} onOpen={() => navigate(`/admin/publicador/${f.id}`)} onRemove={removeDraft} deleting={!!deleting} mlPrices={mlPrices} stale={stale} />;

  const pending = useMemo(() => (fichas || []).filter((f) => f.state !== "published").slice(0, 4), [fichas]);
  const shown = useMemo(() => {
    const text = q.trim().toLowerCase();
    return (fichas || []).filter((f) => {
      if (filter === "terminar" && !(f.state === "draft" && f.problems > 0)) return false;
      if (filter === "listos" && !(f.state === "draft" && f.problems === 0)) return false;
      if (filter === "revisar" && !["partial", "uncertain"].includes(f.state)) return false;
      if (filter === "publicados" && f.state !== "published") return false;
      return !text || f.title.toLowerCase().includes(text) || f.sku.toLowerCase().includes(text);
    });
  }, [fichas, filter, q]);
  const counts = useMemo(() => ({
    listos: (fichas || []).filter((f) => f.state === "draft" && f.problems === 0).length,
    terminar: (fichas || []).filter((f) => f.state === "draft" && f.problems > 0).length,
    revisar: (fichas || []).filter((f) => ["partial", "uncertain"].includes(f.state)).length,
  }), [fichas]);

  return (
    <AdminLayout title="Publicar con IA (Mercado Libre + web)">
      <div className="space-y-5">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-800">Publicador</h2>
            <p className="text-sm text-slate-500">Sacale fotos al producto y el publicador arma la ficha: sale en la web y en Mercado Libre.</p>
          </div>
          <button type="button" onClick={() => setCreating(true)} className="px-5 py-3 rounded-xl bg-emerald-600 text-white text-sm font-bold hover:bg-emerald-700">
            + Publicar producto nuevo
          </button>
        </div>

        {fichas && (
          <div className="grid grid-cols-3 gap-3">
            {[["listos", "listas para publicar"], ["terminar", "fichas por terminar"], ["revisar", "para revisar"]].map(([k, label]) => (
              <button key={k} type="button" onClick={() => setFilter(k)} className="bg-white rounded-2xl border border-slate-200 p-3 text-left hover:bg-slate-50">
                <div className="text-2xl font-bold text-slate-800">{counts[k]}</div>
                <div className="text-xs text-slate-500">{label}</div>
              </button>
            ))}
          </div>
        )}

        {pending.length > 0 && filter === "todos" && !q && (
          <div>
            <h3 className="text-sm font-bold text-slate-700 mb-2">Seguí donde dejaste</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {pending.map(renderCard)}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-2 items-center">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" onClick={() => setFilter(f.id)}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${filter === f.id ? "bg-slate-800 text-white border-slate-800" : "bg-white text-slate-600 border-slate-200"}`}>
              {f.label}
            </button>
          ))}
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nombre o código…"
            className="ml-auto w-full sm:w-64 rounded-xl border border-slate-300 px-3 py-1.5 text-sm" />
        </div>

        {stale && <p role="status" className="text-sm text-amber-700">No se pudo actualizar la lista. Volvé a cargar la página para reintentar ahora.</p>}
        {!fichas && !stale && <p className="text-sm text-slate-500">Cargando…</p>}
        {fichas?.length === 0 && <p className="text-sm text-slate-500">Todavía no hay fichas. Tocá <b>Publicar producto nuevo</b>.</p>}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-3">
          {shown.map(renderCard)}
        </div>
      </div>
      {creating && <NewProductModal onClose={() => setCreating(false)} />}
    </AdminLayout>
  );
}
