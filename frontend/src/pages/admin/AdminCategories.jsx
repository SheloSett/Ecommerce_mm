import { useState, useEffect } from "react";
import AdminLayout from "../../components/AdminLayout";
import CategoryCard, { CARD_STYLES } from "../../components/CategoryCard";
import IconPicker from "../../components/admin/IconPicker";
import LoadErrorRetry from "../../components/admin/LoadErrorRetry";
// Miniatura de la tarjeta de la tienda (la misma ProductCard, sin poder tocarla)
import { ProductCardPreview } from "../../components/admin/HighlightPreview";
import { categoriesApi, productsApi, getImageUrl } from "../../services/api";
// La jerarquía ya no está topeada en dos niveles: aplanar el árbol para la tabla y calcular qué
// ramas hay que excluir del selector de padre necesitan recursión. Ver utils/categoryTree.js.
import { flattenTree, indentedLabel, findBySlug, slugsInBranch } from "../../utils/categoryTree";
import toast from "react-hot-toast";

// Tarjeta llamativa que la categoría les pone a todos sus productos en la tienda (utils/productHighlight.js).
// key "" = ninguna (cada producto según sus tildes). active: cómo se ve el botón elegido.
const PRODUCT_HIGHLIGHT_OPTIONS = [
  { key: "",           label: "La de cada producto", active: "border-blue-600 bg-blue-600 text-white" },
  { key: "uniqueDeal", label: "🔥 Oportunidad única", active: "border-red-600 bg-slate-900 text-white" },
  { key: "hotSeller",  label: "🔥 Más vendido",       active: "border-orange-600 bg-orange-600 text-white" },
  { key: "onSale",     label: "⚡ Oferta",            active: "border-pink-700 bg-pink-700 text-white" },
  { key: "featured",   label: "★ Destacado",          active: "border-blue-900 bg-blue-900 text-amber-300" },
];

const formatPrice = (n) =>
  new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(n ?? 0);

// Badge del conteo: si hay productos, es un botón clickeable (abre el modal con la lista).
function CountBadge({ count, onClick }) {
  if (!count) return <span className="text-slate-400 text-xs">0</span>;
  return (
    <button
      onClick={onClick}
      title="Ver productos vinculados"
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-semibold transition-colors"
    >
      {count}
      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    </button>
  );
}

export default function AdminCategories() {
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editingCat, setEditingCat] = useState(null);
  const [name, setName] = useState("");
  // parentId: null = categoría raíz; número = subcategoría del padre seleccionado
  const [parentId, setParentId] = useState("");
  // hidden: los productos de esta categoría no se mezclan en el listado general del catálogo
  const [hidden, setHidden] = useState(false);
  // Apariencia de la tarjeta en el Home (ver CategoryCard.jsx)
  const [cardStyle, setCardStyle] = useState("normal");
  const [featured, setFeatured] = useState(false);
  // productHighlight: con qué tarjeta llamativa se ven en la tienda todos sus productos ("" = la de cada uno)
  const [productHighlight, setProductHighlight] = useState("");
  const [badgeText, setBadgeText] = useState("");
  const [ribbonText, setRibbonText] = useState("");
  // Regla automática (categoría inteligente): "" = sin regla
  const [icon, setIcon] = useState("");
  const [ruleType, setRuleType] = useState("");
  const [ruleValue, setRuleValue] = useState("");
  const [saving, setSaving] = useState(false);

  // Producto para la miniatura de "Tarjeta de sus productos en la tienda": uno real de la categoría que
  // se está editando (el primero con foto). Sin categoría todavía (o sin productos) → uno de ejemplo.
  const [sampleProduct, setSampleProduct] = useState(null);
  useEffect(() => {
    setSampleProduct(null);
    if (!showModal || !editingCat?.slug) return undefined;
    let alive = true;
    productsApi.getAllAdmin({ category: editingCat.slug, exactCategory: true, limit: 30 })
      .then((res) => {
        if (!alive) return;
        const list = res.data.products || [];
        setSampleProduct(list.find((p) => p.images?.length > 0) || list[0] || null);
      })
      .catch(() => {}); // sin producto real queda el de ejemplo
    return () => { alive = false; };
  }, [showModal, editingCat?.slug]);

  // Modal "ver productos vinculados" a una categoría
  const [viewingCat, setViewingCat] = useState(null);
  const [catProducts, setCatProducts] = useState([]);
  const [loadingCatProducts, setLoadingCatProducts] = useState(false);
  // Errores de carga (01/12/2026): ni la tabla ni el modal dicen "No hay…" cuando en realidad falló
  const [catProductsError, setCatProductsError] = useState(false);
  const [loadError, setLoadError] = useState(false);

  // Abre el modal y trae los productos vinculados a esa categoría (por slug).
  const openProducts = async (cat) => {
    setViewingCat(cat);
    setCatProducts([]);
    setCatProductsError(false);
    setLoadingCatProducts(true);
    try {
      // Antes: { category: cat.slug, limit: 100 }
      // El endpoint del admin ahora expande la categoría a sus subcategorías por defecto (para que
      // filtrar por "Audio" traiga también lo de "Audio › Auriculares"). Acá NO queremos eso: el
      // número del badge que abre este modal es _count.products, o sea los vínculos DIRECTOS, así
      // que la lista tiene que mostrar exactamente esos y no los de las hijas.
      // Antes: { category: cat.slug, limit: 100, exactCategory: true } — el tope de 100 cortaba la lista
      // y el título cuenta lo que llegó: una categoría con 230 productos decía "100 productos vinculados".
      // all=true trae todos (sin paginar en el server), igual que el listado de productos.
      const res = await productsApi.getAllAdmin({ category: cat.slug, all: true, exactCategory: true });
      setCatProducts(res.data.products || []);
    } catch {
      // Antes: solo el toast, y el modal decía "0 productos vinculados" / "No hay productos en esta categoría"
      setCatProductsError(true);
      toast.error("No se pudieron cargar los productos");
    } finally {
      setLoadingCatProducts(false);
    }
  };

  const fetchCategories = () => {
    setLoading(true);
    setLoadError(false);
    categoriesApi
      // all: true → cuenta TODOS los productos vinculados (activos + inactivos), no solo los visibles
      .getAll({ all: true })
      .then((res) => setCategories(res.data))
      // Antes: .catch(console.error) — y la tabla decía "No hay categorías. ¡Crea la primera!"
      .catch((err) => {
        console.error(err);
        setLoadError(true);
        toast.error("No se pudieron cargar las categorías", { id: "categories-load" });
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    fetchCategories();
  }, []);

  const openCreate = () => {
    // Al crear se limpian también apariencia, ícono y regla (antes quedaban los de la última editada)
    setIcon(""); setCardStyle("normal"); setFeatured(false); setProductHighlight(""); setBadgeText(""); setRibbonText(""); setRuleType(""); setRuleValue("");
    setEditingCat(null);
    setName("");
    setParentId("");
    setHidden(false);
    setShowModal(true);
  };

  const openEdit = (cat) => {
    setEditingCat(cat);
    setName(cat.name);
    // Si la categoría tiene padre, pre-seleccionarlo en el dropdown
    setParentId(cat.parentId ? String(cat.parentId) : "");
    setHidden(cat.hidden === true);
    setCardStyle(cat.cardStyle || "normal");
    setFeatured(cat.featured === true);
    setProductHighlight(cat.productHighlight || "");
    setBadgeText(cat.badgeText || "");
    setRibbonText(cat.ribbonText || "");
    setIcon(cat.icon || "");
    setRuleType(cat.rule?.type || "");
    setRuleValue(cat.rule?.max ?? cat.rule?.days ?? "");
    setShowModal(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;

    setSaving(true);
    try {
      // parentId vacío se envía como null (categoría raíz)
      const rule = !ruleType ? null
        : ruleType === "lowStock" ? { type: "lowStock", max: parseInt(ruleValue) || 5 }
        : ruleType === "newDays" ? { type: "newDays", days: parseInt(ruleValue) || 30 }
        : ruleType === "priceMax" ? { type: "priceMax", max: parseInt(ruleValue) || 10000 }
        : { type: ruleType };
      const data = { name, parentId: parentId ? parseInt(parentId) : null, hidden, cardStyle, featured, productHighlight: productHighlight || null, badgeText, ribbonText, rule, icon };

      if (editingCat) {
        await categoriesApi.update(editingCat.id, data);
        toast.success("Categoría actualizada");
      } else {
        await categoriesApi.create(data);
        toast.success("Categoría creada");
      }
      setShowModal(false);
      fetchCategories();
    } catch (err) {
      const msg = err.response?.data?.error || "Error al guardar";
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (cat) => {
    if (!confirm(`¿Eliminar la categoría "${cat.name}"?`)) return;
    try {
      await categoriesApi.delete(cat.id);
      toast.success("Categoría eliminada");
      fetchCategories();
    } catch (err) {
      const msg = err.response?.data?.error || "Error al eliminar";
      toast.error(msg);
    }
  };

  // Opciones del dropdown "categoría padre".
  //
  // Antes: `categories.filter((c) => !editingCat || c.id !== editingCat.id)` — solo las raíces
  // (`categories` traía únicamente raíces) y alcanzaba con sacar la que se estaba editando, porque
  // el anidado estaba topeado en dos niveles.
  //
  // Ahora cualquier categoría puede ser padre, así que hay que sacar además TODA la descendencia de
  // la que se está editando: ponerla bajo una hija suya la metería adentro de sí misma y armaría un
  // ciclo. El backend lo rechaza igual (wouldCreateCycle), pero mostrar acá opciones que el servidor
  // va a rechazar es ofrecerle al admin un camino que termina en error.
  const parentOptions = (() => {
    const all = flattenTree(categories);
    if (!editingCat) return all;
    const excluded = new Set(slugsInBranch(findBySlug(categories, editingCat.slug)));
    return all.filter((c) => !excluded.has(c.slug));
  })();

  return (
    <AdminLayout title="Categorías">
      <div className="space-y-6">
        <div className="flex justify-end">
          <button onClick={openCreate} className="btn-primary">
            + Nueva categoría
          </button>
        </div>

        <div className="card overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-500 text-xs uppercase tracking-wide border-b border-slate-200 bg-slate-50">
                <th className="px-4 py-3">Nombre</th>
                <th className="px-4 py-3 hidden sm:table-cell">Slug</th>
                <th className="px-4 py-3 table-cell">Productos</th>
                <th className="px-4 py-3 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={4} className="px-6 py-12 text-center">
                    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto" />
                  </td>
                </tr>
              ) : loadError ? (
                <tr>
                  <td colSpan={4} className="px-6 py-8">
                    <LoadErrorRetry message="No se pudieron cargar las categorías" onRetry={fetchCategories} />
                  </td>
                </tr>
              ) : categories.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-6 py-12 text-center text-slate-400">
                    No hay categorías. ¡Crea la primera!
                  </td>
                </tr>
              ) : (
                // Antes había DOS plantillas de fila distintas: una para la categoría raíz y otra,
                // copiada y con estilos propios, para `cat.children`. Eso solo podía dibujar dos
                // niveles — con el anidado libre, una categoría de tercer nivel simplemente no
                // aparecía en esta tabla. Ahora es UNA sola plantilla sobre el árbol aplanado, y la
                // profundidad se expresa con sangría calculada a partir de `depth`.
                flattenTree(categories).map((cat) => (
                  <tr
                    key={cat.id}
                    className={`border-b hover:bg-slate-50 ${
                      cat.depth === 0 ? "border-slate-100" : "border-slate-50 bg-slate-50/50"
                    }`}
                  >
                    <td className={cat.depth === 0 ? "px-4 py-3" : "px-4 py-2.5"}>
                      <div
                        className={`flex items-center gap-2 ${cat.depth > 0 ? "border-l-2 border-blue-200" : ""}`}
                        style={{ paddingLeft: cat.depth > 0 ? `${cat.depth * 16}px` : undefined }}
                      >
                        {cat.depth > 0 && <span className="text-blue-400 text-xs">↳</span>}
                        {cat.icon && <span className="material-symbols-outlined text-slate-400" style={{ fontSize: 18 }} title={cat.icon}>{cat.icon}</span>}
                        <span className={cat.depth === 0 ? "font-semibold text-slate-800" : "text-slate-700 font-medium"}>
                          {cat.name}
                        </span>
                        {/* Badge para las categorías ocultas del catálogo general */}
                        {cat.cardStyle && cat.cardStyle !== "normal" && (
                          <span className="ml-2 rounded-full bg-orange-50 px-2 py-0.5 text-[11px] font-medium text-orange-700">{CARD_STYLES.find((s) => s.key === cat.cardStyle)?.label || cat.cardStyle}{cat.featured ? " · destacada" : ""}</span>
                        )}
                        {/* Tarjeta que les pone a sus productos en la tienda */}
                        {cat.productHighlight && (
                          <span className="ml-2 rounded-full bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-white">
                            Productos: {PRODUCT_HIGHLIGHT_OPTIONS.find((o) => o.key === cat.productHighlight)?.label || cat.productHighlight}
                          </span>
                        )}
                        {cat.rule && (
                          <span className="ml-2 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700" title="Categoría con regla automática">
                            ⚡ {cat.rule.type === "lowStock" ? `stock ≤ ${cat.rule.max}` : cat.rule.type === "onSale" ? "en oferta" : cat.rule.type === "newDays" ? `últimos ${cat.rule.days} días` : cat.rule.type === "hotSeller" ? "más vendidos" : `hasta $${cat.rule.max}`}
                          </span>
                        )}
                        {cat.hidden && (
                          <span
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-700 border border-amber-200"
                            title="Sus productos no aparecen en el catálogo general — solo eligiendo esta categoría o buscándolos"
                          >
                            🙈 Oculta
                          </span>
                        )}
                      </div>
                    </td>
                    <td className={`font-mono text-xs hidden sm:table-cell ${
                      cat.depth === 0 ? "px-4 py-3 text-slate-500" : "px-4 py-2.5 text-slate-400"
                    }`}>
                      {cat.slug}
                    </td>
                    <td className={cat.depth === 0 ? "px-4 py-3 table-cell" : "px-4 py-2.5 table-cell"}>
                      <CountBadge count={cat._count?.products || 0} onClick={() => openProducts(cat)} />
                    </td>
                    <td className={cat.depth === 0 ? "px-4 py-3" : "px-4 py-2.5"}>
                      <div className="flex gap-2 justify-end">
                        {/* Antes las subcategorías se abrían con openEdit({ ...sub, parentId: cat.id }),
                            porque el padre solo se conocía por el anidado del render. Los nodos ya
                            traen su propio parentId, así que alcanza con pasar el nodo. */}
                        <button
                          onClick={() => openEdit(cat)}
                          className="px-3 py-1.5 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-semibold"
                        >
                          Editar
                        </button>
                        <button
                          onClick={() => handleDelete(cat)}
                          className="px-3 py-1.5 rounded-lg bg-red-50 text-red-700 hover:bg-red-100 text-xs font-semibold"
                        >
                          Eliminar
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal "ver productos vinculados" */}
      {viewingCat && (
        <div
          className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
          onClick={() => setViewingCat(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <div className="min-w-0">
                <h2 className="font-bold text-slate-800 truncate">Productos en “{viewingCat.name}”</h2>
                <p className="text-xs text-slate-500">
                  {loadingCatProducts ? "Cargando…" : catProductsError ? "No se pudieron cargar" : `${catProducts.length} producto${catProducts.length !== 1 ? "s" : ""} vinculado${catProducts.length !== 1 ? "s" : ""}`}
                </p>
              </div>
              <button onClick={() => setViewingCat(null)} className="p-2 hover:bg-slate-100 rounded-lg shrink-0">✕</button>
            </div>
            <div className="p-4 overflow-y-auto">
              {loadingCatProducts ? (
                <div className="py-12 flex justify-center">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
                </div>
              ) : catProductsError ? (
                <LoadErrorRetry message="No se pudieron cargar los productos de esta categoría" onRetry={() => openProducts(viewingCat)} />
              ) : catProducts.length === 0 ? (
                <p className="text-center text-slate-400 py-8 text-sm">No hay productos en esta categoría.</p>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {catProducts.map((p) => (
                    <li key={p.id} className="flex items-center gap-3 py-2.5">
                      {p.images?.[0] ? (
                        <img src={getImageUrl(p.images[0])} alt="" className="w-10 h-10 rounded-lg object-cover border border-slate-200 shrink-0" />
                      ) : (
                        <div className="w-10 h-10 rounded-lg bg-slate-100 flex items-center justify-center text-slate-400 shrink-0">📦</div>
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-slate-800 truncate">{p.name}</p>
                        <p className="text-xs text-slate-400">{formatPrice(p.price)}{p.sku ? ` · ${p.sku}` : ""}</p>
                      </div>
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${p.active ? "bg-green-100 text-green-700" : "bg-slate-200 text-slate-500"}`}>
                        {p.active ? "Activo" : "Inactivo"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal crear/editar */}
      {showModal && (
        // max-h + overflow-y-auto: con la vista previa el formulario supera la altura de la pantalla
        // y antes quedaba cortado sin poder scrollear. Ahora el modal se desplaza por adentro.
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[calc(100vh-2rem)] overflow-y-auto">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <h2 className="font-bold text-slate-800">
                {editingCat ? "Editar categoría" : "Nueva categoría"}
              </h2>
              <button onClick={() => setShowModal(false)} className="p-2 hover:bg-slate-100 rounded-lg">
                ✕
              </button>
            </div>
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Nombre</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="input"
                  placeholder="Ej: Cables USB"
                  required
                  autoFocus
                />
              </div>

              {/* Selector de categoría padre (opcional) */}
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Categoría padre <span className="text-slate-400 font-normal">(opcional)</span>
                </label>
                <select
                  value={parentId}
                  onChange={(e) => setParentId(e.target.value)}
                  className="input"
                >
                  <option value="">— Sin padre (categoría principal) —</option>
                  {/* Antes: rootCategories.map(...) con solo el nombre. Ahora la lista incluye
                      subcategorías de cualquier nivel, así que va indentada para que se entienda de
                      qué rama cuelga cada opción. */}
                  {parentOptions.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {indentedLabel(cat)}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-slate-400 mt-1">
                  Si seleccionás una categoría padre, esta se creará como subcategoría. Se puede
                  anidar sin límite de niveles.
                </p>
              </div>

              {/* Ocultar del catálogo general: los productos de esta categoría no se mezclan con
                  el resto. Solo se acceden eligiendo esta categoría o buscándolos. */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={hidden}
                    onChange={(e) => setHidden(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-blue-600 cursor-pointer"
                  />
                  <span>
                    <span className="block text-sm font-medium text-slate-700">
                      Ocultar del catálogo general
                    </span>
                    <span className="block text-xs text-slate-400 mt-0.5 leading-snug">
                      Sus productos no aparecen en “Todos los productos” ni navegando el catálogo.
                      La categoría sigue visible en los filtros: elegirla es la forma de verlos.
                      La búsqueda los encuentra igual.
                    </span>
                  </span>
                </label>
              </div>

              {/* Regla automática: la categoría muestra lo asignado a mano MÁS lo que cumple la regla */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-2">
                <p className="text-sm font-medium text-slate-700">Regla automática <span className="text-slate-400 font-normal">(opcional)</span></p>
                <select value={ruleType} onChange={(e) => { setRuleType(e.target.value); setRuleValue(e.target.value === "lowStock" ? "5" : e.target.value === "newDays" ? "30" : e.target.value === "priceMax" ? "10000" : ""); }} className="input">
                  <option value="">Sin regla (solo los productos asignados a mano)</option>
                  <option value="lowStock">Stock bajo: productos con pocas unidades</option>
                  <option value="onSale">En oferta: productos con precio de oferta</option>
                  <option value="newDays">Novedades: productos cargados hace poco</option>
                  <option value="hotSeller">Más vendidos: productos marcados como más vendidos</option>
                  <option value="priceMax">Precio hasta un tope</option>
                </select>
                {(ruleType === "lowStock" || ruleType === "newDays" || ruleType === "priceMax") && (
                  <label className="flex items-center gap-2 text-sm text-slate-600">
                    <span className="shrink-0">{ruleType === "lowStock" ? "Hasta" : ruleType === "newDays" ? "Últimos" : "Hasta $"}</span>
                    <input type="number" min="1" value={ruleValue} onChange={(e) => setRuleValue(e.target.value)} className="input w-28" />
                    <span className="shrink-0">{ruleType === "lowStock" ? "unidades" : ruleType === "newDays" ? "días" : ""}</span>
                  </label>
                )}
                {ruleType && (
                  <p className="text-xs text-slate-400 leading-snug">
                    Se evalúa al momento, no asigna productos: cuando un producto deja de cumplir la regla, deja de aparecer. Los productos asignados a mano se muestran igual.
                    {ruleType === "lowStock" && " Con variantes se suma el stock de todas; los de stock ilimitado quedan afuera."}
                    {ruleType === "priceMax" && " Solo productos en pesos; para mayoristas mira el precio mayorista."}
                  </p>
                )}
              </div>

              {/* Con qué tarjeta se ven en la tienda TODOS los productos de la categoría, sin tildarlos uno por
                  uno (01/12/2026). No es la tarjeta de la categoría en el inicio (eso va abajo).
                  Antes (unas horas): un tilde "Sus productos son Oportunidad única". */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-2">
                <p className="text-sm font-medium text-slate-700">Tarjeta de sus productos en la tienda</p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {PRODUCT_HIGHLIGHT_OPTIONS.map((o) => (
                    <button
                      key={o.key || "ninguna"}
                      type="button"
                      onClick={() => setProductHighlight(o.key)}
                      className={`rounded-lg border-2 px-2 py-1.5 text-xs font-semibold transition-colors ${productHighlight === o.key ? o.active : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"}`}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-slate-400 leading-snug">
                  {productHighlight
                    ? "Todos los productos de esta categoría (también los que agregues después) se ven con esta tarjeta. Si un producto ya tiene otro tilde en su ficha, o está en otra categoría con otra tarjeta, gana la más fuerte: Oportunidad única, Más vendido, Oferta, Destacado. Las otras quedan como iconitos chicos."
                    : "Cada producto se ve según los tildes de su ficha."}
                </p>
                {/* Miniatura con la tarjeta elegida: un producto real de la categoría (con foto) o uno de
                    ejemplo. Sin los tildes propios del producto, para que se vea justo esta tarjeta. */}
                <div className="flex flex-col items-center gap-1 pt-1">
                  <ProductCardPreview
                    product={{
                      ...(sampleProduct
                        ? { id: sampleProduct.id, name: sampleProduct.name, price: sampleProduct.price, salePrice: sampleProduct.salePrice, currency: sampleProduct.currency, images: (sampleProduct.images || []).slice(0, 1) }
                        : { id: 0, name: "Producto de ejemplo", price: 19999, salePrice: null, currency: "ARS", images: [] }),
                      slug: "vista-previa",
                      stock: 10,
                      stockUnlimited: true,
                      hasVariants: false,
                      featured: false, onSale: false, hotSeller: false, uniqueDeal: false,
                      categories: productHighlight ? [{ id: editingCat?.id ?? 0, name, productHighlight }] : [],
                    }}
                  />
                  <p className="text-[11px] text-slate-400 text-center">
                    {sampleProduct ? `Así se ve «${sampleProduct.name}», uno de sus productos` : "Así se ve un producto de ejemplo"}
                    {productHighlight ? "" : " (sin tildes en su ficha)"}
                  </p>
                </div>
              </div>

              {/* Apariencia de la tarjeta en el Home */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-3">
                <p className="text-sm font-medium text-slate-700">Tarjeta en el inicio</p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {CARD_STYLES.map((s) => (
                    <button
                      key={s.key}
                      type="button"
                      onClick={() => setCardStyle(s.key)}
                      title={s.hint}
                      className={`rounded-lg border px-2 py-1.5 text-xs font-semibold transition-colors ${cardStyle === s.key ? "border-blue-600 bg-blue-600 text-white" : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"}`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-slate-400 leading-snug">{CARD_STYLES.find((s) => s.key === cardStyle)?.hint}</p>

                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Ícono de la tarjeta</label>
                  <IconPicker value={icon} onChange={setIcon} fallback="category" />
                </div>

                {/* Vista previa en vivo: la misma tarjeta que se ve en el inicio, con lo que hay
                    cargado en el formulario. pointer-events-none para que el link no navegue. */}
                <div className="rounded-xl bg-[#f8f9ff] border border-slate-200 p-3">
                  <p className="text-[11px] font-bold uppercase tracking-widest text-slate-400 mb-2">Vista previa</p>
                  <div className="grid grid-cols-2 gap-3 pointer-events-none select-none" style={{ maxWidth: 340 }}>
                    <CategoryCard
                      cat={{ id: 0, slug: "preview", name: name.trim() || "Nombre de la categoría", cardStyle, featured, badgeText, ribbonText, icon }}
                      icon="category"
                    />
                    {!featured && <CategoryCard cat={{ id: -1, slug: "preview-2", name: "Otra categoría" }} icon="category" />}
                  </div>
                </div>
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input type="checkbox" checked={featured} onChange={(e) => setFeatured(e.target.checked)} className="mt-0.5 w-4 h-4 accent-blue-600 cursor-pointer" />
                  <span>
                    <span className="block text-sm font-medium text-slate-700">Destacada</span>
                    <span className="block text-xs text-slate-400 mt-0.5 leading-snug">Ocupa el doble de ancho y va primera en la grilla (en el celular, toda la fila).</span>
                  </span>
                </label>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Etiqueta debajo del nombre <span className="text-slate-400 font-normal">(opcional)</span></label>
                  <input type="text" value={badgeText} onChange={(e) => setBadgeText(e.target.value)} maxLength={40} className="input" placeholder="Ej: Precios que no se repiten" />
                </div>
                {cardStyle === "sale" && (
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">Texto de la cinta</label>
                    <input type="text" value={ribbonText} onChange={(e) => setRibbonText(e.target.value)} maxLength={40} className="input" placeholder="Ej: Hasta 40% off" />
                  </div>
                )}
              </div>

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="btn-secondary flex-1"
                >
                  Cancelar
                </button>
                <button type="submit" disabled={saving} className="btn-primary flex-1">
                  {saving ? "Guardando..." : editingCat ? "Guardar" : "Crear"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </AdminLayout>
  );
}
