import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import AdminLayout from "../../components/AdminLayout";
import FileDropZone from "../../components/admin/FileDropZone";
import { productsApi, categoriesApi, suppliersApi, aiApi } from "../../services/api"; // getImageUrl no se usa en creación (sin imágenes previas)
import toast from "react-hot-toast";
import RichTextEditor from "../../components/RichTextEditor";
import ProductVariantsEditor from "../../components/admin/ProductVariantsEditor";
import TierEditor from "../../components/admin/TierEditor";
import WarehouseSupplierFields from "../../components/admin/WarehouseSupplierFields";
// Aplanado recursivo del árbol de categorías (ya no está topeado en dos niveles).
import { flattenTree, indentedLabel } from "../../utils/categoryTree";
import CostoSobrePrecioAviso from "../../components/admin/CostoSobrePrecioAviso";
import MlPublishLauncher from "../../components/admin/MlPublishLauncher";
// Recuadro "Cómo se ve en la tienda" con la miniatura de la tarjeta (debajo de los tildes)
import HighlightPreviewBox, { previewFromForm } from "../../components/admin/HighlightPreview";

const EMPTY_FORM = {
  name: "",
  description: "",
  cost: "",
  currency: "ARS",
  price: "",
  ivaRate: "21",
  salePrice: "",
  wholesalePrice: "",
  wholesaleSalePrice: "",
  minQuantity: "1",
  stock: "",
  stockUnlimited: false,
  stockBreak: "",
  priceTiers: [],
  wholesalePriceTiers: [],
  sku: "",
  youtubeUrl: "",
  weight: "",
  length: "",
  width: "",
  height: "",
  // Ubicación en depósito (solo admin): módulo + estante físico del artículo
  module: "",
  shelf: "",
  // Proveedor (solo admin): id del proveedor seleccionado (string para el <select>)
  supplierId: "",
  categoryIds: [],
  featured: false,
  // onSale: marca el producto para la sección "Ofertas" de la home
  onSale: false,
  hotSeller: false,
  uniqueDeal: false, // 🔥 Oportunidad única
  hotSellerThreshold: "",
  active: true,
  visibility: "AMBOS",
};

function nameToSku(name) {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .substring(0, 30);
}

export default function AdminProductCreate() {
  const navigate = useNavigate();
  const [form, setForm] = useState(EMPTY_FORM);
  const [categories, setCategories] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [newImages, setNewImages] = useState([]);
  const [newVideos, setNewVideos] = useState([]);
  const [saving, setSaving] = useState(false);
  const [savedProduct, setSavedProduct] = useState(null);
  const [mlOpen, setMlOpen] = useState(false); // "Publicar también en Mercado Libre" (01/12/2026)
  const fileInputRef = useRef();
  const videoInputRef = useRef();
  const priceBeforeEditRef = useRef({});

  // Mini-formulario "Crear categoría" inline
  const [showNewCatForm, setShowNewCatForm] = useState(false);
  const [newCatName, setNewCatName]         = useState("");
  const [newCatParentId, setNewCatParentId] = useState("");
  const [savingCat, setSavingCat]           = useState(false);

  useEffect(() => {
    categoriesApi.getAll().then((res) => setCategories(res.data));
    suppliersApi.getAll().then((res) => setSuppliers(res.data)).catch(() => {});
  }, []);

  // Antes: handleImageSelect(e) leía e.target.files del <input> nativo. Ahora recibe los archivos
  // del recuadro punteado (elegidos con el explorador o arrastrados), igual que en la edición de
  // productos. El recuadro ya resetea el input.
  const handleImageSelect = (list) => {
    const files = Array.from(list || []).filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) return;
    const total = newImages.length + files.length;
    // Acumula en vez de reemplazar; tope de 10 imágenes (lo que dice el label)
    setNewImages((prev) => [...prev, ...files].slice(0, 10));
    if (total > 10) toast.error("Máximo 10 imágenes — se agregaron hasta completar 10");
  };

  // ── Orden de las fotos ──────────────────────────────────────────────────────
  // Antes no se podían reordenar hasta después de crear el producto (solo se podía desde la
  // edición). Como la PRIMERA foto es la portada del catálogo y además la que analiza la IA,
  // había que crear el producto y volver a entrar solo para acomodarlas.
  // Solo se reordena newImages (los archivos que se van a subir): imagePreviews se deriva de ahí
  // con el efecto de más abajo, así que tocar las dos listas sería una segunda fuente de verdad.
  const [dragImgIdx, setDragImgIdx]         = useState(null);
  const [dragOverImgIdx, setDragOverImgIdx] = useState(null);

  const moveImage = (from, to) => {
    if (from == null || to == null || from === to) return;
    if (to < 0 || to >= newImages.length) return;
    const mover = (arr) => {
      const copia = [...arr];
      const [item] = copia.splice(from, 1);
      copia.splice(to, 0, item);
      return copia;
    };
    setNewImages((prev) => mover(prev));
  };

  // Videos: mismo patrón que las fotos pero con tope de 5 y validación de peso en el cliente.
  // El backend igual rechaza los que se pasen, pero avisar acá evita esperar una subida de
  // 100 MB para recién ahí enterarse de que no entraba.
  const MAX_VIDEO_MB = 100;
  const handleVideoSelect = (list) => {
    const files = Array.from(list || []);
    if (files.length === 0) return;
    const tooBig = files.filter((f) => f.size > MAX_VIDEO_MB * 1024 * 1024);
    if (tooBig.length > 0) {
      toast.error(`${tooBig.length === 1 ? "El video supera" : "Algunos videos superan"} los ${MAX_VIDEO_MB} MB y no se agregaron`);
    }
    const ok = files.filter((f) => f.size <= MAX_VIDEO_MB * 1024 * 1024);
    if (ok.length === 0) return;
    const total = newVideos.length + ok.length;
    setNewVideos((prev) => [...prev, ...ok].slice(0, 5));
    if (total > 5) toast.error("Máximo 5 videos — se agregaron hasta completar 5");
  };

  const removeVideoAt = (idx) => {
    setNewVideos((prev) => prev.filter((_, i) => i !== idx));
  };

  // ─── Asistente de IA (Gemini) ──────────────────────────────────────────────
  const [aiLoadingText, setAiLoadingText]     = useState(false);
  const [aiLoadingImages, setAiLoadingImages] = useState(false);
  const [aiImages, setAiImages]               = useState([]);          // dataURLs generadas
  const [aiAdded, setAiAdded]                 = useState(new Set());   // índices ya agregados

  // Previsualización de las fotos seleccionadas: object URLs que se revocan al cambiar la lista
  const [imagePreviews, setImagePreviews] = useState([]);
  useEffect(() => {
    const urls = newImages.map((f) => ({ url: URL.createObjectURL(f), name: f.name }));
    setImagePreviews(urls);
    return () => urls.forEach((u) => URL.revokeObjectURL(u.url));
  }, [newImages]);

  const removeImageAt = (idx) => {
    setNewImages((prev) => prev.filter((_, i) => i !== idx));
  };

  // Previsualización de los videos elegidos (object URLs, se revocan igual que las fotos)
  const [videoPreviews, setVideoPreviews] = useState([]);
  useEffect(() => {
    const urls = newVideos.map((f) => ({ url: URL.createObjectURL(f), name: f.name, size: f.size }));
    setVideoPreviews(urls);
    return () => urls.forEach((u) => URL.revokeObjectURL(u.url));
  }, [newVideos]);

  // Sugerir título, descripción, SKU, peso y medidas a partir de las fotos subidas.
  // Antes mandaba solo la primera foto (fd.append("image", newImages[0])) y no traía peso ni
  // medidas. Ahora van hasta 5 fotos: la etiqueta con las medidas suele estar en el dorso o el empaque.
  const handleAiSuggestText = async () => {
    if (!newImages[0]) { toast.error("Subí una foto del producto primero"); return; }
    setAiLoadingText(true);
    try {
      const fd = new FormData();
      newImages.slice(0, 5).forEach((img) => fd.append("images", img));
      const res = await aiApi.suggestText(fd);
      const d = res.data;
      // Peso y medidas: solo en los campos vacíos (no pisa lo que ya se cargó a mano) y solo si la IA
      // encontró el dato (en la foto o en la web). Lo que no encontró llega en null y queda vacío.
      const measureKeys = ["weight", "length", "width", "height"];
      const filled = measureKeys.filter((k) => d[k] != null && !String(form[k] ?? "").trim());
      setForm((f) => ({
        ...f,
        name:        (d.name || f.name || "").toUpperCase(),
        description: d.description || f.description,
        sku:         d.sku         || f.sku,
        ...Object.fromEntries(filled.map((k) => [k, String(d[k])])),
      }));
      if (filled.length > 0) {
        toast.success(`Datos sugeridos por IA ✨ · peso/medidas${d.measuresSource ? ` de: ${d.measuresSource}` : ""}. Revisalos.`, { duration: 6000 });
      } else {
        toast.success("Datos sugeridos por IA ✨");
      }
    } catch (err) {
      toast.error(err.response?.data?.error || "No se pudo sugerir con IA");
    } finally {
      setAiLoadingText(false);
    }
  };

  // Generar variantes de la foto (el admin elige cuáles agregar).
  const handleAiSuggestImages = async () => {
    const base = newImages[0];
    if (!base) { toast.error("Subí una foto del producto primero"); return; }
    setAiLoadingImages(true);
    setAiImages([]);
    setAiAdded(new Set());
    try {
      const fd = new FormData();
      fd.append("image", base);
      fd.append("count", "3");
      const res = await aiApi.suggestImages(fd);
      setAiImages(res.data.images || []);
      if (!(res.data.images || []).length) toast.error("La IA no devolvió imágenes");
    } catch (err) {
      toast.error(err.response?.data?.error || "No se pudieron generar imágenes");
    } finally {
      setAiLoadingImages(false);
    }
  };

  // dataURL → File, para que la foto generada se suba igual que las demás al guardar.
  const dataUrlToFile = (dataUrl, filename) => {
    const [meta, b64] = dataUrl.split(",");
    const mime = (meta.match(/data:(.*?);base64/) || [])[1] || "image/png";
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new File([arr], filename, { type: mime });
  };

  const addAiImage = (idx) => {
    if (aiAdded.has(idx)) return;
    const dataUrl = aiImages[idx];
    const ext = (dataUrl.match(/data:image\/(\w+)/) || [])[1] || "png";
    const file = dataUrlToFile(dataUrl, `ia-${Date.now()}-${idx}.${ext}`);
    setNewImages((prev) => [...prev, file]);
    setAiAdded((prev) => new Set(prev).add(idx));
    toast.success("Foto agregada");
  };

  const handleCreateCategory = async () => {
    if (!newCatName.trim()) return;
    setSavingCat(true);
    try {
      const payload = { name: newCatName.trim() };
      if (newCatParentId) payload.parentId = parseInt(newCatParentId);
      const res = await categoriesApi.create(payload);
      const created = res.data;
      const catsRes = await categoriesApi.getAll();
      setCategories(catsRes.data);
      setForm((f) => ({ ...f, categoryIds: [...f.categoryIds, created.id.toString()] }));
      setNewCatName("");
      setNewCatParentId("");
      setShowNewCatForm(false);
    } catch (err) {
      alert(err.response?.data?.error || "Error al crear la categoría");
    } finally {
      setSavingCat(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    // Según la visibilidad solo se muestran/validan los precios relevantes.
    const isMin = form.visibility === "AMBOS" || form.visibility === "MINORISTA";
    const isMay = form.visibility === "AMBOS" || form.visibility === "MAYORISTA";

    if (!form.name || !form.cost) {
      toast.error("Nombre y costo son requeridos");
      return;
    }
    if (isMin && !form.price) {
      toast.error("Falta el precio minorista");
      return;
    }
    if (isMay && !form.wholesalePrice) {
      toast.error("Falta el precio mayorista");
      return;
    }
    if (isMin && form.salePrice && Number(form.salePrice) >= Number(form.price)) {
      toast.error("El precio de oferta debe ser menor al precio normal");
      return;
    }
    if (isMay && form.wholesaleSalePrice && Number(form.wholesaleSalePrice) >= Number(form.wholesalePrice)) {
      toast.error("La oferta mayorista debe ser menor al precio mayorista");
      return;
    }

    // El precio oculto se rellena con el del otro tipo (price es obligatorio en la DB).
    // || → no pisa un valor ya cargado.
    const effPrice     = form.price || form.wholesalePrice;
    const effWholesale = form.wholesalePrice || form.price;

    setSaving(true);
    try {
      const formData = new FormData();
      formData.append("name", form.name.toUpperCase()); // título siempre en mayúsculas
      formData.append("description", form.description);
      formData.append("cost", form.cost);
      formData.append("currency", form.currency || "ARS");
      formData.append("price", effPrice);
      formData.append("ivaRate", form.ivaRate || "21");
      formData.append("salePrice", form.salePrice);
      formData.append("wholesalePrice", effWholesale);
      formData.append("wholesaleSalePrice", form.wholesaleSalePrice);
      formData.append("minQuantity", form.minQuantity || "1");
      formData.append("stock", form.stockUnlimited ? "0" : (form.stock || "0"));
      formData.append("stockUnlimited", form.stockUnlimited);
      formData.append("stockBreak", form.stockBreak || "");
      formData.append("sku", form.sku);
      formData.append("youtubeUrl", form.youtubeUrl);
      formData.append("weight", form.weight);
      formData.append("length", form.length);
      formData.append("width", form.width);
      formData.append("height", form.height);
      // Depósito + proveedor (solo admin)
      formData.append("module", form.module || "");
      formData.append("shelf", form.shelf || "");
      formData.append("supplierId", form.supplierId || "");
      formData.append("featured", form.featured);
      formData.append("onSale", form.onSale);
      formData.append("hotSeller", form.hotSeller);
      formData.append("uniqueDeal", form.uniqueDeal);
      if (form.hotSellerThreshold) formData.append("hotSellerThreshold", form.hotSellerThreshold);
      formData.append("active", form.active);
      formData.append("visibility", form.visibility || "AMBOS");
      formData.append("priceTiers", JSON.stringify(form.priceTiers));
      formData.append("wholesalePriceTiers", JSON.stringify(form.wholesalePriceTiers || []));
      form.categoryIds.forEach((id) => formData.append("categoryIds", id));
      newImages.forEach((file) => formData.append("images", file));
      newVideos.forEach((file) => formData.append("videos", file));

      const res = await productsApi.create(formData);
      toast.success("Producto creado. Ahora podés agregar variantes.");
      setSavedProduct(res.data);
    } catch (err) {
      const msg = err.response?.data?.error || "Error al guardar el producto";
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  // Reinicia el formulario para cargar OTRO producto sin volver al listado.
  const startNewProduct = () => {
    setSavedProduct(null);
    setMlOpen(false);
    setForm(EMPTY_FORM);
    setNewImages([]);
    setAiImages([]);
    setAiAdded(new Set());
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // ─── Vista post-creación: editor de variantes ────────────────────────────
  if (savedProduct) {
    return (
      <AdminLayout>
        <div className="max-w-5xl mx-auto">
          {/* En celular va en columna: título arriba y los dos botones abajo, a lo ancho. Antes era
              una sola fila y en pantalla angosta el título se aplastaba y "Ir al listado" quedaba
              cortado afuera de la pantalla. */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div className="w-10 h-10 shrink-0 rounded-full bg-green-100 flex items-center justify-center">
                <svg className="w-5 h-5 text-green-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <div className="min-w-0">
                <h1 className="text-2xl font-bold text-slate-800">¡Producto creado!</h1>
                <p className="text-sm text-slate-500 break-words">{savedProduct.name} — podés agregar variantes ahora o hacerlo después</p>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 sm:shrink-0">
              {/* Pedido del cliente: "+ Nuevo producto" en verde (igual que en el listado) e
                  "Ir al listado" en gris. Antes estaban al revés. */}
              <button
                onClick={startNewProduct}
                className="btn-primary whitespace-nowrap"
              >
                + Nuevo producto
              </button>
              <button
                onClick={() => navigate("/admin/productos")}
                className="btn-secondary whitespace-nowrap"
              >
                Ir al listado →
              </button>
            </div>
          </div>
          {/* Publicar también en Mercado Libre (01/12/2026, pedido del dueño: crearlo una vez y que salga en
              la web y en Mercado Libre). Primero se fija si ya está publicado allá: si está, se vincula. */}
          <div className="mb-4 rounded-2xl border border-yellow-300 bg-yellow-50 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="text-sm text-slate-700">
              <b>🤝 ¿Lo publicamos también en Mercado Libre?</b>
              <span className="block text-xs text-slate-500 mt-0.5">Si tiene colores, cargalos primero acá abajo: en Mercado Libre va una publicación por color. Si ya está publicado allá, se vincula en vez de publicar otro.</span>
            </div>
            <button type="button" onClick={() => setMlOpen(true)}
              className="px-4 py-2 rounded-xl bg-yellow-400 hover:bg-yellow-500 text-slate-900 text-sm font-semibold whitespace-nowrap">
              Publicar en Mercado Libre
            </button>
          </div>
          {mlOpen && <MlPublishLauncher productId={savedProduct.id} name={savedProduct.name} onClose={() => setMlOpen(false)} />}
          <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6">
            <ProductVariantsEditor productId={savedProduct.id} basePrice={savedProduct.price} baseWholesalePrice={savedProduct.wholesalePrice} baseCurrency={savedProduct.currency || "ARS"} productImages={savedProduct.images || []} productVideos={savedProduct.videos || []} suppliers={suppliers} />
          </div>
        </div>
      </AdminLayout>
    );
  }

  return (
    <AdminLayout>
      <div className="max-w-5xl mx-auto">
        {/* Encabezado */}
        <div className="flex items-center gap-3 mb-6">
          <button
            onClick={() => navigate("/admin/productos")}
            className="p-2 rounded-lg hover:bg-slate-100 text-slate-500 transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          <div>
            <h1 className="text-2xl font-bold text-slate-800">Nuevo producto</h1>
            <p className="text-sm text-slate-500">Completá los datos para crear el producto</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6 space-y-5">

          {/* Nombre + SKU en la misma fila */}
          <div className="grid grid-cols-[2fr_1fr] gap-3">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Título *</label>
              <input
                type="text"
                value={form.name}
                onChange={(e) => {
                  // Pasar a mayúsculas preservando la posición del cursor (si no, salta al final).
                  const el = e.target;
                  const s = el.selectionStart, en = el.selectionEnd;
                  setForm((f) => ({ ...f, name: el.value.toUpperCase() }));
                  requestAnimationFrame(() => { try { el.setSelectionRange(s, en); } catch (_) {} });
                }}
                className="input"
                required
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">SKU</label>
              <input
                type="text"
                value={form.sku}
                onChange={(e) => setForm({ ...form, sku: e.target.value })}
                placeholder={form.name ? nameToSku(form.name) : "Código interno del producto"}
                className="input"
              />
            </div>
          </div>

          {/* Video de YouTube */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Video de YouTube</label>
            <input
              type="url"
              value={form.youtubeUrl}
              onChange={(e) => setForm({ ...form, youtubeUrl: e.target.value })}
              placeholder="https://www.youtube.com/watch?v=..."
              className="input"
            />
          </div>

          {/* Peso y dimensiones */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">Peso y dimensiones</label>
            <div className="grid grid-cols-4 gap-3">
              {[
                { label: "Peso", key: "weight", unit: "kg" },
                { label: "Largo", key: "length", unit: "cm" },
                { label: "Ancho", key: "width", unit: "cm" },
                { label: "Alto", key: "height", unit: "cm" },
              ].map(({ label, key, unit }) => (
                <div key={key}>
                  <label className="block text-xs text-slate-500 mb-1">{label}</label>
                  <div className="flex items-center border border-slate-300 rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-blue-400">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={form[key]}
                      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                      placeholder="—"
                      className="flex-1 px-3 py-2 text-sm focus:outline-none w-0"
                    />
                    <span className="px-2 py-2 bg-slate-50 text-slate-400 text-xs border-l border-slate-300">{unit}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Depósito y proveedor (solo admin) */}
          <WarehouseSupplierFields
            form={form}
            setForm={setForm}
            suppliers={suppliers}
            setSuppliers={setSuppliers}
          />

          {/* Descripción — editor rich text */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Descripción</label>
            <RichTextEditor
              value={form.description}
              onChange={(html) => setForm((f) => ({ ...f, description: html }))}
            />
          </div>

          {/* Visible para — MOVIDO ACÁ (encima de costo/precios) a pedido del cliente:
              define qué precios se muestran abajo (minorista / mayorista). */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">Visible para</label>
            <div className="grid grid-cols-3 gap-2 sm:gap-3">
              {[
                { value: "AMBOS", label: "Todos", icon: "👥" },
                { value: "MINORISTA", label: "Minorista", icon: "🛒" },
                { value: "MAYORISTA", label: "Mayorista", icon: "🏭" },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setForm({ ...form, visibility: opt.value })}
                  className={`flex items-center justify-center gap-1.5 px-2 sm:px-4 py-2 rounded-xl border-2 text-xs sm:text-sm font-medium transition-colors ${
                    form.visibility === opt.value
                      ? "border-blue-500 bg-blue-50 text-blue-700"
                      : "border-slate-200 text-slate-600 hover:border-slate-300"
                  }`}
                >
                  <span>{opt.icon}</span>
                  <span className="truncate">{opt.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Costo + Moneda + Alícuota IVA: apilados en mobile, en la misma fila desde sm */}
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-3 items-end">
            <div>
              <label className="block text-xs font-bold text-slate-500 uppercase tracking-wide mb-1">
                Costo * <span className="normal-case font-normal text-slate-400">— solo visible para el admin</span>
              </label>
              <div className="flex items-center border border-slate-300 rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-blue-400 h-9">
                <span className="px-3 py-2 bg-slate-50 text-slate-400 text-sm border-r border-slate-300">
                  {form.currency === "USD" ? "USD" : "$"}
                </span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={form.cost}
                  onChange={(e) => setForm({ ...form, cost: e.target.value })}
                  placeholder="0.00"
                  required
                  className="flex-1 px-3 py-2 text-sm focus:outline-none"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-500 uppercase tracking-wide mb-1">Moneda</label>
              <div className="flex gap-2">
                {[{ value: "ARS", label: "ARS" }, { value: "USD", label: "USD" }].map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      const hasPrices = [form.cost, form.price, form.salePrice, form.wholesalePrice, form.wholesaleSalePrice].some((v) => v);
                      if (opt.value !== form.currency && hasPrices) {
                        toast("Cambiaste la moneda — los precios no se convierten automáticamente, revisalos.", { icon: "⚠️" });
                      }
                      setForm({ ...form, currency: opt.value });
                    }}
                    className={`px-3 h-9 rounded-lg border-2 text-sm font-semibold transition-colors whitespace-nowrap ${
                      form.currency === opt.value
                        ? "border-blue-500 bg-blue-50 text-blue-700"
                        : "border-slate-200 text-slate-600 hover:border-slate-300"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-500 uppercase tracking-wide mb-1">IVA</label>
              <div className="flex gap-2">
                {[{ value: "21", label: "21%" }, { value: "10.5", label: "10,5%" }].map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setForm({ ...form, ivaRate: opt.value })}
                    className={`px-3 h-9 rounded-lg border-2 text-sm font-semibold transition-colors whitespace-nowrap ${
                      form.ivaRate === opt.value
                        ? "border-blue-500 bg-blue-50 text-blue-700"
                        : "border-slate-200 text-slate-600 hover:border-slate-300"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Precios — solo se muestran los relevantes según "Visible para" (arriba) */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: "Precio minorista", key: "price", required: true, group: "min" },
              { label: "Oferta minorista", key: "salePrice", group: "min" },
              { label: "Precio mayorista", key: "wholesalePrice", required: true, group: "may" },
              { label: "Oferta mayorista", key: "wholesaleSalePrice", group: "may" },
            ].filter((f) =>
              (f.group === "min" && (form.visibility === "AMBOS" || form.visibility === "MINORISTA")) ||
              (f.group === "may" && (form.visibility === "AMBOS" || form.visibility === "MAYORISTA"))
            ).map(({ label, key, required }) => (
              <div key={key}>
                <label className="block text-xs font-bold text-slate-500 uppercase tracking-wide mb-1">
                  {label}{required && " *"}
                </label>
                <div className="flex items-center border border-slate-300 rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-blue-400">
                  <span className="px-2 py-2 bg-slate-50 text-slate-400 text-sm border-r border-slate-300">
                    {form.currency === "USD" ? "USD" : "$"}
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={form[key]}
                    onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                    onFocus={() => {
                      if (key === "price" || key === "wholesalePrice") {
                        priceBeforeEditRef.current[key] = form[key];
                      }
                    }}
                    onBlur={() => {
                      if (key === "price") {
                        const oldPrice = parseFloat(priceBeforeEditRef.current.price);
                        const newPrice = parseFloat(form.price);
                        if (oldPrice > 0 && newPrice > 0 && !isNaN(oldPrice) && !isNaN(newPrice) && oldPrice !== newPrice && form.priceTiers.length > 0) {
                          const ratio = newPrice / oldPrice;
                          setForm((f) => ({
                            ...f,
                            priceTiers: f.priceTiers.map((t) => ({
                              ...t,
                              price: t.price ? String(Math.round(parseFloat(t.price) * ratio * 100) / 100) : t.price,
                            })),
                          }));
                        }
                      }
                      if (key === "wholesalePrice") {
                        const oldPrice = parseFloat(priceBeforeEditRef.current.wholesalePrice);
                        const newPrice = parseFloat(form.wholesalePrice);
                        if (oldPrice > 0 && newPrice > 0 && !isNaN(oldPrice) && !isNaN(newPrice) && oldPrice !== newPrice && form.wholesalePriceTiers.length > 0) {
                          const ratio = newPrice / oldPrice;
                          setForm((f) => ({
                            ...f,
                            wholesalePriceTiers: f.wholesalePriceTiers.map((t) => ({
                              ...t,
                              price: t.price ? String(Math.round(parseFloat(t.price) * ratio * 100) / 100) : t.price,
                            })),
                          }));
                        }
                      }
                    }}
                    placeholder="—"
                    required={required}
                    className="flex-1 px-2 py-2 text-sm focus:outline-none w-0"
                  />
                </div>
              </div>
            ))}
          </div>

          {/* Aviso si el costo supera algún precio de venta (26/11/2026, ver utils/costCheck.js) */}
          <CostoSobrePrecioAviso
            cost={form.cost}
            currency={form.currency}
            prices={[
              ...(form.visibility !== "MAYORISTA" ? [{ label: "Precio minorista", value: form.price }, { label: "Oferta minorista", value: form.salePrice }] : []),
              ...(form.visibility !== "MINORISTA" ? [{ label: "Precio mayorista", value: form.wholesalePrice }, { label: "Oferta mayorista", value: form.wholesaleSalePrice }] : []),
            ]}
          />

          {/* Stock — 1 columna en mobile chico, 3 desde sm para que no queden cramped */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Stock</label>
              {form.stockUnlimited ? (
                <div className="input bg-slate-50 text-slate-400 flex items-center">∞ Ilimitado</div>
              ) : (
                <input
                  type="number"
                  min="0"
                  value={form.stock}
                  onChange={(e) => setForm({ ...form, stock: e.target.value })}
                  className="input"
                />
              )}
              <label className="flex items-center gap-2 mt-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.stockUnlimited}
                  onChange={(e) => setForm({ ...form, stockUnlimited: e.target.checked })}
                  className="w-4 h-4 accent-blue-600"
                />
                <span className="text-xs text-slate-500">Stock ilimitado</span>
              </label>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Quiebre de stock</label>
              <input
                type="number"
                min="0"
                value={form.stockBreak}
                onChange={(e) => setForm({ ...form, stockBreak: e.target.value })}
                placeholder="—"
                className="input"
              />
              <p className="text-xs text-slate-400 mt-1">Alerta cuando el stock llega a este número</p>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Cantidad mínima</label>
              <input
                type="number"
                min="1"
                value={form.minQuantity}
                onChange={(e) => setForm({ ...form, minQuantity: e.target.value })}
                className="input"
              />
            </div>
          </div>

          {/* Descuentos por cantidad — solo el tipo visible según "Visible para" */}
          {(form.visibility === "AMBOS" || form.visibility === "MINORISTA") && (
            <TierEditor
              label="Descuentos por cantidad — Minoristas"
              tiers={form.priceTiers}
              fieldKey="priceTiers"
              setForm={setForm}
            />
          )}
          {(form.visibility === "AMBOS" || form.visibility === "MAYORISTA") && (
            <TierEditor
              label="Descuentos por cantidad — Mayoristas"
              tiers={form.wholesalePriceTiers}
              fieldKey="wholesalePriceTiers"
              setForm={setForm}
            />
          )}

          {/* Categorías */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">
              Categorías
              {form.categoryIds.length > 0 && (
                <span className="ml-2 text-xs font-normal text-blue-600">
                  {form.categoryIds.length} seleccionada{form.categoryIds.length > 1 ? "s" : ""}
                </span>
              )}
            </label>
            <div className="border border-slate-200 rounded-lg max-h-40 overflow-y-auto divide-y divide-slate-100">
              {/* Antes se aplanaba a mano bajando un solo nivel (padre + c.children), así que las
                  categorías de tercer nivel en adelante no aparecían y no se les podía asignar un
                  producto. flattenTree baja hasta el fondo y devuelve el `depth` para la sangría. */}
              {flattenTree(categories).map((opt) => {
                const checked = form.categoryIds.includes(opt.id.toString());
                return (
                  <label
                    key={opt.id}
                    className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-slate-50"
                    style={{ paddingLeft: `${12 + opt.depth * 16}px` }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        const sid = opt.id.toString();
                        setForm((f) => ({
                          ...f,
                          categoryIds: checked
                            ? f.categoryIds.filter((id) => id !== sid)
                            : [...f.categoryIds, sid],
                        }));
                      }}
                      className="rounded border-slate-300 text-blue-600"
                    />
                    <span className="text-sm text-slate-700">
                      {opt.depth > 0 && <span className="text-blue-400 mr-1">↳</span>}
                      {opt.name}
                    </span>
                  </label>
                );
              })}
            </div>

            {/* Mini-form para crear una categoría nueva sin salir del form */}
            {!showNewCatForm ? (
              <button
                type="button"
                onClick={() => setShowNewCatForm(true)}
                className="mt-2 text-xs text-blue-600 hover:underline flex items-center gap-1"
              >
                + Crear nueva categoría
              </button>
            ) : (
              <div className="mt-2 border border-blue-200 rounded-lg p-3 bg-blue-50 space-y-2">
                <p className="text-xs font-semibold text-blue-700">Nueva categoría</p>
                <input
                  type="text"
                  placeholder="Nombre de la categoría"
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  autoFocus
                />
                <select
                  value={newCatParentId}
                  onChange={(e) => setNewCatParentId(e.target.value)}
                  className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Sin categoría padre (raíz)</option>
                  {/* Antes: categories.map(...) — solo raíces, porque no se podía anidar más de un
                      nivel. Ahora cualquier categoría sirve de padre. */}
                  {flattenTree(categories).map((c) => (
                    <option key={c.id} value={c.id}>{indentedLabel(c)}</option>
                  ))}
                </select>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleCreateCategory}
                    disabled={savingCat || !newCatName.trim()}
                    className="text-xs bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg font-semibold"
                  >
                    {savingCat ? "Creando..." : "Crear"}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setShowNewCatForm(false); setNewCatName(""); setNewCatParentId(""); }}
                    className="text-xs text-slate-500 hover:text-slate-700 px-3 py-1.5 rounded-lg border border-slate-200 bg-white"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Opciones */}
          <div className="flex flex-wrap gap-6">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.featured}
                onChange={(e) => setForm({ ...form, featured: e.target.checked })}
                className="w-4 h-4 accent-blue-600"
              />
              <span className="text-sm font-medium text-slate-700">⭐ Destacado en Home</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.onSale}
                onChange={(e) => setForm({ ...form, onSale: e.target.checked })}
                className="w-4 h-4 accent-orange-500"
              />
              <span className="text-sm font-medium text-slate-700">🔥 Oferta en Home</span>
            </label>
            {/* Más vendido con threshold */}
            <div className={`flex flex-col gap-2 px-3 py-2.5 rounded-xl border-2 transition-colors ${form.hotSeller ? "border-red-300 bg-red-50" : "border-slate-200 bg-white"}`}>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.hotSeller}
                  onChange={(e) => setForm({ ...form, hotSeller: e.target.checked })}
                  className="w-4 h-4 accent-red-500"
                />
                <span className="text-sm font-semibold text-slate-700">🔥 Más vendido</span>
              </label>
              {/* Input de threshold: si se define, el backend auto-activa hotSeller cuando totalSold >= threshold */}
              <div className="flex items-center gap-2 pl-6">
                <span className="text-xs text-slate-500 whitespace-nowrap">Auto-activar desde</span>
                <div className="flex items-center border border-slate-300 rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-red-400 bg-white">
                  <input
                    type="number"
                    min="1"
                    value={form.hotSellerThreshold}
                    onChange={(e) => setForm({ ...form, hotSellerThreshold: e.target.value })}
                    placeholder="—"
                    className="w-16 px-2 py-1 text-sm focus:outline-none text-center"
                  />
                  <span className="px-2 py-1 text-xs text-slate-400 border-l border-slate-200 bg-slate-50">unid.</span>
                </div>
                {form.hotSellerThreshold && (
                  <button
                    type="button"
                    onClick={() => setForm({ ...form, hotSellerThreshold: "" })}
                    className="text-slate-400 hover:text-slate-600 text-sm leading-none"
                  >✕</button>
                )}
              </div>
              {form.hotSellerThreshold && (
                <p className="text-xs text-red-500 pl-6">
                  🔥 se activa al llegar a {form.hotSellerThreshold}+ unidades vendidas
                </p>
              )}
            </div>
            {/* Oportunidad única: en la tienda la tarjeta se ve negra y roja con fuego (gana sobre los otros tildes) */}
            <label
              className={`flex items-center gap-2 cursor-pointer px-3 py-2.5 rounded-xl border-2 transition-colors ${form.uniqueDeal ? "border-red-600 bg-slate-900 text-white" : "border-slate-200 bg-white"}`}
              title="La tarjeta del producto en la tienda se ve en negro y rojo con fuego"
            >
              <input
                type="checkbox"
                checked={form.uniqueDeal}
                onChange={(e) => setForm({ ...form, uniqueDeal: e.target.checked })}
                className="w-4 h-4 accent-red-600"
              />
              <span className={`text-sm font-semibold ${form.uniqueDeal ? "text-white" : "text-slate-700"}`}>🔥 Oportunidad única</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.active}
                onChange={(e) => setForm({ ...form, active: e.target.checked })}
                className="w-4 h-4 accent-blue-600"
              />
              <span className="text-sm font-medium text-slate-700">Activo (visible en tienda)</span>
            </label>
          </div>

          {/* Qué tarjeta va a tener en la tienda y por qué (tildes + categorías con tarjeta), con la
              miniatura real. La foto es la vista previa de la primera elegida (todavía sin subir). */}
          <HighlightPreviewBox
            product={previewFromForm({ form, categories })}
            imagePath={imagePreviews[0]?.url || null}
          />

          {/* (El bloque "Visible para" se movió arriba, encima de Costo/Precios, a pedido del cliente.) */}

          {/* Imágenes */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">
              Imágenes (máx. 10, 5MB c/u)
            </label>
            {/* Antes: <input type="file"> con el botón gris "Elegir archivos". Ahora el mismo
                recuadro para arrastrar que ya tenía la edición de productos. */}
            <FileDropZone
              inputRef={fileInputRef}
              accept="image/*"
              onFiles={handleImageSelect}
              tone="blue"
              icon="add_photo_alternate"
              title="Arrastrá las fotos acá o hacé clic para elegirlas"
              hint="JPG, PNG o WEBP · hasta 10 fotos de 5 MB"
            />
            {/* Miniaturas de las fotos seleccionadas (incluye las agregadas por IA) */}
            {imagePreviews.length > 0 && (
              <>
                <div className="mt-3 grid grid-cols-3 sm:grid-cols-5 gap-2">
                  {imagePreviews.map((img, idx) => (
                    <div
                      key={idx}
                      // Arrastrar para reordenar (en compu). preventDefault en dragOver es
                      // obligatorio para que el navegador habilite el drop.
                      draggable
                      onDragStart={() => setDragImgIdx(idx)}
                      onDragOver={(e) => { e.preventDefault(); setDragOverImgIdx(idx); }}
                      onDragLeave={() => setDragOverImgIdx((cur) => (cur === idx ? null : cur))}
                      onDrop={(e) => {
                        e.preventDefault();
                        moveImage(dragImgIdx, idx);
                        setDragImgIdx(null);
                        setDragOverImgIdx(null);
                      }}
                      onDragEnd={() => { setDragImgIdx(null); setDragOverImgIdx(null); }}
                      className={`select-none cursor-grab active:cursor-grabbing transition-all ${
                        dragImgIdx === idx ? "opacity-40" : ""
                      } ${dragOverImgIdx === idx && dragImgIdx !== idx ? "scale-105" : ""}`}
                      title="Arrastrá para cambiar el orden"
                    >
                      <div className={`relative group aspect-square rounded-lg overflow-hidden border bg-slate-50 ${
                        dragOverImgIdx === idx && dragImgIdx !== idx ? "border-blue-500 ring-2 ring-blue-500" : "border-slate-200"
                      }`}>
                        {/* pointer-events-none: sin esto el navegador arrastra la imagen sola en
                            vez del contenedor que tiene la lógica de reordenar. */}
                        <img src={img.url} alt={img.name} className="w-full h-full object-cover pointer-events-none" />
                        {idx === 0 && (
                          <span className="absolute top-1 left-1 text-[9px] font-bold px-1.5 py-0.5 rounded bg-blue-600 text-white shadow pointer-events-none">Principal</span>
                        )}
                        <button
                          type="button"
                          onClick={() => removeImageAt(idx)}
                          title="Quitar"
                          className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/60 hover:bg-red-600 text-white text-xs leading-none flex items-center justify-center sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
                        >
                          ✕
                        </button>
                      </div>

                      {/* Flechas: en el celular el arrastre de HTML5 no funciona (los gestos
                          táctiles no disparan dragstart), así que siempre hay una alternativa. */}
                      {imagePreviews.length > 1 && (
                        <div className="flex justify-center gap-1 mt-1">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveImage(idx, idx - 1)}
                            className="w-8 h-6 flex items-center justify-center rounded border border-slate-200 bg-white text-slate-600 text-xs hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed"
                            title="Mover a la izquierda"
                          >‹</button>
                          <button
                            type="button"
                            disabled={idx === imagePreviews.length - 1}
                            onClick={() => moveImage(idx, idx + 1)}
                            className="w-8 h-6 flex items-center justify-center rounded border border-slate-200 bg-white text-slate-600 text-xs hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed"
                            title="Mover a la derecha"
                          >›</button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                <p className="text-xs text-slate-500 mt-1.5">
                  {newImages.length} imagen{newImages.length > 1 ? "es" : ""} · arrastralas (o usá ‹ ›) para cambiar el orden.
                  La <strong>principal</strong> es la portada del catálogo y la que usa la IA.
                </p>
              </>
            )}

            {/* Videos — van a un campo aparte de las fotos: se muestran solo en la galería
                del producto, nunca como miniatura en el catálogo, carrito ni pedidos. */}
            <div className="mt-4">
              <label className="block text-sm font-medium text-slate-700 mb-2">
                Videos (máx. 5, 100MB c/u · MP4, WEBM o MOV)
              </label>
              <FileDropZone
                inputRef={videoInputRef}
                accept="video/mp4,video/webm,video/quicktime"
                onFiles={handleVideoSelect}
                tone="violet"
                icon="video_call"
                title="Arrastrá los videos acá o hacé clic para elegirlos"
                hint="MP4, WEBM o MOV · hasta 5 videos de 100 MB"
              />
              {videoPreviews.length > 0 && (
                <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {videoPreviews.map((vid, idx) => (
                    <div key={idx} className="relative group rounded-lg overflow-hidden border border-slate-200 bg-slate-900">
                      <video src={vid.url} className="w-full aspect-video object-cover" muted playsInline preload="metadata" />
                      <button
                        type="button"
                        onClick={() => removeVideoAt(idx)}
                        title="Quitar"
                        className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/60 hover:bg-red-600 text-white text-xs leading-none flex items-center justify-center sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
                      >
                        ✕
                      </button>
                      <p className="px-1.5 py-1 text-[10px] text-white/80 truncate bg-black/40">
                        {vid.name} · {(vid.size / (1024 * 1024)).toFixed(1)} MB
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* ── Asistente de IA (Gemini) ── */}
            <div className="mt-4 rounded-2xl border border-violet-200 dark:border-violet-900/50 bg-gradient-to-br from-violet-50 to-fuchsia-50 dark:from-violet-950/40 dark:to-fuchsia-950/30 p-4 sm:p-5 shadow-sm">
              <div className="flex items-center gap-2.5 mb-3">
                <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-violet-500 to-fuchsia-500 flex items-center justify-center text-white text-lg shadow-sm shrink-0">✨</div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 leading-tight">Asistente de IA</h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-tight">Completá los datos a partir de la foto principal</p>
                </div>
              </div>

              {newImages.length === 0 ? (
                <div className="text-xs text-slate-500 dark:text-slate-300 bg-white/70 dark:bg-slate-800/60 border border-violet-100 dark:border-violet-900/40 rounded-xl px-3 py-2.5">
                  📷 Subí una foto del producto arriba para habilitar las sugerencias.
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {/* Autocompletar texto */}
                  <button
                    type="button"
                    onClick={handleAiSuggestText}
                    disabled={aiLoadingText}
                    className="group flex items-center gap-3 rounded-xl bg-white dark:bg-slate-800 border border-violet-200 dark:border-violet-900/50 hover:border-violet-400 hover:shadow-md disabled:opacity-60 disabled:hover:shadow-none px-3.5 py-3 text-left transition-all"
                  >
                    <span className="w-9 h-9 rounded-lg bg-violet-100 dark:bg-violet-500/20 text-violet-600 dark:text-violet-300 flex items-center justify-center text-lg shrink-0">
                      {aiLoadingText
                        ? <span className="animate-spin rounded-full h-4 w-4 border-2 border-violet-500 border-t-transparent" />
                        : "📝"}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-slate-800 dark:text-slate-100">Autocompletar datos</span>
                      {/* Antes: "Título, descripción y SKU · gratis" */}
                      <span className="block text-[11px] text-emerald-600 dark:text-emerald-400">Título, descripción, SKU, peso y medidas</span>
                    </span>
                  </button>

                  {/* Generar fotos */}
                  <button
                    type="button"
                    onClick={handleAiSuggestImages}
                    disabled={aiLoadingImages}
                    className="group flex items-center gap-3 rounded-xl bg-white dark:bg-slate-800 border border-violet-200 dark:border-violet-900/50 hover:border-violet-400 hover:shadow-md disabled:opacity-60 disabled:hover:shadow-none px-3.5 py-3 text-left transition-all"
                  >
                    <span className="w-9 h-9 rounded-lg bg-fuchsia-100 dark:bg-fuchsia-500/20 text-fuchsia-600 dark:text-fuchsia-300 flex items-center justify-center text-lg shrink-0">
                      {aiLoadingImages
                        ? <span className="animate-spin rounded-full h-4 w-4 border-2 border-fuchsia-500 border-t-transparent" />
                        : "🖼️"}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-slate-800 dark:text-slate-100">Generar fotos similares</span>
                      <span className="block text-[11px] text-amber-600 dark:text-amber-400">Requiere plan pago de Gemini</span>
                    </span>
                  </button>
                </div>
              )}

              {aiLoadingImages && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-2.5 flex items-center gap-1.5">
                  <span className="animate-spin rounded-full h-3 w-3 border-2 border-fuchsia-500 border-t-transparent" />
                  Generando imágenes… puede tardar unos segundos.
                </p>
              )}

              {aiImages.length > 0 && (
                <div className="mt-3">
                  <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">
                    Tocá las que quieras agregar (elegí solo las que se parezcan al producto real):
                  </p>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {aiImages.map((src, idx) => {
                      const added = aiAdded.has(idx);
                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => addAiImage(idx)}
                          disabled={added}
                          className={`relative aspect-square rounded-lg overflow-hidden border-2 transition-colors ${added ? "border-green-500 ring-2 ring-green-200" : "border-slate-200 hover:border-violet-400"}`}
                        >
                          <img src={src} alt="" className="w-full h-full object-cover" />
                          <span className={`absolute bottom-1 right-1 text-[10px] font-bold px-1.5 py-0.5 rounded ${added ? "bg-green-500 text-white" : "bg-black/60 text-white"}`}>
                            {added ? "✓ Agregada" : "+ Agregar"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                    ⚠️ Imágenes generadas por IA. Revisá que representen fielmente el producto antes de publicar.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Botones */}
          <div className="flex gap-3 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => navigate("/admin/productos")}
              className="btn-secondary flex-1"
            >
              Cancelar
            </button>
            <button type="submit" disabled={saving} className="btn-primary flex-1">
              {saving ? (
                <span className="flex items-center justify-center gap-2">
                  <span className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />
                  Guardando...
                </span>
              ) : (
                "Crear producto"
              )}
            </button>
          </div>
        </form>
      </div>
    </AdminLayout>
  );
}
