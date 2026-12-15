import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams, Link } from "react-router-dom";
import toast from "react-hot-toast";
import AdminLayout from "../../components/AdminLayout";
import { pubApi, mlApi, categoriesApi, suppliersApi, aiApi } from "../../services/api";
import { STEPS, problemsByStep, faltanText, estadoText, firstStep, addWords, measure, several, mlSearchLink, parseDecimal, showDecimal, attributeError, attributeWithUnit } from "../../utils/publicador";
import { flattenTree } from "../../utils/categoryTree";
import { parsePackageNumber, packageRoundingHint } from "../../utils/mlTexts";
import { formatPrice } from "../../utils/formatPrice";
import { shrink } from "./AdminPublicador";

// La ficha del publicador en 4 pasos: Fotos → Datos → Precio y paquete → Revisar y publicar (01/12/2026). Es la
// pantalla de trastienda (equipo/static/app.js: openProduct, stepPhotos, stepData, stepPrice, stepReview) con
// sus textos, más lo de la web: costo y precios de la web, y en qué canales sale. Lo que Claude dejó (dudas,
// fotos para revisar, el papel, de dónde salió cada medida) se guarda en el navegador, como trastienda.

const PKG = [
  ["SELLER_PACKAGE_LENGTH", "Largo", "cm"],
  ["SELLER_PACKAGE_WIDTH", "Ancho", "cm"],
  ["SELLER_PACKAGE_HEIGHT", "Alto", "cm"],
  ["SELLER_PACKAGE_WEIGHT", "Peso", "g"],
];
const FIXED = ["BRAND", "MODEL", "GTIN", "ITEM_CONDITION", "VALUE_ADDED_TAX", "IMPORT_DUTY", "EMPTY_GTIN_REASON", "SELLER_SKU", ...PKG.map((p) => p[0])];
const GTIN_REASONS = ["El producto no tiene código registrado", "El producto es un kit o un pack", "El producto es una pieza artesanal", "Otra razón"];
const CHECKS = [
  ["facts_verified", "Comparé los datos y las características con el producto en la mano."],
  ["photos_verified", "Miré todas las fotos: son de este producto y cumplen las reglas."],
  ["package_verified", "Revisé las medidas y el peso del paquete."],
  ["stock_verified", "Conté cuántas unidades hay."],
];
const input = "block w-full rounded-xl border border-slate-300 px-3 py-2 text-sm";
const card = "bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-3";
const btn = "px-3 py-2 rounded-xl text-sm font-semibold disabled:opacity-50";

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}
// Casilla de plata o de medida: guarda el texto como se escribe ("29999," mientras se tipean los centavos) y
// manda el número. Antes se convertía en cada tecla y la coma o el punto desaparecían (el dueño, 01/12/2026).
function DecimalInput({ value, onChange, className, parse = parseDecimal }) {
  const n = Number(value) || 0;
  const [text, setText] = useState(showDecimal(n));
  // Si el valor cambia desde afuera (lo cargó Claude, se recargó la ficha), mostrar el nuevo.
  useEffect(() => { if (parse(text) !== n) setText(showDecimal(n)); }, [n, parse]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input inputMode="decimal" value={text} className={className}
      onChange={(e) => { const t = e.target.value.replace(/[^\d.,]/g, ""); setText(t); onChange(parse(t)); }} />
  );
}

// Una foto en grande, con flechas (también con el teclado) y Esc para cerrar (el dueño tocaba las miniaturas y
// no pasaba nada, 01/12/2026).
function Lightbox({ photos, index, onClose }) {
  const [i, setI] = useState(index);
  const n = photos.length;
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") setI((x) => (x - 1 + n) % n);
      if (e.key === "ArrowRight") setI((x) => (x + 1) % n);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [n, onClose]);
  const arrow = "absolute top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-white/90 text-slate-800 text-2xl font-bold shadow";
  return (
    <div className="fixed inset-0 z-[60] bg-black/80 flex items-center justify-center p-4" onClick={onClose}>
      <img src={photos[i]?.url} alt="" className="max-h-[88vh] max-w-full object-contain bg-white rounded-xl" onClick={(e) => e.stopPropagation()} />
      <div className="absolute top-3 left-4 text-white text-sm">{i + 1} de {n}{photos[i]?.label ? ` · ${photos[i].label}` : ""}</div>
      <button type="button" onClick={onClose} className="absolute top-2 right-3 w-10 h-10 rounded-full bg-white/90 text-slate-800 text-lg font-bold" title="Cerrar">✕</button>
      {n > 1 && (
        <>
          <button type="button" onClick={(e) => { e.stopPropagation(); setI((x) => (x - 1 + n) % n); }} className={`${arrow} left-3`} title="Anterior">‹</button>
          <button type="button" onClick={(e) => { e.stopPropagation(); setI((x) => (x + 1) % n); }} className={`${arrow} right-3`} title="Siguiente">›</button>
        </>
      )}
    </div>
  );
}
// La placa de IGWT que va sola al final de cada publicación de Mercado Libre (frontend/public/ml).
const TRUST_PHOTO = { url: "/ml/confianza-igwt.jpg", label: "placa de IGWT: va sola al final en Mercado Libre" };

// Fotos con IA a partir de una foto real de la ficha (07/12/2026, pedido del dueño para el publicador). Usa el
// mismo generador que "Generar fotos similares" de Nuevo producto (/api/ai/suggest-images, Gemini): el mismo
// producto con otro fondo, ángulo o en uso. Nada se agrega solo: el admin elige cuáles suma a la ficha.
// Mercado Libre pide que la foto muestre el producto real, sin texto ni logos: por eso se revisan antes.
function AiPhotosModal({ photo, onAdd, onClose }) {
  const [images, setImages] = useState(null);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState(() => new Set());
  const [adding, setAdding] = useState(false);
  const generate = async () => {
    setError("");
    setImages(null);
    setPicked(new Set());
    try {
      const blob = await (await fetch(photo.url)).blob();
      const fd = new FormData();
      fd.append("image", new File([blob], "base.jpg", { type: blob.type || "image/jpeg" }));
      fd.append("count", "3");
      const r = await aiApi.suggestImages(fd);
      setImages(r.data.images || []);
    } catch (err) {
      setError(errorText(err, "No se pudieron generar las fotos. Probá de nuevo en un momento."));
    }
  };
  useEffect(() => { generate(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (i) => setPicked((prev) => { const next = new Set(prev); if (next.has(i)) next.delete(i); else next.add(i); return next; });
  const add = async () => {
    setAdding(true);
    try {
      const files = [];
      for (const i of [...picked].sort()) {
        const blob = await (await fetch(images[i])).blob();
        files.push(new File([blob], `ia-${i + 1}.jpg`, { type: blob.type || "image/jpeg" }));
      }
      await onAdd(files);
      onClose();
    } finally {
      setAdding(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-start sm:items-center justify-center p-3 overflow-y-auto" onClick={adding ? undefined : onClose}>
      <div className="w-full max-w-3xl bg-white rounded-2xl shadow-xl p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div>
          <h3 className="font-bold text-slate-800">Fotos con IA a partir de esta foto</h3>
          <p className="text-xs text-slate-500">Genera 3 variantes del mismo producto (otro fondo, otro ángulo, en uso). Mirá que el producto sea idéntico al real y que no tengan texto ni logos: Mercado Libre puede sancionar las que no lo cumplen. Cada generación tiene un costo en la cuenta de Google.</p>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <img src={photo.url} alt="" className="w-full aspect-square object-contain bg-white rounded-xl border border-slate-200" />
            <div className="text-[11px] text-center text-slate-500 mt-1">La foto real</div>
          </div>
          {!images && !error && [0, 1, 2].map((i) => <div key={i} className="aspect-square rounded-xl bg-slate-100 animate-pulse" />)}
          {(images || []).map((src, i) => (
            <button key={i} type="button" onClick={() => toggle(i)} className={`rounded-xl border-2 overflow-hidden text-left ${picked.has(i) ? "border-emerald-500" : "border-slate-200"}`}>
              <img src={src} alt="" className="w-full aspect-square object-contain bg-white" />
              <div className={`text-[11px] text-center py-1 font-semibold ${picked.has(i) ? "bg-emerald-500 text-white" : "bg-slate-100 text-slate-600"}`}>{picked.has(i) ? "Se agrega" : "Tocá para agregarla"}</div>
            </button>
          ))}
        </div>
        {!images && !error && <p className="text-sm text-slate-500">Generando… tarda alrededor de un minuto.</p>}
        {error && <p className="text-sm text-red-600">{error}</p>}
        {images && images.length === 0 && <p className="text-sm text-slate-600">La IA no devolvió ninguna foto. Probá de nuevo.</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} disabled={adding} className={`${btn} border border-slate-300 text-slate-700`}>Cerrar</button>
          {(images || error) && <button type="button" onClick={generate} disabled={adding} className={`${btn} border border-slate-300 text-slate-700`}>Generar otras</button>}
          {images?.length > 0 && <button type="button" onClick={add} disabled={adding || !picked.size} className={`${btn} bg-emerald-600 text-white`}>{adding ? "Agregando…" : `Agregar ${picked.size || ""} a la ficha`}</button>}
        </div>
      </div>
    </div>
  );
}

// Las características vacías no se mandan.
function withoutEmpty(data) {
  return { ...data, attributes: Object.fromEntries(Object.entries(data.attributes || {}).filter(([, v]) => String(v ?? "").trim())) };
}
const aiKey = (id) => `ia:${id}`;
function readAi(id) {
  try { return JSON.parse(sessionStorage.getItem(aiKey(id)) || "null") || {}; } catch { return {}; }
}
function writeAi(id, value) {
  try { sessionStorage.setItem(aiKey(id), JSON.stringify(value)); } catch { /* sin almacenamiento */ }
}

// ── Paso 1: Fotos ────────────────────────────────────────────────────────────
function StepFotos({ ficha, form, set, busy, reading, onOrder, onRemove, onAdd, onSplit, onManual, onRead, onZoom, onAi, notes, setNotes, aiAvailable }) {
  const skip = new Set(form.skip_photos || []);
  const variants = form.variants || [];
  const photos = ficha.photos;
  const cover = photos.find((p) => !skip.has(p.id));
  const variantOf = (id) => variants.find((v) => v.photos.includes(id))?.value || "";
  const toggleSkip = (id) => {
    const next = skip.has(id) ? [...skip].filter((x) => x !== id) : [...skip, id];
    set({ skip_photos: next, photos_verified: false });
  };
  const assign = (photoId, value) => {
    set({ variants: variants.map((v) => ({ ...v, photos: v.value === value ? [...new Set([...v.photos, photoId])] : v.photos.filter((x) => x !== photoId) })) });
  };
  const move = (id, dir) => {
    const ids = photos.map((p) => p.id);
    const i = ids.indexOf(id);
    const j = dir === "cover" ? 0 : i + dir;
    if (j < 0 || j >= ids.length || i === j) return;
    ids.splice(i, 1);
    ids.splice(j, 0, id);
    onOrder(ids);
  };
  const setVariant = (i, patch) => set({ variants: variants.map((v, k) => (k === i ? { ...v, ...patch } : v)) });
  const skipped = photos.filter((p) => skip.has(p.id)).length;
  const inAll = photos.filter((p) => !skip.has(p.id) && !variantOf(p.id)).length;
  return (
    <div className="space-y-4">
      <div className={card}>
        <div>
          <h3 className="font-bold text-slate-800">Fotos del producto</h3>
          <p className="text-xs text-slate-500">La primera es la portada. Tienen que ser fotos reales del producto, sin carteles de Mercado Libre, teléfonos, direcciones ni promociones.</p>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
          {photos.map((p) => (
            <div key={p.id} className="rounded-xl border border-slate-200 overflow-hidden bg-white">
              <div className={`relative aspect-square ${skip.has(p.id) ? "opacity-40" : ""}`}>
                <img src={p.url} alt="" title="Ver en grande" onClick={() => onZoom(photos.map((x) => ({ url: x.url, label: skip.has(x.id) ? "no se publica" : "" })), photos.indexOf(p))} className="w-full h-full object-contain bg-white cursor-zoom-in" />
                {cover?.id === p.id && <span className="absolute top-1 left-1 px-2 py-0.5 rounded-full bg-emerald-500 text-white text-[10px] font-bold">Portada</span>}
                {skip.has(p.id) && <span className="absolute top-1 left-1 px-2 py-0.5 rounded-full bg-amber-400 text-slate-900 text-[10px] font-bold">No se publica</span>}
              </div>
              <div className="p-1.5 space-y-1">
                <div className="grid grid-cols-4 gap-1">
                  <button type="button" title="Usar de portada" disabled={busy} onClick={() => move(p.id, "cover")} className="rounded bg-slate-100 text-xs py-1">★</button>
                  <button type="button" title="Mover antes" disabled={busy} onClick={() => move(p.id, -1)} className="rounded bg-slate-100 text-xs py-1">‹</button>
                  <button type="button" title="Mover después" disabled={busy} onClick={() => move(p.id, 1)} className="rounded bg-slate-100 text-xs py-1">›</button>
                  <button type="button" title="Quitar foto" disabled={busy} onClick={() => onRemove(p.id)} className="rounded bg-slate-100 text-xs py-1">✕</button>
                </div>
                <button type="button" onClick={() => toggleSkip(p.id)} className="w-full rounded bg-slate-100 text-[11px] font-semibold py-1">{skip.has(p.id) ? "Publicarla" : "No publicarla"}</button>
                {aiAvailable && !skip.has(p.id) && photos.length < 30 && (
                  <button type="button" disabled={!!busy} onClick={() => onAi(p)} className="w-full rounded bg-violet-100 text-violet-800 text-[11px] font-semibold py-1 disabled:opacity-50">Más fotos con IA</button>
                )}
                {variants.length > 0 && !skip.has(p.id) && (
                  <select value={variantOf(p.id)} onChange={(e) => assign(p.id, e.target.value)} className="w-full rounded border border-slate-300 text-[11px] py-1">
                    <option value="">Todas</option>
                    {variants.map((v, i) => <option key={i} value={v.value} disabled={!v.value}>{v.value || `Variante ${i + 1}`}</option>)}
                  </select>
                )}
              </div>
            </div>
          ))}
          {photos.length < 30 && (
            <label className="rounded-xl border-2 border-dashed border-slate-300 aspect-square flex items-center justify-center text-sm text-slate-500 cursor-pointer hover:bg-slate-50">
              + Agregar fotos
              <input type="file" multiple accept="image/jpeg,image/png,image/webp" className="hidden" disabled={busy} onChange={(e) => { onAdd([...e.target.files]); e.target.value = ""; }} />
            </label>
          )}
        </div>
        {skipped > 0 && <p className="text-xs text-slate-500">Hay {skipped} foto{skipped === 1 ? "" : "s"} marcada{skipped === 1 ? "" : "s"} «No se publica»: queda{skipped === 1 ? "" : "n"} en la ficha para leer los datos, pero no va{skipped === 1 ? "" : "n"} a Mercado Libre ni a la web. Claude marca así la del papelito; con el botón de abajo de cada foto decidís vos.</p>}
      </div>

      {variants.length === 0 ? (
        <div className={card}>
          <h3 className="font-bold text-slate-800">Colores o medidas</h3>
          <p className="text-xs text-slate-500">Si el mismo producto viene en varios colores o medidas, publicalos juntos: el comprador elige en la misma página. Subí las fotos de todos y separalas acá.</p>
          <div className="flex flex-wrap gap-2">
            {aiAvailable && photos.length > 1 && <button type="button" disabled={!!busy || reading} onClick={onSplit} className={`${btn} bg-emerald-500 text-white`}>Separar las fotos por color con Claude</button>}
            <button type="button" disabled={!!busy || reading} onClick={onManual} className={`${btn} border border-slate-300 text-slate-700`}>Armar las variantes a mano</button>
          </div>
        </div>
      ) : (
        <div className={card}>
          <h3 className="font-bold text-slate-800">Variantes</h3>
          {variants.map((v, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <input value={v.value} onChange={(e) => setVariant(i, { value: e.target.value.slice(0, 60) })} placeholder="Por ejemplo: Negro" className={`${input} max-w-xs`} />
              <span className={`text-xs ${v.photos.length ? "text-slate-500" : "text-red-600 font-semibold"}`}>{v.photos.length} foto{v.photos.length === 1 ? "" : "s"}</span>
              <button type="button" onClick={() => set({ variants: variants.filter((_, k) => k !== i) })} className="text-xs text-red-600 hover:underline">Quitar</button>
            </div>
          ))}
          {inAll > 0 && <p className="text-xs text-slate-500">{inAll} foto{inAll === 1 ? "" : "s"} en «Todas»: sale{inAll === 1 ? "" : "n"} en todas las variantes (el envase, una tabla de medidas).</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => set({ variants: [...variants, { value: "", stock: 0, price: 0, photos: [] }] })} className={`${btn} border border-slate-300 text-slate-700`}>+ Agregar otra</button>
            {aiAvailable && <button type="button" disabled={!!busy || reading} onClick={onSplit} className={`${btn} border border-emerald-400 text-emerald-700`}>Volver a separar con Claude</button>}
          </div>
        </div>
      )}

      {aiAvailable && (
        <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 space-y-2">
          <h3 className="font-bold text-slate-800">Que Claude arme la ficha</h3>
          <p className="text-xs text-slate-600">Mira las fotos y propone título, descripción, categoría y características. Si hay un papel con las unidades y las medidas, las carga para que las confirmes. Lo que no se puede saber por una foto te lo deja anotado.</p>
          <label className="block text-xs font-semibold text-slate-600">Contale qué es (opcional, ayuda mucho)
            <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} className={`${input} mt-1 font-normal`} />
          </label>
          <button type="button" disabled={!!busy || reading || !photos.length} onClick={onRead} className={`${btn} bg-emerald-600 text-white`}>
            {reading ? "Claude está mirando las fotos. Tarda alrededor de un minuto…" : ficha.data?.title?.startsWith("Producto ") ? "Leer las fotos con Claude" : "Volver a leer las fotos"}
          </button>
          {reading && <p className="text-xs text-slate-600">Mientras tanto podés elegir la portada, ordenar, quitar o apartar fotos («No publicarla»): cuando termine, lo suma a eso.</p>}
        </div>
      )}
    </div>
  );
}

// ── Paso 2: Datos ────────────────────────────────────────────────────────────
function AttributeField({ spec, value, onChange, error }) {
  const id = `pub-attr-${spec.id}`;
  const description = error ? `${id}-error` : undefined;
  const message = error && <span id={description} className="block mt-1 text-xs font-semibold text-red-700">{error}</span>;
  const label = `${spec.name}${spec.required ? " (la pide Mercado Libre)" : ""}${spec.number ? " · sólo el número" : ""}${spec.defaultUnit ? ` · por defecto en ${spec.defaultUnit}` : ""}`;
  if (spec.multiple && (spec.values?.length || spec.allowCustom)) {
    const picked = new Set(several(value));
    // Mostrar también valores guardados fuera de una lista cerrada para poder quitarlos.
    const options = [...new Set([...(spec.values || []), ...(!spec.allowCustom ? picked : [])])];
    const toggle = (v) => {
      const next = picked.has(v) ? [...picked].filter((x) => x !== v) : [...picked, v];
      onChange(next.join(", "));
    };
    return (
      <div id={id} tabIndex={-1} role="group" aria-label={label} aria-invalid={!!error} aria-describedby={description} className={`rounded-xl border bg-slate-50 p-3 text-xs text-slate-600 ${error ? "border-red-600" : "border-slate-200"}`}>
        <div className="font-semibold text-slate-800 mb-1">{label} · podés marcar varios</div>
        {message}
        <div className="flex flex-wrap gap-2">
          {options.map((v) => (
            <label key={v} className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1">
              <input type="checkbox" checked={picked.has(v)} onChange={() => toggle(v)} /> {v}
            </label>
          ))}
        </div>
        {spec.allowCustom && (
          <label className="block mt-2">
            <span className="font-semibold">Completá {spec.name.toLocaleLowerCase("es")}</span>
            <input aria-label={`Completá ${spec.name.toLocaleLowerCase("es")}`} aria-invalid={!!error} aria-describedby={description}
              value={value || ""} maxLength={250} onChange={(e) => onChange(e.target.value)}
              onBlur={() => { const next = attributeWithUnit(spec, value); if (next !== value) onChange(next); }}
              placeholder={`Escribí ${spec.name.toLocaleLowerCase("es")}`} className={`${input} mt-1 font-normal`} />
            <span className="block mt-1 text-slate-500">Marcá las sugerencias o escribí acá. Separá varias opciones con punto y coma.{!spec.required && " Si no aplica, dejalo vacío."}</span>
          </label>
        )}
      </div>
    );
  }
  if (spec.allowCustom === false && spec.values?.length) {
    return (
      <label className="text-xs font-semibold text-slate-600">{label}
        <select id={id} aria-invalid={!!error} aria-describedby={description} value={value || ""}
          onChange={(e) => onChange(e.target.value)} className={`${input} mt-1 font-normal ${error ? "ring-2 ring-red-600" : ""}`}>
          <option value="">{spec.required ? "Elegí una opción" : "Sin completar"}</option>
          {value && !spec.values.includes(value) && <option value={value}>{value} (revisar)</option>}
          {spec.values.map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
        {message}
      </label>
    );
  }
  return (
    <label className="text-xs font-semibold text-slate-600">{label}
      <input id={id} aria-invalid={!!error} aria-describedby={description} value={value || ""} onChange={(e) => onChange(e.target.value)}
        onBlur={() => { const next = attributeWithUnit(spec, value); if (next !== value) onChange(next); }}
        placeholder={spec.defaultUnit ? "Ingresá el número" : undefined}
        list={spec.values?.length ? `opts-${spec.id}` : undefined} className={`${input} mt-1 font-normal ${error ? "ring-2 ring-red-600" : ""}`} />
      {message}
      {spec.values?.length > 0 && <datalist id={`opts-${spec.id}`}>{spec.values.map((v) => <option key={v} value={v} />)}</datalist>}
    </label>
  );
}

function StepDatos({ ficha, form, set, setAttr, cat, ai, similar, busy, onTitles, titles, onCategory, errors = {} }) {
  const attrs = form.attributes || {};
  // Separar según la ficha guardada, no según cada tecla: mover un campo entre estas
  // secciones lo desmonta y pierde el foco al escribir o borrar. Se reagrupan al guardar.
  const savedAttrs = ficha.data.attributes || {};
  const visible = (cat?.attributes || []).filter((a) => a.required || savedAttrs[a.id]);
  const optional = (cat?.attributes || []).filter((a) => !a.required && !savedAttrs[a.id]);
  // Cada aviso apunta a su foto por id (si se reordenaron, el número es el de ahora; si se quitó, no aparece).
  const issues = (ai.photoIssues || [])
    .map((i) => ({ ...i, n: i.id ? ficha.photos.findIndex((p) => p.id === i.id) + 1 : i.photo }))
    .filter((i) => i.n > 0);
  return (
    <div className="space-y-4">
      {issues.length > 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <b>Fotos para revisar</b> (Mercado Libre puede sancionarlas):
          <ul className="list-disc pl-5">{issues.map((i) => <li key={i.id || i.photo}>Foto {i.n}: {i.reason}</li>)}</ul>
        </div>
      )}
      {similar.length > 0 && (
        <div className="rounded-2xl border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
          <b>Puede que ya lo tengas:</b>
          <ul className="list-disc pl-5">
            {similar.map((s) => (
              <li key={`${s.where}:${s.id}`}>
                {s.where === "web" ? "En la web" : s.where === "ficha" ? "Otra ficha" : s.where === "ml_activa" ? "En Mercado Libre" : "En Mercado Libre (pausada)"}: {s.link ? <a href={s.link} target="_blank" rel="noopener noreferrer" className="underline">{s.title}</a> : s.title}{s.sku ? ` · ${s.sku}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(ai.doubts || []).length > 0 && (
        <div className="rounded-2xl border border-violet-200 bg-violet-50 p-3 text-sm text-violet-900">
          <b>Revisalo con el producto en la mano:</b>
          <ul className="list-disc pl-5">{ai.doubts.map((d) => <li key={d}>{d}</li>)}</ul>
        </div>
      )}

      <div className={card}>
        <label className="block text-xs font-semibold text-slate-600">
          <span className="flex justify-between"><span>Título de la publicación</span><span className={form.title.length > 60 ? "text-red-600" : "text-slate-400"}>{form.title.length} de 60</span></span>
          <input value={form.title} maxLength={160} onChange={(e) => set({ title: e.target.value })} className={`${input} mt-1 font-normal`} />
        </label>
        {cat?.trends?.length > 0 && (
          <div>
            <p className="text-xs text-slate-500 mb-1">Lo que más busca la gente en esta categoría. Tocá una para sumarla al título, sólo si describe de verdad a tu producto:</p>
            <div className="flex flex-wrap gap-1.5">
              {cat.trends.map((t) => (
                <button key={t} type="button" onClick={() => { const r = addWords(form.title, t); if (!r.added) toast("Esas palabras ya están en el título."); else set({ title: r.title }); }}
                  className="px-2 py-1 rounded-full border border-slate-300 text-xs text-slate-700 hover:bg-slate-50">{t}</button>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} onClick={onTitles} className={`${btn} border border-slate-300 text-slate-700`}>{busy === "titles" ? "Pensando…" : "Proponer títulos con Claude"}</button>
          {titles?.map((t) => <button key={t} type="button" onClick={() => set({ title: t })} className="px-2 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">{t}</button>)}
        </div>

        <div>
          <div className="text-xs font-semibold text-slate-600 mb-1">Categoría en Mercado Libre</div>
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 p-3">
            <div className="text-sm">{cat ? <><b>{cat.name}</b><span className="block text-xs text-slate-500">{cat.path}</span>{cat.failed && <span className="block text-xs text-red-600">{cat.failed}: no se ven sus características ni lo que más busca la gente. Recargá en un rato.</span>}</> : <span className="text-slate-500">{form.category ? "Cargando…" : "Sin categoría"}</span>}</div>
            <button type="button" onClick={onCategory} className={`${btn} border border-slate-300 text-slate-700`}>{form.category ? "Cambiar" : "Elegir"}</button>
          </div>
        </div>

        <label className="block text-xs font-semibold text-slate-600">Descripción
          <textarea rows={14} value={form.description} onChange={(e) => set({ description: e.target.value })} className={`${input} mt-1 font-normal font-mono text-xs`} />
          <span className="block font-normal text-slate-500 mt-1">Empieza con el membrete de IGWTStore y termina con "¿POR QUÉ COMPRARNOS?". Sin emojis.</span>
        </label>
      </div>

      <div className={card}>
        <h3 className="font-bold text-slate-800">Características</h3>
        <p className="text-xs text-slate-500">Sólo datos que comprobaste. Si no sabés uno, dejalo vacío.</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="text-xs font-semibold text-slate-600">Marca<input value={attrs.BRAND || ""} onChange={(e) => setAttr("BRAND", e.target.value)} className={`${input} mt-1 font-normal`} /></label>
          <label className="text-xs font-semibold text-slate-600">Modelo<input value={attrs.MODEL || ""} onChange={(e) => setAttr("MODEL", e.target.value)} className={`${input} mt-1 font-normal`} /></label>
          <label className="text-xs font-semibold text-slate-600 sm:col-span-2">Código de barras (los números debajo de las barras; las marcas conocidas lo necesitan)
            <input inputMode="numeric" value={attrs.GTIN || ""} onChange={(e) => setAttr("GTIN", e.target.value)} className={`${input} mt-1 font-normal`} />
          </label>
          {visible.map((a) => <AttributeField key={a.id} spec={a} error={errors[a.id]} value={attrs[a.id]} onChange={(v) => setAttr(a.id, v)} />)}
        </div>
        {optional.length > 0 && (
          <details className="rounded-xl border border-slate-200 p-3">
            <summary className="text-sm font-semibold text-slate-700 cursor-pointer">Más características (opcionales)</summary>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
              {optional.map((a) => <AttributeField key={a.id} spec={a} error={errors[a.id]} value={attrs[a.id]} onChange={(v) => setAttr(a.id, v)} />)}
            </div>
          </details>
        )}
        <details className="rounded-xl border border-slate-200 p-3">
          <summary className="text-sm font-semibold text-slate-700 cursor-pointer">Datos fijos (ya están cargados: IVA 21 %, impuesto interno 0 %, producto nuevo)</summary>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
            <label className="text-xs font-semibold text-slate-600">Estado del producto
              <select value={attrs.ITEM_CONDITION || ""} onChange={(e) => setAttr("ITEM_CONDITION", e.target.value)} className={`${input} mt-1 font-normal`}>
                <option value="Nuevo">Nuevo</option><option value="Usado">Usado</option>
              </select>
            </label>
            <AttributeField spec={{ id: "VALUE_ADDED_TAX", name: "IVA", defaultUnit: "%" }} value={attrs.VALUE_ADDED_TAX} onChange={(v) => setAttr("VALUE_ADDED_TAX", v)} />
            <AttributeField spec={{ id: "IMPORT_DUTY", name: "Impuesto interno", defaultUnit: "%" }} value={attrs.IMPORT_DUTY} onChange={(v) => setAttr("IMPORT_DUTY", v)} />
            <label className="text-xs font-semibold text-slate-600">Por qué no tiene código de barras
              <select value={attrs.EMPTY_GTIN_REASON || ""} onChange={(e) => setAttr("EMPTY_GTIN_REASON", e.target.value)} className={`${input} mt-1 font-normal`}>
                <option value="">—</option>{GTIN_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-600">SKU<input value={attrs.SELLER_SKU || ""} onChange={(e) => setAttr("SELLER_SKU", e.target.value)} placeholder={ficha.sku} className={`${input} mt-1 font-normal`} /></label>
          </div>
        </details>
      </div>
    </div>
  );
}

// ── Paso 3: Precio y paquete ─────────────────────────────────────────────────
function StepPrecio({ ficha, form, set, setAttr, ai, fees, webCategories, webCategoriesStatus, onRetryWebCategories, suppliers, suppliersStatus, onRetrySuppliers }) {
  const attrs = form.attributes || {};
  const variants = form.variants || [];
  const w = form.web || {};
  const ch = form.channels || { ml: true, web: true };
  const setWeb = (patch) => set({ web: { ...w, ...patch } });
  // Las categorías de la web elegidas (antes una sola: categoryId)
  const webCats = Array.isArray(w.categoryIds) ? w.categoryIds : w.categoryId ? [w.categoryId] : [];
  const setVariant = (i, patch) => set({ variants: variants.map((v, k) => (k === i ? { ...v, ...patch } : v)) });
  const pkg = ai.package || {};
  const sourceText = { paper: "anotado en el papel", margin: "medida del producto más 2/1 cm", estimate: "estimado por Claude con la foto" };
  const filled = PKG.filter(([f]) => pkg[f]);
  const missing = PKG.filter(([f]) => !pkg[f] && !attrs[f]).map(([, label]) => label.toLowerCase());
  const link = mlSearchLink(form.title);
  return (
    <div className="space-y-4">
      <div className={card}>
        <h3 className="font-bold text-slate-800">Dónde se publica</h3>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={ch.ml !== false} onChange={(e) => set({ channels: { ...ch, ml: e.target.checked } })} className="w-4 h-4" /> Mercado Libre</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={ch.web !== false} onChange={(e) => set({ channels: { ...ch, web: e.target.checked } })} className="w-4 h-4" /> La web (igwtstore.com.ar)</label>
        </div>
      </div>

      {ch.ml !== false && (
        <div className={card}>
          <h3 className="font-bold text-slate-800">Precio de venta en Mercado Libre</h3>
          <DecimalInput value={form.price} onChange={(price) => set({ price })} className={`${input} max-w-xs`} />
          {fees?.failed && <p className="text-xs text-red-600">No se pudo calcular la comisión de Mercado Libre ahora.</p>}
          {fees && !fees.failed && (
            <div className="text-sm text-slate-700 space-y-0.5">
              <div>Comisión de Mercado Libre ({fees.percent ?? "?"} %{fees.fixed ? ` + ${formatPrice(fees.fixed)} de cargo fijo` : ""}): <b>{formatPrice(fees.fee)}</b></div>
              <div>Te queda: <b>{formatPrice(fees.net)}</b></div>
            </div>
          )}
          {link && <p className="text-xs text-slate-500">El precio lo decidís vos. Mirá a cuánto se vende hoy: <a href={link} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline">buscar en Mercado Libre</a></p>}
        </div>
      )}

      {ai.paperText && (
        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3 text-sm">
          <b>Lo que dice el papel:</b>
          <pre className="whitespace-pre-wrap font-sans text-slate-700 mt-1">{ai.paperText}</pre>
        </div>
      )}

      <div className={card}>
        <h3 className="font-bold text-slate-800">Stock</h3>
        {variants.length === 0 ? (
          <label className="block text-xs font-semibold text-slate-600">Cuántas unidades hay
            <input inputMode="numeric" value={form.stock || ""} onChange={(e) => set({ stock: parseInt(e.target.value, 10) || 0 })} className={`${input} mt-1 max-w-xs font-normal`} />
            {ai.stock > 0 && Number(form.stock) === ai.stock && <span className="block text-amber-700 font-normal mt-1">Leído del papel: confirmalo contando.</span>}
          </label>
        ) : (
          <div className="space-y-2">
            {variants.map((v, i) => (
              <div key={i} className="grid grid-cols-2 gap-2 items-end">
                <label className="text-xs font-semibold text-slate-600">{v.value || `Variante ${i + 1}`} · unidades
                  <input inputMode="numeric" value={v.stock || ""} onChange={(e) => setVariant(i, { stock: parseInt(e.target.value, 10) || 0 })} className={`${input} mt-1 font-normal`} />
                </label>
                <label className="text-xs font-semibold text-slate-600">{v.value || `Variante ${i + 1}`} · precio (vacío: el de arriba)
                  <DecimalInput value={v.price} onChange={(price) => setVariant(i, { price })} className={`${input} mt-1 font-normal`} />
                </label>
              </div>
            ))}
            <p className="text-xs text-slate-500">Total: {variants.reduce((s, v) => s + (Number(v.stock) || 0), 0)} unidades.{ai.stock > 0 ? ` El papel dice ${ai.stock} unidades: repartilas entre las variantes.` : ""}</p>
          </div>
        )}
        <label className="block text-xs font-semibold text-slate-600">Días de preparación (vacío: está en el depósito)
          <input inputMode="numeric" value={form.prep_days || ""} onChange={(e) => set({ prep_days: Math.min(30, parseInt(e.target.value, 10) || 0) || undefined })} className={`${input} mt-1 max-w-xs font-normal`} />
        </label>
      </div>

      <div className={card}>
        <h3 className="font-bold text-slate-800">Paquete</h3>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {PKG.map(([field, label, unit]) => (
            <label key={field} className="text-xs font-semibold text-slate-600">{label} ({unit})
              <DecimalInput parse={parsePackageNumber} value={measure(attrs[field], unit)} onChange={(n) => setAttr(field, n > 0 ? `${n} ${unit}` : "")} className={`${input} mt-1 font-normal`} />
              {ch.ml !== false && <span className="font-normal">{packageRoundingHint(measure(attrs[field], unit), unit)}</span>}
            </label>
          ))}
        </div>
        {filled.length > 0 && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900">
            <b>Se cargó solo: revisalo.</b> {filled.map(([f, label]) => `${label}: ${sourceText[pkg[f].source] || "propuesto"}`).join(" · ")}
          </div>
        )}
        {missing.length > 0 && <p className="text-xs text-slate-500">No estaba anotado: {missing.join(", ")}. Completalo vos.</p>}
      </div>

      {ch.web !== false && (
        <div className="rounded-2xl border border-blue-200 bg-blue-50/50 p-4 space-y-3">
          <h3 className="font-bold text-slate-800">En la web</h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <label className="text-xs font-semibold text-slate-600">Costo *
              <DecimalInput value={w.cost} onChange={(cost) => setWeb({ cost })} className={`${input} mt-1 font-normal bg-white`} />
            </label>
            {w.visibility !== "MAYORISTA" && (
              <label className="text-xs font-semibold text-slate-600">Precio minorista *
                <DecimalInput value={w.price} onChange={(price) => setWeb({ price })} className={`${input} mt-1 font-normal bg-white`} />
              </label>
            )}
            {w.visibility !== "MINORISTA" && (
              <label className="text-xs font-semibold text-slate-600">Precio mayorista *
                <DecimalInput value={w.wholesalePrice} onChange={(wholesalePrice) => setWeb({ wholesalePrice })} className={`${input} mt-1 font-normal bg-white`} />
              </label>
            )}
            <label className="text-xs font-semibold text-slate-600">Quién lo ve
              <select value={w.visibility || "AMBOS"} onChange={(e) => setWeb({ visibility: e.target.value })} className={`${input} mt-1 font-normal bg-white`}>
                <option value="AMBOS">Minoristas y mayoristas</option><option value="MINORISTA">Solo minoristas</option><option value="MAYORISTA">Solo mayoristas</option>
              </select>
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-start">
            {/* Varias categorías, como en la ficha del producto (11/12/2026). Antes: un <select> con una sola
                (categoryId); una ficha guardada así se muestra con esa tildada. */}
            <div>
              <div className="text-xs font-semibold text-slate-600">
                Categorías de la web
                {webCats.length > 0 && <span className="ml-1 font-normal text-blue-600">{webCats.length} elegida{webCats.length > 1 ? "s" : ""}</span>}
              </div>
              <div className="mt-1 rounded-xl border border-slate-300 bg-white max-h-44 overflow-y-auto divide-y divide-slate-100">
                {flattenTree(webCategories).map((c) => {
                  const on = webCats.includes(c.id);
                  return (
                    <label key={c.id} className="flex items-center gap-2 px-3 py-1.5 text-sm font-normal text-slate-700 cursor-pointer hover:bg-slate-50" style={{ paddingLeft: `${12 + c.depth * 16}px` }}>
                      <input type="checkbox" checked={on} className="rounded border-slate-300"
                        onChange={() => setWeb({ categoryIds: on ? webCats.filter((id) => id !== c.id) : [...webCats, c.id], categoryId: undefined })} />
                      {c.depth > 0 && <span className="text-blue-400">↳</span>}{c.name}
                    </label>
                  );
                })}
                {webCategoriesStatus === "loading" && <p className="px-3 py-2 text-xs text-slate-500">Cargando categorías…</p>}
                {webCategoriesStatus === "error" && (
                  <p className="px-3 py-2 text-xs text-red-600">No se pudieron cargar las categorías · <button type="button" onClick={onRetryWebCategories} className="font-semibold underline">Reintentar</button></p>
                )}
                {webCategoriesStatus === "ready" && webCategories.length === 0 && <p className="px-3 py-2 text-xs text-slate-500">Todavía no hay categorías en la web.</p>}
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600">Proveedor
                <select value={w.supplierId || ""} disabled={suppliersStatus !== "ready"} onChange={(e) => setWeb({ supplierId: e.target.value ? Number(e.target.value) : null })} className={`${input} mt-1 font-normal bg-white disabled:bg-slate-100`}>
                  <option value="">{suppliersStatus === "loading" ? "Cargando proveedores…" : suppliersStatus === "error" ? "No se pudieron cargar" : "Sin proveedor"}</option>
                  {w.supplierId && !suppliers.some((s) => s.id === w.supplierId) && <option value={w.supplierId}>Proveedor #{w.supplierId} (no disponible)</option>}
                  {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
              {suppliersStatus === "error" && <button type="button" onClick={onRetrySuppliers} className="mt-1 text-xs text-blue-700 underline">Volver a cargar proveedores</button>}
              <p className="mt-1 text-[11px] text-slate-500">Opcional · solo visible para el equipo de la tienda.</p>
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={w.active !== false} onChange={(e) => setWeb({ active: e.target.checked })} className="w-4 h-4" /> Mostrarlo en la tienda</label>
          <p className="text-[11px] text-slate-500">El precio de Mercado Libre suele ser más alto por la comisión: el de la web lo ponés acá aparte.</p>
        </div>
      )}
    </div>
  );
}

// ── Paso 4: Revisar y publicar ───────────────────────────────────────────────
function StepRevisar({ ficha, form, cat, onCheck, onGo, onPublish, onReopen, onZoom, busy, invalidFields }) {
  const skip = new Set(form.skip_photos || []);
  const shown = ficha.photos.filter((p) => !skip.has(p.id));
  // Las fotos como van a salir: las que se publican y, si va a Mercado Libre, la placa de IGWT al final.
  const gallery = [...shown.map((p) => ({ url: p.url })), ...(form.channels?.ml !== false && shown.length ? [TRUST_PHOTO] : [])];
  const [sel, setSel] = useState(0);
  const cur = Math.min(sel, Math.max(0, gallery.length - 1));
  const pending = ficha.problems.filter((p) => !p.toLowerCase().startsWith("falta verificar"));
  const byStep = problemsByStep(pending);
  const result = ficha.result;
  const locked = ["published", "partial", "uncertain", "publishing"].includes(ficha.state);
  const specs = new Map((cat?.attributes || []).map((a) => [a.id, a]));
  const shownAttrs = Object.entries(form.attributes || {}).filter(([k, v]) => v && !FIXED.includes(k));
  return (
    <div className="space-y-4">
      {ficha.state === "published" && (
        <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900 space-y-1">
          <b>Este producto ya está publicado.</b>
          {form.variants?.length > 1 && (result?.items?.length || result?.alreadyInMl?.length) ? (
            <PublishedVariants key={ficha.id} fichaId={ficha.id} result={result} />
          ) : <>
            {(result?.items || []).map((it) => <div key={it.itemId}>Mercado Libre{it.value ? ` «${it.value}»` : ""}: {mlLink(it) ? <a href={mlLink(it)} target="_blank" rel="noopener noreferrer" className="underline">{it.itemId}</a> : it.itemId}{it.active ? " · comparte stock" : ""}</div>)}
            {(result?.alreadyInMl || []).map((a) => <div key={a.sku}>Mercado Libre{a.value ? ` «${a.value}»` : ""}: ya estaba ({a.itemIds.join(", ")})</div>)}
          </>}
          {ficha.productId && <WebProductLinks productId={ficha.productId} sku={ficha.sku} />}
          <div className="text-xs">El video se sube desde Mercado Libre.</div>
        </div>
      )}
      {(ficha.state === "partial" || ficha.state === "uncertain") && (
        <div className="rounded-2xl border border-red-300 bg-red-50 p-4 text-sm text-red-900 space-y-1">
          <b>Hay que revisar esta publicación.</b>
          {result?.message && <div>{result.message}</div>}
          {(result?.items || []).map((it) => <div key={it.itemId}>Quedó en Mercado Libre: {mlLink(it) ? <a href={mlLink(it)} target="_blank" rel="noopener noreferrer" className="underline">{it.itemId}</a> : it.itemId}</div>)}
          {/* En Mercado Libre no quedó nada (Mercado Libre rechazó al crear): se puede corregir y probar de nuevo (15/12/2026).
              Antes la ficha quedaba bloqueada: el adaptador Kingston se creó en la web y no había cómo arreglar el dato. */}
          {ficha.state === "partial" && !(result?.items || []).length && !(result?.familyVariants || []).length && (
            <div className="pt-1 space-y-1">
              {ficha.productId && <div className="text-xs">La web ya quedó creada: al publicar de nuevo se usa ese producto (no se crea otro).</div>}
              <button type="button" disabled={!!busy} onClick={onReopen} className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-sm font-semibold disabled:opacity-50">
                {busy === "reopen" ? "Abriendo…" : "Corregir y volver a probar en Mercado Libre"}
              </button>
            </div>
          )}
        </div>
      )}
      {ficha.state === "draft" && result?.message && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"><b>La última vez no se publicó:</b> {result.message}</div>
      )}
      {(result?.warnings || []).length > 0 && (
        <ul className="rounded-2xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 list-disc pl-6">{result.warnings.map((x) => <li key={x}>{x}</li>)}</ul>
      )}

      {!locked && pending.length > 0 && (
        <div className={card}>
          <h3 className="font-bold text-slate-800">{faltanText(pending.length)}</h3>
          <div className="flex flex-col gap-1">
            {Object.entries(byStep).flatMap(([step, list]) => list.map((p) => (
              <button key={p} type="button" onClick={() => onGo(step)} className="text-left text-sm text-blue-700 hover:underline">{p}</button>
            )))}
          </div>
        </div>
      )}

      <div className={card}>
        <h3 className="font-bold text-slate-800">Así se va a ver</h3>
        <div className="grid sm:grid-cols-2 gap-4">
          <div>
            {gallery[cur]
              ? <button type="button" onClick={() => onZoom(gallery, cur)} className="block w-full cursor-zoom-in" title="Ver en grande">
                  <img src={gallery[cur].url} alt="" className="w-full aspect-square object-contain rounded-xl border border-slate-200 bg-white" />
                </button>
              : <div className="aspect-square rounded-xl bg-slate-100" />}
            <div className="flex gap-1.5 mt-2 overflow-x-auto pb-1">
              {gallery.map((p, k) => (
                <button key={p.url} type="button" title={p.label || `Foto ${k + 1}`} onMouseEnter={() => setSel(k)} onClick={() => setSel(k)}
                  className={`shrink-0 rounded border-2 ${k === cur ? "border-blue-500" : "border-transparent"}`}>
                  <img src={p.url} alt="" className="w-12 h-12 object-cover rounded" />
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1 text-sm">
            <div className="text-xs text-slate-500">{form.attributes?.ITEM_CONDITION || "Nuevo"} · {form.stock} disponibles</div>
            <div className="text-lg font-bold text-slate-800">{form.title}</div>
            <div className="text-2xl font-light">{formatPrice(form.price || 0)}</div>
            {(form.variants || []).length > 0 && <div className="text-xs text-slate-600">{form.variants.map((v) => v.value).filter(Boolean).join(" · ")}</div>}
            <div className="text-xs text-slate-500">Publicación Clásica · Retiro en persona{form.prep_days ? ` · ${form.prep_days} días de preparación` : ""}</div>
            {cat && <div className="text-xs text-slate-500">{cat.path} › {cat.name}</div>}
            {shownAttrs.length > 0 && <ul className="text-xs text-slate-600 pt-1">{shownAttrs.map(([k, v]) => <li key={k}>{specs.get(k)?.name || k}: {locked ? v : attributeWithUnit(specs.get(k), v)}</li>)}</ul>}
          </div>
        </div>
        <pre className="whitespace-pre-wrap font-sans text-xs text-slate-700 bg-slate-50 rounded-xl p-3 max-h-64 overflow-y-auto">{form.description}</pre>
      </div>

      {!locked && (
        <div className={card}>
          <h3 className="font-bold text-slate-800">Antes de publicar, confirmá</h3>
          <p className="text-xs text-slate-500">Estos cuatro tildes los pone una persona con el producto en la mano.</p>
          {CHECKS.map(([key, label]) => (
            <label key={key} className="flex items-start gap-2 text-sm text-slate-700">
              <input type="checkbox" checked={!!form[key]} disabled={!!busy} onChange={(e) => onCheck(key, e.target.checked)} className="w-4 h-4 mt-0.5" /> {label}
            </label>
          ))}
          <button type="button" disabled={!!busy || invalidFields || ficha.problems.length > 0} onClick={onPublish}
            className="w-full sm:w-auto px-6 py-3 rounded-xl bg-yellow-400 hover:bg-yellow-500 text-slate-900 text-sm font-bold disabled:opacity-50">
            {busy === "publish" ? "Publicando…" : "Publicar"}
          </button>
          {ficha.problems.length > 0 && <p className="text-xs text-slate-500">El botón se habilita cuando no falte nada y estén los cuatro tildes.</p>}
        </div>
      )}
    </div>
  );
}

function CategoryModal({ initialQuery, alternatives, current, onPick, onClose }) {
  const [q, setQ] = useState(initialQuery || "");
  const [found, setFound] = useState([]);
  const [busy, setBusy] = useState(false);
  const search = async () => {
    if (q.trim().length < 2) return;
    setBusy(true);
    try { setFound((await pubApi.categories(q.trim())).data.categories || []); } catch (err) { toast.error(errorText(err, "No se pudo buscar")); } finally { setBusy(false); }
  };
  useEffect(() => { if (initialQuery) search(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start sm:items-center justify-center p-3" onClick={onClose}>
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-xl p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
        <h3 className="font-bold text-slate-800">Elegir categoría</h3>
        {alternatives.filter((c) => c.id !== current).length > 0 && (
          <div className="flex flex-wrap gap-1.5">{alternatives.filter((c) => c.id !== current).map((c) => <button key={c.id} type="button" onClick={() => onPick(c.id)} className="px-2 py-1 rounded-full border border-slate-300 text-xs">Cambiar a {c.name}</button>)}</div>
        )}
        <div className="flex gap-2">
          <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && search()} placeholder="Qué es el producto" className={input} />
          <button type="button" onClick={search} disabled={busy} className={`${btn} bg-blue-600 text-white`}>{busy ? "…" : "Buscar"}</button>
        </div>
        <div className="space-y-1">{found.map((c) => <button key={c.id} type="button" onClick={() => onPick(c.id)} className="block w-full text-left rounded-lg border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50">{c.name}<span className="block text-xs text-slate-500">{c.domain}</span></button>)}</div>
        <div className="text-right"><button type="button" onClick={onClose} className={`${btn} border border-slate-300 text-slate-700`}>Cerrar</button></div>
      </div>
    </div>
  );
}

function PublishModal({ preview, busy, onConfirm, onClose }) {
  const ml = preview.channels?.ml !== false;
  const web = preview.channels?.web !== false;
  const fresh = preview.listings.filter((l) => !l.existing);
  const blocked = (ml && fresh.length > 0 && preview.mlMode !== "OBSERVAR" && preview.mlMode !== "ACTIVO") || (ml && !web && !fresh.length);
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start sm:items-center justify-center p-3" onClick={busy ? undefined : onClose}>
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-xl p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
        <h3 className="font-bold text-slate-800">Publicar {preview.sku}</h3>
        <p className="text-sm text-slate-700">{preview.title}</p>
        {ml && (
          <div className="rounded-xl bg-yellow-50 border border-yellow-200 p-3 text-sm space-y-1">
            <b>🤝 Mercado Libre</b>
            {preview.possibleMl?.map((item) => <div key={item.itemId} className="text-amber-800">
              Revisá esta publicación tuya con código parecido ({item.sku}): <a className="underline" href={mlLink(item)} target="_blank" rel="noopener noreferrer">{item.title || item.itemId}</a>. Si es el mismo producto, cancelá para evitar duplicarlo.
            </div>)}
            {preview.listings.map((l, i) => (l.existing
              ? <div key={i} className="text-amber-800">{l.value ? `«${l.value}»: ya` : "Ya"} está en Mercado Libre ({l.existing.permalink ? <a href={l.existing.permalink} target="_blank" rel="noopener noreferrer" className="underline">{l.existing.itemId}</a> : l.existing.itemId}{l.existing.status === "paused" ? ", pausada" : ""}): no se publica otra vez.</div>
              : <div key={i}>{l.value ? `«${l.value}»: ` : ""}{formatPrice(l.price)} · {l.stock} unidades · {l.photos} fotos + la placa de IGWT</div>))}
            {preview.listings.length > 1 && <div className="text-xs text-slate-600">Los compradores eligen la variante desde una ficha. Mercado Libre asigna un código a cada opción.</div>}
            {fresh.length > 0 && <div className="text-xs text-slate-600">Clásica, sin envío gratis, con retiro en persona.</div>}
            {fresh.length > 0 && preview.mlMode !== "OBSERVAR" && preview.mlMode !== "ACTIVO" && <div className="text-xs text-red-700 font-semibold">Mercado Libre está en {preview.mlMode === "APAGADO" ? "Apagado" : "desconectado"}: pasalo a Observar en Configuración → Mercado Libre para poder publicar.</div>}
            {!web && !fresh.length && <div className="text-xs text-red-700 font-semibold">Ya está todo en Mercado Libre y no marcaste la web: no hay nada para publicar.</div>}
          </div>
        )}
        {web && preview.web && (
          <div className="rounded-xl bg-blue-50 border border-blue-200 p-3 text-sm space-y-1">
            <b>🌐 La web</b>
            {preview.web.existing
              ? <div>Ya hay en la web un producto con ese código (<b>{preview.web.existing.name}</b>): se usa ese, no se crea otro.</div>
              : <div>Se crea el producto: {preview.web.price ? `minorista ${formatPrice(preview.web.price)}` : ""}{preview.web.price && preview.web.wholesalePrice ? " · " : ""}{preview.web.wholesalePrice ? `mayorista ${formatPrice(preview.web.wholesalePrice)}` : ""}{preview.web.active ? "" : " · oculto en la tienda"}</div>}
            <div>{preview.web.supplier ? `Proveedor: ${preview.web.supplier.name}${preview.web.existing ? " (se asignará al producto existente)" : ""}.` : preview.web.existing ? "Se conserva el proveedor actual del producto." : "Sin proveedor asignado."}</div>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className={`${btn} border border-slate-300 text-slate-700`}>Ahora no</button>
          <button type="button" onClick={onConfirm} disabled={busy || blocked} className={`${btn} bg-yellow-400 hover:bg-yellow-500 text-slate-900`}>{busy ? "Publicando…" : "Sí, publicar"}</button>
        </div>
      </div>
    </div>
  );
}

// El link de una publicación: el que quedó guardado o, si falta, el de siempre (redirige a la publicación).
const mlLink = (it) => it.permalink || (/^MLA\d+$/.test(it.itemId || "") ? `https://articulo.mercadolibre.com.ar/MLA-${it.itemId.slice(3)}` : null);

// Lo que salió al publicar, con los links.
function WebProductLinks({ productId, sku }) {
  return <div className="flex flex-col items-start gap-1">
    <Link to={`/producto/${encodeURIComponent(productId)}`} target="_blank" rel="noopener noreferrer" className="text-blue-700 underline">Ver ficha en el catálogo</Link>
    <Link to={`/admin/productos?search=${encodeURIComponent(sku)}`} className="text-blue-700 underline">Ver en el panel de administración</Link>
  </div>;
}

function PublishedVariants({ result, fichaId }) {
  const [link, setLink] = useState(result.familyPermalink);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const check = async () => {
    setChecking(true);
    setError("");
    try { setLink((await pubApi.mlFamily(fichaId)).data.permalink); }
    catch (err) { setError(errorText(err, "No se pudo comprobar la agrupación en Mercado Libre.")); }
    finally { setChecking(false); }
  };
  return <div className="space-y-1">
    {link ? <a className="text-blue-700 underline" href={link} target="_blank" rel="noopener noreferrer">Ver ficha con variantes en Mercado Libre</a>
      : <button type="button" disabled={checking} onClick={check} className="underline">{checking ? "Consultando…" : "Comprobar si las variantes están juntas en Mercado Libre"}</button>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <details className="text-xs"><summary>Detalle de las variantes</summary>
      {result.items?.map((it) => <div key={it.itemId}>{it.value} · {it.itemId}{it.active ? " · comparte stock" : it.linked ? " · vinculada" : ""}</div>)}
      {result.alreadyInMl?.map((a) => <div key={a.sku}>{a.value} · {a.itemIds.join(", ")} · ya estaba publicada</div>)}
    </details>
  </div>;
}

function DoneModal({ result, sku, onClose }) {
  const items = result.items || [];
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start sm:items-center justify-center p-3" onClick={onClose}>
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-xl p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
        <h3 className="font-bold text-slate-800">{result.ok ? "✅ Publicado" : "⚠ Hay que revisar"}</h3>
        {result.message && <p className="text-sm text-slate-700">{result.message}</p>}
        {result.familyPermalink && <div className="rounded-xl bg-yellow-50 border border-yellow-200 p-3 text-sm"><PublishedVariants result={result} /></div>}
        {!result.familyPermalink && items.map((it) => (
          <div key={it.itemId} className="rounded-xl bg-yellow-50 border border-yellow-200 p-3 text-sm">
            <b>🤝 Mercado Libre{it.value ? ` «${it.value}»` : ""}:</b>{" "}
            {mlLink(it) ? <a href={mlLink(it)} target="_blank" rel="noopener noreferrer" className="text-blue-700 underline break-all">{mlLink(it)}</a> : it.itemId}
            <div className="text-xs text-slate-600">{it.itemId}{it.active ? " · comparte stock con la web" : it.linked ? " · vinculada (falta activar el stock compartido)" : " · sin vincular"}</div>
          </div>
        ))}
        {!result.familyPermalink && (result.alreadyInMl || []).map((a) => <div key={a.sku} className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-sm">Mercado Libre{a.value ? ` «${a.value}»` : ""}: ya estaba ({a.itemIds.join(", ")}), no se publicó otra vez.</div>)}
        {result.productId && (
          <div className="rounded-xl bg-blue-50 border border-blue-200 p-3 text-sm">
            <b>🌐 La web</b><WebProductLinks productId={result.productId} sku={sku} />
          </div>
        )}
        {(result.warnings || []).length > 0 && <ul className="text-xs text-amber-900 list-disc pl-5">{result.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
        {/* Mercado Libre rechazó y no quedó nada ahí: se corrige y se prueba de nuevo (15/12/2026) */}
        {result.state === "partial" && !items.length && !(result.familyVariants || []).length && (
          <p className="text-sm text-slate-700">Para arreglarlo: <b>Corregir y volver a probar en Mercado Libre</b>, abajo del aviso rojo.</p>
        )}
        <div className="text-right"><button type="button" onClick={onClose} className={`${btn} bg-emerald-600 text-white`}>Listo</button></div>
      </div>
    </div>
  );
}

export default function AdminPublicadorFicha() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [ficha, setFicha] = useState(null);
  const [form, setForm] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [step, setStep] = useState(null);
  const [rejection, setRejection] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const [validation, setValidation] = useState(null);
  useEffect(() => {
    if (!dirty || !form) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const { data } = await pubApi.validate(id, withoutEmpty(form), request.signal);
        if (!request.signal.aborted) setValidation({ form, problems: data.problems });
      } catch (err) {
        if (request.signal.aborted) return;
        if (err.response?.status === 400) setValidation({ form, problems: [errorText(err, "Revisá los datos ingresados.")] });
        else setValidation({ form, failed: true });
      }
    }, 300);
    return () => { clearTimeout(timer); request.abort(); };
  }, [id, dirty, form]);
  useEffect(() => {
    if (!focusId || step !== "datos") return;
    const field = document.getElementById(`pub-attr-${focusId}`);
    if (!field) return;
    const details = field.closest("details");
    if (details) details.open = true;
    field.focus({ preventScroll: true });
    field.scrollIntoView({ block: "center" });
    setFocusId(null);
  }, [step, focusId]);
  const [busy, setBusy] = useState("");
  const [ai, setAi] = useState(() => readAi(id));
  const [cat, setCat] = useState(null);
  const [fees, setFees] = useState(null);
  const [similar, setSimilar] = useState([]);
  const [titles, setTitles] = useState(null);
  const [notes, setNotes] = useState("");
  const [catOpen, setCatOpen] = useState(false);
  const [preview, setPreview] = useState(null);
  const [webCategories, setWebCategories] = useState([]);
  const [webCategoriesStatus, setWebCategoriesStatus] = useState("loading");
  const loadWebCategories = useCallback(() => {
    setWebCategoriesStatus("loading");
    categoriesApi.getAll()
      .then((r) => { setWebCategories(r.data || []); setWebCategoriesStatus("ready"); })
      .catch(() => setWebCategoriesStatus("error"));
  }, []);
  const [suppliers, setSuppliers] = useState([]);
  const [suppliersStatus, setSuppliersStatus] = useState("loading");
  const loadSuppliers = useCallback(async () => {
    setSuppliersStatus("loading");
    try {
      setSuppliers((await suppliersApi.getAll()).data || []);
      setSuppliersStatus("ready");
    } catch {
      setSuppliersStatus("error");
    }
  }, []);
  // Claude leyendo las fotos: aparte de `busy`, para que mientras lee se puedan seguir ordenando, quitando,
  // apartando o agregando fotos (pedido del dueño, 01/12/2026).
  const [reading, setReading] = useState(false);
  const [aiPhoto, setAiPhoto] = useState(null); // foto de la ficha de la que se están generando variantes con IA
  const [done, setDone] = useState(null); // lo que devolvió publicar, para la ventana con los links
  const [zoom, setZoom] = useState(null); // { photos: [{ url, label }], index }: la foto en grande
  const onZoom = useCallback((photos, index) => setZoom({ photos, index }), []);
  const closeZoom = useCallback(() => setZoom(null), []);
  const autoDone = useRef(false);
  const live = useRef({});
  live.current = { ficha, form, step, busy };
  const aiAvailable = true;

  const apply = useCallback((f) => {
    setFicha(f);
    setForm(JSON.parse(JSON.stringify(f.data)));
    setDirty(false);
  }, []);

  const load = useCallback(async () => {
    try {
      const f = (await pubApi.get(id)).data.ficha;
      apply(f);
      setStep((s) => s || params.get("paso") || firstStep(f));
      return f;
    } catch (err) {
      toast.error(errorText(err, "No se pudo abrir la ficha"));
      navigate("/admin/publicador");
      return null;
    }
  }, [id, apply, navigate, params]);
  useEffect(() => {
    load();
    // Antes: si fallaba, solo un aviso y la lista vacía. Ahora la lista dice que no se pudo y tiene Reintentar.
    loadWebCategories();
    loadSuppliers();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setDirty(true); };
  const setAttr = (k, v) => { setForm((f) => ({ ...f, attributes: { ...f.attributes, [k]: v } })); setDirty(true); };

  // Guardar (si hay cambios). Devuelve la ficha guardada o null si no se pudo.
  const save = async (data = form) => {
    if (!dirty && data === form) return ficha;
    if (!String(data.title || "").trim()) { toast.error("Poné un título antes de seguir."); return null; }
    try {
      const f = (await pubApi.save(id, withoutEmpty(data), ficha.version)).data.ficha;
      apply(f);
      return f;
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"));
      return null;
    }
  };

  const go = async (next) => {
    if (!ficha) return;
    if (reading) { toast("Esperá a que Claude termine de leer las fotos: va a cargar los datos de la ficha."); return; }
    const locked = ["published", "partial", "uncertain", "publishing"].includes(ficha.state);
    if (!locked && dirty && !(await save())) return;
    setStep(next);
    window.scrollTo({ top: 0, behavior: "smooth" });
    return true;
  };

  // Categoría: nombre, ruta, búsquedas frecuentes y características
  useEffect(() => {
    if (!form?.category) { setCat(null); return; }
    let alive = true;
    pubApi.category(form.category).then((r) => { if (alive) setCat(r.data); }).catch((err) => {
      if (alive) setCat({ id: form.category, name: form.category, path: "", trends: [], attributes: [], failed: errorText(err, "No se pudo consultar a Mercado Libre") });
    });
    return () => { alive = false; };
  }, [form?.category]);

  // Comisión de Mercado Libre (medio segundo después de tipear el precio)
  useEffect(() => {
    if (step !== "precio" || !form?.category || !(form?.price >= 1)) { setFees(null); return undefined; }
    const t = setTimeout(() => { mlApi.publishFees(form.price, form.category).then((r) => setFees(r.data)).catch(() => setFees({ failed: true })); }, 500);
    return () => clearTimeout(t);
  }, [step, form?.price, form?.category]);

  // "Puede que ya lo tengas"
  useEffect(() => {
    if (step !== "datos" || !form?.title) { setSimilar([]); return undefined; }
    const t = setTimeout(() => { pubApi.similar(id, form.title).then((r) => setSimilar(r.data.similar || [])).catch(() => {}); }, 800);
    return () => clearTimeout(t);
  }, [step, form?.title, id]);

  // ── Fotos ──
  const withSaved = async () => (dirty ? save() : ficha);
  const onOrder = async (order) => {
    const f = await withSaved();
    if (!f) return;
    setBusy("order");
    try { apply((await pubApi.orderPhotos(id, order, f.version)).data.ficha); } catch (err) { toast.error(errorText(err, "No se pudo ordenar")); } finally { setBusy(""); }
  };
  const onRemove = async (photoId) => {
    if (!confirm("¿Quitar esta foto de la ficha?")) return;
    const f = await withSaved();
    if (!f) return;
    setBusy("remove");
    try { apply((await pubApi.deletePhoto(id, photoId, f.version)).data.ficha); } catch (err) { toast.error(errorText(err, "No se pudo quitar")); } finally { setBusy(""); }
  };
  const onAdd = async (files) => {
    const f = await withSaved();
    if (!f) return;
    let version = f.version;
    setBusy("add");
    try {
      for (let i = 0; i < files.length; i++) {
        toast.loading(`Subiendo foto ${i + 1} de ${files.length}…`, { id: "subiendo" });
        const r = await pubApi.addPhoto(id, await shrink(files[i]), version);
        version = r.data.ficha.version;
        apply(r.data.ficha);
      }
      toast.success("Fotos agregadas", { id: "subiendo" });
    } catch (err) {
      toast.error(errorText(err, "No se pudo subir una foto"), { id: "subiendo" });
    } finally {
      setBusy("");
    }
  };
  const onSplit = async () => {
    const f = await withSaved();
    if (!f) return;
    setBusy("split");
    try {
      const r = (await pubApi.suggestVariants(id)).data;
      if (r.variants.length < 2) { toast("Claude ve un solo color en estas fotos. Si hay más, armá las variantes a mano."); return; }
      const prev = new Map((form.variants || []).map((v) => [v.value.toLowerCase(), v]));
      const attributes = { ...form.attributes };
      delete attributes.COLOR;
      delete attributes.MAIN_COLOR;
      set({
        variants: r.variants.map((v) => ({ value: v.value, stock: prev.get(v.value.toLowerCase())?.stock || 0, price: prev.get(v.value.toLowerCase())?.price || 0, photos: v.photos })),
        variant_attribute: "COLOR", attributes,
        skip_photos: [...new Set([...(form.skip_photos || []), ...r.paperPhotos])],
      });
      toast.success(`Encontré ${r.variants.length} colores. Revisá que cada foto esté en el suyo.`);
    } catch (err) {
      toast.error(errorText(err, "No se pudo separar"));
    } finally {
      setBusy("");
    }
  };
  const onManual = () => set({ variants: [{ value: "", stock: 0, price: 0, photos: [] }, { value: "", stock: 0, price: 0, photos: [] }], variant_attribute: "COLOR" });

  // Leer las fotos con Claude y cargar la ficha (read de trastienda). Mientras lee se pueden seguir tocando las
  // fotos: al terminar, lo de Claude se suma a lo ÚLTIMO (la ficha y el formulario de ese momento, con lo que se
  // ordenó, quitó o apartó), no a la ficha de cuando empezó (eso daba "otra persona guardó" y se perdía todo).
  const onRead = async (noteText = notes) => {
    if (reading) return;
    const f = await withSaved();
    if (!f) return;
    setReading(true);
    try {
      const r = (await pubApi.aiDraft(id, noteText)).data;
      const atStart = f.photos.map((p) => p.id); // "Foto 2" de Claude es la 2 de este orden
      const merge = (fresh, base) => {
        const alive = new Set(fresh.photos.map((p) => p.id));
        const keep = (ids) => (ids || []).filter((x) => alive.has(x)); // las que se quitaron mientras leía, no
        const pkg = {};
        for (const [field] of PKG) if (r.package?.[field] && !base.attributes?.[field]) pkg[field] = r.package[field].value;
        // Al releer, completar las características vacías sin pisar las revisadas en la ficha.
        const attributes = { ...r.attributes };
        for (const id of Object.keys(r.attributeNames || {})) {
          if (String(base.attributes?.[id] ?? "").trim()) delete attributes[id];
        }
        const prev = new Map((base.variants || []).map((v) => [v.value.toLowerCase(), v]));
        const next = {
          ...base,
          title: r.title,
          description: r.description,
          category: r.category?.id || r.categories?.[0]?.id || base.category,
          attributes: { ...base.attributes, ...attributes, ...pkg },
          skip_photos: [...new Set([...keep(base.skip_photos), ...keep(r.paperPhotos)])],
        };
        if (r.variants?.length > 1) {
          next.variants = r.variants.map((v) => ({ value: v.value, stock: prev.get(v.value.toLowerCase())?.stock || 0, price: prev.get(v.value.toLowerCase())?.price || 0, photos: keep(v.photos) }));
          next.variant_attribute = "COLOR";
        } else if (!base.stock && r.stock) {
          next.stock = r.stock;
        }
        return next;
      };
      const photoIssues = (r.photoIssues || []).map((i) => ({ id: atStart[i.photo - 1], reason: i.reason })).filter((i) => i.id);
      const extra = { doubts: r.doubts, photoIssues, categories: r.categories, query: r.query, paperText: r.paperText, package: r.package, stock: r.stock, confidence: r.confidence };
      writeAi(id, extra);
      setAi(extra);

      // Si justo se está guardando un cambio de fotos, esperar a que termine (hasta 2 minutos).
      for (let i = 0; i < 800 && live.current.busy; i++) await new Promise((ok) => setTimeout(ok, 150));
      let saved = null;
      for (let attempt = 0; attempt < 2 && !saved; attempt++) {
        // 1.º: lo que hay en pantalla. 2.º (si otro guardó en el medio): la ficha recién pedida al servidor.
        const cur = attempt === 0 ? live.current.ficha : (await pubApi.get(id)).data.ficha;
        const base = attempt === 0 ? live.current.form : cur.data;
        try {
          saved = (await pubApi.save(id, withoutEmpty(merge(cur, base)), cur.version)).data.ficha;
        } catch (err) {
          if (err?.response?.status !== 409 || attempt === 1) { toast.error(errorText(err, "No se pudo guardar lo que leyó Claude: volvé a leer las fotos."), { duration: 8000 }); break; }
        }
      }
      if (!saved) return;
      apply(saved);
      let msg = `Ficha armada con ${r.photosRead} foto${r.photosRead === 1 ? "" : "s"}.`;
      if (r.mlError) msg += " No se pudo consultar Mercado Libre: elegí la categoría a mano.";
      if (r.doubts?.length) msg += ` Dejó ${r.doubts.length} duda${r.doubts.length === 1 ? "" : "s"} para revisar.`;
      toast.success(msg, { duration: 7000 });
      if (live.current.step === "fotos") setStep(r.variants?.length > 1 ? "fotos" : "datos");
    } catch (err) {
      toast.error(errorText(err, "Claude no pudo leer las fotos"), { duration: 8000 });
    } finally {
      setReading(false);
    }
  };

  // Lectura automática al crear la ficha desde "Publicar producto nuevo"
  useEffect(() => {
    if (!ficha || autoDone.current) return;
    let pending = null;
    try { pending = JSON.parse(sessionStorage.getItem(`pub-auto:${id}`) || "null"); sessionStorage.removeItem(`pub-auto:${id}`); } catch { /* nada */ }
    autoDone.current = true;
    if (pending && ficha.photos.length) { setNotes(pending.notes || ""); onRead(pending.notes || ""); }
  }, [ficha]); // eslint-disable-line react-hooks/exhaustive-deps

  const onTitles = async () => {
    setBusy("titles");
    try {
      const r = (await pubApi.titles(id, form.title, form.attributes)).data;
      if (!r.titles.length) toast("No encontró una mejora con los datos confirmados.");
      setTitles(r.titles);
    } catch (err) { toast.error(errorText(err, "No se pudieron proponer títulos")); } finally { setBusy(""); }
  };
  const onPickCategory = async (catId) => {
    setCatOpen(false);
    const next = { ...form, category: catId };
    setForm(next);
    setDirty(true);
    await save(next);
  };
  // Cada tilde se guarda al momento (uno por vez, para no pisar la versión).
  const onCheck = async (key, value) => {
    const next = { ...form, [key]: value };
    setForm(next);
    setDirty(true);
    setBusy("check");
    try { await save(next); } finally { setBusy(""); }
  };
  const onPublish = async () => {
    const f = await withSaved();
    if (!f) return;
    try { setPreview((await pubApi.preview(id)).data); } catch (err) { toast.error(errorText(err, "No se pudo preparar la publicación")); }
  };
  const onReopen = async () => {
    setBusy("reopen");
    try {
      apply((await pubApi.reopen(id, ficha.version)).data.ficha);
      setDone(null);
      setStep("datos");
      toast.success("Listo: corregí lo que marcó Mercado Libre y publicá de nuevo.", { duration: 8000 });
    } catch (err) {
      toast.error(errorText(err, "No se pudo volver a abrir la ficha"));
      await load();
    } finally {
      setBusy("");
    }
  };
  const onConfirm = async () => {
    setRejection(null);
    setBusy("publish");
    try {
      const r = (await pubApi.publish(id, ficha.version)).data;
      setPreview(null);
      if (r.ok) toast.success(r.message || "¡Publicado!", { duration: 8000 });
      else toast.error(r.message || "No se pudo publicar todo: revisá arriba", { duration: 10000 });
      await load();
      setStep("revisar");
      // El resultado con los links, a la vista (el dueño publicó y "no me dio el link": estaba arriba de todo).
      setDone(r);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      const problems = err?.response?.data?.problems;
      const fields = err?.response?.data?.fieldErrors || {};
      const reasons = new Set(Object.values(fields));
      setRejection({
        category: form.category, attributes: { ...form.attributes }, fields,
        other: (problems?.length ? problems : [errorText(err, "No se pudo publicar")]).filter((p) => !reasons.has(p)),
      });
      const first = Object.keys(fields)[0];
      if (first) { setStep("datos"); setFocusId(first); }
      setPreview(null);
      await load();
    } finally {
      setBusy("");
    }
  };

  if (!ficha || !form || !step) return <AdminLayout title="Publicar producto"><p className="text-sm text-slate-500">Cargando…</p></AdminLayout>;
  const currentValidation = dirty && validation?.form === form ? validation : null;
  const problems = currentValidation?.problems || ficha.problems;
  const by = problemsByStep(problems);
  const locked = ["published", "partial", "uncertain", "publishing"].includes(ficha.state);
  const errors = {};
  const specs = cat && cat.id === form.category ? cat.attributes || [] : [];
  if (!locked && form.channels?.ml !== false) {
    for (const spec of specs) {
      if (form.variants?.length && spec.id === (form.variant_attribute || "COLOR")) continue;
      const value = form.attributes?.[spec.id] || "";
      const local = attributeError(spec, value);
      const remote = rejection && rejection.category === form.category && value === (rejection.attributes[spec.id] || "") && rejection.fields[spec.id];
      if (local || remote) errors[spec.id] = local || remote;
    }
  }
  const invalid = Object.keys(errors).length;
  const dataStatus = `Revisá ${invalid === 1 ? "1 campo" : invalid + " campos"} en Datos`;
  const hasNotice = !!rejection?.other.length;
  const statusText = invalid ? dataStatus : hasNotice ? "Revisá el aviso de publicación" : estadoText(ficha.state, problems.length);
  const idx = STEPS.findIndex((s) => s.id === step);

  return (
    <AdminLayout title={ficha.sku}>
      <div className="max-w-5xl mx-auto space-y-4 pb-24">
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={async () => { if (!locked && dirty && !(await save())) return; navigate("/admin/publicador"); }} className="text-sm text-emerald-700 hover:underline">‹ Todos los productos</button>
          <span className="text-xs text-slate-500">{statusText}</span>
        </div>
        <h1 className="text-lg font-bold text-slate-800">{form.title}</h1>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {STEPS.map((s, i) => {
            const fieldProblem = s.id === "datos" && invalid > 0;
            const bad = fieldProblem || (s.id === "revisar" && hasNotice);
            const n = by[s.id].length + (fieldProblem ? invalid : (bad ? 1 : 0));
            return (
              <button key={s.id} type="button" onClick={() => go(s.id)}
                aria-current={step === s.id ? "step" : undefined} className={`rounded-xl border px-3 py-2 text-left ${bad ? "border-red-600 bg-red-50" : n ? "border-amber-400 bg-amber-50" : step === s.id ? "border-emerald-500 bg-emerald-50" : "border-slate-200 bg-white"} ${step === s.id && n ? "ring-2 ring-offset-1 ring-slate-500" : ""}`}>
                <div className="text-sm font-semibold text-slate-800"><span className={`inline-flex w-5 h-5 mr-1 rounded-full items-center justify-center text-[11px] ${n ? "bg-slate-200" : "bg-emerald-500 text-white"}`}>{n ? i + 1 : "✓"}</span>{s.label}</div>
                <div className={`text-[11px] ${bad ? "text-red-700" : "text-slate-500"}`}>{fieldProblem ? dataStatus : bad ? "Revisá el aviso" : faltanText(n)}</div>
              </button>
            );
          })}
        </div>

        {currentValidation?.failed && <p role="status" className="text-sm text-amber-800">No se pudo comprobar el cambio. Los avisos corresponden a la última versión guardada.</p>}
        {!locked && step !== "revisar" && by[step]?.length > 0 && (
          <div aria-live="polite" className="rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm text-amber-950">
            <p className="font-semibold">Pendiente en {STEPS[idx].label}</p>
            <ul className="list-disc pl-5">{by[step].map((reason, i) => <li key={i}>{reason}</li>)}</ul>
          </div>
        )}
        {locked && step !== "revisar" && <p className="rounded-xl bg-slate-100 p-3 text-sm text-slate-600">Esta ficha ya se publicó: se puede mirar pero no cambiar. Los cambios se hacen desde el producto en la web o en Mercado Libre.</p>}
        {invalid > 0 && <div className="rounded-xl border border-red-400 bg-red-50 p-3 text-sm text-red-800">
          <p className="font-semibold">Corregí estas características del producto en Datos</p>
          <ul>{specs.filter((a) => errors[a.id]).map((a) => <li key={a.id}>
            <button type="button" className="text-left underline" onClick={async () => {
              if (step === "datos" || await go("datos")) setFocusId(a.id);
            }}>{a.name}</button> · {errors[a.id]}
          </li>)}</ul>
        </div>}
        {rejection?.other.length > 0 && <div role="alert" className="rounded-xl border border-red-400 p-3 text-red-800">
          {rejection.other.map((p, i) => <p key={i}>{p}</p>)}
        </div>}
        <fieldset disabled={locked} className="min-w-0">
          {step === "fotos" && <StepFotos ficha={ficha} form={form} set={set} busy={busy} reading={reading} onOrder={onOrder} onRemove={onRemove} onAdd={onAdd} onSplit={onSplit} onManual={onManual} onRead={() => onRead()} onZoom={onZoom} onAi={setAiPhoto} notes={notes} setNotes={setNotes} aiAvailable={aiAvailable} />}
          {step === "datos" && <StepDatos errors={errors} ficha={ficha} form={form} set={set} setAttr={setAttr} cat={cat} ai={ai} similar={similar} busy={busy} onTitles={onTitles} titles={titles} onCategory={() => setCatOpen(true)} />}
          {step === "precio" && <StepPrecio ficha={ficha} form={form} set={set} setAttr={setAttr} ai={ai} fees={fees} webCategories={webCategories} webCategoriesStatus={webCategoriesStatus} onRetryWebCategories={loadWebCategories} suppliers={suppliers} suppliersStatus={suppliersStatus} onRetrySuppliers={loadSuppliers} />}
        </fieldset>
        {step === "revisar" && <StepRevisar invalidFields={invalid > 0} ficha={ficha} form={form} cat={cat} onCheck={onCheck} onGo={go} onPublish={onPublish} onReopen={onReopen} onZoom={onZoom} busy={busy} />}

        <div className="fixed bottom-0 inset-x-0 lg:left-64 bg-white/95 border-t border-slate-200 p-3 flex items-center justify-between gap-2 z-30">
          <button type="button" disabled={idx === 0 || reading} onClick={() => go(STEPS[idx - 1].id)} className={`${btn} border border-slate-300 text-slate-700`}>‹ Atrás</button>
          <span className={`text-xs font-semibold px-2 py-1 rounded-full ${invalid || ["partial", "uncertain"].includes(ficha.state) ? "bg-red-100 text-red-700" : ficha.state === "published" ? "bg-emerald-100 text-emerald-800" : !problems.length ? "bg-blue-100 text-blue-800" : "bg-amber-100 text-amber-800"}`}>{statusText}{dirty && !locked ? " · sin guardar" : ""}</span>
          {idx < STEPS.length - 1
            ? <button type="button" disabled={!!busy || reading} onClick={() => go(STEPS[idx + 1].id)} className={`${btn} bg-emerald-500 text-white`}>{reading ? "Claude está leyendo…" : locked ? "Siguiente ›" : "Guardar y seguir ›"}</button>
            : <span />}
        </div>
      </div>
      {catOpen && <CategoryModal initialQuery={ai.query || (form.title.startsWith("Producto ") ? "" : form.title)}alternatives={ai.categories || []} current={form.category} onPick={onPickCategory} onClose={() => setCatOpen(false)} />}
      {done && <DoneModal result={done} sku={ficha.sku} onClose={() => setDone(null)} />}
      {aiPhoto && <AiPhotosModal photo={aiPhoto} onAdd={onAdd} onClose={() => setAiPhoto(null)} />}
      {zoom && <Lightbox photos={zoom.photos} index={zoom.index} onClose={closeZoom} />}
      {preview && <PublishModal preview={preview} busy={busy === "publish"} onConfirm={onConfirm} onClose={() => setPreview(null)} />}
    </AdminLayout>
  );
}
