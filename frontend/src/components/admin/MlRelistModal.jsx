import { useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import { brandsIn, brandWarnings } from "../../utils/mlBrands";
import { formatPrice } from "../../utils/formatPrice";
import LoadErrorRetry from "./LoadErrorRetry";

// «Publicar de nuevo» una publicación que Mercado Libre cerró (11/12/2026). Pedido del dueño: Mercado Libre finalizó
// «Pack X20 Cables Usb 3 En 1» por propiedad intelectual (decía SAM y Samsung) y no hay botón para republicarla.
// Trae todo de la cerrada (backend: mlRelist.relistDraft) para corregir el título, la descripción, la marca y
// elegir las fotos; marca en rojo las marcas que siguen escritas (utils/mlBrands.js). Al confirmar, el servidor la
// prueba con Mercado Libre, la crea con la misma categoría y características y la deja vinculada con el mismo
// producto de la web (y compartiendo stock si la cerrada compartía).
//
// props: pool ({ id, listings }), onClose, onDone (después de publicar: recargar la lista).

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}
const input = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-normal";
// Siempre a la vista (además de las que tienen una marca escrita)
const MAIN_ATTRS = ["BRAND", "MODEL", "LINE"];

export default function MlRelistModal({ pool, onClose, onDone }) {
  const [draft, setDraft] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [tries, setTries] = useState(0);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(null);

  useEffect(() => {
    let alive = true;
    setLoadError("");
    setDraft(null);
    setForm(null);
    mlApi.relistDraft(pool.id)
      .then((res) => {
        if (!alive) return;
        const d = res.data.draft;
        setDraft(d);
        setForm({
          title: d.title, description: d.description,
          price: d.price != null ? String(d.price) : "", quantity: String(d.quantity ?? 1),
          picked: d.pictures.map((p) => p.id),
          attrs: Object.fromEntries(d.attributes.map((a) => [a.id, a.value])),
        });
      })
      .catch((err) => { if (alive) setLoadError(errorText(err, "No se pudo leer la publicación en Mercado Libre")); });
    return () => { alive = false; };
  }, [pool.id, tries]);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const togglePhoto = (id) => setForm((f) => ({ ...f, picked: f.picked.includes(id) ? f.picked.filter((x) => x !== id) : [...f.picked, id] }));
  const setAttr = (id, value) => setForm((f) => ({ ...f, attrs: { ...f.attrs, [id]: value } }));

  // Las características que se muestran arriba: marca, modelo, línea y las que decían una marca al abrir
  // (se fijan al abrir para que no se muevan mientras se escribe).
  const mainIds = useMemo(() => new Set((draft?.attributes || [])
    .filter((a) => MAIN_ATTRS.includes(a.id) || brandsIn(a.value).length)
    .map((a) => a.id)), [draft]);

  const warnings = useMemo(() => (form ? brandWarnings({
    title: form.title, description: form.description,
    attributes: draft.attributes.map((a) => ({ name: a.name, value: form.attrs[a.id] })),
  }) : []), [form, draft]);

  const close = done ? onDone : onClose;

  const submit = async () => {
    const title = form.title.trim();
    if (!title) { toast.error("Falta el título"); return; }
    if (title.length > draft.titleLimit) { toast.error(`El título tiene más de ${draft.titleLimit} letras`); return; }
    if (!form.picked.length) { toast.error("Elegí al menos una foto"); return; }
    if (form.picked.length > draft.photoLimit) { toast.error(`Mercado Libre admite hasta ${draft.photoLimit} fotos`); return; }
    if (warnings.length) {
      const list = warnings.map((w) => `${w.where}: ${w.brands.join(", ")}`).join("\n");
      if (!window.confirm(`Todavía aparecen marcas:\n\n${list}\n\nMercado Libre la puede volver a cerrar. ¿Publicar igual?`)) return;
    }
    // Solo las características que se cambiaron
    const attributes = {};
    for (const a of draft.attributes) if (form.attrs[a.id] !== a.value) attributes[a.id] = form.attrs[a.id].trim();
    // Las fotos en el orden de la publicación (la primera es la portada)
    const pictureIds = draft.pictures.map((p) => p.id).filter((id) => form.picked.includes(id));
    setBusy(true);
    setError("");
    try {
      const res = await mlApi.relist(pool.id, {
        title, description: form.description, price: form.price, quantity: parseInt(form.quantity, 10), pictureIds, attributes,
      });
      setDone(res.data);
      toast.success("Publicada de nuevo en Mercado Libre");
    } catch (err) {
      setError(errorText(err, "No se pudo publicar"));
    } finally {
      setBusy(false);
    }
  };

  // Una función que devuelve el campo, no un componente: un componente definido acá adentro se volvería a crear en
  // cada tecla y el campo perdería el foco (lo mismo que pasó en la ventana de Activar, 30/11/2026).
  const attrInput = (a) => (
    <label key={a.id} className="text-xs font-semibold text-slate-600">{a.name}
      <input value={form.attrs[a.id] ?? ""} onChange={(e) => setAttr(a.id, e.target.value)}
        className={`${input} mt-1 ${brandsIn(form.attrs[a.id]).length ? "border-red-400 bg-red-50" : ""}`} />
    </label>
  );
  const others = draft ? draft.attributes.filter((a) => !mainIds.has(a.id)) : [];
  const titleLong = form && form.title.trim().length > draft.titleLimit;

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-3 overflow-y-auto" onClick={busy ? undefined : close}>
      <div className="w-full max-w-2xl bg-white rounded-2xl shadow-xl p-4 sm:p-5 space-y-4 my-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-800">🔁 Publicar de nuevo</h2>
            <p className="text-xs text-slate-500">Mercado Libre la cerró y no se puede reactivar: se crea otra igual, con lo que corrijas acá.</p>
          </div>
          <button type="button" onClick={close} disabled={busy} className="p-2 rounded-lg hover:bg-slate-100 text-slate-500" title="Cerrar">✕</button>
        </div>

        {loadError && <LoadErrorRetry message={loadError} onRetry={() => setTries((n) => n + 1)} />}
        {!loadError && !form && <p className="text-sm text-slate-500">Leyendo la publicación en Mercado Libre…</p>}

        {done && (
          <div className="space-y-3">
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-3 text-sm text-emerald-900 space-y-1">
              <p className="font-semibold">Listo: quedó publicada {done.permalink
                ? <a href={done.permalink} target="_blank" rel="noopener noreferrer" className="underline">{done.itemId}</a>
                : done.itemId}</p>
              {done.linked && <p>Quedó vinculada con «{draft.linked?.name}»{done.active ? " y compartiendo stock: Mercado Libre va a mostrar el número de la web en un par de minutos." : " (sin activar, como estaba la cerrada)."}</p>}
              {done.linked && <p className="text-xs">La cerrada quedó desvinculada.</p>}
              <p className="text-xs">Mercado Libre puede tardar unos minutos en mostrarla.</p>
            </div>
            {done.warnings?.map((w) => (
              <div key={w} className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">{w}</div>
            ))}
            <div className="flex justify-end">
              <button type="button" onClick={onDone} className="px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700">Cerrar</button>
            </div>
          </div>
        )}

        {form && !done && (
          <>
            <div className="text-xs text-slate-500">
              La cerrada: {draft.permalink ? <a href={draft.permalink} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">{draft.itemId}</a> : draft.itemId}
              {draft.sku && <> · SKU {draft.sku}</>}
              {draft.price != null && <> · {formatPrice(draft.price, draft.currency)}</>}
            </div>
            {draft.warnings.map((w) => (
              <div key={w} className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">{w}</div>
            ))}

            {warnings.length > 0 ? (
              <div className="rounded-xl bg-red-50 border border-red-300 px-3 py-2 text-sm text-red-800" role="alert">
                <p className="font-semibold">Todavía aparecen marcas (Mercado Libre la cerró por eso):</p>
                <ul className="list-disc ml-5 text-xs mt-1">
                  {warnings.map((w) => <li key={w.where}>En {w.where}: <b>{w.brands.join(", ")}</b></li>)}
                </ul>
              </div>
            ) : (
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
                No se ven marcas en el texto. Fijate igual en las fotos.
              </div>
            )}

            <label className="block text-xs font-semibold text-slate-600">
              <span className="flex justify-between">Título <span className={titleLong ? "text-red-600" : "text-slate-400"}>{form.title.trim().length}/{draft.titleLimit}</span></span>
              <input value={form.title} onChange={(e) => set({ title: e.target.value })}
                className={`${input} mt-1 ${brandsIn(form.title).length || titleLong ? "border-red-400 bg-red-50" : ""}`} />
            </label>

            <div>
              <div className="text-xs font-semibold text-slate-600 mb-1">
                Fotos: {form.picked.length} de {draft.pictures.length} (tocá una para sacarla o ponerla)
              </div>
              <p className="text-[11px] text-slate-500 mb-1">Mercado Libre también mira las fotos: sacá las que tengan un logo o una marca.</p>
              <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
                {draft.pictures.map((p) => {
                  const on = form.picked.includes(p.id);
                  return (
                    <button key={p.id} type="button" onClick={() => togglePhoto(p.id)} aria-pressed={on} title={on ? "Sacar esta foto" : "Poner esta foto"}
                      className={`relative rounded-lg overflow-hidden border-2 aspect-square bg-white ${on ? "border-blue-500" : "border-transparent opacity-40"}`}>
                      <img src={p.url} alt="" className="w-full h-full object-contain" />
                      {!on && <span className="absolute inset-x-0 bottom-0 bg-slate-800/80 text-white text-[10px] font-semibold py-0.5">no va</span>}
                    </button>
                  );
                })}
              </div>
              {form.picked.length > draft.photoLimit && <p className="text-xs text-red-600 mt-1">Mercado Libre admite hasta {draft.photoLimit} fotos.</p>}
            </div>

            {draft.attributes.some((a) => mainIds.has(a.id)) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {draft.attributes.filter((a) => mainIds.has(a.id)).map(attrInput)}
              </div>
            )}
            {mainIds.has("BRAND") && <p className="text-[11px] text-slate-500 -mt-2">Si no es de una marca, en Marca poné «Genérica».</p>}

            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs font-semibold text-slate-600">Precio
                <input inputMode="decimal" value={form.price} onChange={(e) => set({ price: e.target.value })} className={`${input} mt-1`} />
              </label>
              <label className="text-xs font-semibold text-slate-600">Cantidad
                <input inputMode="numeric" value={form.quantity} onChange={(e) => set({ quantity: e.target.value })} className={`${input} mt-1`} />
              </label>
            </div>

            <label className="block text-xs font-semibold text-slate-600">Descripción
              <textarea rows={7} value={form.description} onChange={(e) => set({ description: e.target.value })}
                className={`${input} mt-1 ${brandsIn(form.description).length ? "border-red-400 bg-red-50" : ""}`} />
            </label>

            {others.length > 0 && (
              <details className="rounded-xl border border-slate-200 px-3 py-2">
                <summary className="text-xs font-semibold text-slate-600 cursor-pointer">Las demás características ({others.length}): van iguales que en la cerrada</summary>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
                  {others.map(attrInput)}
                </div>
              </details>
            )}

            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-600">
              {draft.linked
                ? <>Queda vinculada con <b>«{draft.linked.name}»</b>{draft.linked.unitsPerSale > 1 ? ` (pack: 1 venta = ${draft.linked.unitsPerSale} de la web)` : ""}{draft.linked.active ? " y compartiendo stock, como la cerrada: Mercado Libre va a mostrar el número de la web." : ", sin activar, como la cerrada."} La cerrada se desvincula.</>
                : <>La cerrada no estaba vinculada con un producto de la web: la nueva tampoco (la podés vincular después).</>}
              {" "}La categoría, el tipo de publicación, el envío y la garantía van iguales.
            </div>

            {error && <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700" role="alert">{error}</div>}

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-end gap-2">
              {busy && <span className="text-xs text-slate-500 sm:mr-auto">Probándola con Mercado Libre y publicando…</span>}
              <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Cancelar</button>
              <button type="button" onClick={submit} disabled={busy}
                className="px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50">
                {busy ? "Publicando…" : "Publicar de nuevo"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
