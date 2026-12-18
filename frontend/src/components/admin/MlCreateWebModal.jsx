import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { mlApi, productsApi, categoriesApi, suppliersApi } from "../../services/api";
import MoneyInput from "./MoneyInput";
import WebCategoryChecklist from "./WebCategoryChecklist";
import { plainToHtml } from "../../utils/plainToHtml";
import { formatPrice } from "../../utils/formatPrice";

// "Crear en la web" para una publicación de Mercado Libre que no está en la página (01/12/2026). Pedido del
// dueño: que los dos canales queden parejos, siempre avisándole. Trae de Mercado Libre nombre, descripción
// (sin el membrete ni el cierre de la casa), fotos, precio, stock y SKU (backend: mlToWeb.webDraft); el admin
// completa el costo y los precios de la web, elige categoría y fotos, y confirma. Se crea con el alta de
// siempre (POST /api/products, con las fotos bajadas por /api/ml/image) y queda vinculado con su
// publicación (sin activar: el stock se empieza a compartir desde Productos → Mercado Libre).
//
// props: pool ({ id, listings }), onClose, onDone(product).

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}
const input = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm";

export default function MlCreateWebModal({ pool, onClose, onDone }) {
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState(null);
  const [categories, setCategories] = useState([]);
  // Antes: si fallaba, la lista quedaba en «Sin categoría» sin avisar (18/12/2026: dice que falló y deja reintentar)
  const [categoriesStatus, setCategoriesStatus] = useState("loading");
  const [categoriesRetry, setCategoriesRetry] = useState(0);
  const [suppliers, setSuppliers] = useState([]);
  const [suppliersStatus, setSuppliersStatus] = useState("loading");
  const [suppliersRetry, setSuppliersRetry] = useState(0);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");

  useEffect(() => {
    let alive = true;
    mlApi.webDraft(pool.id)
      .then((res) => {
        if (!alive) return;
        const d = res.data.draft;
        setDraft(d);
        setForm({
          name: d.name, description: d.description, sku: d.sku || "", currency: d.currency || "ARS",
          // La plata como número (MoneyInput, 18/12/2026). Antes era el texto: «102999,99» con coma daba «Falta el
          // costo» y «10.000» se mandaba como 10.
          cost: 0, price: Number(d.price) || 0, wholesalePrice: 0,
          // Varias categorías (18/12/2026, antes una sola: categoryId)
          stock: String(d.qty ?? 0), visibility: "AMBOS", active: true, categoryIds: [], supplierId: "",
          photos: d.photos.map((url) => ({ url, selected: true })),
        });
      })
      .catch((err) => { if (alive) setError(errorText(err, "No se pudo leer la publicación")); });
    return () => { alive = false; };
  }, [pool.id]);

  useEffect(() => {
    let alive = true;
    setCategoriesStatus("loading");
    categoriesApi.getAll()
      .then((res) => { if (alive) { setCategories(res.data || []); setCategoriesStatus("ready"); } })
      .catch(() => { if (alive) setCategoriesStatus("error"); });
    return () => { alive = false; };
  }, [categoriesRetry]);

  useEffect(() => {
    let alive = true;
    setSuppliersStatus("loading");
    suppliersApi.getAll()
      .then((res) => {
        if (!alive) return;
        setSuppliers(res.data || []);
        setSuppliersStatus("ready");
      })
      .catch(() => { if (alive) setSuppliersStatus("error"); });
    return () => { alive = false; };
  }, [suppliersRetry]);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const togglePhoto = (url) => setForm((f) => ({ ...f, photos: f.photos.map((p) => (p.url === url ? { ...p, selected: !p.selected } : p)) }));

  const isMin = form && form.visibility !== "MAYORISTA";
  const isMay = form && form.visibility !== "MINORISTA";

  const submit = async () => {
    if (!form.name.trim()) { toast.error("Falta el nombre"); return; }
    if (!(Number(form.cost) > 0)) { toast.error("Falta el costo"); return; }
    if (isMin && !(Number(form.price) > 0)) { toast.error("Falta el precio minorista de la web"); return; }
    if (isMay && !(Number(form.wholesalePrice) > 0)) { toast.error("Falta el precio mayorista de la web"); return; }
    const chosen = form.photos.filter((p) => p.selected);
    if (!chosen.length) { toast.error("Elegí al menos una foto"); return; }
    setBusy(true);
    try {
      // 1. Las fotos: se bajan de Mercado Libre por el servidor y se suben con el alta de siempre
      setStep("Bajando las fotos de Mercado Libre…");
      const files = [];
      for (let i = 0; i < chosen.length; i++) {
        const res = await mlApi.imageBlob(chosen[i].url);
        const blob = res.data;
        const ext = (blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg");
        files.push(new File([blob], `ml-${draft.itemId}-${i + 1}.${ext}`, { type: blob.type }));
      }
      // 2. El producto, igual que en Nuevo producto (el precio oculto se completa con el del otro tipo)
      setStep("Creando el producto en la web…");
      const price = form.price || form.wholesalePrice;
      const wholesale = form.wholesalePrice || form.price;
      const fd = new FormData();
      fd.append("name", form.name.trim().toUpperCase());
      fd.append("description", plainToHtml(form.description));
      fd.append("cost", String(form.cost));
      fd.append("currency", form.currency);
      fd.append("price", String(price));
      fd.append("ivaRate", "21");
      fd.append("wholesalePrice", String(wholesale));
      fd.append("minQuantity", "1");
      fd.append("stock", String(Math.max(0, parseInt(form.stock, 10) || 0)));
      fd.append("stockUnlimited", "false");
      fd.append("sku", form.sku.trim());
      fd.append("supplierId", form.supplierId);
      fd.append("visibility", form.visibility);
      fd.append("active", String(form.active));
      fd.append("priceTiers", "[]");
      fd.append("wholesalePriceTiers", "[]");
      form.categoryIds.forEach((id) => fd.append("categoryIds", String(id)));
      files.forEach((f) => fd.append("images", f));
      const created = await productsApi.create(fd);
      const product = created.data;
      // 3. Vincularlo con su publicación (no cambia ningún stock)
      setStep("Vinculándolo con su publicación…");
      try {
        await mlApi.link(pool.id, product.id, null);
        toast.success("Creado en la web y vinculado con su publicación de Mercado Libre");
      } catch (err) {
        toast.error(`Se creó en la web, pero no se pudo vincular: ${errorText(err, "probá con Vincular")}`);
      }
      onDone?.(product);
    } catch (err) {
      toast.error(errorText(err, "No se pudo crear el producto en la web"));
    } finally {
      setBusy(false);
      setStep("");
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-3 overflow-y-auto" onClick={busy ? undefined : onClose}>
      <div className="w-full max-w-2xl bg-white rounded-2xl shadow-xl p-4 sm:p-5 space-y-4 my-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-800">🌐 Crear en la web</h2>
            <p className="text-xs text-slate-500">Está en Mercado Libre y no en la página. Revisá los datos, completá el costo y los precios de la web, y confirmá.</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="p-2 rounded-lg hover:bg-slate-100 text-slate-500" title="Cerrar">✕</button>
        </div>

        {error && <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        {!error && !form && <p className="text-sm text-slate-500">Leyendo la publicación en Mercado Libre…</p>}

        {form && (
          <>
            <div className="text-xs text-slate-500">
              Publicación {draft.permalink ? <a href={draft.permalink} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">{draft.itemId}</a> : draft.itemId}
              {draft.price != null && <> · en Mercado Libre: <b>{formatPrice(draft.price, draft.currency)}</b></>} · stock {draft.qty}
            </div>
            {draft.warnings.map((w) => (
              <div key={w} className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">{w}</div>
            ))}

            <label className="block text-xs font-semibold text-slate-600">Nombre en la web
              <input value={form.name} onChange={(e) => set({ name: e.target.value })} className={`${input} mt-1 uppercase`} />
            </label>

            <div>
              <div className="text-xs font-semibold text-slate-600 mb-1">Fotos (tocá una para sacarla o ponerla)</div>
              <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
                {form.photos.map((p) => (
                  <button key={p.url} type="button" onClick={() => togglePhoto(p.url)}
                    className={`rounded-lg overflow-hidden border-2 aspect-square ${p.selected ? "border-blue-500" : "border-transparent opacity-40"}`}>
                    <img src={p.url} alt="" className="w-full h-full object-cover" />
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <label className="text-xs font-semibold text-slate-600">Costo *
                <MoneyInput value={form.cost} onChange={(cost) => set({ cost })} className={`${input} mt-1`} />
              </label>
              {isMin && (
                <label className="text-xs font-semibold text-slate-600">Precio minorista *
                  <MoneyInput value={form.price} onChange={(price) => set({ price })} className={`${input} mt-1`} />
                </label>
              )}
              {isMay && (
                <label className="text-xs font-semibold text-slate-600">Precio mayorista *
                  <MoneyInput value={form.wholesalePrice} onChange={(wholesalePrice) => set({ wholesalePrice })} className={`${input} mt-1`} />
                </label>
              )}
              <label className="text-xs font-semibold text-slate-600">Stock
                <input inputMode="numeric" value={form.stock} onChange={(e) => set({ stock: e.target.value })} className={`${input} mt-1`} />
              </label>
            </div>
            <p className="text-[11px] text-slate-500 -mt-2">El precio minorista viene con el de Mercado Libre, que suele incluir la comisión: ajustalo para la web.</p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="text-xs font-semibold text-slate-600">SKU
                <input value={form.sku} onChange={(e) => set({ sku: e.target.value })} className={`${input} mt-1`} />
              </label>
              <label className="text-xs font-semibold text-slate-600">Quién lo ve
                <select value={form.visibility} onChange={(e) => set({ visibility: e.target.value })} className={`${input} mt-1`}>
                  <option value="AMBOS">Minoristas y mayoristas</option>
                  <option value="MINORISTA">Solo minoristas</option>
                  <option value="MAYORISTA">Solo mayoristas</option>
                </select>
              </label>
              {/* Antes un desplegable con una sola (el dueño: «no deja seleccionar múltiples categorías», 18/12/2026) */}
              <WebCategoryChecklist tree={categories} value={form.categoryIds} status={categoriesStatus} disabled={busy}
                onRetry={() => setCategoriesRetry((n) => n + 1)} onChange={(categoryIds) => set({ categoryIds })} />
              <div>
                <label className="block text-xs font-semibold text-slate-600">Proveedor
                  <select value={form.supplierId} disabled={busy || suppliersStatus !== "ready"}
                    onChange={(e) => set({ supplierId: e.target.value })} className={`${input} mt-1 font-normal bg-white disabled:bg-slate-100`}>
                    <option value="">{suppliersStatus === "loading" ? "Cargando proveedores…" : suppliersStatus === "error" ? "No se pudieron cargar" : "Sin proveedor"}</option>
                    {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
                {suppliersStatus === "error" && <button type="button" onClick={() => setSuppliersRetry((n) => n + 1)} className="mt-1 text-xs text-blue-700 underline">Volver a cargar proveedores</button>}
                <p className="mt-1 text-[11px] text-slate-500">Opcional · solo visible para el equipo de la tienda.</p>
              </div>
            </div>

            <label className="block text-xs font-semibold text-slate-600">Descripción (sin el membrete ni el cierre de Mercado Libre)
              <textarea rows={8} value={form.description} onChange={(e) => set({ description: e.target.value })} className={`${input} mt-1 font-normal`} />
            </label>

            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" checked={form.active} onChange={(e) => set({ active: e.target.checked })} className="w-4 h-4" />
              Mostrarlo en la tienda (si lo destildás, queda oculto en la web)
            </label>

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-end gap-2">
              {busy && <span className="text-xs text-slate-500 sm:mr-auto">{step}</span>}
              <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Cancelar</button>
              <button type="button" onClick={submit} disabled={busy}
                className="px-4 py-2 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50">
                {busy ? "Creando…" : "Crear en la web y vincular"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
