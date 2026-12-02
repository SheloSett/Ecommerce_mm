import { useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import { PACKAGE_FIELDS, measureNumber, packageRoundingHint, parsePrice, publishPayload, feeText } from "../../utils/mlTexts";

// "Publicar en Mercado Libre" (desde "En la página y no en Mercado Libre"). La IA arma el borrador con
// lo que ya está en la página; la persona lo revisa, pone el precio de Mercado Libre (se ve la
// comisión) y confirma. Al publicar queda vinculada y compartiendo stock. Ver
// backend/src/services/ml/mlPublish.js.

const TITLE_LIMIT = 60;
// Antes: 10. Mercado Libre admite 10 y la última es siempre la placa de IGWT (01/12/2026, ver
// mlPublishRules.PRODUCT_PHOTOS): quedan 9 para el producto.
const PHOTO_LIMIT = 9;

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}

function Section({ title, children, hint }) {
  return (
    <div className="space-y-2">
      <div>
        <div className="text-xs font-semibold text-slate-500 uppercase">{title}</div>
        {hint && <div className="text-xs text-slate-400">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

const input = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm";

function formFrom(d) {
  const own = { ...d.own };
  for (const f of PACKAGE_FIELDS) own[f.id] = measureNumber(d.own[f.id]);
  return {
    category: d.category?.id || "",
    title: d.title,
    description: d.description,
    price: "",
    variantAttribute: d.variantAttribute || "",
    own,
    attributes: d.attributes.map((a) => ({ ...a })),
    units: d.units.map((u) => ({ ...u, qty: u.unlimited ? "" : u.qty })),
    photos: d.photos.map((p) => ({ ...p })),
    checks: { facts: false, photos: false, package: false },
  };
}

export default function MlPublishModal({ product, onClose, onDone }) {
  const [draft, setDraft] = useState(null);
  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [fees, setFees] = useState(null);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState([]);
  const [result, setResult] = useState(null);
  const [catQuery, setCatQuery] = useState("");
  const [catFound, setCatFound] = useState([]);

  const load = async (category = null) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await mlApi.publishDraft(product.productId, category);
      setDraft(res.data.draft);
      setForm(formFrom(res.data.draft));
      setProblems([]);
    } catch (err) {
      setLoadError(errorText(err, "No se pudo preparar la publicación"));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  // Comisión de Mercado Libre para el precio escrito (un rato después de dejar de escribir).
  const price = form ? parsePrice(form.price) : null;
  useEffect(() => {
    setFees(null);
    if (!price || !form?.category) return undefined;
    const t = setTimeout(() => {
      mlApi.publishFees(price, form.category).then((res) => setFees(res.data)).catch(() => setFees(null));
    }, 500);
    return () => clearTimeout(t);
  }, [price, form?.category]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const q = catQuery.trim();
    if (q.length < 3) { setCatFound([]); return undefined; }
    const t = setTimeout(() => {
      mlApi.publishCategories(q).then((res) => setCatFound(res.data.categories || [])).catch(() => setCatFound([]));
    }, 400);
    return () => clearTimeout(t);
  }, [catQuery]);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const setOwn = (id, value) => setForm((f) => ({ ...f, own: { ...f.own, [id]: value } }));
  const setAttr = (id, value) => setForm((f) => ({ ...f, attributes: f.attributes.map((a) => (a.id === id ? { ...a, value } : a)) }));
  const setUnit = (variantId, patch) => setForm((f) => ({ ...f, units: f.units.map((u) => (u.variantId === variantId ? { ...u, ...patch } : u)) }));
  const togglePhoto = (url) => setForm((f) => {
    const selected = f.photos.filter((p) => p.selected).length;
    return { ...f, photos: f.photos.map((p) => (p.url === url ? { ...p, selected: p.selected ? false : selected < PHOTO_LIMIT } : p)) };
  });

  const changeCategory = (id) => {
    if (!id || id === form.category) return;
    if (!window.confirm("Cambiar la categoría vuelve a armar el borrador (se pierden los cambios). ¿Seguir?")) return;
    setCatQuery("");
    setCatFound([]);
    load(id);
  };

  const multi = draft ? draft.units.length > 1 || !!draft.units[0]?.value : false;
  const variationOptions = useMemo(() => {
    if (!draft) return [];
    const list = draft.attributes.filter((a) => a.variation).map((a) => ({ id: a.id, name: a.name }));
    if (!list.some((a) => a.id === "COLOR")) list.unshift({ id: "COLOR", name: "Color" });
    return list;
  }, [draft]);

  const submit = async () => {
    const payload = publishPayload(form);
    if (!payload.price) { toast.error("Escribí el precio de Mercado Libre"); return; }
    setBusy(true);
    setProblems([]);
    try {
      const res = await mlApi.publish(product.productId, payload);
      setResult(res.data);
      onDone?.();
    } catch (err) {
      if (!err?.response) {
        // Sin respuesta (corte o demora): el servidor puede haber publicado igual.
        setProblems(["No llegó la respuesta del servidor: puede que se haya publicado igual. Cerrá esta ventana y fijate en la lista (y en Mercado Libre) antes de volver a probar."]);
        onDone?.();
        return;
      }
      const list = err.response.data?.problems;
      setProblems(Array.isArray(list) && list.length ? list : [errorText(err, "No se pudo publicar")]);
    } finally {
      setBusy(false);
    }
  };

  const selectedPhotos = form ? form.photos.filter((p) => p.selected).length : 0;

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-2 sm:p-4 backdrop-blur-sm"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col">
        <div className="flex items-start justify-between gap-4 p-4 sm:p-5 border-b border-slate-100">
          <div className="min-w-0">
            <h3 className="text-lg font-bold text-slate-900">Publicar en Mercado Libre</h3>
            <p className="text-sm text-slate-500 truncate">{product.name}</p>
          </div>
          <button type="button" disabled={busy} onClick={onClose} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
        </div>

        <div className="p-4 sm:p-5 overflow-y-auto space-y-5">
          {loading && (
            <div className="text-sm text-slate-500 space-y-1">
              <p>Preparando la publicación con la IA…</p>
              <p className="text-xs text-slate-400">Lee el producto y sus fotos, y busca la categoría en Mercado Libre. Puede tardar un minuto.</p>
            </div>
          )}
          {loadError && !loading && (
            <div className="space-y-3">
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{loadError}</div>
              <button type="button" onClick={() => load(form?.category || null)} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50">Probar de nuevo</button>
            </div>
          )}

          {result && (
            <div className="space-y-3">
              <div className={`rounded-xl border px-3 py-2 text-sm ${result.error ? "bg-amber-50 border-amber-200 text-amber-800" : "bg-emerald-50 border-emerald-200 text-emerald-800"}`}>
                {result.error || (result.items.length === 1 ? "¡Publicada!" : `¡Publicadas las ${result.items.length}!`)}
              </div>
              {result.items.map((it) => (
                <div key={it.itemId} className="text-sm border-b border-slate-100 pb-2">
                  <div className="font-medium text-slate-800">
                    {it.permalink ? <a href={it.permalink} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">{it.itemId}</a> : it.itemId}
                    {it.value ? ` · ${it.value}` : ""}
                  </div>
                  <div className="text-xs text-slate-500">
                    {it.active
                      ? (result.mode === "ACTIVO" ? "Vinculada y compartiendo stock con la página." : "Vinculada y activada: el stock se empieza a compartir cuando el modo de Mercado Libre esté en Activo.")
                      : it.linked ? "Vinculada (falta activar desde Publicaciones)." : "Sin vincular todavía."}
                  </div>
                </div>
              ))}
              {result.warnings?.length > 0 && (
                <ul className="list-disc pl-5 text-xs text-amber-700 space-y-1">{result.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
              )}
              <button type="button" onClick={onClose} className="w-full px-4 py-2 rounded-xl bg-slate-800 text-white text-sm font-semibold">Cerrar</button>
            </div>
          )}

          {form && draft && !loading && !result && (
            <>
              {draft.doubts.length > 0 && (
                <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800 space-y-1">
                  <div className="font-semibold">Revisá esto antes de publicar:</div>
                  <ul className="list-disc pl-5 space-y-0.5">{draft.doubts.map((d) => <li key={d}>{d}</li>)}</ul>
                </div>
              )}

              <Section title="Categoría" hint={draft.category?.path || null}>
                <select value={form.category} onChange={(e) => changeCategory(e.target.value)} className={input}>
                  {!form.category && <option value="">Elegí una categoría</option>}
                  {draft.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <input value={catQuery} onChange={(e) => setCatQuery(e.target.value)} placeholder="¿No es esa? Buscá otra con otras palabras…" className={input} />
                {catFound.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {catFound.map((c) => (
                      <button key={c.id} type="button" onClick={() => changeCategory(c.id)}
                        className="px-3 py-1 rounded-full border border-slate-300 text-xs text-slate-700 hover:bg-slate-50">{c.name}</button>
                    ))}
                  </div>
                )}
              </Section>

              <Section title="Título">
                <input value={form.title} maxLength={TITLE_LIMIT} onChange={(e) => set({ title: e.target.value })} className={input} />
                <div className="text-xs text-slate-400 text-right">{form.title.length} / {TITLE_LIMIT}</div>
              </Section>

              <Section title="Precio en Mercado Libre" hint={`En la página: ${draft.currency === "USD" ? "USD " : "$"}${Number(draft.webPrice || 0).toLocaleString("es-AR")}`}>
                <input value={form.price} inputMode="decimal" placeholder="Por ejemplo 32.999" onChange={(e) => set({ price: e.target.value })} className={input} />
                {form.price && !price && <div className="text-xs text-red-600">Escribí un precio válido.</div>}
                {fees && <div className="text-xs text-slate-600">{feeText(fees)}</div>}
              </Section>

              {multi && (
                <Section title="Variantes" hint="Cada una se publica aparte, con el mismo título: Mercado Libre las muestra juntas.">
                  {!draft.variantAttribute && (
                    <select value={form.variantAttribute} onChange={(e) => set({ variantAttribute: e.target.value })} className={input}>
                      <option value="">¿Qué característica de Mercado Libre las separa?</option>
                      {variationOptions.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  )}
                  {form.units.map((u) => (
                    <label key={u.variantId ?? "unico"} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={u.include} disabled={!!u.published} onChange={(e) => setUnit(u.variantId, { include: e.target.checked })} />
                      <span className="flex-1">{u.value || "Único"}{u.published && <span className="text-xs text-amber-700"> · ya publicada, falta vincular</span>}</span>
                      {u.unlimited
                        ? <input value={u.qty} inputMode="numeric" placeholder="Stock" onChange={(e) => setUnit(u.variantId, { qty: e.target.value })} className="w-20 rounded-lg border border-slate-300 px-2 py-1 text-sm" />
                        : <span className="text-xs text-slate-500">stock {u.qty}</span>}
                    </label>
                  ))}
                </Section>
              )}
              {!multi && form.units[0]?.unlimited && (
                <Section title="Stock para Mercado Libre" hint="En la página es ilimitado: escribí cuántas publicar.">
                  <input value={form.units[0].qty} inputMode="numeric" onChange={(e) => setUnit(form.units[0].variantId, { qty: e.target.value })} className={input} />
                </Section>
              )}

              <Section title={`Fotos (${selectedPhotos} de ${PHOTO_LIMIT})`} hint="Tocá una foto para sacarla o ponerla.">
                <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
                  {form.photos.map((p) => (
                    <button key={p.url} type="button" onClick={() => togglePhoto(p.url)} title={p.issue || ""}
                      className={`relative rounded-lg overflow-hidden border-2 aspect-square ${p.selected ? "border-blue-500" : "border-transparent opacity-40"}`}>
                      <img src={p.url} alt="" className="w-full h-full object-cover" />
                      {p.issue && <span className="absolute bottom-0 inset-x-0 bg-amber-500 text-white text-[10px] leading-tight px-1">revisar</span>}
                    </button>
                  ))}
                  {/* La placa de IGWT: va siempre al final, no se saca */}
                  {draft.trustPhoto && (
                    <div className="relative rounded-lg overflow-hidden border-2 border-emerald-500 aspect-square" title="Va siempre al final de la publicación">
                      <img src={draft.trustPhoto} alt="Placa de IGWT Store" className="w-full h-full object-cover" />
                      <span className="absolute bottom-0 inset-x-0 bg-emerald-600 text-white text-[10px] leading-tight px-1">siempre al final</span>
                    </div>
                  )}
                </div>
                {form.photos.map((p, i) => (p.issue ? (
                  <div key={p.url} className="text-xs text-amber-700">Foto {i + 1}: {p.issue}{p.selected ? "" : " (quedó afuera)"}</div>
                ) : null))}
              </Section>

              <Section title="Características">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="text-xs text-slate-600">Marca *<input value={form.own.BRAND} onChange={(e) => setOwn("BRAND", e.target.value)} className={input} /></label>
                  <label className="text-xs text-slate-600">Modelo *<input value={form.own.MODEL} onChange={(e) => setOwn("MODEL", e.target.value)} className={input} /></label>
                  <label className="text-xs text-slate-600 sm:col-span-2">Código de barras (si tiene)<input value={form.own.GTIN || ""} inputMode="numeric" onChange={(e) => setOwn("GTIN", e.target.value)} className={input} /></label>
                  {form.attributes.filter((a) => !(multi && a.id === (form.variantAttribute || "COLOR"))).map((a) => (
                    <label key={a.id} className="text-xs text-slate-600">
                      {a.name}{a.required ? " *" : ""}
                      {a.values.length > 0 ? (
                        <select value={a.value} onChange={(e) => setAttr(a.id, e.target.value)} className={input}>
                          <option value="">—</option>
                          {a.values.map((v) => <option key={v} value={v}>{v}</option>)}
                        </select>
                      ) : (
                        <input value={a.value} onChange={(e) => setAttr(a.id, e.target.value)} className={input} />
                      )}
                    </label>
                  ))}
                </div>
                <div className="text-xs text-slate-400">Fijos: producto nuevo · IVA 21 % · impuesto interno 0 % · Clásica, con retiro en persona y sin envío gratis.</div>
              </Section>

              <Section title="Paquete" hint="El producto embalado: la página tiene las medidas del producto y ya se les sumó el margen (2 cm de largo y ancho, 1 cm de alto).">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {PACKAGE_FIELDS.map((f) => (
                    <label key={f.id} className="text-xs text-slate-600">{f.label} ({f.unit})
                      <input value={form.own[f.id]} inputMode="decimal" onChange={(e) => setOwn(f.id, e.target.value)} className={input} />
                      {packageRoundingHint(form.own[f.id], f.unit)}
                    </label>
                  ))}
                </div>
              </Section>

              <Section title="Descripción" hint="Empieza con el membrete de IGWTStore y termina con ¿POR QUÉ COMPRARNOS?: no los borres.">
                <textarea value={form.description} rows={12} onChange={(e) => set({ description: e.target.value })} className={`${input} font-mono text-xs`} />
              </Section>

              <Section title="Antes de publicar">
                {[["facts", "Revisé que los datos son del producto real"], ["photos", "Las fotos son del producto y no tienen logos, textos ni datos de contacto"], ["package", "Las medidas y el peso del paquete están bien"]].map(([key, label]) => (
                  <label key={key} className="flex items-start gap-2 text-sm text-slate-700">
                    <input type="checkbox" className="mt-1" checked={form.checks[key]} onChange={(e) => set({ checks: { ...form.checks, [key]: e.target.checked } })} />
                    {label}
                  </label>
                ))}
              </Section>

              {problems.length > 0 && (
                <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
                  <ul className="list-disc pl-5 space-y-0.5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
                </div>
              )}

              <button type="button" disabled={busy} onClick={submit}
                className="w-full px-4 py-2.5 rounded-xl bg-yellow-400 hover:bg-yellow-500 text-slate-900 text-sm font-bold disabled:opacity-50">
                {busy ? "Publicando…" : "Publicar en Mercado Libre"}
              </button>
              <p className="text-xs text-slate-400 text-center">Primero se prueba en Mercado Libre sin crear nada: si algo no le gusta, no se publica ninguna.</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
