import { trackSearch } from "../services/tracking";
import { CategoryChip } from "../components/CategoryCard";
import { CampaignChip } from "../components/CampaignCard";
import { useState, useEffect, useCallback, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import ProductCard from "../components/ProductCard";
import SiteMeta from "../components/SiteMeta";
import { productsApi, categoriesApi, offersApi } from "../services/api";
import { useCustomerAuth } from "../context/CustomerAuthContext";
import { storageGet, storageSet } from "../utils/storage";
// La jerarquía de categorías ya no está topeada en dos niveles, así que buscar por slug y recorrer
// una rama tienen que ser recursivos. Ver utils/categoryTree.js.
import { findBySlug, slugsInBranch } from "../utils/categoryTree";

// ─── Sección colapsable del sidebar ──────────────────────────────────────────
function FilterSection({ title, defaultOpen = true, children, activeCount = 0 }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-b border-[#bdcaba]/40 last:border-b-0">
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between py-3 px-0 text-left group"
      >
        <span className="text-xs font-bold uppercase tracking-wider text-[#0b1c30] group-hover:text-[#006b2c] transition-colors flex items-center gap-2">
          {title}
          {activeCount > 0 && (
            <span className="bg-[#00873a] text-white text-[10px] rounded-full w-5 h-5 flex items-center justify-center font-bold">
              {activeCount}
            </span>
          )}
        </span>
        <span
          className={`material-symbols-outlined text-[18px] text-[#565e74] transition-transform duration-200 ${
            open ? "rotate-180" : ""
          }`}
        >
          expand_more
        </span>
      </button>
      {open && <div className="pb-3">{children}</div>}
    </div>
  );
}

// ─── Ítem de categoría con checkbox ──────────────────────────────────────────
// customChip: chip ya armado por quien llama (las campañas de "Ofertas y Stock" pasan su
// CampaignChip); tiene prioridad sobre el chip de categoría.
function CategoryItem({ label, count, checked, onClick, indent = false, cat = null, chip: customChip = null }) {
  // Si la categoría tiene un estilo de tarjeta (fuego, oferta...), se muestra como chip en
  // miniatura con el mismo aspecto que en el inicio; si no, texto plano como siempre.
  // OJO: un elemento React es "truthy" aunque el componente devuelva null, así que se decide acá
  // (por el estilo) y no con `chip || label`. Antes las categorías normales quedaban sin nombre.
  const hasStyle = !!cat && !!cat.cardStyle && cat.cardStyle !== "normal";
  // Antes: const chip = hasStyle ? <CategoryChip ... /> : null;
  // Comentado para aceptar también un chip armado desde afuera (customChip, el de las campañas).
  const chip = customChip || (hasStyle ? <CategoryChip cat={cat} className={checked ? "ring-2 ring-[#006b2c] ring-offset-1" : ""} /> : null);
  return (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-2.5 py-1.5 px-0 text-left group transition-colors ${
        indent ? "pl-4" : ""
      }`}
    >
      <span
        className={`flex-shrink-0 w-4 h-4 rounded border-2 flex items-center justify-center transition-colors ${
          checked
            ? "bg-[#006b2c] border-[#006b2c]"
            : "border-[#bdcaba] group-hover:border-[#006b2c]/60"
        }`}
      >
        {checked && (
          <svg className="w-2.5 h-2.5 text-white" viewBox="0 0 10 10" fill="none">
            <path d="M1.5 5l2.5 2.5 4.5-4.5" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      <span
        className={`text-sm flex-1 leading-tight ${
          checked ? "text-[#006b2c] font-semibold" : "text-[#565e74] group-hover:text-[#0b1c30]"
        }`}
      >
        {chip || label}
      </span>
      {/* Contador por categoría oculto a pedido del cliente (no quiere contadores en los filtros).
          La prop `count` se sigue recibiendo por si se quiere volver a mostrar:
      {count !== undefined && (
        <span
          className={`text-xs font-medium flex-shrink-0 px-2 py-0.5 rounded-full ${
            checked
              ? "bg-[#006b2c]/10 text-[#006b2c]"
              : "bg-[#dce9ff] text-[#565e74]"
          }`}
        >
          {count}
        </span>
      )}
      */}
    </button>
  );
}

// ─── Ítem de atributo con checkbox ───────────────────────────────────────────
function AttrItem({ value, checked, onToggle }) {
  return (
    <button
      onClick={onToggle}
      className="w-full flex items-center gap-2.5 py-1.5 px-0 text-left group transition-colors"
    >
      <span
        className={`flex-shrink-0 w-4 h-4 rounded border-2 flex items-center justify-center transition-colors ${
          checked
            ? "bg-[#006b2c] border-[#006b2c]"
            : "border-[#bdcaba] group-hover:border-[#006b2c]/60"
        }`}
      >
        {checked && (
          <svg className="w-2.5 h-2.5 text-white" viewBox="0 0 10 10" fill="none">
            <path d="M1.5 5l2.5 2.5 4.5-4.5" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      <span
        className={`text-sm leading-tight ${
          checked ? "text-[#006b2c] font-semibold" : "text-[#565e74] group-hover:text-[#0b1c30]"
        }`}
      >
        {value}
      </span>
    </button>
  );
}

// ─── Componente principal ─────────────────────────────────────────────────────
export default function Catalog() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [facets, setFacets] = useState([]); // [{ name, values[] }]
  const [activeOffers, setActiveOffers] = useState([]); // campañas vigentes, para filtrar por campaña
  const [pagination, setPagination] = useState(null);
  const [loading, setLoading] = useState(true);
  // El último pedido de productos falló (01/12/2026). Antes: .catch(console.error) y, en la primera carga,
  // la grilla decía "No se encontraron productos" aunque el problema fuera la conexión.
  const [loadError, setLoadError] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false); // mobile drawer
  // storageGet: con el almacenamiento bloqueado, localStorage directo tiraba acá y el catálogo entero moría
  const [viewMode, setViewMode] = useState(() => (storageGet("catalog-view") === "list" ? "list" : "grid"));
  const { customer } = useCustomerAuth();

  const handleSetView = (mode) => {
    setViewMode(mode);
    storageSet("catalog-view", mode);
  };

  const currentCategory  = searchParams.get("category") || "";
  // Array de slugs seleccionados (soporta multi-select). Ej. ?category=accesorios|cables
  const selectedCategorySlugs = currentCategory ? currentCategory.split("|").filter(Boolean) : [];
  // currentSearch se define más abajo, junto al orden (el default del orden depende de si hay búsqueda).
  const currentPage      = parseInt(searchParams.get("page") || "1");
  const currentOnSale    = searchParams.get("onSale") === "true";
  const currentLowStock  = searchParams.get("lowStock") === "true";
  // Campaña de oferta elegida en el filtro (?offerId=N). Es excluyente entre campañas: se filtra
  // por una sola, igual que no tiene sentido pedir "productos de la campaña A Y de la B".
  const currentOfferId   = searchParams.get("offerId") || "";
  // Con búsqueda el orden por defecto es "Más relevante" (el backend puntúa cada resultado según
  // qué tan probable es que sea lo buscado: buscando "cable" van primero los cables y no los
  // cargadores "CON CABLE" cargados la semana pasada). Sin búsqueda, "más nuevo primero" como antes.
  const currentSearch    = searchParams.get("search") || "";
  const currentSortOrder = searchParams.get("sortOrder") || (currentSearch ? "relevance" : "newest");
  const currentSortPrice = searchParams.get("sortPrice") || "";

  // Parsear filtros de atributos desde URL: attr_Color=Negro|Rojo
  const selectedAttrs = {};
  for (const [key, value] of searchParams.entries()) {
    if (key.startsWith("attr_")) {
      selectedAttrs[key.slice(5)] = value.split("|");
    }
  }
  const totalAttrFilters = Object.values(selectedAttrs).reduce((s, v) => s + v.length, 0);

  const visibleFor = customer?.type || "MINORISTA";

  // Serializa selectedAttrs a JSON para el backend si hay alguno
  const attrsParam = Object.keys(selectedAttrs).length > 0
    ? JSON.stringify(selectedAttrs)
    : undefined;

  // COMENTADO: el ordenamiento se movió al backend (getProducts lee sortOrder/sortPrice) para que
  // funcione con la paginación. Esta versión ordenaba solo la página actual (20 de N), por eso los
  // filtros A→Z / Z→A "no funcionaban" sobre todo el catálogo.
  // const sortProducts = (list) => {
  //   const sorted = [...list];
  //   if (currentSortPrice === "asc")  return sorted.sort((a, b) => a.price - b.price);
  //   if (currentSortPrice === "desc") return sorted.sort((a, b) => b.price - a.price);
  //   if (currentSortOrder === "oldest") return sorted.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  //   if (currentSortOrder === "az")     return sorted.sort((a, b) => a.name.localeCompare(b.name, "es"));
  //   if (currentSortOrder === "za")     return sorted.sort((a, b) => b.name.localeCompare(a.name, "es"));
  //   return sorted.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  // };

  const lastTrackedSearch = useRef(null);
  // Número del último pedido de productos/facetas: una respuesta que llega tarde (de un filtro o una
  // página que el cliente ya dejó) se descarta. Antes la respuesta más lenta pisaba a la nueva.
  const productsRequest = useRef(0);
  const facetsRequest   = useRef(0);
  const fetchProducts = useCallback(() => {
    const requestId = ++productsRequest.current;
    const isCurrent = () => requestId === productsRequest.current;
    setLoading(true);
    setLoadError(false);
    // Antes: limit: 20 — el cliente pidió 40 productos por página
    const params = { page: currentPage, limit: 40, visibleFor };
    if (currentCategory) params.category = currentCategory;
    if (currentSearch)   params.search   = currentSearch;
    if (currentOnSale)   params.onSale   = "true";
    if (currentLowStock) params.lowStock = "true";
    if (currentOfferId)  params.offerId  = currentOfferId;
    if (attrsParam)      params.attrs    = attrsParam;
    // Orden: ahora lo resuelve el backend (para que funcione con la paginación, no solo la página actual)
    if (currentSortOrder) params.sortOrder = currentSortOrder;
    if (currentSortPrice) params.sortPrice = currentSortPrice;

    productsApi
      .getAll(params)
      .then((res) => {
        if (!isCurrent()) return;
        setProducts(Array.isArray(res.data?.products) ? res.data.products : []);
        setPagination(res.data.pagination);
        // Analíticas: una búsqueda por término (la paginación y los filtros no la repiten)
        if (currentSearch && lastTrackedSearch.current !== currentSearch) {
          lastTrackedSearch.current = currentSearch;
          trackSearch(currentSearch, res.data.pagination?.total ?? res.data.products.length);
        }
      })
      // Antes: .catch(console.error)
      .catch((err) => { console.error(err); if (isCurrent()) setLoadError(true); })
      .finally(() => { if (isCurrent()) setLoading(false); });
  }, [currentCategory, currentSearch, currentPage, currentOnSale, currentLowStock, currentOfferId, visibleFor, attrsParam, currentSortOrder, currentSortPrice]);

  // Traer facetas (atributos disponibles) cada vez que cambian los filtros base (no los de attr)
  const fetchFacets = useCallback(() => {
    const requestId = ++facetsRequest.current;
    const params = { visibleFor };
    if (currentCategory) params.category = currentCategory;
    if (currentSearch)   params.search   = currentSearch;
    if (currentOnSale)   params.onSale   = "true";
    if (currentLowStock) params.lowStock = "true";
    if (currentOfferId)  params.offerId  = currentOfferId;

    productsApi
      .getFacets(params)
      .then((res) => { if (requestId === facetsRequest.current) setFacets(Array.isArray(res.data?.facets) ? res.data.facets : []); })
      .catch(() => { if (requestId === facetsRequest.current) setFacets([]); });
  }, [currentCategory, currentSearch, currentOnSale, currentLowStock, currentOfferId, visibleFor]);

  useEffect(() => { fetchProducts(); }, [fetchProducts]);
  useEffect(() => { fetchFacets(); }, [fetchFacets]);

  // Al cambiar de página, subir al tope de la página (pedido del cliente: que la nueva página arranque
  // arriba). Saltamos el primer render para no forzar el scroll al entrar / abrir un link directo.
  const isFirstPageRender = useRef(true);
  useEffect(() => {
    if (isFirstPageRender.current) { isFirstPageRender.current = false; return; }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, [currentPage]);
  // Pasamos visibleFor para que el conteo de cada categoría refleje solo lo que este cliente ve
  // realmente (excluye solo-mayorista/minorista y sin stock), igual que la grilla. Depende de
  // visibleFor para refrescar al iniciar/cerrar sesión o cambiar el tipo de cliente.
  useEffect(() => {
    categoriesApi.getAll({ visibleFor })
      .then((res) => setCategories(Array.isArray(res.data) ? res.data : []))
      .catch(() => setCategories([]));
  }, [visibleFor]);

  // Campañas de oferta vigentes: cada una es un filtro propio en el bloque "Ofertas y Stock".
  // Se filtran por público igual que en el Home — una campaña solo mayorista no le sirve de filtro
  // a un minorista, porque para él esos productos no tienen ningún descuento.
  // OJO: acá NO se filtra por showInHome. Ese flag decide si la campaña arma su sección en el Home,
  // no si se puede filtrar por ella en el catálogo.
  useEffect(() => {
    offersApi.getActive()
      .then((res) => setActiveOffers(
        (res.data || []).filter((o) => o.appliesTo === "AMBOS" || o.appliesTo === visibleFor)
      ))
      .catch(() => setActiveOffers([]));
  }, [visibleFor]);

  const setFilter = (key, value) => {
    const newParams = new URLSearchParams(searchParams);
    if (value) { newParams.set(key, value); } else { newParams.delete(key); }
    // Al cambiar un FILTRO se vuelve a la página 1. Pero si lo que se está cambiando ES la
    // página (paginación), NO hay que borrarla — si no, nunca se puede pasar de la página 1.
    if (key !== "page") newParams.delete("page");
    // "Más relevante" solo tiene sentido con búsqueda: al limpiarla se vuelve al orden por defecto.
    if (key === "search" && !value && newParams.get("sortOrder") === "relevance") newParams.delete("sortOrder");
    setSearchParams(newParams);
  };

  // Toggle de slug en el array de categorías — agrega o quita según ya esté.
  const toggleCategory = (slug) => {
    const next = selectedCategorySlugs.includes(slug)
      ? selectedCategorySlugs.filter((s) => s !== slug)
      : [...selectedCategorySlugs, slug];
    setFilter("category", next.join("|"));
  };

  const toggleAttrValue = (attrName, value) => {
    const current = selectedAttrs[attrName] || [];
    const newValues = current.includes(value)
      ? current.filter((v) => v !== value)
      : [...current, value];
    const newParams = new URLSearchParams(searchParams);
    newParams.delete("page");
    const key = `attr_${attrName}`;
    if (newValues.length === 0) { newParams.delete(key); } else { newParams.set(key, newValues.join("|")); }
    setSearchParams(newParams);
  };

  const clearAllAttrs = () => {
    const newParams = new URLSearchParams(searchParams);
    for (const key of [...newParams.keys()]) {
      if (key.startsWith("attr_")) newParams.delete(key);
    }
    newParams.delete("page");
    setSearchParams(newParams);
  };

  // "Limpiar todos los filtros" limpia FILTROS (categorías, ofertas, stock, atributos). La búsqueda
  // no es un filtro y se conserva — antes la borraba también, así que para sacar una categoría y
  // seguir buscando lo mismo había que volver a escribirlo. Para borrar la búsqueda está su propia
  // cruz ("Limpiar búsqueda"). El orden elegido tampoco es un filtro y se mantiene.
  const clearAllFilters = () => {
    const kept = {};
    for (const key of ["search", "sortOrder", "sortPrice"]) {
      const v = searchParams.get(key);
      if (v) kept[key] = v;
    }
    setSearchParams(kept);
  };

  // Antes recorría a mano dos niveles (la raíz y su `children`), así que el nombre de una categoría
  // de tercer nivel no se encontraba y el título del catálogo decía "Catálogo" en vez del nombre.
  const findCategoryName = (slug) => findBySlug(categories, slug)?.name || "Catálogo";

  // Tildes que en esta vista no hacen la tarjeta llamativa (ver utils/productHighlight.js): si todo lo
  // listado ya es eso, la tarjeta especial no distingue nada y la grilla entera queda igual.
  // - Filtro "En oferta" (productos con precio de oferta): no cuenta el tilde Oferta.
  // - Categoría con regla "Más vendidos" (Category.rule, la manda getCategories): no cuenta Más
  //   vendido. Solo si TODAS las categorías elegidas tienen esa regla; mezclada con otra, un más
  //   vendido de la otra sí se distingue.
  const highlightSkip = [];
  if (currentOnSale) highlightSkip.push("onSale");
  if (selectedCategorySlugs.length > 0 &&
      selectedCategorySlugs.every((s) => findBySlug(categories, s)?.rule?.type === "hotSeller")) {
    highlightSkip.push("hotSeller");
  }

  // Total de una rama: los productos propios + los de TODA la descendencia.
  //
  // Antes: `own + cat.children.reduce(...)`, que sumaba un solo nivel y dejaba los nietos afuera.
  // El backend ya manda `totalProducts` calculado sobre el árbol completo, así que alcanza con
  // usarlo; el cálculo local queda como respaldo por si la respuesta no lo trae.
  const branchTotal = (cat) => {
    if (typeof cat.totalProducts === "number") return cat.totalProducts;
    const own = cat._count?.products || 0;
    return own + (cat.children || []).reduce((acc, s) => acc + branchTotal(s), 0);
  };

  // ¿Hay algo seleccionado en esta rama? Decide si se despliegan las subcategorías.
  //
  // Antes solo miraba los hijos DIRECTOS, así que al entrar por una categoría de tercer nivel la
  // rama de arriba aparecía colapsada y el filtro activo quedaba escondido.
  const isBranchActive = (cat) =>
    slugsInBranch(cat).some((slug) => selectedCategorySlugs.includes(slug));

  // Dibuja una categoría y, si su rama está activa, su descendencia — recursivamente.
  // `depth` solo se usa para no indentar la primera fila (las raíces van al ras).
  const renderBranch = (cat, depth = 0) => (
    <div key={cat.id}>
      <CategoryItem
        label={cat.name}
        cat={cat}
        count={branchTotal(cat)}
        checked={selectedCategorySlugs.includes(cat.slug)}
        indent={depth > 0}
        onClick={() => toggleCategory(cat.slug)}
      />
      {cat.children && cat.children.length > 0 && isBranchActive(cat) && (
        <div className="mt-0.5 space-y-0.5 ml-2 pl-2 border-l-2 border-[#dce9ff]">
          {cat.children.map((sub) => renderBranch(sub, depth + 1))}
        </div>
      )}
    </div>
  );

  const hasAnyFilter = currentCategory || currentSearch || currentOnSale || currentLowStock || currentOfferId || totalAttrFilters > 0;
  // Filtros propiamente dichos (sin contar la búsqueda): deciden si se muestra "Limpiar todos los
  // filtros", que ya no borra la búsqueda — con solo una búsqueda activa el botón no tendría nada
  // que limpiar.
  const hasAnyNonSearchFilter = currentCategory || currentOnSale || currentLowStock || currentOfferId || totalAttrFilters > 0;

  // Campaña actualmente filtrada (para el título del listado)
  const currentOffer = activeOffers.find((o) => String(o.id) === currentOfferId) || null;

  // ─── Sidebar content (shared between desktop and mobile) ───────────────────
  // IMPORTANTE: se llama como función {renderSidebar()} en lugar de <RenderSidebar />
  // para evitar que React trate cada render como un componente nuevo y resetee el estado
  // de las secciones colapsables (FilterSection) en cada actualización de filtros.
  const renderSidebar = () => (
    <div className="space-y-0">
      {/* Limpiar todos los filtros (no la búsqueda: para eso está "Limpiar búsqueda") */}
      {hasAnyNonSearchFilter && (
        <div className="pb-3 mb-1 border-b border-[#bdcaba]/40">
          <button
            onClick={clearAllFilters}
            className="text-xs text-[#006b2c] hover:text-[#004d1c] hover:underline font-semibold flex items-center gap-1"
          >
            <span className="material-symbols-outlined text-[14px]">close</span>
            Limpiar todos los filtros
          </button>
        </div>
      )}

      {/* Filtros especiales — Ofertas y Stock */}
      {/* Antes: defaultOpen={currentOnSale || currentLowStock || !!currentOfferId}
          Comentado a pedido del cliente: la sección arrancaba cerrada salvo que hubiera un filtro de
          oferta activo, y las campañas quedaban escondidas. Ahora arranca siempre abierta. */}
      <FilterSection title="Ofertas y Stock" defaultOpen={true}>
        <div className="space-y-1">
          {/* Campañas vigentes: una por campaña, arriba de los filtros fijos. Son excluyentes entre
              sí (elegir una deselecciona la anterior) — pedir productos de dos campañas a la vez no
              tiene sentido comercial y complicaría el filtro sin necesidad. */}
          {/* Antes cada campaña era texto plano: <AttrItem value={`🎉 ${offer.name}`} ... />
              Comentado a pedido del cliente: ahora se dibuja como chip con el estilo que se le
              configuró en Admin → Ofertas (color propio, fuego, oferta...), igual que la tarjeta del
              inicio y que las categorías con estilo. */}
          {activeOffers.map((offer) => {
            const checked = currentOfferId === String(offer.id);
            return (
              <CategoryItem
                key={offer.id}
                label={offer.name}
                checked={checked}
                chip={<CampaignChip offer={offer} className={checked ? "ring-2 ring-[#006b2c] ring-offset-1" : ""} />}
                onClick={() => {
                  const newParams = new URLSearchParams(searchParams);
                  if (checked) newParams.delete("offerId");
                  else newParams.set("offerId", String(offer.id));
                  newParams.delete("page");
                  setSearchParams(newParams);
                }}
              />
            );
          })}
          <AttrItem
            value="🏷️ En descuento"
            checked={currentOnSale}
            onToggle={() => {
              const newParams = new URLSearchParams(searchParams);
              if (!currentOnSale) { newParams.set("onSale", "true"); } else { newParams.delete("onSale"); }
              newParams.delete("page");
              setSearchParams(newParams);
            }}
          />
          {/* "Pocas unidades" se sacó del panel a pedido del cliente: lo reemplaza la categoría con
              regla automática "Stock bajo" (Admin → Categorías), que tiene tarjeta en el inicio y
              tope configurable. El parámetro ?lowStock=true sigue funcionando por URL. */}
        </div>
      </FilterSection>

      {/* Categorías */}
      <FilterSection title="Categoría" defaultOpen={true}>
        <div className="space-y-0.5">
          <CategoryItem
            label="Todos los productos"
            checked={!currentCategory && !currentOnSale && !currentLowStock && !currentOfferId}
            onClick={() => {
              const newParams = new URLSearchParams();
              if (currentSearch) newParams.set("search", currentSearch);
              setSearchParams(newParams);
            }}
          />
          {/* Antes esto dibujaba exactamente dos niveles: la raíz, y adentro un map sobre
              cat.children. Una categoría de tercer nivel no tenía forma de aparecer en el filtro, y
              el cliente no podía llegar a ella. renderBranch se llama a sí misma, así que baja hasta
              donde haga falta manteniendo el mismo comportamiento: una rama solo se despliega
              cuando está activa (ver isBranchActive). */}
          {categories.map((cat) => renderBranch(cat))}
        </div>
      </FilterSection>

      {/* Filtros dinámicos por atributo */}
      {facets.length > 0 && (
        <>
          {totalAttrFilters > 0 && (
            <div className="py-2 border-b border-[#bdcaba]/40">
              <button
                onClick={clearAllAttrs}
                className="text-xs text-red-500 hover:text-red-700 hover:underline flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-[14px]">close</span>
                Limpiar filtros de características
              </button>
            </div>
          )}
          {facets.map((facet) => {
            const activeValues = selectedAttrs[facet.name] || [];
            return (
              <FilterSection
                key={facet.name}
                title={facet.name}
                defaultOpen={activeValues.length > 0}
                activeCount={activeValues.length}
              >
                <div className="space-y-0.5 max-h-48 overflow-y-auto pr-1">
                  {facet.values.map((val) => (
                    <AttrItem
                      key={val}
                      value={val}
                      checked={activeValues.includes(val)}
                      onToggle={() => toggleAttrValue(facet.name, val)}
                    />
                  ))}
                </div>
              </FilterSection>
            );
          })}
        </>
      )}
    </div>
  );

  const [search] = useSearchParams();
  const searchTerm    = search.get("search") || "";
  const categoryParam = search.get("category") || "";
  const metaTitle = searchTerm
    ? `"${searchTerm}" — Catálogo | IGWT Store`
    : categoryParam
      ? `${categoryParam} | IGWT Store`
      : "Catálogo | IGWT Store";

  return (
    <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
      <SiteMeta title={metaTitle} description="Explorá todo el catálogo de accesorios electrónicos en IGWT Store." />
      <Navbar />

      <main className="flex-1 max-w-[1280px] mx-auto px-6 py-8 w-full">
        <div className="flex flex-col md:flex-row gap-6">

          {/* ─── Sidebar desktop ─────────────────────────────────────────── */}
          <aside className="hidden md:block w-64 flex-shrink-0">
            {/* max-h + overflow-y-auto: el panel es sticky y, con subcategorías desplegadas, crecía más que la
                pantalla y la parte de abajo quedaba inalcanzable hasta llegar al final de la página. Ahora
                nunca supera el alto visible y se desplaza por adentro. */}
            <div className="bg-white rounded-xl border border-[#bdcaba]/30 p-5 shadow-[0px_4px_20px_rgba(15,23,42,0.05)] sticky top-24 max-h-[calc(100vh-7rem)] overflow-y-auto overscroll-contain">
              <div className="flex items-center gap-2 mb-4 pb-3 border-b border-[#bdcaba]/40">
                <span className="material-symbols-outlined text-[#006b2c] text-[20px]">filter_list</span>
                <h2 className="font-bold text-[#0b1c30] text-sm tracking-wide uppercase">Filtros</h2>
              </div>
              {renderSidebar()}
            </div>
          </aside>

          {/* ─── Mobile: botón abrir drawer ──────────────────────────────── */}
          <div className="md:hidden">
            <button
              onClick={() => setSidebarOpen(true)}
              className="flex items-center gap-2 px-4 py-2.5 bg-white border border-[#bdcaba]/50 rounded-xl shadow-sm text-sm font-semibold text-[#0b1c30] hover:border-[#006b2c] transition-colors"
            >
              <span className="material-symbols-outlined text-[18px]">filter_list</span>
              Filtros
              {hasAnyNonSearchFilter && (
                <span className="bg-[#00873a] text-white text-xs rounded-full px-1.5 py-0.5 font-bold">
                  {selectedCategorySlugs.length + (currentOnSale ? 1 : 0) + (currentLowStock ? 1 : 0) + totalAttrFilters}
                </span>
              )}
            </button>
          </div>

          {/* ─── Mobile drawer ────────────────────────────────────────────── */}
          {sidebarOpen && (
            <div className="fixed inset-0 z-50 md:hidden">
              <div
                className="absolute inset-0 bg-black/50 backdrop-blur-sm"
                onClick={() => setSidebarOpen(false)}
              />
              <div className="absolute left-0 top-0 bottom-0 w-72 bg-white shadow-2xl overflow-y-auto">
                <div className="flex items-center justify-between p-4 border-b border-[#bdcaba]/30 bg-[#0F172A]">
                  <div className="flex items-center gap-2">
                    <span className="material-symbols-outlined text-[#7ffc97] text-[20px]">filter_list</span>
                    <h2 className="font-bold text-white">Filtros</h2>
                  </div>
                  <button
                    onClick={() => setSidebarOpen(false)}
                    className="text-white/60 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors"
                  >
                    <span className="material-symbols-outlined">close</span>
                  </button>
                </div>
                <div className="p-4">
                  {renderSidebar()}
                </div>
              </div>
            </div>
          )}

          {/* ─── Área de productos ────────────────────────────────────────── */}
          <div className="flex-1 min-w-0">

            {/* Encabezado con título, contador, chips y controles */}
            <div className="flex flex-col gap-3 mb-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h1 className="text-2xl font-bold text-[#0b1c30] tracking-tight">
                    {currentSearch
                      ? `Resultados para "${currentSearch}"`
                      : currentOffer
                      ? currentOffer.name
                      : currentOnSale
                      ? "Productos en oferta"
                      : currentLowStock
                      ? "Pocas unidades"
                      : selectedCategorySlugs.length === 1
                      ? findCategoryName(selectedCategorySlugs[0])
                      : selectedCategorySlugs.length > 1
                      ? `${selectedCategorySlugs.length} categorías seleccionadas`
                      : "Catálogo completo"}
                  </h1>
                  {/* Antes: {pagination && ( — con un error se seguía viendo la cantidad del filtro anterior */}
                  {pagination && !loadError && (
                    <p className="text-sm text-[#565e74] mt-0.5">
                      {pagination.total} producto{pagination.total !== 1 ? "s" : ""}
                      {totalAttrFilters > 0 && (
                        <span className="ml-2 text-[#006b2c] font-medium">
                          · {totalAttrFilters} filtro{totalAttrFilters !== 1 ? "s" : ""} de características
                        </span>
                      )}
                    </p>
                  )}
                </div>

                {/* Ordenamiento + toggle de vista */}
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                  {currentSearch && (
                    <button
                      onClick={() => setFilter("search", "")}
                      className="text-sm text-red-500 hover:underline flex items-center gap-1"
                    >
                      <span className="material-symbols-outlined text-[14px]">close</span>
                      Limpiar búsqueda
                    </button>
                  )}
                  <select
                    value={currentSortOrder}
                    onChange={(e) => setFilter("sortOrder", e.target.value)}
                    className="text-sm border border-[#bdcaba]/50 rounded-lg px-3 py-1.5 bg-white text-[#0b1c30] focus:outline-none focus:ring-2 focus:ring-[#006b2c]/30"
                  >
                    {/* Solo con búsqueda: es el orden por defecto de los resultados */}
                    {currentSearch && <option value="relevance">Más relevante</option>}
                    <option value="newest">Más nuevo a más viejo</option>
                    <option value="oldest">Más viejo a más nuevo</option>
                    <option value="az">Nombre: A → Z</option>
                    <option value="za">Nombre: Z → A</option>
                  </select>
                  <select
                    value={currentSortPrice}
                    onChange={(e) => setFilter("sortPrice", e.target.value)}
                    className="text-sm border border-[#bdcaba]/50 rounded-lg px-3 py-1.5 bg-white text-[#0b1c30] focus:outline-none focus:ring-2 focus:ring-[#006b2c]/30"
                  >
                    <option value="">Precio: sin orden</option>
                    <option value="asc">Precio: menor a mayor</option>
                    <option value="desc">Precio: mayor a menor</option>
                  </select>

                  {/* Toggle grilla / lista */}
                  <div className="flex items-center border border-[#bdcaba]/50 rounded-lg overflow-hidden bg-white">
                    <button
                      onClick={() => handleSetView("grid")}
                      title="Vista grilla"
                      className={`p-1.5 transition-colors ${
                        viewMode === "grid"
                          ? "bg-[#0b1c30] text-white"
                          : "text-[#565e74] hover:text-[#0b1c30]"
                      }`}
                    >
                      {/* Ícono grilla */}
                      <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 16 16">
                        <rect x="1" y="1" width="6" height="6" rx="1"/>
                        <rect x="9" y="1" width="6" height="6" rx="1"/>
                        <rect x="1" y="9" width="6" height="6" rx="1"/>
                        <rect x="9" y="9" width="6" height="6" rx="1"/>
                      </svg>
                    </button>
                    <button
                      onClick={() => handleSetView("list")}
                      title="Vista lista"
                      className={`p-1.5 transition-colors ${
                        viewMode === "list"
                          ? "bg-[#0b1c30] text-white"
                          : "text-[#565e74] hover:text-[#0b1c30]"
                      }`}
                    >
                      {/* Ícono lista */}
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16"/>
                      </svg>
                    </button>
                  </div>
                </div>
              </div>

              {/* Chips de atributos activos */}
              {totalAttrFilters > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(selectedAttrs).map(([attrName, values]) =>
                    values.map((val) => (
                      <button
                        key={`${attrName}:${val}`}
                        onClick={() => toggleAttrValue(attrName, val)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 bg-[#eff4ff] text-[#0b1c30] border border-[#bdcaba]/50 rounded-full text-xs font-medium hover:bg-[#dce9ff] transition-colors"
                      >
                        <span className="text-[#006b2c] font-semibold">{attrName}:</span> {val}
                        <span className="material-symbols-outlined text-[12px] text-[#565e74] ml-0.5">close</span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

            {/* ─── Contenido: loading / vacío / productos ─── */}
            {loading ? (
              <div className={
                viewMode === "list"
                  ? "space-y-3"
                  : "grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6"
              }>
                {[...Array(viewMode === "list" ? 6 : 12)].map((_, i) => (
                  viewMode === "list" ? (
                    <div key={i} className="bg-white rounded-xl border border-[#bdcaba]/30 animate-pulse flex gap-5 p-4">
                      <div className="w-40 h-40 bg-[#dce9ff] rounded-xl flex-shrink-0" />
                      <div className="flex-1 flex flex-col justify-between py-1">
                        <div className="space-y-2">
                          <div className="h-3 bg-[#dce9ff] rounded w-1/5" />
                          <div className="h-5 bg-[#dce9ff] rounded w-2/3" />
                          <div className="h-3 bg-[#dce9ff] rounded w-full" />
                          <div className="h-3 bg-[#dce9ff] rounded w-4/5" />
                        </div>
                        <div className="flex justify-between items-end">
                          <div className="h-7 bg-[#dce9ff] rounded w-1/4" />
                          <div className="h-9 bg-[#dce9ff] rounded w-24" />
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div key={i} className="bg-white rounded-xl border border-[#bdcaba]/30 animate-pulse overflow-hidden">
                      <div className="aspect-square bg-[#dce9ff]" />
                      <div className="p-4 space-y-2">
                        <div className="h-4 bg-[#dce9ff] rounded w-3/4" />
                        <div className="h-4 bg-[#dce9ff] rounded w-1/2" />
                      </div>
                    </div>
                  )
                ))}
              </div>
            ) : loadError ? (
              /* No se pudieron traer los productos (01/12/2026). Va antes que "No se encontraron productos": antes
                 una falla se veía como un catálogo vacío, y si ya había productos de otro filtro, quedaban esos
                 en pantalla como si fueran el resultado del filtro nuevo. */
              <div className="flex flex-col items-center justify-center py-24 text-[#565e74] text-center">
                <span className="material-symbols-outlined text-[80px] text-[#bdcaba] mb-4">cloud_off</span>
                <p className="text-lg font-semibold text-[#0b1c30] mb-2">No pudimos cargar los productos</p>
                <p className="text-sm mb-4">Revisá tu conexión y probá de nuevo.</p>
                <button
                  onClick={fetchProducts}
                  className="flex items-center gap-2 px-6 py-2.5 bg-[#00873a] text-white font-semibold rounded-[10px] hover:brightness-110 transition-all text-sm"
                >
                  <span className="material-symbols-outlined text-[18px]">refresh</span>
                  Reintentar
                </button>
              </div>
            ) : products.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-24 text-[#565e74]">
                <span className="material-symbols-outlined text-[80px] text-[#bdcaba] mb-4">search_off</span>
                <p className="text-lg font-semibold text-[#0b1c30] mb-2">No se encontraron productos</p>
                {totalAttrFilters > 0 && (
                  <button
                    onClick={clearAllAttrs}
                    className="mt-2 text-[#006b2c] hover:underline text-sm font-medium"
                  >
                    Quitar filtros de características
                  </button>
                )}
                <button
                  onClick={() => setSearchParams({})}
                  className="mt-2 text-[#006b2c] hover:underline text-sm font-medium"
                >
                  Ver todos los productos
                </button>
              </div>
            ) : (
              <>
                <div className={
                  viewMode === "list"
                    ? "space-y-3"
                    : "grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6"
                }>
                  {/* Antes: sortProducts(products) — ordenaba en el cliente y solo afectaba la página
                      actual (20 de N). Ahora el orden lo resuelve el backend según sortOrder/sortPrice. */}
                  {products.map((p) => (
                    <ProductCard key={p.id} product={p} viewMode={viewMode} skipHighlight={highlightSkip} />
                  ))}
                </div>

                {/* Paginación */}
                {pagination && pagination.totalPages > 1 && (
                  <div className="flex items-center justify-center gap-2 mt-12">
                    {/* Anterior */}
                    <button
                      onClick={() => setFilter("page", String(Math.max(1, currentPage - 1)))}
                      disabled={currentPage === 1}
                      className="w-10 h-10 flex items-center justify-center rounded-lg border border-[#bdcaba]/50 hover:bg-[#eff4ff] transition-colors text-[#565e74] disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <span className="material-symbols-outlined">chevron_left</span>
                    </button>

                    {[...Array(pagination.totalPages)].map((_, i) => (
                      <button
                        key={i}
                        onClick={() => setFilter("page", String(i + 1))}
                        className={`w-10 h-10 flex items-center justify-center rounded-lg text-sm font-semibold transition-colors ${
                          currentPage === i + 1
                            ? "bg-[#0b1c30] text-white"
                            : "border border-[#bdcaba]/50 bg-white text-[#565e74] hover:border-[#006b2c] hover:text-[#006b2c]"
                        }`}
                      >
                        {i + 1}
                      </button>
                    ))}

                    {/* Siguiente */}
                    <button
                      onClick={() => setFilter("page", String(Math.min(pagination.totalPages, currentPage + 1)))}
                      disabled={currentPage === pagination.totalPages}
                      className="w-10 h-10 flex items-center justify-center rounded-lg border border-[#bdcaba]/50 hover:bg-[#eff4ff] transition-colors text-[#565e74] disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <span className="material-symbols-outlined">chevron_right</span>
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </main>

      <Footer />
    </div>
  );
}
