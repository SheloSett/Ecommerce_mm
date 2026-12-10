import { useState, useEffect, useRef, useMemo } from "react";
import useImagePreviews from "../../hooks/useImagePreviews";
import { gramsFromKg, kgFromGrams } from "../../utils/productWeight";
import { useSearchParams, useNavigate } from "react-router-dom";
import AdminLayout from "../../components/AdminLayout";
import FileDropZone from "../../components/admin/FileDropZone";
import { productsApi, categoriesApi, suppliersApi, variantsApi, getImageUrl } from "../../services/api";
import toast from "react-hot-toast";
import RichTextEditor from "../../components/RichTextEditor";
import ProductVariantsEditor from "../../components/admin/ProductVariantsEditor";
import StockHistoryModal from "../../components/admin/StockHistoryModal";
import MlPublishLauncher from "../../components/admin/MlPublishLauncher";
import TierEditor from "../../components/admin/TierEditor";
import WarehouseSupplierFields from "../../components/admin/WarehouseSupplierFields";
// Las categorías ya no están topeadas en dos niveles: aplanar el árbol y armar el breadcrumb
// necesitan recursión. Ver utils/categoryTree.js.
import { flattenTree, indentedLabel, breadcrumbForId, idsInBranch } from "../../utils/categoryTree";
// formatPriceCurrency: versión que respeta la moneda del producto (el formatPrice local de este
// archivo formatea SIEMPRE en ARS y se sigue usando para los totales de capital, que son en pesos).
import { formatPrice as formatPriceCurrency } from "../../utils/formatPrice";
import { preciosBajoCosto } from "../../utils/costCheck";
import CostoSobrePrecioAviso from "../../components/admin/CostoSobrePrecioAviso";
// Recuadro "Cómo se ve en la tienda" con la miniatura de la tarjeta (debajo de los tildes)
import HighlightPreviewBox, { previewFromForm } from "../../components/admin/HighlightPreview";
import MultiSelectDropdown from "../../components/admin/MultiSelectDropdown";
// 01/12/2026: un pedido que falla ya no se ve como "no hay" y los guardados mandan solo lo cambiado
import LoadErrorRetry from "../../components/admin/LoadErrorRetry";
import {
  sameFieldValue, priceFieldsOf, mergeFreshProduct, productQuickValues, variantQuickValues,
  quickProductPayload, quickVariantPayload, afterQuickSave, withCounted,
} from "../../utils/staleEdit";
// "Se consigue del proveedor" (10/12/2026): ∞ que cuenta lo del depósito
import { isCounted, depotText, depotBufferError, depotStartStock, DEFAULT_DEPOT_BUFFER } from "../../utils/depotStock";
import UnlimitedStockQuick from "../../components/admin/UnlimitedStockQuick";
import * as XLSX from "xlsx";
import { localDay } from "../../utils/localDate";

// El backend aplica el stock como diferencia con lo que la pantalla mostraba (así una venta que entró
// mientras se editaba no se deshace). Si por eso quedó un número distinto del que se escribió, avisa.
function toastStockNotice(data) {
  const n = data?.stockNotice;
  if (!n) return;
  toast(`Mientras lo editabas hubo otro movimiento de stock: quedó en ${n.after} (no en ${n.typed}).`, { icon: "ℹ️", duration: 8000 });
}

// Orden del listado. Va separado en DOS grupos (precio y ventas) porque son criterios distintos y
// mezclarlos en un solo desplegable de cinco opciones no dejaba ver de qué se estaba ordenando.
// Igual solo puede haber UN orden activo a la vez: elegir en un grupo limpia el otro.
// "default" = el orden que ya trae el backend (más nuevos primero, o por relevancia si hay búsqueda).
// Cada grupo lleva ahora un "group" propio para poder pintarlos por separado: el de precio vive
// dentro del bloque PRECIO (junto al selector minorista/mayorista y al rango, que son lo mismo que
// ordena) y el de ventas queda suelto en la fila. Antes se recorrían los dos juntos con .map().
const SORT_GROUPS = [
  {
    group: "price",
    label: "Precio",
    options: [
      { key: "priceAsc",  label: "Menor a mayor" },
      { key: "priceDesc", label: "Mayor a menor" },
    ],
  },
  {
    group: "sales",
    label: "Ventas",
    options: [
      { key: "soldDesc", label: "Más vendidos" },
      { key: "soldAsc",  label: "Menos vendidos" },
    ],
  },
];

// Tipo de precio con el que trabaja TODO el bloque de precio del panel de filtros: el orden por
// precio, el rango desde/hasta y el número que se muestra en cada fila del listado.
// Se agregó porque los filtros de precio miraban siempre el minorista y no había forma de buscar
// por el mayorista, que es un precio distinto y cargado aparte en cada producto.
const PRICE_TYPES = [
  { key: "retail",    label: "Minorista", short: "Min." },
  { key: "wholesale", label: "Mayorista", short: "May." },
];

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
  // "Se consigue del proveedor": ∞ que cuenta lo del depósito (stock) y el colchón para Mercado Libre
  depotCount: false,
  depotBuffer: "",
  stockBreak: "",
  // priceTiers: array de { minQty, price } para descuentos por cantidad (minoristas)
  priceTiers: [],
  // wholesalePriceTiers: igual que priceTiers pero para clientes MAYORISTA
  wholesalePriceTiers: [],
  sku: "",
  youtubeUrl: "",
  weightGrams: "",
  length: "",
  width: "",
  height: "",
  // Ubicación en depósito (solo admin): módulo + estante físico del artículo
  module: "",
  shelf: "",
  // Proveedor (solo admin): id del proveedor seleccionado (string para el <select>)
  supplierId: "",
  // categoryId: "",  // Reemplazado por categoryIds (array M2M)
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

// Genera el breadcrumb completo de una categoría: "Audio > Auriculares > Inalámbricos".
//
// Antes:
//   function getCategoryBreadcrumb(category) {
//     if (!category) return null;
//     if (category.parent) return `${category.parent.name} > ${category.name}`;
//     return category.name;
//   }
// El backend incluye `parent` un solo nivel, así que esto nunca podía mostrar más de dos escalones:
// con la jerarquía libre, un producto en "Inalámbricos" se veía como "Auriculares > Inalámbricos" y
// no se sabía de qué rama colgaba. Ahora la ruta se arma con el árbol de categorías que la pantalla
// ya tiene cargado (`categoryTree`), que la tiene entera.
//
// `fallbackName` cubre el instante en que el árbol todavía no cargó, o una categoría huérfana: en
// vez de no mostrar nada, muestra al menos el nombre suelto.
function getCategoryBreadcrumb(categoryTree, category) {
  if (!category) return null;
  return breadcrumbForId(categoryTree, category.id, category.name);
}

// Lista los breadcrumbs de todas las categorías de un producto, separados por " · "
function getProductCategoryLabels(categoryTree, categories) {
  if (!categories || categories.length === 0) return null;
  return categories.map((c) => getCategoryBreadcrumb(categoryTree, c)).join(" · ");
}

// Genera un SKU simple a partir del nombre del producto (slug-like)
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

// TierEditor movido a components/admin/TierEditor.jsx para compartirlo con AdminProductCreate
/* function TierEditor({ label, tiers, fieldKey, setForm }) {
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <label className="block text-sm font-medium text-slate-700">
          {label}
          <span className="ml-1 text-xs font-normal text-slate-400">— opcional</span>
        </label>
        <button
          type="button"
          onClick={() => setForm((f) => ({ ...f, [fieldKey]: [...f[fieldKey], { minQty: "", price: "" }] }))}
          className="text-xs text-blue-600 hover:text-blue-700 font-semibold"
        >
          + Agregar nivel
        </button>
      </div>
      {tiers.length === 0 ? (
        <p className="text-xs text-slate-400 italic">Sin descuentos por cantidad configurados.</p>
      ) : (
        <div className="border border-slate-200 rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500 uppercase tracking-wide">
                <th className="px-3 py-2 text-left font-semibold">Desde (unidades)</th>
                <th className="px-3 py-2 text-left font-semibold">Precio unitario</th>
                <th className="px-3 py-2 w-8"></th>
              </tr>
            </thead>
            <tbody>
              {tiers.map((tier, idx) => (
                <tr key={idx} className={idx % 2 === 0 ? "bg-white" : "bg-slate-50"}>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <span className="text-slate-400 text-xs">+</span>
                      <input
                        type="number"
                        min="1"
                        value={tier.minQty}
                        onChange={(e) =>
                          setForm((f) => {
                            const updated = [...f[fieldKey]];
                            updated[idx] = { ...updated[idx], minQty: e.target.value };
                            return { ...f, [fieldKey]: updated };
                          })
                        }
                        placeholder="ej: 10"
                        className="w-24 px-2 py-1.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                      />
                      <span className="text-xs text-slate-400">unid.</span>
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <span className="text-slate-400 text-sm">$</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={tier.price}
                        onChange={(e) =>
                          setForm((f) => {
                            const updated = [...f[fieldKey]];
                            updated[idx] = { ...updated[idx], price: e.target.value };
                            return { ...f, [fieldKey]: updated };
                          })
                        }
                        placeholder="0.00"
                        className="w-32 px-2 py-1.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                      />
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() =>
                        setForm((f) => ({ ...f, [fieldKey]: f[fieldKey].filter((_, i) => i !== idx) }))
                      }
                      className="text-red-400 hover:text-red-600 text-base leading-none"
                      title="Eliminar nivel"
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-slate-400 mt-1">
        Se aplica el precio del mayor nivel que no supere la cantidad pedida.
      </p>
    </div>
  );
} */

export default function AdminProducts() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get("tab") || "all";
  const isSinStock      = activeTab === "sinstock";
  const isQuiebreStock  = activeTab === "quiebrestock";
  // Filtros derivados del capital: contabilizados (aportan al total) e ilimitados (stock ∞, no sumados)
  const isContabilizados = activeTab === "contabilizados";
  const isIlimitados     = activeTab === "ilimitados";

  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  // Paginación en el cliente: se traen TODOS los productos (para que el capital y los tabs cuenten el
  // total) y se muestran de a PER_PAGE por página.
  const PER_PAGE = 50;
  const [page, setPage] = useState(1);
  const [showModal, setShowModal] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportType, setExportType] = useState("MINORISTA");

  const [showPriceModal, setShowPriceModal] = useState(false);
  const [priceAdjust, setPriceAdjust] = useState({ type: "MINORISTA", direction: "aumento", percent: "" });
  const [applyingPrice, setApplyingPrice] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [suppliers, setSuppliers] = useState([]);
  const [newImages, setNewImages] = useState([]);
  const imagePreviews = useImagePreviews(newImages);
  const [keepImages, setKeepImages] = useState([]);
  // Videos: mismo par (nuevos a subir / ya guardados que se conservan) que las fotos
  const [newVideos, setNewVideos] = useState([]);
  const [keepVideos, setKeepVideos] = useState([]);
  const [saving, setSaving] = useState(false);
  const [showVariants, setShowVariants] = useState(false);
  // El término buscado vive también en la URL (?search=): así sobrevive a un F5 y a los cambios de
  // pestaña. Antes se perdía al refrescar.
  const [search, setSearch] = useState(() => searchParams.get("search") || "");
  // Lo último que se buscó (ya pedido al servidor), para que la búsqueda mientras se escribe no repita
  const lastSearchRef = useRef((searchParams.get("search") || "").trim());
  // Buscando mientras se escribe: spinner chico en la lupa en lugar del grande (ver fetchProducts)
  const [searching, setSearching] = useState(false);

  // ── Filtros del listado (solo panel admin) ──────────────────────────────────
  // Van en estado local y no en la URL como el tab: los botones de tab hacen setSearchParams({}),
  // que borra TODOS los params, así que meterlos ahí los limpiaría al cambiar de pestaña.
  const [showFilters, setShowFilters] = useState(false);
  const [sortBy, setSortBy] = useState("default");
  // Multi-selección: arrays de strings. En proveedores, el valor especial "none" son los productos
  // sin proveedor asignado, y se puede combinar con proveedores concretos.
  const [supplierFilter, setSupplierFilter] = useState([]);
  const [categoryFilter, setCategoryFilter] = useState([]);
  const [priceMin, setPriceMin] = useState("");
  const [priceMax, setPriceMax] = useState("");
  // Moneda del rango de precio. El rango se aplica SOLO a los productos de esta moneda: comparar
  // "USD 25" contra "$25.000" no tiene sentido, son unidades distintas (mismo criterio que el resto
  // del sistema, que nunca convierte monedas — ver utils/formatPrice.js).
  const [priceCurrency, setPriceCurrency] = useState("ARS");
  // Tipo de precio del bloque PRECIO (ver PRICE_TYPES): "retail" = minorista, "wholesale" = mayorista.
  const [priceType, setPriceType] = useState("retail");

  // Tab activa via searchParams: "" = todos, "sinstock" = sin stock
  // (reemplaza el estado local activeTab que ya no se usa)

  // Mini-formulario "Crear categoría" inline dentro del modal de producto
  const [showNewCatForm, setShowNewCatForm]     = useState(false);
  const [newCatName, setNewCatName]             = useState("");
  const [newCatParentId, setNewCatParentId]     = useState("");
  const [savingCat, setSavingCat]               = useState(false);

  // IDs de productos con la sección "Edición rápida" abierta
  const [openQuickEdit, setOpenQuickEdit] = useState(new Set());
  // Valores del form de edición rápida por producto { [productId]: { price, salePrice, ... } }
  const [quickEditValues, setQuickEditValues] = useState({});
  // IDs de productos guardando en edición rápida
  const [quickEditSaving, setQuickEditSaving] = useState(new Set());
  // Variantes cargadas para quick edit { [productId]: [...variants] }
  const [quickEditVariants, setQuickEditVariants] = useState({});
  // Lectura del producto (y sus variantes) al abrir la edición rápida: { [productId]: "loading" | "error" | "ok" }.
  // Mientras no sea "ok" no se muestran los campos: no se puede guardar algo que no se leyó (01/12/2026).
  const [quickEditLoad, setQuickEditLoad] = useState({});
  // Número de lectura por producto: si se cierra y se vuelve a abrir rápido, gana la última
  const quickLoadSeq = useRef({});
  // Producto que se está leyendo para abrir la ficha completa (botón "Abriendo…")
  const [editOpeningId, setEditOpeningId] = useState(null);
  // Falló la lista de productos / la de proveedores (no es "no hay")
  const [listError, setListError] = useState(false);
  const [suppliersError, setSuppliersError] = useState(false);
  const listSeq = useRef(0);
  // Valores editados de variantes { [variantId]: { stock, stockUnlimited, price, sku } }
  const [variantEditValues, setVariantEditValues] = useState({});
  // IDs de variantes guardando
  const [variantSaving, setVariantSaving] = useState(new Set());
  // ID del producto con el menú de tres puntos abierto
  const [openMenuId, setOpenMenuId] = useState(null);
  // Producto del que se está mirando el historial de stock (null = ventana cerrada)
  const [historyProduct, setHistoryProduct] = useState(null);
  // Producto con la ventana "Publicar en Mercado Libre" abierta (01/12/2026)
  const [mlProduct, setMlProduct] = useState(null);

  const fileInputRef = useRef();
  const videoInputRef = useRef();
  const menuRef = useRef();
  // Guarda el precio antes de que el usuario empiece a editar el campo,
  // para calcular el ratio de ajuste proporcional sobre los tiers al salir del campo.
  const priceBeforeEditRef = useRef({});

  // quiet: la búsqueda mientras se escribe. No reemplaza la lista por el spinner grande en cada tecla:
  // deja la lista anterior y muestra un spinner chico en la lupa (searching) hasta que llega la nueva.
  const fetchProducts = (searchTerm = "", { quiet = false } = {}) => {
    if (quiet) setSearching(true); else setLoading(true);
    setListError(false);
    // Si se busca dos veces seguidas, la respuesta vieja que llega tarde no pisa a la nueva
    const seq = ++listSeq.current;
    // all: true → el backend devuelve TODOS los productos (sin paginar). Antes: limit: 100, que truncaba
    // el listado a 100 y hacía que el capital y los tabs solo contaran esos 100.
    productsApi
      .getAllAdmin({ search: searchTerm, all: true })
      .then((res) => { if (seq === listSeq.current) setProducts(res.data.products); })
      // Antes: .catch(console.error) — si fallaba se veía "No hay productos. ¡Crea el primero!" y el
      // capital en $ 0, o (al buscar) la lista anterior como si fuera el resultado. Ahora: aviso y Reintentar.
      .catch((err) => {
        console.error(err);
        if (seq !== listSeq.current) return;
        setListError(true);
        toast.error("No se pudieron cargar los productos", { id: "productos-lista" });
      })
      .finally(() => { if (seq === listSeq.current) { setLoading(false); setSearching(false); } });
  };

  const fetchSuppliers = () => {
    setSuppliersError(false);
    suppliersApi.getAll().then((res) => setSuppliers(res.data))
      // Antes: .catch(() => {}) — el filtro y la ficha mostraban "Sin proveedor" en productos que sí tienen
      .catch(() => setSuppliersError(true));
  };

  useEffect(() => {
    fetchProducts(searchParams.get("search") || "");
    // Antes: categoriesApi.getAll().then((res) => setCategories(res.data)); (sin catch: si fallaba no avisaba)
    categoriesApi.getAll().then((res) => setCategories(res.data))
      .catch(() => toast.error("No se pudieron cargar las categorías: recargá la página antes de cambiarle categorías a un producto", { id: "productos-categorias", duration: 8000 }));
    fetchSuppliers();
  }, []);

  // Crea una categoría nueva desde el mini-form inline del modal de producto.
  // Después de crearla, recarga la lista de categorías y la selecciona automáticamente.
  const handleCreateCategory = async () => {
    if (!newCatName.trim()) return;
    setSavingCat(true);
    try {
      const payload = { name: newCatName.trim() };
      if (newCatParentId) payload.parentId = parseInt(newCatParentId);
      const res = await categoriesApi.create(payload);
      const created = res.data;
      // Recargar lista para que aparezca la nueva categoría
      const catsRes = await categoriesApi.getAll();
      setCategories(catsRes.data);
      // Seleccionarla automáticamente en el form del producto
      setForm((f) => ({ ...f, categoryIds: [...f.categoryIds, created.id.toString()] }));
      // Limpiar y cerrar el mini-form
      setNewCatName("");
      setNewCatParentId("");
      setShowNewCatForm(false);
    } catch (err) {
      alert(err.response?.data?.error || "Error al crear la categoría");
    } finally {
      setSavingCat(false);
    }
  };

  // Limpiar el mini-form de "Crear categoría" cada vez que el modal se cierra
  useEffect(() => {
    if (!showModal) {
      setShowNewCatForm(false);
      setNewCatName("");
      setNewCatParentId("");
    }
  }, [showModal]);

  // Cerrar el menú de tres puntos si se hace click fuera de él
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setOpenMenuId(null);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Busca `term` y lo deja en la URL. Lo usan la lupa/Enter y la búsqueda mientras se escribe.
  const runSearch = (term, opts) => {
    lastSearchRef.current = term;
    setPage(1); // volver a la primera página al hacer una búsqueda nueva
    fetchProducts(term, opts);
    // Guardar lo buscado en la URL sin pisar el tab
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      if (term) p.set("search", term); else p.delete("search");
      return p;
    }, { replace: true });
  };

  const handleSearch = (e) => {
    e.preventDefault();
    runSearch(search.trim());
  };

  // Búsqueda mientras se escribe (09/12/2026). Antes había que apretar Enter o la lupa, y mientras tanto la
  // lista seguía mostrando el resultado de la búsqueda anterior como si fuera el de lo tipeado. Espera a que
  // se deje de tipear un momento para no pedir la lista entera en cada tecla; si en el medio se aprieta
  // Enter, ya está buscado y no se repite (lastSearchRef).
  useEffect(() => {
    const term = search.trim();
    if (term === lastSearchRef.current) return;
    const t = setTimeout(() => {
      if (term !== lastSearchRef.current) runSearch(term, { quiet: true });
    }, 350);
    return () => clearTimeout(t);
  }, [search]);

  // Cambiar de pestaña conservando la búsqueda (antes setSearchParams({ tab }) la borraba)
  const goTab = (key) => {
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      if (key && key !== "all") p.set("tab", key); else p.delete("tab");
      return p;
    });
  };

  // Al cambiar de tab (Todos / Sin stock / Quiebre) o de filtro volvemos a la primera página:
  // si no, filtrar estando en la página 7 podía dejar la lista vacía sin razón aparente.
  // priceType entra acá porque cambia qué productos pasan el rango (un producto sin precio mayorista
  // queda afuera), no solo cómo se ven: si no, se podía quedar en una página que ya no existe.
  useEffect(() => { setPage(1); }, [activeTab, sortBy, supplierFilter, categoryFilter, priceMin, priceMax, priceCurrency, priceType]);

  // Al cambiar de página, subir al tope (pedido del cliente: que la nueva página arranque arriba).
  // Saltamos el primer render para no forzar el scroll al entrar a la vista.
  const isFirstPageRender = useRef(true);
  useEffect(() => {
    if (isFirstPageRender.current) { isFirstPageRender.current = false; return; }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, [page]);

  const openCreate = () => {
    setEditingProduct(null);
    setForm(EMPTY_FORM);
    setNewImages([]);
    setKeepImages([]);
    setNewVideos([]);
    setKeepVideos([]);
    setShowVariants(false);
    setShowModal(true);
  };

  // Categorías en las que el producto cae por REGLA (stock bajo, oferta...). No se asignan a mano:
  // se muestran tildadas y bloqueadas para que se vea que está ahí, y salen solas cuando deja de
  // cumplir la regla. id (string) -> descripción de la regla.
  const [ruleCats, setRuleCats] = useState({});

  // La ficha se abre con el producto RECIÉN LEÍDO, no con la fila del listado (01/12/2026). Antes:
  //   const openEdit = (product) => { ...setForm({ ...con los datos de la fila... }) }
  // Con la pantalla abierta desde antes, la fila podía tener una oferta de campaña que el cron ya había
  // terminado o un precio que se cambió desde otra PC, y guardar cualquier cosa los volvía a escribir.
  // Si no se puede leer, la ficha no se abre (no se puede guardar algo que no se leyó): aviso + Reintentar.
  const openEdit = async (listProduct) => {
    if (editOpeningId) return;
    setEditOpeningId(listProduct.id);
    let product;
    try {
      const res = await productsApi.getById(listProduct.id);
      product = mergeFreshProduct(listProduct, res.data);
      setProducts((prev) => prev.map((p) => (p.id === product.id ? mergeFreshProduct(p, res.data) : p)));
    } catch (err) {
      toast.error((t) => (
        <span>
          No se pudo abrir "{listProduct.name}": {err.response?.status === 404 ? "el producto ya no existe." : "no se pudieron leer sus datos actuales."}{" "}
          <button type="button" className="font-semibold underline" onClick={() => { toast.dismiss(t.id); openEdit(listProduct); }}>Reintentar</button>
        </span>
      ), { id: `abrir-producto-${listProduct.id}`, duration: 8000 });
      return;
    } finally {
      setEditOpeningId(null);
    }
    setRuleCats({});
    categoriesApi.ruleMatches(product.id)
      .then((r) => setRuleCats(Object.fromEntries((r.data || []).map((c) => [c.id.toString(), c.description]))))
      .catch(() => {});
    setShowVariants(false);
    setEditingProduct(product);
    setForm({
      name: product.name,
      description: product.description || "",
      cost: product.cost?.toString() || "",
      currency: product.currency || "ARS",
      price: product.price.toString(),
      ivaRate: product.ivaRate?.toString() || "21",
      salePrice: product.salePrice?.toString() || "",
      wholesalePrice: product.wholesalePrice?.toString() || "",
      wholesaleSalePrice: product.wholesaleSalePrice?.toString() || "",
      minQuantity: product.minQuantity?.toString() || "1",
      stock: product.stock.toString(),
      stockUnlimited: product.stockUnlimited || false,
      depotCount: isCounted(product),
      depotBuffer: product.depotBuffer != null ? String(product.depotBuffer) : "",
      stockBreak: product.stockBreak?.toString() || "",
      priceTiers: Array.isArray(product.priceTiers) ? product.priceTiers : [],
      wholesalePriceTiers: Array.isArray(product.wholesalePriceTiers) ? product.wholesalePriceTiers : [],
      sku: product.sku || "",
      youtubeUrl: product.youtubeUrl || "",
      weightGrams: gramsFromKg(product.weight),
      length: product.length?.toString() || "",
      width:  product.width?.toString()  || "",
      height: product.height?.toString() || "",
      // Depósito + proveedor (solo admin)
      module: product.module || "",
      shelf:  product.shelf  || "",
      supplierId: product.supplierId?.toString() || "",
      // categoryId: product.categoryId?.toString() || "",  // Reemplazado por M2M
      categoryIds: product.categories?.map((c) => c.id.toString()) || [],
      featured: product.featured,
      onSale: product.onSale ?? false,
      hotSeller: product.hotSeller ?? false,
      uniqueDeal: product.uniqueDeal ?? false, // 🔥 Oportunidad única
      hotSellerThreshold: product.hotSellerThreshold?.toString() || "",
      active: product.active,
      visibility: product.visibility || "AMBOS",
    });
    setNewImages([]);
    setKeepImages(product.images || []);
    setNewVideos([]);
    setKeepVideos(product.videos || []);
    setShowModal(true);
  };

  // Agrega fotos nuevas (desde el <input> o soltándolas sobre el modal).
  const addImages = (files) => {
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (imgs.length === 0) return;
    setNewImages((prev) => [...prev, ...imgs]);
  };
  const handleImageSelect = (e) => {
    const files = Array.from(e.target.files);
    e.target.value = ""; // resetea el input: permite volver a elegir (incluso el mismo archivo)
    addImages(files);
  };

  const removeKeepImage = (img) => {
    setKeepImages((prev) => prev.filter((i) => i !== img));
  };

  // Videos: tope de 5 y control de peso en el cliente para no hacer esperar una subida
  // de 100 MB que el backend va a rechazar igual.
  const MAX_VIDEO_MB = 100;
  const addVideos = (files) => {
    const vids = files.filter((f) => f.type.startsWith("video/"));
    if (vids.length === 0) return;
    const tooBig = vids.filter((f) => f.size > MAX_VIDEO_MB * 1024 * 1024);
    if (tooBig.length > 0) {
      toast.error(`${tooBig.length === 1 ? "El video supera" : "Algunos videos superan"} los ${MAX_VIDEO_MB} MB y no se agregaron`);
    }
    const ok = vids.filter((f) => f.size <= MAX_VIDEO_MB * 1024 * 1024);
    if (ok.length === 0) return;
    const maxNew = Math.max(0, 5 - keepVideos.length);
    const total = newVideos.length + ok.length;
    setNewVideos((prev) => [...prev, ...ok].slice(0, maxNew));
    if (total > maxNew) toast.error("Máximo 5 videos en total");
  };
  const handleVideoSelect = (e) => {
    const files = Array.from(e.target.files);
    e.target.value = "";
    addVideos(files);
  };

  // ── Soltar archivos sobre el modal (drag & drop desde el explorador) ─────────
  // Las fotos van a "nuevas imágenes" y los videos a "nuevos videos", sin importar dónde se
  // suelten dentro del modal. Se distingue del arrastre para REORDENAR fotos (que no trae
  // archivos) mirando dataTransfer.types.
  const [droppingFiles, setDroppingFiles] = useState(false);
  const dragDepth = useRef(0);
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  const onModalDragEnter = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDroppingFiles(true);
  };
  const onModalDragOver = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // sin esto el navegador abre el archivo en vez de soltarlo acá
    e.dataTransfer.dropEffect = "copy";
  };
  const onModalDragLeave = (e) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDroppingFiles(false);
  };
  const onModalDrop = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDroppingFiles(false);
    // Mientras se guarda no (01/12/2026): al terminar se vacían las fotos nuevas y se perdían sin aviso
    if (saving) { toast.error("Esperá a que termine de guardar para agregar fotos o videos"); return; }
    const files = Array.from(e.dataTransfer.files || []);
    const otros = files.filter((f) => !f.type.startsWith("image/") && !f.type.startsWith("video/"));
    addImages(files);
    addVideos(files);
    if (otros.length > 0) toast.error(`${otros.length} archivo${otros.length > 1 ? "s" : ""} ignorado${otros.length > 1 ? "s" : ""}: solo fotos o videos`);
  };

  const removeKeepVideo = (vid) => {
    setKeepVideos((prev) => prev.filter((v) => v !== vid));
  };

  // ── Reordenar las imágenes ya guardadas (drag & drop) ──────────────────────
  // El ORDEN del array keepImages es el orden que se guarda en la BD: la primera imagen
  // es la portada (images[0] es la que usan las cards del catálogo, el carrito y los emails).
  // El backend ya respeta el orden en que llegan los keepImages del FormData, así que
  // alcanza con reordenar acá — no hace falta ningún campo nuevo.
  const [dragImgIdx, setDragImgIdx]         = useState(null); // índice que se está arrastrando
  const [dragOverImgIdx, setDragOverImgIdx] = useState(null); // índice sobre el que está parado (feedback visual)

  // Mueve la imagen de la posición `from` a la posición `to`.
  const moveKeepImage = (from, to) => {
    setKeepImages((prev) => {
      if (from == null || to == null || from === to) return prev;
      if (from < 0 || to < 0 || from >= prev.length || to >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1); // saca la que se arrastra
      next.splice(to, 0, moved);            // la inserta en la nueva posición
      return next;
    });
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

    const countsDepot = form.stockUnlimited && form.depotCount;
    if (countsDepot && depotBufferError(form.depotBuffer)) {
      toast.error(depotBufferError(form.depotBuffer));
      return;
    }

    // El precio oculto se rellena con el del otro tipo (price es obligatorio en la DB).
    // || → no pisa un valor ya cargado (clave en edición para no perder el precio real).
    const effPrice     = form.price || form.wholesalePrice;
    const effWholesale = form.wholesalePrice || form.price;

    setSaving(true);
    try {
      const formData = new FormData();
      // Precios, ofertas y costo: al crear van siempre; al editar, solo si se cambiaron respecto de lo que
      // mostraba la ficha (01/12/2026). Antes iban siempre:
      //   formData.append("salePrice", form.salePrice); (y lo mismo con price, cost, wholesale...)
      // y con la ficha abierta desde antes, guardar revivía una oferta de campaña que ya había terminado
      // (la saca el cron) o pisaba un precio cambiado desde otra PC. Sin el campo, el backend conserva el suyo.
      const shownPrices = editingProduct ? priceFieldsOf(editingProduct) : null;
      const appendPrice = (key, value) => {
        if (!shownPrices || !sameFieldValue(shownPrices[key], value, true)) formData.append(key, value);
      };
      formData.append("name", form.name.toUpperCase()); // título siempre en mayúsculas
      formData.append("description", form.description);
      // Antes: formData.append("cost", form.cost);
      appendPrice("cost", form.cost);
      formData.append("currency", form.currency || "ARS");
      // Antes: formData.append("price", effPrice);
      appendPrice("price", effPrice);
      formData.append("ivaRate", form.ivaRate || "21");
      // Antes: formData.append("salePrice", form.salePrice);
      appendPrice("salePrice", form.salePrice);
      // Antes: formData.append("wholesalePrice", effWholesale);
      appendPrice("wholesalePrice", effWholesale);
      // Antes: formData.append("wholesaleSalePrice", form.wholesaleSalePrice);
      appendPrice("wholesaleSalePrice", form.wholesaleSalePrice);
      formData.append("minQuantity", form.minQuantity || "1");
      // Stock: al crear va siempre. Al editar va solo si el admin lo cambió, junto con el número que
      // mostraba el formulario (stockBase): el backend aplica la diferencia, así una venta que entró
      // mientras el formulario estaba abierto no se deshace al guardar.
      // Antes: formData.append("stock", ...) siempre, y guardar cualquier cosa pisaba el stock.
      // Un ∞ que cuenta el depósito manda lo que hay (10/12/2026). Antes: form.stockUnlimited ? "0" : ...
      const stockToSend = form.stockUnlimited && !countsDepot ? "0" : (form.stock || "0");
      const stockBase = String(editingProduct?.stock ?? 0);
      if (!editingProduct) {
        formData.append("stock", stockToSend);
      } else if (String(parseInt(stockToSend, 10) || 0) !== stockBase) {
        formData.append("stock", stockToSend);
        formData.append("stockBase", stockBase);
      }
      formData.append("stockUnlimited", form.stockUnlimited);
      // "" = deja de contar el depósito (∞ de siempre). Sin ∞ no se manda: el servidor lo borra solo.
      if (form.stockUnlimited) {
        formData.append("depotBuffer", countsDepot ? (String(form.depotBuffer).trim() || String(DEFAULT_DEPOT_BUFFER)) : "");
      }
      formData.append("stockBreak", form.stockBreak || "");
      // priceTiers/wholesalePriceTiers se envían como JSON string (FormData no admite arrays de objetos directamente)
      formData.append("priceTiers", JSON.stringify(form.priceTiers || []));
      formData.append("wholesalePriceTiers", JSON.stringify(form.wholesalePriceTiers || []));
      formData.append("sku", form.sku);
      formData.append("youtubeUrl", form.youtubeUrl);
      formData.append("weight", kgFromGrams(form.weightGrams));
      formData.append("length", form.length);
      formData.append("width",  form.width);
      formData.append("height", form.height);
      // Depósito + proveedor (solo admin)
      formData.append("module", form.module || "");
      formData.append("shelf", form.shelf || "");
      formData.append("supplierId", form.supplierId || "");
      // categoryId: form.categoryId — Reemplazado por M2M: enviar cada ID por separado
      form.categoryIds.forEach((id) => formData.append("categoryIds", id));
      formData.append("featured", form.featured);
      formData.append("onSale", form.onSale);
      formData.append("hotSeller", form.hotSeller ?? false);
      formData.append("uniqueDeal", form.uniqueDeal ?? false);
      if (form.hotSellerThreshold) formData.append("hotSellerThreshold", form.hotSellerThreshold);
      formData.append("active", form.active);
      formData.append("visibility", form.visibility || "AMBOS");

      newImages.forEach((file) => formData.append("images", file));
      newVideos.forEach((file) => formData.append("videos", file));

      if (editingProduct) {
        if (keepImages.length > 0) {
          keepImages.forEach((img) => formData.append("keepImages", img));
        } else {
          // Array vacío: señaliza al backend que se deben borrar todas las imágenes actuales
          formData.append("keepImages", "__NONE__");
        }
        // Mismo marcador para los videos (FormData no puede mandar un array vacío)
        if (keepVideos.length > 0) {
          keepVideos.forEach((vid) => formData.append("keepVideos", vid));
        } else {
          formData.append("keepVideos", "__NONE__");
        }
        const res = await productsApi.update(editingProduct.id, formData);
        toast.success("Cambios guardados");
        toastStockNotice(res.data);
        // Pedido del cliente: al guardar una edición el modal NO se cierra, así se puede seguir
        // editando (fotos, variantes, etc.) sin volver a abrirlo. Se sincroniza el estado de
        // fotos y videos con lo que quedó guardado para que la próxima vez no se vuelvan a subir
        // las que ya se subieron. El formulario se deja como está (ya refleja lo guardado).
        // Antes: setShowModal(false) en los dos casos.
        // _count y variantStockTotal no vienen en la respuesta de guardar: se conservan, como en los
        // guardados rápidos. Antes, en un producto con variantes, después de guardar el Stock pasaba a
        // ser un cuadro editable (con el stock del padre) en vez de la suma de las variantes (01/12/2026).
        const saved = res.data
          ? { ...res.data, _count: editingProduct._count, variantStockTotal: editingProduct.variantStockTotal }
          : editingProduct;
        setEditingProduct(saved);
        // El stock del formulario pasa a ser el que quedó guardado: es la base del próximo guardado
        // (si no, volver a guardar aplicaría otra vez la misma diferencia).
        // Antes: && !form.stockUnlimited. Un ∞ que cuenta el depósito también (es lo que hay).
        if (saved.stock !== undefined && (!form.stockUnlimited || countsDepot)) {
          setForm((f) => ({ ...f, stock: String(saved.stock) }));
        }
        // Precios y ofertas: la ficha pasa a mostrar lo que quedó guardado (01/12/2026). Si algo que no se
        // tocó había cambiado por otro lado (ej. terminó la campaña y el cron sacó la oferta), se ve como
        // quedó y se avisa; si no, el próximo guardado lo tomaría como "cambiado" y lo volvería a escribir.
        if (res.data) {
          const now = priceFieldsOf(saved);
          const keys = ["price", "salePrice", "wholesalePrice", "wholesaleSalePrice", "cost"];
          const formNow = { price: effPrice, salePrice: form.salePrice, wholesalePrice: effWholesale, wholesaleSalePrice: form.wholesaleSalePrice, cost: form.cost };
          const movidos = keys.filter((k) => !sameFieldValue(formNow[k], now[k], true));
          setForm((f) => ({ ...f, ...now }));
          if (movidos.length > 0) {
            toast("Mientras editabas cambió algún precio u oferta que no tocaste (ej. terminó una campaña): la ficha ya muestra cómo quedó.", { icon: "ℹ️", duration: 8000 });
          }
        }
        setNewImages([]);
        setKeepImages(saved.images || []);
        setNewVideos([]);
        setKeepVideos(saved.videos || []);
      } else {
        await productsApi.create(formData);
        toast.success("Producto creado");
        setShowModal(false);
      }

      fetchProducts(search);
    } catch (err) {
      const msg = err.response?.data?.error || "Error al guardar el producto";
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleExport = () => {
    const isMayorista = exportType === "MAYORISTA";
    const fmtPrice = (v) =>
      v != null
        ? "$ " + new Intl.NumberFormat("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v)
        : "";

    // Nombre del atributo en MAYÚSCULAS para que resalte; separados por " | "
    const fmtAttrs = (p) =>
      (p.attributes || [])
        .map((a) => `${a.name.toUpperCase()}: ${(a.values || []).map((v) => v.value).join(" / ")}`)
        .join("  |  ");

    // Construir filas sin la columna Foto (se agrega como hipervínculo manualmente)
    const rows = products.map((p) => {
      const price = isMayorista
        ? (p.wholesaleSalePrice && p.wholesaleSalePrice < p.wholesalePrice ? p.wholesaleSalePrice : p.wholesalePrice) ?? p.price
        : (p.salePrice && p.salePrice < p.price ? p.salePrice : p.price);

      return {
        Foto:      p.images?.[0] ? getImageUrl(p.images[0]) : "",
        Título:    p.name,
        SKU:       p.sku || "",
        Precio:    fmtPrice(price),
        Atributos: fmtAttrs(p),
      };
    });

    const ws = XLSX.utils.json_to_sheet(rows);

    // Convertir celdas de la columna Foto en hipervínculos clickeables
    products.forEach((p, i) => {
      const url = p.images?.[0] ? getImageUrl(p.images[0]) : null;
      if (!url) return;
      const cellRef = `A${i + 2}`; // fila 1 = encabezado
      ws[cellRef] = { v: url, t: "s", l: { Target: url, Tooltip: "Ver imagen" } };
    });

    ws["!cols"] = [
      { wch: 65 }, // Foto
      { wch: 40 }, // Título
      { wch: 20 }, // SKU
      { wch: 18 }, // Precio
      { wch: 50 }, // Atributos
    ];

    // wrapText en columna E (Atributos) para que cada atributo se vea en su propia línea
    const range = XLSX.utils.decode_range(ws["!ref"]);
    for (let R = range.s.r + 1; R <= range.e.r; R++) {
      const cell = ws[XLSX.utils.encode_cell({ r: R, c: 4 })];
      if (cell) cell.s = { alignment: { wrapText: true, vertical: "top" } };
    }

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Productos");

    const fecha = localDay(); // antes: new Date().toISOString().slice(0, 10) (de noche, el día siguiente)
    XLSX.writeFile(wb, `productos_${exportType.toLowerCase()}_${fecha}.xlsx`, { cellStyles: true });

    setShowExportModal(false);
    toast.success("Excel exportado");
  };

  const handleBulkPriceAdjust = async () => {
    const pct = parseFloat(priceAdjust.percent);
    if (!pct || pct <= 0) { toast.error("Ingresá un porcentaje válido mayor a 0"); return; }
    const finalPct = priceAdjust.direction === "reduccion" ? -pct : pct;
    const label = priceAdjust.direction === "reduccion" ? `reducción del ${pct}%` : `aumento del ${pct}%`;
    if (!confirm(`¿Aplicar ${label} a precios ${priceAdjust.type}? Esta acción modifica todos los productos.`)) return;

    setApplyingPrice(true);
    try {
      const res = await productsApi.bulkPriceAdjust({ type: priceAdjust.type, percent: finalPct });
      toast.success(`${label} aplicado a ${res.data.updated} productos`);
      setShowPriceModal(false);
      setPriceAdjust({ type: "MINORISTA", direction: "aumento", percent: "" });
      fetchProducts(search);
    } catch (err) {
      toast.error(err.response?.data?.error || "Error al ajustar precios");
    } finally {
      setApplyingPrice(false);
    }
  };

  const handleDelete = async (product) => {
    setOpenMenuId(null);
    if (!confirm(`¿Eliminar "${product.name}"? Esta acción no se puede deshacer.`)) return;
    try {
      await productsApi.delete(product.id);
      toast.success("Producto eliminado");
      fetchProducts(search);
    } catch (err) {
      // 409 hasSales: el producto tiene ventas. Confirmamos el borrado forzado (se desvincula de las
      // órdenes; esos pedidos mostrarán "Producto eliminado", pero se conservan precio/cantidad/costo).
      if (err.response?.status === 409 && err.response.data?.hasSales) {
        const n = err.response.data.salesCount;
        if (!confirm(
          `"${product.name}" tiene ${n} venta(s) registrada(s).\n\n` +
          `Si lo borrás igual, esos pedidos van a mostrar "Producto eliminado" ` +
          `(se conservan precio, cantidad y costo, así que las métricas no cambian).\n\n¿Borrar de todos modos?`
        )) return;
        try {
          await productsApi.delete(product.id, true); // force
          toast.success("Producto eliminado");
          fetchProducts(search);
        } catch {
          toast.error("Error al eliminar el producto");
        }
        return;
      }
      toast.error(err.response?.data?.error || "Error al eliminar el producto");
    }
  };

  // Toggle del switch "Publicado" — actualiza el estado activo directamente.
  // Si el producto está sin stock (y no es ilimitado) no se puede publicar.
  const handleToggleActive = async (product) => {
    const { stock: es, unlimited: eu } = effectiveStock(product);
    const sinStock = !eu && es <= 0;
    if (!product.active && sinStock) {
      toast.error("No se puede publicar un producto sin stock. Primero agregá stock.");
      return;
    }
    try {
      const updated = await productsApi.quickUpdate(product.id, { active: !product.active });
      setProducts((prev) => prev.map((p) => (p.id === product.id ? { ...p, ...updated.data, variantStockTotal: p.variantStockTotal, _count: p._count } : p)));
      toast.success(updated.data.active ? "Producto publicado" : "Producto despublicado");
    } catch (err) {
      toast.error("Error al cambiar el estado del producto");
    }
  };

  // Lee el producto y sus variantes cada vez que se abre la edición rápida (01/12/2026) y arma los
  // valores del formulario con eso. Antes se armaban con la fila del listado (que puede ser de hace horas)
  // y las variantes se pedían una sola vez por sesión (`!quickEditVariants[id]`), nunca se refrescaban;
  // y si el pedido fallaba, .catch(() => {}) dejaba "Cargando variantes..." para siempre.
  const loadQuickEdit = async (listProduct) => {
    const id = listProduct.id;
    const seq = (quickLoadSeq.current[id] || 0) + 1;
    quickLoadSeq.current[id] = seq;
    setQuickEditLoad((s) => ({ ...s, [id]: "loading" }));
    setQuickEditVariants((prev) => { const n = { ...prev }; delete n[id]; return n; });
    try {
      const fresh = (await productsApi.getById(id)).data;
      // getById trae solo las activas; el editor rápido muestra todas (como antes), así que se piden aparte
      const hasVariants = (fresh.variants || []).length > 0 || (listProduct._count?.variants ?? 0) > 0;
      const variants = hasVariants ? ((await variantsApi.getVariants(id)).data || []) : [];
      if (quickLoadSeq.current[id] !== seq) return; // hubo otra lectura después
      const row = mergeFreshProduct(listProduct, fresh);
      setProducts((prev) => prev.map((p) => (p.id === id ? mergeFreshProduct(p, fresh) : p)));
      setQuickEditValues((vals) => ({ ...vals, [id]: productQuickValues(row) }));
      if (hasVariants) {
        setQuickEditVariants((prev) => ({ ...prev, [id]: variants }));
        // stockBase de cada variante = el stock recién leído (no el de una lectura vieja)
        setVariantEditValues((prev) => ({ ...prev, ...Object.fromEntries(variants.map((v) => [v.id, variantQuickValues(v)])) }));
      }
      setQuickEditLoad((s) => ({ ...s, [id]: "ok" }));
    } catch {
      if (quickLoadSeq.current[id] !== seq) return;
      setQuickEditLoad((s) => ({ ...s, [id]: "error" }));
    }
  };

  // Abrir/cerrar la sección de edición rápida. Al abrir, siempre se vuelve a leer (ver loadQuickEdit).
  const toggleQuickEdit = (product) => {
    const isOpen = openQuickEdit.has(product.id);
    setOpenQuickEdit((prev) => {
      const next = new Set(prev);
      if (isOpen) next.delete(product.id); else next.add(product.id);
      return next;
    });
    if (!isOpen) loadQuickEdit(product);
  };

  /* Antes (se armaba con la fila del listado y las variantes se pedían una sola vez):
  const toggleQuickEdit = (product) => {
    setOpenQuickEdit((prev) => {
      const next = new Set(prev);
      if (next.has(product.id)) {
        next.delete(product.id);
      } else {
        next.add(product.id);
        // Inicializar valores de edición rápida con los datos actuales del producto
        setQuickEditValues((vals) => ({
          ...vals,
          [product.id]: {
            price: product.price?.toString() || "",
            salePrice: product.salePrice?.toString() || "",
            wholesalePrice: product.wholesalePrice?.toString() || "",
            wholesaleSalePrice: product.wholesaleSalePrice?.toString() || "",
            minQuantity: product.minQuantity?.toString() || "1",
            stock: product.stock?.toString() || "0",
            // stockBase: el número que se mostró al abrir. Se manda junto con el stock (solo si se
            // cambió) para que el backend aplique la diferencia y no pise una venta del medio.
            stockBase: product.stock?.toString() || "0",
            stockUnlimited: product.stockUnlimited || false,
            cost: product.cost?.toString() || "",
            sku: product.sku || "",
          },
        }));
        // Si el producto tiene variantes activas, cargarlas para mostrar una fila por variante
        if ((product._count?.variants ?? 0) > 0 && !quickEditVariants[product.id]) {
          variantsApi.getVariants(product.id).then((res) => {
            const variants = res.data || [];
            setQuickEditVariants((prev) => ({ ...prev, [product.id]: variants }));
            // Inicializar valores editables por variante
            const initVals = {};
            variants.forEach((v) => {
              initVals[v.id] = {
                stock:              v.stock?.toString() || "0",
                stockBase:          v.stock?.toString() || "0", // ver stockBase del producto
                stockUnlimited:     v.stockUnlimited || false,
                price:              v.price              != null ? v.price.toString()              : "",
                salePrice:          v.salePrice          != null ? v.salePrice.toString()          : "",
                wholesalePrice:     v.wholesalePrice     != null ? v.wholesalePrice.toString()     : "",
                wholesaleSalePrice: v.wholesaleSalePrice != null ? v.wholesaleSalePrice.toString() : "",
                cost:               v.cost?.toString() || "",
                sku:                v.sku || "",
                // Visibility leído del backend para saber qué inputs de precio mostrar (heredada del atributo)
                visibility:         v.visibility || "AMBOS",
              };
            });
            setVariantEditValues((prev) => ({ ...prev, ...initVals }));
          }).catch(() => {});
        }
      }
      return next;
    });
  };
  */

  // Actualizar un campo en el form de edición rápida para un producto específico
  const setQuickField = (productId, field, value) => {
    setQuickEditValues((vals) => ({
      ...vals,
      [productId]: { ...vals[productId], [field]: value },
    }));
  };

  // Guardar los cambios de la edición rápida.
  // quiet: desde "Guardar todo", si este no tiene cambios no se avisa nada (los avisa el botón).
  const handleQuickSave = async (product, { quiet = false } = {}) => {
    const vals = quickEditValues[product.id];
    if (!vals) return;
    // Sin una lectura buena del producto no se guarda (no hay campos, pero por las dudas)
    if (quickEditLoad[product.id] !== "ok") return;
    // Solo lo que se cambió respecto de lo que se mostró (ver utils/staleEdit.js)
    const payload = quickProductPayload(vals);
    if (Object.keys(payload).length === 0) {
      if (!quiet) toast("No hay cambios para guardar", { icon: "ℹ️" });
      return;
    }

    // Validar precio oferta minorista < precio minorista
    const basePrice = Number(vals.price);
    const offerPrice = Number(vals.salePrice);
    if (vals.salePrice && vals.salePrice !== "" && (!basePrice || offerPrice >= basePrice)) {
      toast.error("El precio de oferta minorista debe ser menor al precio minorista");
      return;
    }

    // Validar precio oferta mayorista < precio mayorista
    const baseWholesale = Number(vals.wholesalePrice);
    const offerWholesale = Number(vals.wholesaleSalePrice);
    if (vals.wholesaleSalePrice && vals.wholesaleSalePrice !== "" && (!baseWholesale || offerWholesale >= baseWholesale)) {
      toast.error("El precio de oferta mayorista debe ser menor al precio mayorista");
      return;
    }

    setQuickEditSaving((prev) => new Set(prev).add(product.id));
    try {
      // El stock va solo si se cambió, con el número que se mostraba (ver stockBase en toggleQuickEdit).
      // Antes iba siempre: guardar un precio volvía el stock al de cuando se abrió la edición rápida.
      // 01/12/2026: lo mismo con precios, ofertas, costo y SKU. Antes iban siempre:
      //   price: vals.price, salePrice: vals.salePrice || null, wholesalePrice: ..., stockUnlimited: ...
      // y guardar el stock revivía una oferta de campaña ya terminada o pisaba un precio cambiado en otra PC.
      const updated = await productsApi.quickUpdate(product.id, payload);
      setProducts((prev) => prev.map((p) => (p.id === product.id ? { ...p, ...updated.data, variantStockTotal: p.variantStockTotal, _count: p._count } : p)));
      // Lo guardado pasa a ser lo mostrado y la nueva base (si no, volver a guardar aplicaría otra vez la
      // diferencia de stock, o tomaría como "cambiado" un valor que cambió por otro lado).
      // Antes: solo stock y stockBase = updated.data.stock
      if (updated.data) {
        // 01/12/2026: con `vals` (lo mandado) no se pisa lo que se escribió mientras se guardaba.
        // Antes: afterQuickSave(all[product.id], updated.data)
        setQuickEditValues((all) => ({ ...all, [product.id]: afterQuickSave(all[product.id], updated.data, "product", vals) }));
      }
      toast.success("Cambios guardados");
      toastStockNotice(updated.data);
    } catch (err) {
      toast.error("Error al guardar los cambios");
    } finally {
      setQuickEditSaving((prev) => {
        const next = new Set(prev);
        next.delete(product.id);
        return next;
      });
    }
  };

  // Guardar una variante individual desde la edición rápida
  const handleVariantQuickSave = async (variantId, { quiet = false } = {}) => {
    const vals = variantEditValues[variantId];
    if (!vals) return;
    // Solo lo que se cambió respecto de lo que se mostró (01/12/2026, ver staleEdit.js)
    const changes = quickVariantPayload(vals);
    if (Object.keys(changes).length === 0) {
      if (!quiet) toast("No hay cambios para guardar en la variante", { icon: "ℹ️" });
      return;
    }

    // Encontrar el producto padre para validar precios contra el baseline del producto
    const parentProduct = products.find((p) =>
      (quickEditVariants[p.id] || []).some((v) => v.id === variantId)
    );
    const isMin = vals.visibility === "MINORISTA" || vals.visibility === "AMBOS";
    const isMay = vals.visibility === "MAYORISTA" || vals.visibility === "AMBOS";

    // Validar precios obligatorios: si la variante no tiene precio Y el producto padre tampoco → error
    if (isMin && !vals.price && !parentProduct?.price) {
      toast.error("Falta el precio minorista de la variante (o cargalo en el producto base)");
      return;
    }
    if (isMay && !vals.wholesalePrice && !parentProduct?.wholesalePrice) {
      toast.error("Falta el precio mayorista de la variante (o cargalo en el producto base)");
      return;
    }
    // Validar ofertas < precios base si están cargados
    if (vals.salePrice && vals.price && parseFloat(vals.salePrice) >= parseFloat(vals.price)) {
      toast.error("La oferta minorista debe ser menor al precio minorista");
      return;
    }
    if (vals.wholesaleSalePrice && vals.wholesalePrice && parseFloat(vals.wholesaleSalePrice) >= parseFloat(vals.wholesalePrice)) {
      toast.error("La oferta mayorista debe ser menor al precio mayorista");
      return;
    }

    setVariantSaving((prev) => new Set(prev).add(variantId));
    try {
      // El backend de variantes NO usa multer — espera JSON. Antes acá se mandaba FormData multipart
      // y el req.body quedaba vacío, por eso el stock parecía guardarse en la UI pero al refrescar
      // volvía al valor anterior. Ahora mandamos JSON directo con todos los campos relevantes.
      // El stock va solo si se cambió, con el número que se mostraba (ver stockBase del producto).
      // 01/12/2026: precios, ofertas, costo y SKU también van solo si se cambiaron. Antes:
      //   const payload = { stock..., stockUnlimited: vals.stockUnlimited, price: ..., salePrice: ..., cost: ..., sku: ... }
      // mandaba siempre todos los precios de la variante (el comentario decía "solo los que el admin
      // tocó", pero ninguno era undefined) y pisaba lo cambiado desde otra PC o revivía una oferta vencida.
      const payload = changes;
      const res = await variantsApi.updateVariant(variantId, payload);
      // Actualizar en cache local
      setQuickEditVariants((prev) => {
        const updated = {};
        for (const pid in prev) {
          updated[pid] = prev[pid].map((v) => v.id === variantId ? res.data : v);
        }
        return updated;
      });
      // Lo guardado pasa a ser lo mostrado y la nueva base de la variante
      // Antes: solo stock y stockBase = res.data.stock
      if (res.data) {
        // 01/12/2026: con `vals` (lo mandado) no se pisa lo que se escribió mientras se guardaba.
        // Antes: afterQuickSave(prev[variantId], res.data, "variant")
        setVariantEditValues((prev) => ({ ...prev, [variantId]: afterQuickSave(prev[variantId], res.data, "variant", vals) }));
      }
      toast.success("Variante actualizada");
      toastStockNotice(res.data);
    } catch {
      toast.error("Error al guardar la variante");
    } finally {
      setVariantSaving((prev) => { const n = new Set(prev); n.delete(variantId); return n; });
    }
  };

  const setVariantField = (variantId, field, value) =>
    setVariantEditValues((prev) => ({ ...prev, [variantId]: { ...prev[variantId], [field]: value } }));

  const formatPrice = (price) =>
    new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(price);

  // Stock efectivo para mostrar en la lista y decidir si está sin stock.
  // Stock físico es uno solo: para productos sin variantes es product.stock,
  // para productos con variantes es la suma de los stocks de las variantes (variantStockTotal).
  const effectiveStock = (p) => {
    const hasVariants = (p._count?.variants ?? 0) > 0 || p.variantStockTotal !== null;
    if (!hasVariants) return { stock: p.stock, unlimited: p.stockUnlimited };
    // Con variantes: usar variantStockTotal (suma de variant.stock)
    const unlimited = p.variantStockTotal === -1;
    const stock     = unlimited ? 0 : (p.variantStockTotal ?? 0);
    return { stock, unlimited };
  };

  // Precio de LISTA del producto según el tipo elegido en el panel de filtros (minorista/mayorista).
  // Es el número que se muestra en la fila y contra el que trabajan el rango y el orden por precio,
  // para que el filtro coincida con lo que el admin está viendo en pantalla.
  //
  // Antes esto era retailPrice(p), que miraba SOLO el minorista y por eso no se podía filtrar ni
  // ordenar por el mayorista:
  //   const retailPrice = (p) => (p.salePrice != null && p.salePrice < p.price ? p.salePrice : p.price);
  // Se generaliza a los dos precios en vez de duplicar la función, porque la regla es la misma en
  // ambos casos (la oferta pisa al base solo si es menor) y los tres consumidores — rango, orden y
  // fila — tienen que usar exactamente el mismo número.
  //
  // basePrice() devuelve el precio SIN oferta, para poder mostrarlo tachado al lado del vigente.
  //
  // Devuelve null cuando el producto no tiene cargado ese precio. Pasa sobre todo con el mayorista,
  // que es opcional (wholesalePrice es Float? en el schema), y también con el minorista si todavía
  // no se cargó. Los null NO entran en el rango (no hay número que comparar) y el orden los manda
  // al final en los dos sentidos, marcados en la fila, para poder encontrar los que falta completar.
  //
  // LO QUE NO MIRA, a propósito: los tramos por cantidad (priceTiers / wholesalePriceTiers) y el
  // precio propio de cada variante. Un producto con variantes se ordena por su precio base, que es
  // el que muestra la fila — el listado es una fila por producto, no por variante, así que no hay
  // un único precio "de la variante" que mostrar u ordenar.
  const basePrice = (p, type = priceType) =>
    (type === "wholesale" ? p.wholesalePrice : p.price) ?? null;

  // Qué precios tiene sentido mostrar según para quién se vende el producto. Uno que es solo para
  // mayoristas no tiene precio minorista: la edición rápida mostraba igual esos dos campos, así que
  // quedaba a la vista un precio viejo que ya no se usa en ningún lado (y que además salía como
  // "$ 0,00" en la fila del listado si se lo dejaba en cero).
  // Un producto sin visibility cargada (los viejos) cuenta como "para todos".
  const vendeAMinoristas = (p) => p.visibility !== "MAYORISTA";
  const vendeAMayoristas = (p) => p.visibility !== "MINORISTA";

  const listPrice = (p, type = priceType) => {
    const base = basePrice(p, type);
    if (base == null) return null;
    const offer = type === "wholesale" ? p.wholesaleSalePrice : p.salePrice;
    return offer != null && offer < base ? offer : base;
  };

  // Categorías elegidas expandidas a toda su descendencia (elegir "Audio" trae "Auriculares").
  const selectedCategoryIds = useMemo(() => {
    const ids = new Set();
    categoryFilter.forEach((id) => idsInBranch(categories, parseInt(id)).forEach((x) => ids.add(x)));
    return ids;
  }, [categoryFilter, categories]);

  // Lista filtrada por el tab activo (Sin stock / Quiebre) sobre TODOS los productos cargados.
  const filteredProducts = products.filter((p) => {
    const { stock: es, unlimited: eu } = effectiveStock(p);
    // Tabs de stock/capital: son excluyentes entre sí y se evalúan primero.
    if (isSinStock       && !(!eu && es <= 0)) return false;
    if (isQuiebreStock   && !(p.stockBreak !== null && !eu && es > 0 && es <= p.stockBreak)) return false;
    // Filtros del capital (mismo criterio que la tarjeta): capitalStatus lo calcula el backend.
    if (isContabilizados && p.capitalStatus !== "counted") return false;
    if (isIlimitados     && p.capitalStatus !== "unlimited") return false;

    // Proveedores (multi). "none" = productos sin proveedor asignado, para poder encontrarlos y
    // completarlos; se puede combinar con proveedores concretos.
    // OJO: es el proveedor del PRODUCTO. Una variante puede tener el suyo propio (ProductVariant.
    // supplierId) y eso no se refleja acá — el listado muestra un producto por fila, no variantes.
    if (supplierFilter.length > 0) {
      const ok = p.supplier
        ? supplierFilter.includes(String(p.supplier.id))
        : supplierFilter.includes("none");
      if (!ok) return false;
    }

    // Categorías (multi). Elegir una categoría incluye toda su descendencia: si no, seleccionar un
    // padre no traería nada porque los productos se asignan a las hojas (ver idsInBranch).
    if (categoryFilter.length > 0) {
      const ok = (p.categories || []).some((c) => selectedCategoryIds.has(c.id));
      if (!ok) return false;
    }

    // Rango de precio. Solo aplica a los productos de la moneda elegida (ver priceCurrency) y mira
    // el precio del tipo elegido (minorista/mayorista, ver priceType).
    const min = priceMin === "" ? null : parseFloat(priceMin);
    const max = priceMax === "" ? null : parseFloat(priceMax);
    if (min !== null || max !== null) {
      if ((p.currency || "ARS") !== priceCurrency) return false;
      // Antes: const precio = retailPrice(p);  → siempre el minorista.
      const precio = listPrice(p);
      // Sin precio de ese tipo cargado no hay número que comparar contra el rango, así que queda
      // afuera. Se los sigue viendo con el rango vacío (el orden los manda al final, marcados).
      if (precio == null) return false;
      if (min !== null && !isNaN(min) && precio < min) return false;
      if (max !== null && !isNaN(max) && precio > max) return false;
    }

    return true;
  });

  // Orden. Sin sort explícito se respeta el que ya trae el backend (más nuevos primero, o por
  // relevancia si hay búsqueda), por eso se ordena una COPIA solo cuando hace falta.
  const sortedProducts = (() => {
    if (sortBy === "default") return filteredProducts;
    const list = [...filteredProducts];
    if (sortBy === "soldDesc") return list.sort((a, b) => (b.totalSold || 0) - (a.totalSold || 0));
    if (sortBy === "soldAsc")  return list.sort((a, b) => (a.totalSold || 0) - (b.totalSold || 0));
    // Por precio: primero se agrupan por moneda (ARS y después USD) y recién ahí se comparan los
    // números. Ordenar por el valor crudo pondría un producto de USD 25 al fondo de "mayor a menor"
    // cuando en realidad es de los más caros del catálogo.
    // El precio que se compara es el del tipo elegido (minorista/mayorista, ver listPrice).
    const dir = sortBy === "priceDesc" ? -1 : 1;
    return list.sort((a, b) => {
      const pa = listPrice(a);
      const pb = listPrice(b);
      // Los que no tienen ese precio cargado van al final SIEMPRE, sin importar el sentido del
      // orden ni la moneda: son un "falta completar", no un precio bajo.
      // Antes se resolvía con (retailPrice(a) ?? 0), que los trataba como $0 y los amontonaba
      // arriba de todo en "menor a mayor" — justo donde estorban para leer los más baratos reales.
      if (pa == null || pb == null) {
        if (pa == null && pb == null) return 0;
        return pa == null ? 1 : -1;
      }
      const ca = (a.currency || "ARS") === "USD" ? 1 : 0;
      const cb = (b.currency || "ARS") === "USD" ? 1 : 0;
      if (ca !== cb) return ca - cb;
      return (pa - pb) * dir;
    });
  })();

  // Cuántos filtros hay activos. Va como globito en el botón "Filtros": con el panel cerrado es la
  // única señal de que la lista está recortada.
  const activeFilterCount =
    (sortBy !== "default" ? 1 : 0) +
    (supplierFilter.length > 0 ? 1 : 0) +
    (categoryFilter.length > 0 ? 1 : 0) +
    (priceMin !== "" || priceMax !== "" ? 1 : 0) +
    // "Mayorista" cuenta como filtro activo aunque por sí solo no recorte la lista: cambia el precio
    // que se ve en cada fila y el significado del orden por precio. Con el panel cerrado el globito
    // es la única señal de que el listado no está mostrando los precios de siempre.
    (priceType !== "retail" ? 1 : 0);
  const hasActiveFilters = activeFilterCount > 0;
  const clearFilters = () => {
    setSortBy("default");
    setSupplierFilter([]);
    setCategoryFilter([]);
    setPriceMin("");
    setPriceMax("");
    setPriceCurrency("ARS");
    setPriceType("retail");
  };

  // Pinta uno de los SORT_GROUPS. Antes los dos salían de un .map() sobre SORT_GROUPS, pero ahora
  // el de precio va adentro del bloque PRECIO y el de ventas suelto, así que hay que poder pedirlos
  // de a uno sin duplicar el markup de los botones.
  const renderSortGroup = (groupKey) => {
    const group = SORT_GROUPS.find((g) => g.group === groupKey);
    if (!group) return null;
    return (
      <div className="flex flex-col gap-1">
        <label className="text-xs font-semibold text-slate-500">Ordenar por {group.label.toLowerCase()}</label>
        <div className="flex rounded-lg border border-slate-300 overflow-hidden w-fit">
          {group.options.map((o) => (
            <button
              key={o.key}
              type="button"
              onClick={() => setSortBy((cur) => (cur === o.key ? "default" : o.key))}
              className={[
                "px-3 py-1.5 text-sm font-medium transition-colors whitespace-nowrap",
                sortBy === o.key ? "bg-blue-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50",
              ].join(" ")}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
    );
  };

  // Opciones de los desplegables. Las categorías se aplanan conservando `depth` para sangrarlas.
  const supplierOptions = [
    { value: "none", label: "— Sin proveedor asignado —" },
    ...suppliers.map((s) => ({ value: String(s.id), label: s.name })),
  ];
  const categoryOptions = flattenTree(categories).map((c) => ({
    value: String(c.id),
    label: c.name,
    depth: c.depth,
  }));
  // Paginación en el cliente: 50 por página. Clampeamos la página actual por si el filtro achicó la lista.
  const listTotalPages = Math.max(1, Math.ceil(sortedProducts.length / PER_PAGE));
  const safePage = Math.min(page, listTotalPages);
  const pagedProducts = sortedProducts.slice((safePage - 1) * PER_PAGE, safePage * PER_PAGE);

  return (
    <AdminLayout title="Productos">
      <div className="space-y-4">

        {/* ── Capital en stock ─────────────────────────────────────────────── */}
        {(() => {
          // Capital calculado en el backend por producto (stockCapital + capitalStatus). Ya considera
          // las variantes FINITAS: antes se usaba p.stock/p.stockUnlimited a nivel producto, así que un
          // producto con una variante ilimitada quedaba excluido completo y no se contaban las unidades
          // reales de sus otras variantes. Ver getProductsAdmin.
          // Antes:
          // const withCost     = products.filter(p => !p.stockUnlimited && p.cost != null && p.cost > 0);
          // const sinCosto     = products.filter(p => !p.stockUnlimited && (p.cost == null || p.cost <= 0)).length;
          // const capitalTotal = withCost.reduce((sum, p) => sum + p.stock * p.cost, 0);
          // const infinitos    = products.filter(p => p.stockUnlimited).length;
          const counted      = products.filter(p => p.capitalStatus === "counted");
          const sinCosto     = products.filter(p => p.capitalStatus === "noCost").length;
          const infinitos    = products.filter(p => p.capitalStatus === "unlimited").length;
          const capitalTotal = products.reduce((sum, p) => sum + (p.stockCapital || 0), 0);
          return (
            <div className="rounded-2xl bg-gradient-to-r from-slate-800 to-slate-700 text-white px-6 py-5 flex flex-col sm:flex-row sm:items-center gap-4 shadow-lg">
              <div className="flex-1">
                <p className="text-slate-400 text-xs font-semibold uppercase tracking-widest mb-1">Capital total en stock</p>
                <p className="text-4xl font-extrabold tracking-tight">
                  {/* Si la lista no se pudo leer no hay capital que mostrar (antes: $ 0, 01/12/2026) */}
                  {listError
                    ? "—"
                    : new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", maximumFractionDigits: 0 }).format(capitalTotal)}
                </p>
              </div>
              <div className="flex flex-col gap-1 text-sm sm:text-right">
                {/* Clickeable: filtra la lista a los productos contabilizados (con stock finito y costo) */}
                <button
                  type="button"
                  onClick={() => goTab("contabilizados")}
                  title="Ver solo los productos contabilizados"
                  className={`text-left sm:text-right hover:underline cursor-pointer transition-colors ${
                    isContabilizados ? "text-white font-semibold" : "text-slate-300 hover:text-white"
                  }`}
                >
                  <span className="font-semibold text-white">{counted.length}</span> producto{counted.length !== 1 ? "s" : ""} contabilizados&nbsp;›
                </button>
                {sinCosto > 0 && (
                  <span className="text-amber-400 font-medium">
                    ⚠ {sinCosto} sin costo — no incluidos
                  </span>
                )}
                {infinitos > 0 && (
                  // Clickeable: filtra la lista a los productos con stock ilimitado (no sumados al capital)
                  <button
                    type="button"
                    onClick={() => goTab("ilimitados")}
                    title="Ver solo los productos con stock ilimitado"
                    className={`text-left sm:text-right hover:underline cursor-pointer transition-colors ${
                      isIlimitados ? "text-white font-semibold" : "text-slate-400 hover:text-white"
                    }`}
                  >
                    ∞ {infinitos} con stock ilimitado — no incluidos&nbsp;›
                  </button>
                )}
              </div>
            </div>
          );
        })()}

        {/* Header con búsqueda y botón crear */}
        <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-center justify-between">
          <form onSubmit={handleSearch} className="flex gap-2 flex-1 max-w-md">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="input"
              placeholder="Buscar productos..."
            />
            <button type="submit" className="btn-secondary px-4" title={searching ? "Buscando…" : "Buscar"}>
              {searching
                ? <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent align-middle" />
                : "🔍"}
            </button>
          </form>

          {/* Botón de filtros: abre/cierra el panel de abajo. Va acá, pegado al buscador, porque es
              la misma tarea (acotar el listado) y así no ocupa una fila propia siempre visible. */}
          <button
            type="button"
            onClick={() => setShowFilters((v) => !v)}
            className={[
              "flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold border transition-colors shrink-0",
              hasActiveFilters || showFilters
                ? "bg-blue-600 text-white border-blue-600 hover:bg-blue-700"
                : "bg-white text-slate-600 border-slate-300 hover:border-slate-400",
            ].join(" ")}
            title="Filtrar y ordenar el listado"
          >
            {/* Emoji y no la fuente de iconos: el resto del panel admin usa emojis (💲, 📥, 🔍) y
                material-symbols solo se usa en la tienda pública. */}
            🎚️ Filtros
            {activeFilterCount > 0 && (
              <span className="bg-white text-blue-700 text-xs font-bold rounded-full px-1.5 min-w-[20px]">
                {activeFilterCount}
              </span>
            )}
          </button>

          <div className="flex items-center gap-2 sm:ml-auto">
            <button
              onClick={() => setShowPriceModal(true)}
              className="btn-secondary flex items-center gap-2"
              title="Ajuste masivo de precios"
            >
              💲 Ajustar precios
            </button>
            {/* Botón "Exportar Excel" movido a la vista de Generar Flyer (AdminFlyer.jsx)
                donde el admin selecciona productos específicos antes de exportar */}
            {/* <button
              onClick={() => setShowExportModal(true)}
              className="btn-secondary flex items-center gap-2"
              title="Exportar productos a Excel"
            >
              📥 Exportar Excel
            </button> */}
            <button onClick={() => navigate("/admin/productos/nuevo")} className="btn-primary">
              + Nuevo producto
            </button>
          </div>
        </div>

        {/* Pestañas de filtro */}
        {(() => {
          const tabs = [
            { key: "all",            label: "Todos" },
            { key: "sinstock",       label: "Sin stock" },
            { key: "quiebrestock",   label: "Quiebre de stock" },
            // Filtros del capital (también se llegan clickeando los números de la tarjeta de arriba)
            { key: "contabilizados", label: "Contabilizados" },
            { key: "ilimitados",     label: "Stock ilimitado" },
          ];
          // Quiebre de stock: stock entre 1 y stockBreak. Productos en 0 ya están en "Sin stock".
          const lowStockCount = products.filter(p => { const { stock: es, unlimited: eu } = effectiveStock(p); return p.stockBreak != null && !eu && es > 0 && es <= p.stockBreak; }).length;
          return (
            <div className="flex gap-2 flex-wrap">
              {tabs.map(t => (
                <button
                  key={t.key}
                  onClick={() => goTab(t.key)}
                  className={[
                    "px-4 py-1.5 rounded-full text-sm font-semibold border transition-colors",
                    activeTab === t.key
                      ? "bg-blue-600 text-white border-blue-600"
                      : "bg-white text-slate-600 border-slate-300 hover:border-slate-400",
                  ].join(" ")}
                >
                  {t.label}
                  {t.key === "quiebrestock" && lowStockCount > 0 && (
                    <span className="ml-1.5 bg-red-500 text-white text-xs rounded-full px-1.5 py-0.5">{lowStockCount}</span>
                  )}
                </button>
              ))}
            </div>
          );
        })()}

        {/* ── Panel de filtros (se abre con el botón "Filtros" de arriba) ────
            Todo se resuelve en el cliente sobre los productos ya cargados (el listado del admin se
            trae completo con all=true), así que filtrar no dispara una consulta nueva. */}
        {showFilters && (
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-4">
            <div className="flex flex-wrap items-end gap-x-6 gap-y-4">

              {/* ── Bloque PRECIO ────────────────────────────────────────────
                  El orden por precio y el rango miran el MISMO número, así que van juntos y debajo
                  del selector minorista/mayorista que decide cuál es ese número. Antes el orden
                  estaba a la izquierda de todo y el rango en la otra punta de la fila: con un tipo
                  de precio de por medio quedaba imposible ver que el selector gobierna a los dos. */}
              <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 flex flex-col gap-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold uppercase tracking-wide text-slate-500">Precio</span>
                  <div className="flex rounded-lg border border-slate-300 overflow-hidden">
                    {PRICE_TYPES.map((t) => (
                      <button
                        key={t.key}
                        type="button"
                        onClick={() => setPriceType(t.key)}
                        className={[
                          "px-3 py-1 text-xs font-semibold transition-colors",
                          priceType === t.key ? "bg-blue-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50",
                        ].join(" ")}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs text-slate-400">
                    ordena y filtra por el precio {priceType === "wholesale" ? "mayorista" : "minorista"}
                  </span>
                </div>

                <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
                  {/* Orden por precio. Solo puede haber UN orden activo en todo el panel: elegir acá
                      limpia el de ventas, y volver a tocar la opción activa vuelve al orden por defecto. */}
                  {renderSortGroup("price")}

                  {/* Rango de precio */}
                  <div className="flex flex-col gap-1">
                    <label className="text-xs font-semibold text-slate-500">
                      Rango {priceCurrency === "USD" ? "(USD)" : "(pesos)"}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min="0"
                        placeholder="Desde"
                        value={priceMin}
                        onChange={(e) => setPriceMin(e.target.value)}
                        className="border border-slate-300 rounded-lg px-2 py-1.5 text-sm w-24 focus:outline-none focus:border-blue-500"
                      />
                      <span className="text-slate-400 text-sm">–</span>
                      <input
                        type="number"
                        min="0"
                        placeholder="Hasta"
                        value={priceMax}
                        onChange={(e) => setPriceMax(e.target.value)}
                        className="border border-slate-300 rounded-lg px-2 py-1.5 text-sm w-24 focus:outline-none focus:border-blue-500"
                      />
                      {/* Moneda del rango: el filtro deja pasar solo los productos de esta moneda. Sin
                          esto, "hasta 1000" mezclaría un producto de USD 25 con uno de $1.000.
                          La moneda es del PRODUCTO (p.currency), así que vale igual para el precio
                          minorista y para el mayorista — no hace falta duplicarla por tipo. */}
                      <div className="flex rounded-lg border border-slate-300 overflow-hidden">
                        {["ARS", "USD"].map((c) => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => setPriceCurrency(c)}
                            className={[
                              "px-2 py-1.5 text-xs font-semibold transition-colors",
                              priceCurrency === c ? "bg-blue-600 text-white" : "bg-white text-slate-500 hover:bg-slate-50",
                            ].join(" ")}
                          >
                            {c === "ARS" ? "$" : "USD"}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Orden por ventas: queda afuera del bloque PRECIO porque es otro criterio y el
                  selector minorista/mayorista no lo toca. */}
              {renderSortGroup("sales")}

              {/* Proveedores y categorías: selección múltiple */}
              {/* 01/12/2026: si la lista de proveedores no se pudo leer, se avisa en vez de mostrar solo
                  "Sin proveedor asignado" como si no hubiera ninguno */}
              {suppliersError ? (
                <LoadErrorRetry compact message="No se pudieron cargar los proveedores" onRetry={fetchSuppliers} />
              ) : (
              <MultiSelectDropdown
                label="Proveedores"
                options={supplierOptions}
                value={supplierFilter}
                onChange={setSupplierFilter}
                placeholder="Todos"
                searchable={supplierOptions.length > 8}
              />
              )}

              <MultiSelectDropdown
                label="Categorías"
                options={categoryOptions}
                value={categoryFilter}
                onChange={setCategoryFilter}
                placeholder="Todas"
                searchable={categoryOptions.length > 8}
              />

              {/* El bloque "Rango de precio" que estaba acá se movió arriba, adentro del bloque
                  PRECIO, para que quede pegado al selector minorista/mayorista y al orden por
                  precio (los tres trabajan contra el mismo número). No se borró: es el mismo
                  markup, ver el bloque PRECIO al principio de esta fila. */}
            </div>

            {/* Pie: resultado y limpiar */}
            <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-3">
              <span className="text-xs text-slate-500">
                {hasActiveFilters
                  ? `${sortedProducts.length} producto${sortedProducts.length !== 1 ? "s" : ""} con estos filtros`
                  : "Sin filtros aplicados"}
              </span>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="px-3 py-1.5 rounded-lg text-sm font-semibold text-slate-600 border border-slate-300 hover:bg-slate-50 transition-colors"
                >
                  ✕ Limpiar filtros
                </button>
              )}
            </div>
          </div>
        )}

        {/* Lista de productos en cards */}
        {loading ? (
          <div className="flex justify-center py-20">
            <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600" />
          </div>
        ) : listError ? (
          // 01/12/2026: antes un error caía en "No hay productos. ¡Crea el primero!" (o, al buscar, dejaba
          // la lista anterior como si fuera el resultado de la búsqueda nueva)
          <LoadErrorRetry
            message="No se pudieron cargar los productos"
            detail="No es que no haya: el servidor no respondió. El capital de arriba tampoco está calculado."
            onRetry={() => fetchProducts(search)}
          />
        ) : products.length === 0 ? (
          <div className="card py-16 text-center text-slate-400">
            {/* Antes decía siempre "No hay productos. ¡Crea el primero!", también al buscar algo que no está */}
            {search.trim()
              ? <>Ningún producto coincide con «{search.trim()}». Se busca por nombre o SKU.</>
              : "No hay productos. ¡Crea el primero!"}
          </div>
        ) : (
          <>
          <div className="space-y-3">
            {/* Antes se filtraba+mapeaba acá mismo sobre todo `products`. Ahora el filtro por tab y la
                paginación (50/pág) se calculan arriba en `pagedProducts`, para poder mostrar controles de página. */}
            {/* {products.filter(p => {
              const { stock: es, unlimited: eu } = effectiveStock(p);
              if (isSinStock)     return !eu && es <= 0;
              if (isQuiebreStock) return p.stockBreak !== null && !eu && es > 0 && es <= p.stockBreak;
              return true;
            }).map((p) => { */}
            {pagedProducts.map((p) => {
              const img = p.images?.[0];
              // Antes: getCategoryBreadcrumb(p.category) — ahora M2M array
              // Se le pasa el árbol de categorías porque el breadcrumb ahora muestra la ruta
              // completa y el producto solo trae su categoría con un nivel de `parent`.
              const breadcrumb = getProductCategoryLabels(categories, p.categories);
              const isQuickOpen = openQuickEdit.has(p.id);
              const qv = quickEditValues[p.id] || {};
              const isSaving = quickEditSaving.has(p.id);
              const sku = p.sku || nameToSku(p.name);
              const pCurrencyLabel = p.currency === "USD" ? "USD" : "$";

              return (
                // Con el menú ⋮ abierto no recorta (overflow-hidden): si no, el menú quedaba cortado por el borde de
                // la tarjeta y "Publicar en Mercado Libre" y "Eliminar" no se veían (09/12/2026).
                <div key={p.id} className={`bg-white rounded-xl border border-slate-200 shadow-sm ${openMenuId === p.id ? "" : "overflow-hidden"}`}>
                  {/* Cabecera del producto */}
                  <div className="flex items-center gap-4 px-5 py-4">
                    {/* Imagen del producto */}
                    <div className="w-12 h-12 rounded-full overflow-hidden bg-slate-100 flex-shrink-0 border border-slate-200">
                      {img ? (
                        <img src={getImageUrl(img)} alt={p.name} className="w-full h-full object-cover" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-xl">📦</div>
                      )}
                    </div>

                    {/* Info del producto */}
                    <div className="flex-1 min-w-0">
                      {breadcrumb && (
                        <p className="text-xs text-slate-400 mb-0.5 truncate">{breadcrumb}</p>
                      )}
                      {/* Antes era un <p> no clickeable:
                      <p className="font-bold text-slate-800 text-sm uppercase tracking-wide truncate">
                        {p.name}
                      </p>
                      Ahora el título abre la edición del producto (igual que el botón "Editar producto"). */}
                      <button
                        type="button"
                        onClick={() => openEdit(p)}
                        title="Editar producto"
                        className="block w-full text-left font-bold text-slate-800 text-sm uppercase tracking-wide truncate hover:text-blue-600 hover:underline cursor-pointer"
                      >
                        {p.name}
                      </button>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-0.5">
                        {p.sku && (
                          <span className="text-xs text-slate-400 font-mono">SKU: {p.sku}</span>
                        )}
                        {(() => {
                          const es = effectiveStock(p);
                          const hasVariants = (p._count?.variants ?? 0) > 0;
                          // Sin variantes y contando el depósito: "Ilimitado · depósito 3" (10/12/2026)
                          const stockNode = es.unlimited
                            ? (!hasVariants && isCounted(p) ? <>Ilimitado · <span className={p.stock < 0 ? "text-amber-700" : undefined}>{depotText(p)}</span></> : "Ilimitado")
                            : es.stock === 0
                              ? <span className="text-red-500">Sin stock</span>
                              : es.stock <= 5
                                ? <span className="text-orange-500">{es.stock} unid.</span>
                                : <span className="text-green-600">{es.stock} unid.</span>;
                          return (
                            <span className="text-xs text-slate-500">
                              Stock: {stockNode}
                              {hasVariants && !es.unlimited && <span className="text-slate-400 ml-1">(variantes)</span>}
                            </span>
                          );
                        })()}
                        {(p._count?.variants ?? 0) > 0 && (
                          <span className="text-xs text-slate-400 hidden sm:inline">
                            {p._count.variants} variante{p._count.variants !== 1 ? "s" : ""} activa{p._count.variants !== 1 ? "s" : ""}.
                          </span>
                        )}
                        {p.totalSold > 0 && (
                          <span className="text-xs text-emerald-600 font-medium">
                            🛒 {p.totalSold} vendida{p.totalSold !== 1 ? "s" : ""}
                          </span>
                        )}
                        {/* Precio y proveedor: se agregaron junto con los filtros de precio/proveedor.
                            Sin verlos en la fila, el resultado de filtrar por esos criterios no se
                            podía leer (había que abrir "Edición rápida" producto por producto).
                            El precio que se muestra es el del tipo elegido en el panel de filtros
                            (minorista/mayorista): tiene que ser EL MISMO número contra el que
                            trabajan el rango y el orden, si no el resultado no se puede verificar.
                            Antes era fijo el minorista:
                              {p.price != null && (... formatPriceCurrency(retailPrice(p), ...))} */}
                        {(() => {
                          // El producto puede no venderse al público del filtro (visible solo para
                          // mayoristas mientras el filtro está en minorista, o al revés). Ahí no
                          // tiene precio de ese tipo y la fila mostraba "$ 0,00": se muestra el
                          // precio que sí tiene, aclarando de cuál se trata.
                          const aplicaAlFiltro = priceType === "wholesale" ? vendeAMayoristas(p) : vendeAMinoristas(p);
                          const tipo    = aplicaAlFiltro ? priceType : (priceType === "wholesale" ? "retail" : "wholesale");
                          const vigente = listPrice(p, tipo);
                          const base    = basePrice(p, tipo);
                          // Sin ese precio cargado (típico del mayorista, que es opcional): se avisa
                          // en vez de no mostrar nada. Filtrar por mayorista sirve también para
                          // encontrar los que falta completar, como "sin proveedor asignado".
                          // Solo se avisa de lo que de verdad falta: si el producto no se vende a
                          // ese público, no hay nada que completar.
                          if (vigente == null) {
                            if (priceType !== "wholesale" || !aplicaAlFiltro) return null;
                            return (
                              <span className="text-xs text-amber-600 font-medium">
                                ⚠️ sin precio mayorista
                              </span>
                            );
                          }
                          return (
                            <span className="text-xs text-slate-600 font-semibold">
                              {/* Se aclara de qué precio se trata cuando no es el minorista de
                                  siempre: el número solo no se distingue. */}
                              {tipo === "wholesale" && (
                                <span className="mr-1 font-bold text-slate-400">May.</span>
                              )}
                              {tipo === "retail" && !aplicaAlFiltro && (
                                <span className="mr-1 font-bold text-slate-400">Min.</span>
                              )}
                              {formatPriceCurrency(vigente, p.currency)}
                              {vigente !== base && (
                                <span className="ml-1 font-normal text-slate-400 line-through">
                                  {formatPriceCurrency(base, p.currency)}
                                </span>
                              )}
                            </span>
                          );
                        })()}
                        {p.supplier && (
                          <span className="text-xs text-slate-400 hidden sm:inline">
                            🏭 {p.supplier.name}
                          </span>
                        )}
                        {p.featured && (
                          <span className="text-xs text-blue-600 font-medium hidden sm:inline">⭐ Destacado</span>
                        )}
                      </div>
                    </div>

                    {/* Controles derecha */}
                    <div className="flex items-center gap-3 flex-shrink-0">
                      {/* Toggle Publicado */}
                      {(() => {
                        const { stock: es, unlimited: eu } = effectiveStock(p);
                        const sinStock = !eu && es <= 0;
                        return (
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-slate-500 hidden sm:block">
                              {sinStock ? "Sin stock" : p.active ? "Publicado" : "Inactivo"}
                            </span>
                            <button
                              onClick={() => handleToggleActive(p)}
                              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none ${
                                sinStock ? "bg-slate-200 cursor-not-allowed opacity-50" : p.active ? "bg-green-500" : "bg-slate-300"
                              }`}
                              title={sinStock ? "Sin stock — agregá stock para publicar" : p.active ? "Click para despublicar" : "Click para publicar"}
                            >
                              <span
                                className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                                  p.active ? "translate-x-6" : "translate-x-1"
                                }`}
                              />
                            </button>
                          </div>
                        );
                      })()}
                      </div>

                      {/* Ver en la web: abre la ficha de la tienda en otra pestaña. Si el producto está
                          despublicado a mano, la ficha la ve solo el admin (ver getProduct en el backend). */}
                      <a
                        href={`/producto/${p.slug || p.id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={p.hiddenByAdmin
                          ? "Está despublicado: la ficha la ves vos porque sos administrador, los clientes no"
                          : "Abre la ficha del producto en la tienda, en otra pestaña"}
                        className="hidden lg:inline-flex items-center px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold transition-colors whitespace-nowrap"
                      >
                        Ver en la web ↗
                      </a>

                      {/* Botón Editar producto (abre modal completo) */}
                      <div className="hidden sm:flex flex-col gap-1">
                        <button
                          onClick={() => openEdit(p)}
                          disabled={editOpeningId === p.id}
                          className="px-4 py-2 rounded-lg bg-green-500 hover:bg-green-600 text-white text-sm font-semibold transition-colors disabled:opacity-60"
                        >
                          {/* Antes: siempre "Editar producto" (la ficha abría al toque con la fila del listado) */}
                          {editOpeningId === p.id ? "Abriendo…" : "Editar producto"}
                        </button>
                        {/* "Guardar todo" — solo aparece cuando hay 2+ variantes y la edición rápida está abierta.
                            Guarda el producto Y todas las variantes en un único click. */}
                        {isQuickOpen && quickEditLoad[p.id] === "ok" && (quickEditVariants[p.id]?.length ?? 0) >= 2 && (
                          <button
                            onClick={async () => {
                              const variants = quickEditVariants[p.id] || [];
                              // Guarda el producto (precios, costo, etc.) + todas las variantes en paralelo.
                              // 01/12/2026: solo los que tienen cambios (antes se mandaban todos con todos
                              // sus precios, ver handleVariantQuickSave); si ninguno cambió, se avisa.
                              const conCambios = variants.filter((v) => variantEditValues[v.id] && Object.keys(quickVariantPayload(variantEditValues[v.id])).length > 0);
                              const productoCambio = quickEditValues[p.id] && Object.keys(quickProductPayload(quickEditValues[p.id])).length > 0;
                              if (!productoCambio && conCambios.length === 0) { toast("No hay cambios para guardar", { icon: "ℹ️" }); return; }
                              await Promise.all([
                                handleQuickSave(p, { quiet: true }),
                                ...conCambios.map((v) => handleVariantQuickSave(v.id, { quiet: true })),
                              ]);
                            }}
                            disabled={isSaving}
                            className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors disabled:opacity-50"
                          >
                            Guardar todo
                          </button>
                        )}
                      </div>

                      {/* Menú tres puntos */}
                      <div className="relative" ref={openMenuId === p.id ? menuRef : null}>
                        <button
                          onClick={() => setOpenMenuId(openMenuId === p.id ? null : p.id)}
                          className="p-2 rounded-lg hover:bg-slate-100 text-slate-500 transition-colors"
                          title="Más opciones"
                        >
                          ⋮
                        </button>
                        {openMenuId === p.id && (
                          <div className="absolute right-0 top-full mt-1 bg-white border border-slate-200 rounded-xl shadow-lg z-20 py-1 min-w-[160px]">
                            {/* Mostrar "Editar" en móvil donde el botón verde está oculto */}
                            <button
                              onClick={() => { openEdit(p); setOpenMenuId(null); }}
                              className="w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 sm:hidden"
                            >
                              ✏️ Editar producto
                            </button>
                            {/* En pantallas chicas el botón "Ver en la web" está oculto (no entra con el nombre): va acá */}
                            <a
                              href={`/producto/${p.slug || p.id}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={() => setOpenMenuId(null)}
                              className="block w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 lg:hidden"
                            >
                              🌐 Ver en la web
                            </a>
                            <button
                              onClick={() => { setHistoryProduct(p); setOpenMenuId(null); }}
                              className="w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50"
                            >
                              📋 Historial de stock
                            </button>
                            <button
                              onClick={() => { setMlProduct(p); setOpenMenuId(null); }}
                              className="w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50"
                            >
                              🤝 Publicar en Mercado Libre
                            </button>
                            <button
                              onClick={() => handleDelete(p)}
                              className="w-full text-left px-4 py-2 text-sm text-red-600 hover:bg-red-50"
                            >
                              🗑️ Eliminar
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                  {/* Botón de edición rápida */}
                  <div className="border-t border-slate-100">
                    <button
                      onClick={() => toggleQuickEdit(p)}
                      className="flex items-center gap-2 px-5 py-2.5 text-sm text-slate-600 hover:bg-slate-50 w-full transition-colors font-medium"
                    >
                      <span>{isQuickOpen ? "Cerrar edición rápida" : "Edición rápida"}</span>
                      <span className={`transition-transform ${isQuickOpen ? "rotate-180" : ""}`}>
                        ∧
                      </span>
                    </button>

                    {/* Panel de edición rápida */}
                    {isQuickOpen && (
                      <div className="border-t border-slate-100 bg-slate-50 overflow-x-auto">
                        <table className="w-full text-sm">
                          <thead>
                            {/* Anchos compactos en md, más generosos desde xl — antes el botón Guardar
                                quedaba fuera de pantalla en laptops de ~1024-1366px y había que scrollear */}
                            <tr className="text-left text-xs text-slate-500 font-semibold uppercase tracking-wide border-b border-slate-200">
                              <th className="px-3 py-3 w-44 xl:w-56">Variantes</th>
                              <th className="px-2 py-3 w-24 xl:w-32">Stock</th>
                              <th className="px-2 py-3 w-24 xl:w-32">Costo</th>
                              {/* Para productos CON variantes: una sola columna "Precios" con los 4 inputs apilados según visibility.
                                  Para productos SIN variantes: 4 columnas separadas (formato original). */}
                              {(p._count?.variants ?? 0) === 0 ? <>
                                {/* Solo las columnas del público al que se le vende este producto:
                                    las otras no aplican (ver vendeAMinoristas/vendeAMayoristas). */}
                                {vendeAMinoristas(p) && <>
                                  <th className="px-2 py-3 w-28 xl:w-36">Precio minorista</th>
                                  <th className="px-2 py-3 w-28 xl:w-36">Oferta minorista</th>
                                </>}
                                {vendeAMayoristas(p) && <>
                                  <th className="px-2 py-3 w-28 xl:w-36">Precio mayorista</th>
                                  <th className="px-2 py-3 w-28 xl:w-36">Oferta mayorista</th>
                                </>}
                              </> : (
                                <th className="px-2 py-3 w-40 xl:w-48">Precios</th>
                              )}
                              <th className="px-2 py-3 w-24 xl:w-32">SKU</th>
                            </tr>
                          </thead>
                          <tbody>
                            {/* 01/12/2026: los campos se muestran recién con el producto (y sus variantes)
                                leído al abrir. Mientras se lee, o si falló, no hay campos: no se puede
                                guardar algo que no se leyó. Antes: "Cargando variantes..." para siempre si fallaba. */}
                            {quickEditLoad[p.id] !== "ok" ? (
                              <tr>
                                <td colSpan={8} className="px-5 py-4 text-center text-sm">
                                  {quickEditLoad[p.id] === "error" ? (
                                    <LoadErrorRetry
                                      compact
                                      message={(p._count?.variants ?? 0) > 0 ? "No se pudieron cargar el producto y sus variantes" : "No se pudieron cargar los datos actuales del producto"}
                                      onRetry={() => loadQuickEdit(p)}
                                    />
                                  ) : (
                                    <span className="text-slate-400">{(p._count?.variants ?? 0) > 0 ? "Cargando variantes..." : "Cargando..."}</span>
                                  )}
                                </td>
                              </tr>
                            ) : /* Si tiene variantes activas: una fila por variante */
                            (p._count?.variants ?? 0) > 0 ? (
                              quickEditVariants[p.id]
                                ? quickEditVariants[p.id].map((v) => {
                                    const vv = variantEditValues[v.id] || {};
                                    const vSaving = variantSaving.has(v.id);
                                    const variantImg = v.image || img;
                                    const combinationLabel = Array.isArray(v.combination)
                                      ? v.combination.map((c) => c.value).join(" / ")
                                      : "—";
                                    // Moneda de la variante = la del producto (la variante no tiene moneda
                                    // propia; define el número, no la unidad). Se edita en la ficha del producto.
                                    // Antes: (v.currency || p.currency || "ARS") === "USD" ? "USD" : "$"
                                    const vCurrencyLabel = (p.currency || "ARS") === "USD" ? "USD" : "$";
                                    return (
                                      <tr key={v.id} className="border-t border-slate-100">
                                        {/* Variante: imagen + combinación + SKU */}
                                        <td className="px-5 py-3">
                                          <div className="flex items-center gap-3">
                                            <div className="w-10 h-10 rounded-lg overflow-hidden bg-white border border-slate-200 flex-shrink-0">
                                              {variantImg
                                                ? <img src={getImageUrl(variantImg)} alt={combinationLabel} className="w-full h-full object-cover" />
                                                : <div className="w-full h-full flex items-center justify-center text-base">📦</div>}
                                            </div>
                                            <div>
                                              <p className="text-slate-700 font-semibold text-xs">{combinationLabel}</p>
                                              <p className="text-slate-400 text-xs">SKU: {vv.sku || "—"}</p>
                                            </div>
                                          </div>
                                        </td>

                                        {/* Stock variante */}
                                        <td className="px-4 py-3">
                                          {vv.stockUnlimited ? (
                                            <UnlimitedStockQuick
                                              vals={vv}
                                              onLimit={() => setVariantField(v.id, "stockUnlimited", false)}
                                              onCounted={(on) => setVariantEditValues((prev) => ({ ...prev, [v.id]: withCounted(prev[v.id], on) }))}
                                              onStock={(val) => setVariantField(v.id, "stock", val)}
                                            />
                                          ) : (
                                            <div className="flex items-center gap-1">
                                              <input type="number" min="0" value={vv.stock ?? ""} onChange={(e) => setVariantField(v.id, "stock", e.target.value)} className="w-20 px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm text-center" />
                                              <button type="button" onClick={() => setVariantField(v.id, "stockUnlimited", true)} className="text-xs text-blue-600 hover:underline whitespace-nowrap" title="Stock ilimitado">∞</button>
                                            </div>
                                          )}
                                        </td>

                                        {/* Costo variante */}
                                        <td className="px-4 py-3">
                                          <div className="flex items-center gap-1">
                                            <span className="text-slate-400 text-sm">{vCurrencyLabel}</span>
                                            <input type="number" step="0.01" min="0" value={vv.cost ?? ""} onChange={(e) => setVariantField(v.id, "cost", e.target.value)} placeholder="Base" className="w-24 px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm placeholder-slate-300" />
                                          </div>
                                        </td>

                                        {/* Precios — los inputs que se muestran dependen de la visibility heredada del atributo */}
                                        <td className="px-4 py-3">
                                          <div className="flex flex-col gap-1 min-w-[160px]">
                                            {/* Minorista: visible si visibility AMBOS o MINORISTA */}
                                            {(vv.visibility === "MINORISTA" || vv.visibility === "AMBOS") && (
                                              <>
                                                <div className="flex items-center gap-1">
                                                  <span className="text-[10px] text-slate-500 w-10 shrink-0">Min</span>
                                                  <span className="text-slate-400 text-xs">{vCurrencyLabel}</span>
                                                  <input type="number" step="0.01" min="0" value={vv.price ?? ""} onChange={(e) => setVariantField(v.id, "price", e.target.value)} placeholder="Base" className="flex-1 px-2 py-1 border border-slate-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 text-xs placeholder-slate-300" />
                                                </div>
                                                <div className="flex items-center gap-1">
                                                  <span className="text-[10px] text-red-500 w-10 shrink-0">Of.Min</span>
                                                  <span className="text-slate-400 text-xs">{vCurrencyLabel}</span>
                                                  <input type="number" step="0.01" min="0" value={vv.salePrice ?? ""} onChange={(e) => setVariantField(v.id, "salePrice", e.target.value)} placeholder="—" className="flex-1 px-2 py-1 border border-slate-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 text-xs placeholder-slate-300" />
                                                </div>
                                              </>
                                            )}
                                            {/* Mayorista: visible si visibility AMBOS o MAYORISTA */}
                                            {(vv.visibility === "MAYORISTA" || vv.visibility === "AMBOS") && (
                                              <>
                                                <div className="flex items-center gap-1">
                                                  <span className="text-[10px] text-purple-600 w-10 shrink-0">May</span>
                                                  <span className="text-slate-400 text-xs">{vCurrencyLabel}</span>
                                                  <input type="number" step="0.01" min="0" value={vv.wholesalePrice ?? ""} onChange={(e) => setVariantField(v.id, "wholesalePrice", e.target.value)} placeholder="—" className="flex-1 px-2 py-1 border border-slate-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 text-xs placeholder-slate-300" />
                                                </div>
                                                <div className="flex items-center gap-1">
                                                  <span className="text-[10px] text-red-500 w-10 shrink-0">Of.May</span>
                                                  <span className="text-slate-400 text-xs">{vCurrencyLabel}</span>
                                                  <input type="number" step="0.01" min="0" value={vv.wholesaleSalePrice ?? ""} onChange={(e) => setVariantField(v.id, "wholesaleSalePrice", e.target.value)} placeholder="—" className="flex-1 px-2 py-1 border border-slate-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 text-xs placeholder-slate-300" />
                                                </div>
                                              </>
                                            )}
                                          </div>
                                        </td>

                                        {/* SKU variante */}
                                        <td className="px-4 py-3">
                                          <input type="text" value={vv.sku ?? ""} onChange={(e) => setVariantField(v.id, "sku", e.target.value)} placeholder="SKU" className="w-full xl:w-28 px-2 xl:px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm placeholder-slate-300" />
                                        </td>
                                      </tr>
                                    );
                                  })
                                : (
                                  <tr>
                                    <td colSpan={8} className="px-5 py-4 text-center text-slate-400 text-sm">
                                      Cargando variantes...
                                    </td>
                                  </tr>
                                )
                            ) : (
                              /* Sin variantes: fila base del producto */
                              <tr>
                              {/* Columna: variante (imagen + nombre + SKU) */}
                              <td className="px-5 py-4">
                                <div className="flex items-center gap-3">
                                  <div className="w-10 h-10 rounded-lg overflow-hidden bg-white border border-slate-200 flex-shrink-0">
                                    {img ? (
                                      <img src={getImageUrl(img)} alt={p.name} className="w-full h-full object-cover" />
                                    ) : (
                                      <div className="w-full h-full flex items-center justify-center text-base">📦</div>
                                    )}
                                  </div>
                                  <div>
                                    <p className="text-slate-700 font-medium text-xs">Sin atributos</p>
                                    <p className="text-slate-400 text-xs">SKU: {sku}</p>
                                  </div>
                                </div>
                              </td>

                              {/* Columna: Stock */}
                              <td className="px-2 xl:px-4 py-4">
                                {qv.stockUnlimited ? (
                                  <UnlimitedStockQuick
                                    vals={qv}
                                    onLimit={() => setQuickField(p.id, "stockUnlimited", false)}
                                    onCounted={(on) => setQuickEditValues((all) => ({ ...all, [p.id]: withCounted(all[p.id], on) }))}
                                    onStock={(val) => setQuickField(p.id, "stock", val)}
                                  />
                                ) : (
                                  <div className="flex items-center gap-1">
                                    <input type="number" min="0" value={qv.stock ?? ""} onChange={(e) => setQuickField(p.id, "stock", e.target.value)} className="w-20 px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm text-center" />
                                    <button type="button" onClick={() => setQuickField(p.id, "stockUnlimited", true)} className="text-xs text-blue-600 hover:underline whitespace-nowrap">∞</button>
                                  </div>
                                )}
                              </td>
                              {/* Costo base del producto */}
                              {/* Rojo si el costo supera algún precio de venta de la fila (26/11/2026, ver utils/costCheck.js) */}
                              {(() => {
                                const { bajos, ceroDeMas } = preciosBajoCosto(qv.cost, [
                                  ...(vendeAMinoristas(p) ? [{ label: "Precio minorista", value: qv.price }, { label: "Oferta minorista", value: qv.salePrice }] : []),
                                  ...(vendeAMayoristas(p) ? [{ label: "Precio mayorista", value: qv.wholesalePrice }, { label: "Oferta mayorista", value: qv.wholesaleSalePrice }] : []),
                                ]);
                                const alerta = bajos.length > 0;
                                return (
                                  <td className="px-2 xl:px-4 py-4"><div className="flex items-center gap-1"><span className="text-slate-500 text-sm">{pCurrencyLabel}</span><input type="number" step="0.01" min="0" value={qv.cost ?? ""} onChange={(e) => setQuickField(p.id, "cost", e.target.value)} placeholder="—"
                                    title={alerta ? `⚠ El costo es mayor que el ${bajos.map((b) => b.label.toLowerCase()).join(", ")}${ceroDeMas ? ". ¿Tiene un cero de más?" : ""}` : undefined}
                                    className={`w-full xl:w-28 px-2 xl:px-3 py-2 border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm placeholder-slate-300 ${alerta ? "border-red-400 bg-red-50 text-red-700 font-semibold" : "border-slate-300 bg-white"}`} /></div>
                                    {alerta && <p className="mt-1 text-[11px] font-semibold leading-tight text-red-600">⚠ mayor que el precio{ceroDeMas ? " (¿un cero de más?)" : ""}</p>}
                                  </td>
                                );
                              })()}
                              {vendeAMinoristas(p) && <>
                              {/* Precio minorista base del producto */}
                              <td className="px-2 xl:px-4 py-4"><div className="flex items-center gap-1"><span className="text-slate-500 text-sm">{pCurrencyLabel}</span><input type="number" step="0.01" min="0" value={qv.price ?? ""} onChange={(e) => setQuickField(p.id, "price", e.target.value)} className="w-full xl:w-28 px-2 xl:px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm" /></div></td>
                              {/* Oferta minorista */}
                              <td className="px-2 xl:px-4 py-4"><div className="flex items-center gap-1"><span className="text-slate-500 text-sm">{pCurrencyLabel}</span><input type="number" step="0.01" min="0" value={qv.salePrice ?? ""} onChange={(e) => setQuickField(p.id, "salePrice", e.target.value)} placeholder="—" className="w-full xl:w-28 px-2 xl:px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm placeholder-slate-300" /></div></td>
                              </>}
                              {vendeAMayoristas(p) && <>
                              {/* Precio mayorista */}
                              <td className="px-2 xl:px-4 py-4"><div className="flex items-center gap-1"><span className="text-slate-500 text-sm">{pCurrencyLabel}</span><input type="number" step="0.01" min="0" value={qv.wholesalePrice ?? ""} onChange={(e) => setQuickField(p.id, "wholesalePrice", e.target.value)} placeholder="—" className="w-full xl:w-28 px-2 xl:px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm placeholder-slate-300" /></div></td>
                              {/* Oferta mayorista */}
                              <td className="px-2 xl:px-4 py-4"><div className="flex items-center gap-1"><span className="text-slate-500 text-sm">{pCurrencyLabel}</span><input type="number" step="0.01" min="0" value={qv.wholesaleSalePrice ?? ""} onChange={(e) => setQuickField(p.id, "wholesaleSalePrice", e.target.value)} placeholder="—" className="w-full xl:w-28 px-2 xl:px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm placeholder-slate-300" /></div></td>
                              </>}
                              {/* SKU base del producto */}
                              <td className="px-2 xl:px-4 py-4"><input type="text" value={qv.sku ?? ""} onChange={(e) => setQuickField(p.id, "sku", e.target.value)} placeholder="SKU" className="w-full xl:w-28 px-2 xl:px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm placeholder-slate-300" /></td>
                              <td className="px-2 xl:px-4 py-4">
                                <button onClick={() => handleQuickSave(p)} disabled={isSaving} className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 whitespace-nowrap">
                                  {isSaving ? "..." : "Guardar"}
                                </button>
                              </td>
                            </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Si el filtro por tab (o los de precio/proveedor) no deja ningún producto en esta vista */}
          {sortedProducts.length === 0 && (
            <div className="card py-12 text-center text-slate-400">
              {hasActiveFilters ? (
                <>
                  <p>Ningún producto coincide con los filtros.</p>
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="mt-2 text-sm font-semibold text-blue-600 hover:underline"
                  >
                    Limpiar filtros
                  </button>
                </>
              ) : (
                "No hay productos en esta vista."
              )}
            </div>
          )}

          {/* ── Controles de paginación (50 productos por página) ───────────────── */}
          {listTotalPages > 1 && (
            <div className="flex items-center justify-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={safePage <= 1}
                className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-600 text-sm font-semibold text-slate-600 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                ← Anterior
              </button>

              {/* Números de página (compacto: muestra hasta 7 páginas centradas en la actual) */}
              {(() => {
                const pages = [];
                const maxButtons = 7;
                let start = Math.max(1, safePage - 3);
                let end = Math.min(listTotalPages, start + maxButtons - 1);
                start = Math.max(1, end - maxButtons + 1);
                for (let i = start; i <= end; i++) pages.push(i);
                return pages.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setPage(n)}
                    className={`min-w-[2.25rem] px-3 py-2 rounded-lg text-sm font-semibold transition-colors ${
                      n === safePage
                        ? "bg-blue-600 text-white"
                        : "border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700"
                    }`}
                  >
                    {n}
                  </button>
                ));
              })()}

              <button
                type="button"
                onClick={() => setPage((p) => Math.min(listTotalPages, p + 1))}
                disabled={safePage >= listTotalPages}
                className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-600 text-sm font-semibold text-slate-600 dark:text-slate-200 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                Siguiente →
              </button>
            </div>
          )}

          {/* Texto: "Mostrando X–Y de Z" */}
          {sortedProducts.length > 0 && (
            <p className="text-center text-xs text-slate-400 dark:text-slate-500 pt-1">
              Mostrando {(safePage - 1) * PER_PAGE + 1}–{Math.min(safePage * PER_PAGE, sortedProducts.length)} de {sortedProducts.length} productos
            </p>
          )}
          </>
        )}
      </div>

      {/* Modal ajuste masivo de precios */}
      {showPriceModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-5">
            <h2 className="text-lg font-bold text-slate-900">Ajuste masivo de precios</h2>
            <p className="text-sm text-slate-500">Se aplicará a todos los productos, incluyendo precios de oferta y tiers.</p>

            {/* Lista de precios */}
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Lista de precios</p>
              <div className="flex gap-2">
                {["MINORISTA", "MAYORISTA", "AMBOS"].map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setPriceAdjust((p) => ({ ...p, type: t }))}
                    className={`flex-1 py-2 rounded-xl border-2 text-xs font-semibold transition-all ${
                      priceAdjust.type === t
                        ? "border-blue-600 bg-blue-50 text-blue-700"
                        : "border-slate-200 text-slate-500 hover:border-slate-300"
                    }`}
                  >
                    {t === "MINORISTA" ? "🛍 Minorista" : t === "MAYORISTA" ? "🏭 Mayorista" : "↕ Ambos"}
                  </button>
                ))}
              </div>
            </div>

            {/* Tipo de ajuste */}
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Tipo de ajuste</p>
              <div className="flex gap-2">
                {[{ key: "aumento", label: "📈 Aumento" }, { key: "reduccion", label: "📉 Reducción" }].map((d) => (
                  <button
                    key={d.key}
                    type="button"
                    onClick={() => setPriceAdjust((p) => ({ ...p, direction: d.key }))}
                    className={`flex-1 py-2 rounded-xl border-2 text-xs font-semibold transition-all ${
                      priceAdjust.direction === d.key
                        ? d.key === "aumento"
                          ? "border-green-600 bg-green-50 text-green-700"
                          : "border-red-500 bg-red-50 text-red-600"
                        : "border-slate-200 text-slate-500 hover:border-slate-300"
                    }`}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Porcentaje */}
            <div>
              <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Porcentaje</p>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="0.1"
                  step="0.1"
                  placeholder="Ej: 10"
                  value={priceAdjust.percent}
                  onChange={(e) => setPriceAdjust((p) => ({ ...p, percent: e.target.value }))}
                  className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                />
                <span className="text-slate-500 font-semibold">%</span>
              </div>
              {priceAdjust.percent > 0 && (
                <p className="text-xs mt-2 text-slate-500">
                  Se aplicará un{" "}
                  <span className={priceAdjust.direction === "aumento" ? "text-green-600 font-semibold" : "text-red-600 font-semibold"}>
                    {priceAdjust.direction} del {priceAdjust.percent}%
                  </span>{" "}
                  a todos los precios <strong>{priceAdjust.type.toLowerCase()}</strong>.
                </p>
              )}
            </div>

            <div className="flex gap-3">
              <button type="button" onClick={() => setShowPriceModal(false)} className="btn-secondary flex-1">
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleBulkPriceAdjust}
                disabled={applyingPrice || !priceAdjust.percent}
                className={`flex-1 py-2 rounded-xl font-semibold text-sm text-white transition-all disabled:opacity-50 ${
                  priceAdjust.direction === "aumento"
                    ? "bg-green-600 hover:bg-green-700"
                    : "bg-red-500 hover:bg-red-600"
                }`}
              >
                {applyingPrice ? "Aplicando…" : "Aplicar"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal exportar Excel — movido a AdminFlyer.jsx junto con el botón de exportar.
          Ahora el admin selecciona productos específicos en la vista de Generar Flyer
          y desde ahí puede exportar a Excel o generar PDF. */}
      {/* {showExportModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-5">
            <h2 className="text-lg font-bold text-slate-900">Exportar productos a Excel</h2>
            <p className="text-sm text-slate-600">
              Seleccioná qué lista de precios querés incluir en el archivo.
            </p>

            <div className="flex gap-3">
              {["MINORISTA", "MAYORISTA"].map((tipo) => (
                <button
                  key={tipo}
                  type="button"
                  onClick={() => setExportType(tipo)}
                  className={`flex-1 py-3 rounded-xl border-2 text-sm font-semibold transition-all ${
                    exportType === tipo
                      ? "border-blue-600 bg-blue-50 text-blue-700"
                      : "border-slate-200 text-slate-600 hover:border-slate-300"
                  }`}
                >
                  {tipo === "MINORISTA" ? "🛍 Minorista" : "🏭 Mayorista"}
                </button>
              ))}
            </div>

            <p className="text-xs text-slate-400">
              El archivo incluirá: Foto (URL), Título, SKU y Precio {exportType.toLowerCase()}.
            </p>

            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowExportModal(false)}
                className="btn-secondary flex-1"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleExport}
                className="btn-primary flex-1"
              >
                📥 Descargar
              </button>
            </div>
          </div>
        </div>
      )} */}

      {/* Modal editar producto (crear va a /admin/productos/nuevo) */}
      {showModal && editingProduct && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
          <div
            className="relative bg-white rounded-2xl shadow-2xl w-full max-w-5xl max-h-[90vh] overflow-y-auto overflow-x-hidden overscroll-contain"
            onDragEnter={onModalDragEnter}
            onDragOver={onModalDragOver}
            onDragLeave={onModalDragLeave}
            onDrop={onModalDrop}
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <h2 className="text-lg font-bold text-slate-800">
                Editar producto
              </h2>
              <button
                onClick={() => setShowModal(false)}
                className="p-2 hover:bg-slate-100 rounded-lg"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              {/* 01/12/2026: mientras se guarda, los campos quedan deshabilitados. Al terminar, la ficha toma
                  lo que devolvió el servidor (precios, stock, fotos): lo que se escribiera en el medio se perdía
                  sin aviso. El fieldset no tiene borde ni margen (preflight); min-w-0 para no ensanchar el modal.
                  Cierra antes de los botones (Cancelar queda habilitado). */}
              <fieldset disabled={saving} className="min-w-0 space-y-4">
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
                    placeholder={form.name ? nameToSku(form.name) : "Código interno"}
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
                    { label: "Peso de envío", key: "weightGrams", unit: "g" },
                    { label: "Largo", key: "length", unit: "cm" },
                    { label: "Ancho", key: "width",  unit: "cm" },
                    { label: "Alto",  key: "height", unit: "cm" },
                  ].map(({ label, key, unit }) => (
                    <div key={key}>
                      <label className="block text-xs text-slate-500 mb-1">{label}</label>
                      <div className="flex items-center border border-slate-300 rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-blue-400">
                        <input
                          type="number"
                          step={key === "weightGrams" ? "any" : "0.01"}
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
                suppliersError={suppliersError}
                onRetrySuppliers={fetchSuppliers}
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
                <div className="flex gap-3">
                  {[
                    { value: "AMBOS",     label: "Todos",       icon: "👥" },
                    { value: "MINORISTA", label: "Minorista",   icon: "🛒" },
                    { value: "MAYORISTA", label: "Mayorista",   icon: "🏭" },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setForm({ ...form, visibility: opt.value })}
                      className={`flex items-center gap-2 px-4 py-2 rounded-xl border-2 text-sm font-medium transition-colors ${
                        form.visibility === opt.value
                          ? "border-blue-500 bg-blue-50 text-blue-700"
                          : "border-slate-200 text-slate-600 hover:border-slate-300"
                      }`}
                    >
                      <span>{opt.icon}</span>
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Costo (interno) + Moneda + Alícuota IVA en la misma fila */}
              <div className="grid grid-cols-[1fr_auto_auto] gap-3 items-end">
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
              <div className="grid grid-cols-4 gap-3">
                {[
                  { label: "Precio minorista", key: "price", required: true, group: "min" },
                  { label: "Oferta minorista", key: "salePrice", group: "min" },
                  { label: "Precio mayorista", key: "wholesalePrice", group: "may" },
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
                          // Guardar el precio actual antes de que el usuario empiece a escribir
                          if (key === "price" || key === "wholesalePrice") {
                            priceBeforeEditRef.current[key] = form[key];
                          }
                        }}
                        onBlur={() => {
                          // Al salir del campo, ajustar los tiers proporcionalmente al cambio de precio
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

              {/* Stock:
                  - Sin variantes → stock único editable para todos los clientes
                  - Con variantes → read-only mostrando la suma de stocks de las variantes */}
              <div className="grid grid-cols-3 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    Stock
                  </label>
                  {(editingProduct?._count?.variants ?? 0) > 0 ? (
                    // Producto con variantes: stock es la suma de las variantes, no editable
                    <>
                      <div className="input bg-slate-100 text-slate-500 flex items-center gap-1 cursor-not-allowed select-none" title="Calculado automáticamente como suma de las variantes">
                        {editingProduct.variantStockTotal === -1
                          ? "∞ Ilimitado"
                          : (editingProduct.variantStockTotal ?? 0)}
                        <span className="text-slate-400 text-xs ml-1">unid.</span>
                      </div>
                      <p className="text-xs text-slate-400 mt-1">Suma automática de las variantes — editá el stock por variante abajo.</p>
                    </>
                  ) : form.stockUnlimited ? (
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
                  {(editingProduct?._count?.variants ?? 0) === 0 && (
                    <label className="flex items-center gap-2 mt-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.stockUnlimited}
                        onChange={(e) => setForm({ ...form, stockUnlimited: e.target.checked })}
                        className="w-4 h-4 accent-blue-600"
                      />
                      <span className="text-xs text-slate-500">Stock ilimitado</span>
                    </label>
                  )}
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

              {/* "Se consigue del proveedor" (10/12/2026, utils/depotStock.js): un ∞ que cuenta lo del depósito */}
              {(editingProduct?._count?.variants ?? 0) === 0 && form.stockUnlimited && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-3">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.depotCount}
                      onChange={(e) => {
                        const on = e.target.checked;
                        setForm((f) => ({ ...f, depotCount: on, stock: on ? depotStartStock(editingProduct, f.stock) : f.stock }));
                      }}
                      className="w-4 h-4 mt-0.5 accent-blue-600"
                    />
                    <span className="text-sm text-slate-700">
                      Se consigue del proveedor: contar lo que hay en el depósito
                      <span className="block text-xs text-slate-500">
                        La web lo sigue vendiendo igual aunque el depósito llegue a 0. Mercado Libre recibe lo del depósito + el colchón, y cuando se termina llega un WhatsApp para comprar más.
                      </span>
                    </span>
                  </label>
                  {form.depotCount && (
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">Hay en el depósito</label>
                        <input
                          type="number"
                          value={form.stock}
                          onChange={(e) => setForm({ ...form, stock: e.target.value })}
                          placeholder="¿cuántos?"
                          className="input"
                        />
                        {Number(form.stock) < 0 && (
                          <p className="text-xs text-amber-700 mt-1">
                            {-Number(form.stock)} vendido{Number(form.stock) === -1 ? "" : "s"} sin tener: hay que pedirlo{Number(form.stock) === -1 ? "" : "s"}. Cuando llegue el pedido, escribí lo que hay.
                          </p>
                        )}
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-700 mb-1">Colchón para Mercado Libre</label>
                        <input
                          type="number"
                          min="0"
                          max="999"
                          value={form.depotBuffer}
                          onChange={(e) => setForm({ ...form, depotBuffer: e.target.value })}
                          placeholder={String(DEFAULT_DEPOT_BUFFER)}
                          className="input"
                        />
                        <p className="text-xs text-slate-400 mt-1">Mercado Libre muestra lo del depósito + este número (vacío = {DEFAULT_DEPOT_BUFFER}).</p>
                      </div>
                    </div>
                  )}
                </div>
              )}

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

              {/* Categorías (M2M — múltiple selección con checkboxes) */}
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
                  {/* Antes se aplanaba a mano y solo bajaba UN nivel:
                        const opts = c.children?.length
                          ? [{ id: c.id, label: c.name, indent: false },
                             ...c.children.map((s) => ({ id: s.id, label: `↳ ${s.name}`, indent: true }))]
                          : [{ id: c.id, label: c.name, indent: false }];
                      Con anidado libre eso deja afuera a los nietos: no había forma de asignar un
                      producto a una categoría de tercer nivel. flattenTree recorre hasta el fondo y
                      devuelve cada nodo con su `depth`, que acá se usa para la sangría. */}
                  {flattenTree(categories).map((opt) => {
                    const manual = form.categoryIds.includes(opt.id.toString());
                    const regla  = ruleCats[opt.id.toString()];
                    // Por regla y sin asignar a mano: tildada y bloqueada (no hay nada que destildar,
                    // entra y sale sola). Si además está asignada a mano, se puede destildar normal.
                    if (regla && !manual) {
                      return (
                        <label
                          key={opt.id}
                          className="flex items-center gap-2 px-3 py-2 bg-emerald-50/60 cursor-default"
                          style={{ paddingLeft: `${12 + opt.depth * 16}px` }}
                          title="Está en esta categoría automáticamente por su regla. Sale sola cuando deje de cumplirla."
                        >
                          <input type="checkbox" checked readOnly disabled className="rounded border-slate-300 text-emerald-600" />
                          <span className="text-sm text-slate-700">
                            {opt.depth > 0 && <span className="text-blue-400 mr-1">↳</span>}
                            {opt.name}
                          </span>
                          <span className="ml-auto text-[11px] font-medium text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded">
                            automática · {regla}
                          </span>
                        </label>
                      );
                    }
                    const checked = manual;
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

                {/* Mini-form para crear una categoría nueva sin salir del modal */}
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
                      {/* Antes: categories.map(...) — solo las raíces, porque el backend no dejaba
                          anidar más de un nivel. Ahora cualquier categoría puede ser padre. */}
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
                  <div>
                    <span className="text-sm font-medium text-slate-700">⭐ Destacado en Home</span>
                    {form.featured && !editingProduct && (
                      <p className="text-xs text-amber-600">Máx. 20 — si ya hay 20, el más viejo se desmarca</p>
                    )}
                  </div>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.onSale}
                    onChange={(e) => setForm({ ...form, onSale: e.target.checked })}
                    className="w-4 h-4 accent-orange-500"
                  />
                  <div>
                    <span className="text-sm font-medium text-slate-700">🔥 Oferta en Home</span>
                    {form.onSale && !editingProduct && (
                      <p className="text-xs text-amber-600">Máx. 20 — si ya hay 20, el más viejo se desmarca</p>
                    )}
                  </div>
                </label>
                {/* Más vendido con threshold */}
                <div className={`flex flex-col gap-2 px-3 py-2.5 rounded-xl border-2 transition-colors ${form.hotSeller ? "border-red-300 bg-red-50" : "border-slate-200 bg-white"}`}>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.hotSeller ?? false}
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
                    checked={form.uniqueDeal ?? false}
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
                  miniatura real. Para que no confunda un tilde que "no se ve" porque lo pisa otro. */}
              <HighlightPreviewBox
                product={previewFromForm({
                  form,
                  categories,
                  id: editingProduct?.id ?? 0,
                  hasVariants: (editingProduct?._count?.variants ?? 0) > 0,
                })}
                imagePath={keepImages[0] || null}
                imageFile={newImages[0] || null}
              />

              {/* (El bloque "Visible para" se movió arriba, encima de Costo/Precios, a pedido del cliente.) */}

              {/* TierEditors movidos arriba, junto a stock/precios */}

              {/* Imágenes existentes (al editar) */}
              {keepImages.length > 0 && (
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-2">
                    Imágenes actuales
                  </label>

                  {/* VERSIÓN ANTERIOR (comentada): las miniaturas eran fijas, no se podía cambiar el orden.
                      Se reemplaza por la grilla de abajo con drag & drop + flechas para reordenar.
                  <div className="flex flex-wrap gap-2">
                    {keepImages.map((img) => (
                      <div key={img} className="relative group">
                        <img
                          src={getImageUrl(img)}
                          alt=""
                          className="w-16 h-16 object-cover rounded-lg border border-slate-200"
                        />
                        <button
                          type="button"
                          onClick={() => removeKeepImage(img)}
                          className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 text-white rounded-full text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                  </div>
                  */}

                  <div className="flex flex-wrap gap-3">
                    {keepImages.map((img, idx) => (
                      <div
                        key={img}
                        // draggable: arrastrar la miniatura para reordenar (desktop).
                        // No mientras se guarda (01/12/2026): el orden se pisaba con el de lo guardado. Antes: draggable
                        draggable={!saving}
                        onDragStart={() => setDragImgIdx(idx)}
                        // preventDefault en dragOver es OBLIGATORIO para que el drop se habilite.
                        onDragOver={(e) => { e.preventDefault(); setDragOverImgIdx(idx); }}
                        onDragLeave={() => setDragOverImgIdx((cur) => (cur === idx ? null : cur))}
                        onDrop={(e) => {
                          e.preventDefault();
                          moveKeepImage(dragImgIdx, idx);
                          setDragImgIdx(null);
                          setDragOverImgIdx(null);
                        }}
                        // dragEnd limpia el estado aunque se suelte fuera de una miniatura válida.
                        onDragEnd={() => { setDragImgIdx(null); setDragOverImgIdx(null); }}
                        className={`select-none cursor-grab active:cursor-grabbing transition-all ${
                          dragImgIdx === idx ? "opacity-40" : ""
                        } ${
                          dragOverImgIdx === idx && dragImgIdx !== idx ? "scale-105" : ""
                        }`}
                        title="Arrastrá para cambiar el orden"
                      >
                        <div className={`relative group rounded-lg ${
                          dragOverImgIdx === idx && dragImgIdx !== idx ? "ring-2 ring-blue-500" : ""
                        }`}>
                          <img
                            src={getImageUrl(img)}
                            alt=""
                            // pointer-events-none: evita que el navegador arrastre la imagen sola
                            // (su drag nativo) en vez del contenedor con la lógica de reordenar.
                            className="w-20 h-20 object-cover rounded-lg border border-slate-200 pointer-events-none"
                          />
                          {/* La primera del array es la portada: la que se ve en el catálogo y el carrito */}
                          {idx === 0 && (
                            <span className="absolute bottom-0 inset-x-0 bg-blue-600/90 text-white text-[10px] font-medium text-center py-0.5 rounded-b-lg pointer-events-none">
                              Portada
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => removeKeepImage(img)}
                            className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 text-white rounded-full text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                          >
                            ✕
                          </button>
                        </div>

                        {/* Flechas: alternativa al drag para celular/tablet, donde el drag & drop
                            de HTML5 no funciona (los eventos touch no disparan dragstart). */}
                        <div className="flex justify-center gap-1 mt-1">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveKeepImage(idx, idx - 1)}
                            className="w-8 h-6 flex items-center justify-center rounded border border-slate-200 bg-white text-slate-600 text-xs hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed"
                            title="Mover a la izquierda"
                          >
                            ‹
                          </button>
                          <button
                            type="button"
                            disabled={idx === keepImages.length - 1}
                            onClick={() => moveKeepImage(idx, idx + 1)}
                            className="w-8 h-6 flex items-center justify-center rounded border border-slate-200 bg-white text-slate-600 text-xs hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed"
                            title="Mover a la derecha"
                          >
                            ›
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Antes: "Hover en la imagen y click en ✕ para eliminarla."
                      Se amplía el texto para explicar también el reordenamiento. */}
                  <p className="text-xs text-slate-400 mt-2">
                    Arrastrá las fotos (o usá ‹ ›) para cambiar el orden. La primera es la portada.
                    Hover en la imagen y click en ✕ para eliminarla.
                  </p>
                </div>
              )}

              {/* Subir nuevas imágenes */}
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  {editingProduct ? "Agregar nuevas imágenes" : "Imágenes"}
                </label>
                <FileDropZone
                  inputRef={fileInputRef}
                  accept="image/*"
                  onFiles={addImages}
                  tone="blue"
                  icon="add_photo_alternate"
                  title="Arrastrá las fotos acá o hacé clic para elegirlas"
                  hint="JPG, PNG o WEBP · hasta 5 MB por foto"
                />
                {newImages.length > 0 && (
                  <>
                    <p className="text-xs text-blue-600 mt-2">
                      {newImages.length} imagen{newImages.length > 1 ? "es" : ""} seleccionada{newImages.length > 1 ? "s" : ""} (preview antes de guardar)
                    </p>
                    <div className="grid grid-cols-4 sm:grid-cols-6 gap-2 mt-2">
                      {imagePreviews.map((file, idx) => {
                        return (
                          <div key={`${file.name}-${idx}`} className="relative group aspect-square rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
                            <img
                              src={file.url}
                              alt={file.name}
                              className="w-full h-full object-cover"
                            />
                            <button
                              type="button"
                              onClick={() => setNewImages((prev) => prev.filter((_, i) => i !== idx))}
                              className="absolute top-1 right-1 w-6 h-6 flex items-center justify-center rounded-full bg-red-600 text-white text-xs font-bold opacity-0 group-hover:opacity-100 transition-opacity shadow-md hover:bg-red-700"
                              title="Quitar imagen"
                            >
                              ✕
                            </button>
                            <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-white text-[10px] px-1 py-0.5 truncate">
                              {file.name}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              {/* Videos — campo separado de las fotos: solo se ven en la galería del producto,
                  nunca como miniatura en catálogo, carrito, pedidos ni emails. */}
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-2">
                  {editingProduct ? "Agregar nuevos videos" : "Videos"} (máx. 5, 100MB c/u · MP4, WEBM o MOV)
                </label>

                {/* Videos ya guardados en este producto */}
                {keepVideos.length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mb-3">
                    {keepVideos.map((url) => (
                      <div key={url} className="relative group rounded-lg overflow-hidden border border-slate-200 bg-slate-900">
                        <video src={url} className="w-full aspect-video object-cover" controls muted playsInline preload="metadata" />
                        <button
                          type="button"
                          onClick={() => removeKeepVideo(url)}
                          className="absolute top-1 right-1 w-6 h-6 flex items-center justify-center rounded-full bg-red-600 text-white text-xs font-bold opacity-0 group-hover:opacity-100 transition-opacity shadow-md hover:bg-red-700"
                          title="Quitar video"
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <FileDropZone
                  inputRef={videoInputRef}
                  accept="video/mp4,video/webm,video/quicktime"
                  onFiles={addVideos}
                  tone="violet"
                  icon="video_call"
                  title="Arrastrá los videos acá o hacé clic para elegirlos"
                  hint="MP4, WEBM o MOV · hasta 5 videos de 100 MB"
                />

                {newVideos.length > 0 && (
                  <>
                    <p className="text-xs text-violet-600 mt-2">
                      {newVideos.length} video{newVideos.length > 1 ? "s" : ""} seleccionado{newVideos.length > 1 ? "s" : ""} (preview antes de guardar)
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-2">
                      {newVideos.map((file, idx) => {
                        const previewUrl = URL.createObjectURL(file);
                        return (
                          <div key={`${file.name}-${idx}`} className="relative group rounded-lg overflow-hidden border border-slate-200 bg-slate-900">
                            <video src={previewUrl} className="w-full aspect-video object-cover" muted playsInline preload="metadata" />
                            <button
                              type="button"
                              onClick={() => setNewVideos((prev) => prev.filter((_, i) => i !== idx))}
                              className="absolute top-1 right-1 w-6 h-6 flex items-center justify-center rounded-full bg-red-600 text-white text-xs font-bold opacity-0 group-hover:opacity-100 transition-opacity shadow-md hover:bg-red-700"
                              title="Quitar video"
                            >
                              ✕
                            </button>
                            <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-white text-[10px] px-1 py-0.5 truncate">
                              {file.name} · {(file.size / (1024 * 1024)).toFixed(1)} MB
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              {/* Variantes — solo en modo edición (el producto ya tiene ID) */}
              {editingProduct && (
                <>
                  {/* Aviso "Solo para minoristas" eliminado — ahora las variantes pueden ser para minorista,
                      mayorista o ambos según la visibilidad de cada atributo. */}
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowVariants((v) => !v)}
                    className="w-full flex items-center justify-between px-4 py-3 bg-slate-50 hover:bg-slate-100 transition-colors text-sm font-semibold text-slate-700"
                  >
                    <span>🎨 Variantes del producto</span>
                    <span className="text-slate-400">{showVariants ? "▲" : "▼"}</span>
                  </button>
                  {showVariants && (
                    <div className="p-4 border-t border-slate-200">
                      {/* baseCurrency sale del FORMULARIO (form.currency), no del producto guardado
                          (editingProduct.currency). Si tomaba el guardado, al cambiar el selector de
                          ARS→USD los precios de arriba pasaban a USD al instante pero la tabla de
                          variantes seguía mostrando pesos hasta guardar y volver a entrar al producto
                          — confuso, y encima al guardar se cierra la ficha y hay que buscarlo de nuevo
                          entre todos los productos. Con el valor del form la tabla acompaña en vivo.
                          Antes: baseCurrency={editingProduct.currency || "ARS"} */}
                      <ProductVariantsEditor
                        productId={editingProduct.id}
                        basePrice={editingProduct.price}
                        baseWholesalePrice={editingProduct.wholesalePrice}
                        baseCurrency={form.currency || editingProduct.currency || "ARS"}
                        productImages={editingProduct.images || []}
                        productVideos={editingProduct.videos || []}
                        suppliers={suppliers}
                      />
                    </div>
                  )}
                </div>
                </>
              )}
              </fieldset>

              {/* Botones */}
              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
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
                  ) : editingProduct ? (
                    "Guardar cambios"
                  ) : (
                    "Crear producto"
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {mlProduct && <MlPublishLauncher productId={mlProduct.id} name={mlProduct.name} onClose={() => setMlProduct(null)} />}
      {historyProduct && (
        <StockHistoryModal product={historyProduct} onClose={() => setHistoryProduct(null)} />
      )}
    </AdminLayout>
  );
}
