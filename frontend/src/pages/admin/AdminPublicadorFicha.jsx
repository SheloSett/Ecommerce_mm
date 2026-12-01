import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams, Link } from "react-router-dom";
import toast from "react-hot-toast";
import AdminLayout from "../../components/AdminLayout";
import { pubApi, mlApi, categoriesApi } from "../../services/api";
import { STEPS, problemsByStep, faltanText, estadoText, firstStep, addWords, measure, withUnit, several, mlSearchLink } from "../../utils/publicador";
import { flattenTree, indentedLabel } from "../../utils/categoryTree";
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
const aiKey = (id) => `ia:${id}`;
function readAi(id) {
  try { return JSON.parse(sessionStorage.getItem(aiKey(id)) || "null") || {}; } catch { return {}; }
}
function writeAi(id, value) {
  try { sessionStorage.setItem(aiKey(id), JSON.stringify(value)); } catch { /* sin almacenamiento */ }
}

// ── Paso 1: Fotos ────────────────────────────────────────────────────────────
function StepFotos({ ficha, form, set, busy, onOrder, onRemove, onAdd, onSplit, onManual, onRead, notes, setNotes, aiAvailable }) {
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
                <img src={p.url} alt="" className="w-full h-full object-contain bg-white" />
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
            {aiAvailable && photos.length > 1 && <button type="button" disabled={busy} onClick={onSplit} className={`${btn} bg-emerald-500 text-white`}>Separar las fotos por color con Claude</button>}
            <button type="button" disabled={busy} onClick={onManual} className={`${btn} border border-slate-300 text-slate-700`}>Armar las variantes a mano</button>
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
            {aiAvailable && <button type="button" disabled={busy} onClick={onSplit} className={`${btn} border border-emerald-400 text-emerald-700`}>Volver a separar con Claude</button>}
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
          <button type="button" disabled={busy || !photos.length} onClick={onRead} className={`${btn} bg-emerald-600 text-white`}>
            {busy === "read" ? "Claude está mirando las fotos. Tarda alrededor de un minuto…" : ficha.data?.title?.startsWith("Producto ") ? "Leer las fotos con Claude" : "Volver a leer las fotos"}
          </button>
        </div>
      )}
    </div>
  );
}

// ── Paso 2: Datos ────────────────────────────────────────────────────────────
function AttributeField({ spec, value, onChange }) {
  const label = `${spec.name}${spec.required ? " (la pide Mercado Libre)" : ""}${spec.number ? " · sólo el número" : ""}`;
  if (spec.multiple && spec.values?.length) {
    const picked = new Set(several(value));
    const toggle = (v) => {
      const next = picked.has(v) ? [...picked].filter((x) => x !== v) : [...picked, v];
      onChange(next.join(", "));
    };
    return (
      <div className="text-xs text-slate-600">
        <div className="font-semibold mb-1">{label} · podés marcar varios</div>
        <div className="flex flex-wrap gap-2">
          {spec.values.map((v) => (
            <label key={v} className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1">
              <input type="checkbox" checked={picked.has(v)} onChange={() => toggle(v)} /> {v}
            </label>
          ))}
        </div>
      </div>
    );
  }
  return (
    <label className="text-xs font-semibold text-slate-600">{label}
      <input value={value || ""} onChange={(e) => onChange(e.target.value)} list={spec.values?.length ? `opts-${spec.id}` : undefined} className={`${input} mt-1 font-normal`} />
      {spec.values?.length > 0 && <datalist id={`opts-${spec.id}`}>{spec.values.map((v) => <option key={v} value={v} />)}</datalist>}
    </label>
  );
}

function StepDatos({ ficha, form, set, setAttr, cat, ai, similar, busy, onTitles, titles, onCategory }) {
  const attrs = form.attributes || {};
  const visible = (cat?.attributes || []).filter((a) => a.required || attrs[a.id]);
  const optional = (cat?.attributes || []).filter((a) => !a.required && !attrs[a.id]);
  const issues = ai.photoIssues || [];
  return (
    <div className="space-y-4">
      {issues.length > 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <b>Fotos para revisar</b> (Mercado Libre puede sancionarlas):
          <ul className="list-disc pl-5">{issues.map((i) => <li key={i.photo}>Foto {i.photo}: {i.reason}</li>)}</ul>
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
          {visible.map((a) => <AttributeField key={a.id} spec={a} value={attrs[a.id]} onChange={(v) => setAttr(a.id, v)} />)}
        </div>
        {optional.length > 0 && (
          <details className="rounded-xl border border-slate-200 p-3">
            <summary className="text-sm font-semibold text-slate-700 cursor-pointer">Más características (opcionales)</summary>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
              {optional.map((a) => <AttributeField key={a.id} spec={a} value={attrs[a.id]} onChange={(v) => setAttr(a.id, v)} />)}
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
            <label className="text-xs font-semibold text-slate-600">IVA<input value={attrs.VALUE_ADDED_TAX || ""} onChange={(e) => setAttr("VALUE_ADDED_TAX", e.target.value)} className={`${input} mt-1 font-normal`} /></label>
            <label className="text-xs font-semibold text-slate-600">Impuesto interno<input value={attrs.IMPORT_DUTY || ""} onChange={(e) => setAttr("IMPORT_DUTY", e.target.value)} className={`${input} mt-1 font-normal`} /></label>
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
function StepPrecio({ ficha, form, set, setAttr, ai, fees, webCategories }) {
  const attrs = form.attributes || {};
  const variants = form.variants || [];
  const w = form.web || {};
  const ch = form.channels || { ml: true, web: true };
  const setWeb = (patch) => set({ web: { ...w, ...patch } });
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
          <input inputMode="decimal" value={form.price || ""} onChange={(e) => set({ price: Number(String(e.target.value).replace(",", ".")) || 0 })} className={`${input} max-w-xs`} />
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
                  <input inputMode="decimal" value={v.price || ""} onChange={(e) => setVariant(i, { price: Number(String(e.target.value).replace(",", ".")) || 0 })} className={`${input} mt-1 font-normal`} />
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
              <input inputMode="decimal" value={measure(attrs[field], unit)} onChange={(e) => setAttr(field, withUnit(e.target.value, unit))} className={`${input} mt-1 font-normal`} />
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
              <input inputMode="decimal" value={w.cost || ""} onChange={(e) => setWeb({ cost: Number(String(e.target.value).replace(",", ".")) || 0 })} className={`${input} mt-1 font-normal bg-white`} />
            </label>
            {w.visibility !== "MAYORISTA" && (
              <label className="text-xs font-semibold text-slate-600">Precio minorista *
                <input inputMode="decimal" value={w.price || ""} onChange={(e) => setWeb({ price: Number(String(e.target.value).replace(",", ".")) || 0 })} className={`${input} mt-1 font-normal bg-white`} />
              </label>
            )}
            {w.visibility !== "MINORISTA" && (
              <label className="text-xs font-semibold text-slate-600">Precio mayorista *
                <input inputMode="decimal" value={w.wholesalePrice || ""} onChange={(e) => setWeb({ wholesalePrice: Number(String(e.target.value).replace(",", ".")) || 0 })} className={`${input} mt-1 font-normal bg-white`} />
              </label>
            )}
            <label className="text-xs font-semibold text-slate-600">Quién lo ve
              <select value={w.visibility || "AMBOS"} onChange={(e) => setWeb({ visibility: e.target.value })} className={`${input} mt-1 font-normal bg-white`}>
                <option value="AMBOS">Minoristas y mayoristas</option><option value="MINORISTA">Solo minoristas</option><option value="MAYORISTA">Solo mayoristas</option>
              </select>
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-end">
            <label className="text-xs font-semibold text-slate-600">Categoría de la web
              <select value={w.categoryId || ""} onChange={(e) => setWeb({ categoryId: e.target.value ? Number(e.target.value) : null })} className={`${input} mt-1 font-normal bg-white`}>
                <option value="">Sin categoría</option>
                {flattenTree(webCategories).map((c) => <option key={c.id} value={c.id}>{indentedLabel(c)}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={w.active !== false} onChange={(e) => setWeb({ active: e.target.checked })} className="w-4 h-4" /> Mostrarlo en la tienda</label>
          </div>
          <p className="text-[11px] text-slate-500">El precio de Mercado Libre suele ser más alto por la comisión: el de la web lo ponés acá aparte.</p>
        </div>
      )}
    </div>
  );
}

// ── Paso 4: Revisar y publicar ───────────────────────────────────────────────
function StepRevisar({ ficha, form, cat, onCheck, onGo, onPublish, busy }) {
  const skip = new Set(form.skip_photos || []);
  const shown = ficha.photos.filter((p) => !skip.has(p.id));
  const pending = ficha.problems.filter((p) => !p.toLowerCase().startsWith("falta verificar"));
  const byStep = problemsByStep(pending);
  const result = ficha.result;
  const locked = ["published", "partial", "uncertain", "publishing"].includes(ficha.state);
  const specs = new Map((cat?.attributes || []).map((a) => [a.id, a.name]));
  const shownAttrs = Object.entries(form.attributes || {}).filter(([k, v]) => v && !FIXED.includes(k));
  return (
    <div className="space-y-4">
      {ficha.state === "published" && (
        <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900 space-y-1">
          <b>Este producto ya está publicado.</b>
          {(result?.items || []).map((it) => <div key={it.itemId}>Mercado Libre{it.value ? ` «${it.value}»` : ""}: {it.permalink ? <a href={it.permalink} target="_blank" rel="noopener noreferrer" className="underline">{it.itemId}</a> : it.itemId}{it.active ? " · comparte stock" : ""}</div>)}
          {(result?.alreadyInMl || []).map((a) => <div key={a.sku}>Mercado Libre{a.value ? ` «${a.value}»` : ""}: ya estaba ({a.itemIds.join(", ")})</div>)}
          {ficha.productId && <div>En la web: <Link to={`/admin/productos?search=${encodeURIComponent(ficha.sku)}`} className="underline">ver el producto</Link></div>}
          <div className="text-xs">El video se sube desde Mercado Libre.</div>
        </div>
      )}
      {(ficha.state === "partial" || ficha.state === "uncertain") && (
        <div className="rounded-2xl border border-red-300 bg-red-50 p-4 text-sm text-red-900 space-y-1">
          <b>Hay que revisar esta publicación.</b>
          {result?.message && <div>{result.message}</div>}
          {(result?.items || []).map((it) => <div key={it.itemId}>Quedó en Mercado Libre: {it.permalink ? <a href={it.permalink} target="_blank" rel="noopener noreferrer" className="underline">{it.itemId}</a> : it.itemId}</div>)}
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
            {shown[0] ? <img src={shown[0].url} alt="" className="w-full aspect-square object-contain rounded-xl border border-slate-200 bg-white" /> : <div className="aspect-square rounded-xl bg-slate-100" />}
            <div className="flex gap-1 mt-2 overflow-x-auto">{shown.slice(1).map((p) => <img key={p.id} src={p.url} alt="" className="w-12 h-12 object-cover rounded border border-slate-200" />)}</div>
          </div>
          <div className="space-y-1 text-sm">
            <div className="text-xs text-slate-500">{form.attributes?.ITEM_CONDITION || "Nuevo"} · {form.stock} disponibles</div>
            <div className="text-lg font-bold text-slate-800">{form.title}</div>
            <div className="text-2xl font-light">{formatPrice(form.price || 0)}</div>
            {(form.variants || []).length > 0 && <div className="text-xs text-slate-600">{form.variants.map((v) => v.value).filter(Boolean).join(" · ")}</div>}
            <div className="text-xs text-slate-500">Publicación Clásica · Retiro en persona{form.prep_days ? ` · ${form.prep_days} días de preparación` : ""}</div>
            {cat && <div className="text-xs text-slate-500">{cat.path} › {cat.name}</div>}
            {shownAttrs.length > 0 && <ul className="text-xs text-slate-600 pt-1">{shownAttrs.map(([k, v]) => <li key={k}>{specs.get(k) || k}: {v}</li>)}</ul>}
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
          <button type="button" disabled={!!busy || ficha.problems.length > 0} onClick={onPublish}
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
            {preview.listings.map((l, i) => (l.existing
              ? <div key={i} className="text-amber-800">{l.value ? `«${l.value}»: ya` : "Ya"} está en Mercado Libre ({l.existing.permalink ? <a href={l.existing.permalink} target="_blank" rel="noopener noreferrer" className="underline">{l.existing.itemId}</a> : l.existing.itemId}{l.existing.status === "paused" ? ", pausada" : ""}): no se publica otra vez.</div>
              : <div key={i}>{l.value ? `«${l.value}»: ` : ""}{formatPrice(l.price)} · {l.stock} unidades · {l.photos} fotos + la placa de IGWT</div>))}
            {fresh.length > 1 && <div className="text-xs text-slate-600">Sale una publicación por variante, unidas en la misma página.</div>}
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

export default function AdminPublicadorFicha() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [ficha, setFicha] = useState(null);
  const [form, setForm] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [step, setStep] = useState(null);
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
  const autoDone = useRef(false);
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
    categoriesApi.getAll().then((r) => setWebCategories(r.data || [])).catch(() => toast.error("No se pudieron traer las categorías de la web: recargá la página."));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setDirty(true); };
  const setAttr = (k, v) => { setForm((f) => ({ ...f, attributes: { ...f.attributes, [k]: v } })); setDirty(true); };

  // Guardar (si hay cambios). Devuelve la ficha guardada o null si no se pudo.
  const save = async (data = form) => {
    if (!dirty && data === form) return ficha;
    if (!String(data.title || "").trim()) { toast.error("Poné un título antes de seguir."); return null; }
    const clean = { ...data };
    clean.attributes = Object.fromEntries(Object.entries(data.attributes || {}).filter(([, v]) => String(v ?? "").trim()));
    try {
      const f = (await pubApi.save(id, clean, ficha.version)).data.ficha;
      apply(f);
      return f;
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"));
      return null;
    }
  };

  const go = async (next) => {
    if (!ficha) return;
    const locked = ["published", "partial", "uncertain", "publishing"].includes(ficha.state);
    if (!locked && dirty && !(await save())) return;
    setStep(next);
    window.scrollTo({ top: 0, behavior: "smooth" });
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
    if (step !== "datos" || !form?.title || form.title.startsWith("Producto ")) { setSimilar([]); return undefined; }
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

  // Leer las fotos con Claude y cargar la ficha (read de trastienda)
  const onRead = async (noteText = notes) => {
    const f = await withSaved();
    if (!f) return;
    setBusy("read");
    try {
      const r = (await pubApi.aiDraft(id, noteText)).data;
      const pkg = {};
      for (const [field] of PKG) if (r.package?.[field] && !f.data.attributes?.[field]) pkg[field] = r.package[field].value;
      const prev = new Map((f.data.variants || []).map((v) => [v.value.toLowerCase(), v]));
      const next = {
        ...f.data,
        title: r.title,
        description: r.description,
        category: r.category?.id || r.categories?.[0]?.id || f.data.category,
        attributes: { ...f.data.attributes, ...r.attributes, ...pkg },
        skip_photos: [...new Set([...(f.data.skip_photos || []), ...(r.paperPhotos || [])])],
      };
      if (r.variants?.length > 1) {
        next.variants = r.variants.map((v) => ({ value: v.value, stock: prev.get(v.value.toLowerCase())?.stock || 0, price: prev.get(v.value.toLowerCase())?.price || 0, photos: v.photos }));
        next.variant_attribute = "COLOR";
      } else if (!f.data.stock && r.stock) {
        next.stock = r.stock;
      }
      const extra = { doubts: r.doubts, photoIssues: r.photoIssues, categories: r.categories, query: r.query, paperText: r.paperText, package: r.package, stock: r.stock, confidence: r.confidence };
      writeAi(id, extra);
      setAi(extra);
      let msg = `Ficha armada con ${r.photosRead} foto${r.photosRead === 1 ? "" : "s"}.`;
      if (r.mlError) msg += " No se pudo consultar Mercado Libre: elegí la categoría a mano.";
      if (r.doubts?.length) msg += ` Dejó ${r.doubts.length} duda${r.doubts.length === 1 ? "" : "s"} para revisar.`;
      toast.success(msg, { duration: 7000 });
      setDirty(true);
      setForm(next);
      const saved = await (async () => {
        try { const s = (await pubApi.save(id, next, f.version)).data.ficha; apply(s); return s; } catch (err) { toast.error(errorText(err, "No se pudo guardar")); return null; }
      })();
      if (saved) setStep(r.variants?.length > 1 ? "fotos" : "datos");
    } catch (err) {
      toast.error(errorText(err, "Claude no pudo leer las fotos"), { duration: 8000 });
    } finally {
      setBusy("");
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
  const onConfirm = async () => {
    setBusy("publish");
    try {
      const r = (await pubApi.publish(id, ficha.version)).data;
      setPreview(null);
      if (r.ok) toast.success(r.message || "¡Publicado!", { duration: 8000 });
      else toast.error(r.message || "No se pudo publicar todo: revisá abajo", { duration: 10000 });
      await load();
      setStep("revisar");
    } catch (err) {
      const problems = err?.response?.data?.problems;
      toast.error(problems?.length ? problems.join(" · ") : errorText(err, "No se pudo publicar"), { duration: 10000 });
      setPreview(null);
      await load();
    } finally {
      setBusy("");
    }
  };

  if (!ficha || !form || !step) return <AdminLayout title="Publicar producto"><p className="text-sm text-slate-500">Cargando…</p></AdminLayout>;
  const by = problemsByStep(ficha.problems);
  const locked = ["published", "partial", "uncertain", "publishing"].includes(ficha.state);
  const idx = STEPS.findIndex((s) => s.id === step);

  return (
    <AdminLayout title={ficha.sku}>
      <div className="max-w-5xl mx-auto space-y-4 pb-24">
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={async () => { if (!locked && dirty && !(await save())) return; navigate("/admin/publicador"); }} className="text-sm text-emerald-700 hover:underline">‹ Todos los productos</button>
          <span className="text-xs text-slate-500">{estadoText(ficha.state, ficha.problems.length)}</span>
        </div>
        <h1 className="text-lg font-bold text-slate-800">{form.title}</h1>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {STEPS.map((s, i) => {
            const n = s.id === "revisar" ? by.revisar.length : by[s.id].length;
            return (
              <button key={s.id} type="button" onClick={() => go(s.id)}
                className={`rounded-xl border px-3 py-2 text-left ${step === s.id ? "border-emerald-500 bg-emerald-50" : "border-slate-200 bg-white"}`}>
                <div className="text-sm font-semibold text-slate-800"><span className={`inline-flex w-5 h-5 mr-1 rounded-full items-center justify-center text-[11px] ${n ? "bg-slate-200" : "bg-emerald-500 text-white"}`}>{n ? i + 1 : "✓"}</span>{s.label}</div>
                <div className="text-[11px] text-slate-500">{faltanText(n)}</div>
              </button>
            );
          })}
        </div>

        {locked && step !== "revisar" && <p className="rounded-xl bg-slate-100 p-3 text-sm text-slate-600">Esta ficha ya se publicó: se puede mirar pero no cambiar. Los cambios se hacen desde el producto en la web o en Mercado Libre.</p>}
        <fieldset disabled={locked} className="min-w-0">
          {step === "fotos" && <StepFotos ficha={ficha} form={form} set={set} busy={busy} onOrder={onOrder} onRemove={onRemove} onAdd={onAdd} onSplit={onSplit} onManual={onManual} onRead={() => onRead()} notes={notes} setNotes={setNotes} aiAvailable={aiAvailable} />}
          {step === "datos" && <StepDatos ficha={ficha} form={form} set={set} setAttr={setAttr} cat={cat} ai={ai} similar={similar} busy={busy} onTitles={onTitles} titles={titles} onCategory={() => setCatOpen(true)} />}
          {step === "precio" && <StepPrecio ficha={ficha} form={form} set={set} setAttr={setAttr} ai={ai} fees={fees} webCategories={webCategories} />}
        </fieldset>
        {step === "revisar" && <StepRevisar ficha={ficha} form={form} cat={cat} onCheck={onCheck} onGo={go} onPublish={onPublish} busy={busy} />}

        <div className="fixed bottom-0 inset-x-0 lg:left-64 bg-white/95 border-t border-slate-200 p-3 flex items-center justify-between gap-2 z-30">
          <button type="button" disabled={idx === 0} onClick={() => go(STEPS[idx - 1].id)} className={`${btn} border border-slate-300 text-slate-700`}>‹ Atrás</button>
          <span className={`text-xs font-semibold px-2 py-1 rounded-full ${ficha.state === "published" ? "bg-emerald-100 text-emerald-800" : ["partial", "uncertain"].includes(ficha.state) ? "bg-red-100 text-red-700" : !ficha.problems.length ? "bg-blue-100 text-blue-800" : "bg-amber-100 text-amber-800"}`}>{estadoText(ficha.state, ficha.problems.length)}{dirty && !locked ? " · sin guardar" : ""}</span>
          {idx < STEPS.length - 1
            ? <button type="button" disabled={!!busy} onClick={() => go(STEPS[idx + 1].id)} className={`${btn} bg-emerald-500 text-white`}>{locked ? "Siguiente ›" : "Guardar y seguir ›"}</button>
            : <span />}
        </div>
      </div>
      {catOpen && <CategoryModal initialQuery={ai.query || (form.title.startsWith("Producto ") ? "" : form.title)}alternatives={ai.categories || []} current={form.category} onPick={onPickCategory} onClose={() => setCatOpen(false)} />}
      {preview && <PublishModal preview={preview} busy={busy === "publish"} onConfirm={onConfirm} onClose={() => setPreview(null)} />}
    </AdminLayout>
  );
}
