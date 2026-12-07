import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import Ico from "../components/Ico";
import { Link, useNavigate } from "react-router-dom";
import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import ProductCard from "../components/ProductCard";
import CategoryCard from "../components/CategoryCard";
import CampaignCard from "../components/CampaignCard";
import { badgeFor } from "../utils/campaignCard";
import { getCategoryIcon } from "../utils/categoryIcon";
import SiteMeta from "../components/SiteMeta";
import { productsApi, categoriesApi, slidesApi, offersApi, getImageUrl } from "../services/api";
// Flyers del carrusel en la mejor calidad, desde el original (ver utils/imageUrl.js)
import { cloudinaryBanner } from "../utils/imageUrl";
// Tarjeta de la promo por monto (Black Friday) junto a las de campaña
import { useCartPromos } from "../hooks/useCartPromos";
import { normalizePromoTiers, promoAppliesTo } from "../utils/cartPromo";
import { useCustomerAuth } from "../context/CustomerAuthContext";
import { getRecentIds } from "../utils/recentlyViewed";

const CAROUSEL_PAGE_SIZE = 4; // cards visibles a la vez en los carruseles de la home

// Carrusel de productos con flechas y puntos — mismo layout que las secciones "Destacados" y
// "Ofertas" de más abajo, pero como componente porque las campañas de oferta son 0..N y cada una
// necesita su propio offset (las otras dos secciones son fijas y mantienen su estado en Home).
function CampaignSection({ offer }) {
  const [offset, setOffset] = useState(0);
  const products = offer.products;

  // Fecha de fin en formato corto ("hasta el 15/2") para que se note que la oferta se termina.
  const endLabel = offer.endsAt
    ? new Date(offer.endsAt).toLocaleDateString("es-AR", { day: "numeric", month: "numeric" })
    : null;

  return (
    <section className="mt-14">
      <div className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span
          className="material-symbols-outlined text-[#006b2c]"
          style={{ fontVariationSettings: "'FILL' 1", fontSize: 28 }}
        >sell</span>
        <h2 className="text-2xl font-bold text-[#0b1c30]">{offer.name}</h2>
        {endLabel && (
          <span className="text-xs font-semibold text-[#006b2c] bg-[#006b2c]/10 px-2.5 py-1 rounded-full">
            Hasta el {endLabel}
          </span>
        )}
        {offer.description && (
          <p className="w-full text-sm text-[#565e74]">{offer.description}</p>
        )}
      </div>

      <div className="relative">
        {offset > 0 && (
          <button
            onClick={() => setOffset((o) => Math.max(0, o - CAROUSEL_PAGE_SIZE))}
            className="absolute -left-5 top-1/2 -translate-y-1/2 z-10 bg-white border border-[#bdcaba]/50 shadow-md rounded-full w-10 h-10 flex items-center justify-center hover:bg-[#eff4ff] transition-colors"
          >
            <span className="material-symbols-outlined text-[#565e74] text-[20px]">chevron_left</span>
          </button>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
          {products.slice(offset, offset + CAROUSEL_PAGE_SIZE).map((p) => (
            <ProductCard key={p.id} product={p} />
          ))}
        </div>

        {offset + CAROUSEL_PAGE_SIZE < products.length && (
          <button
            onClick={() => setOffset((o) => Math.min(products.length - CAROUSEL_PAGE_SIZE, o + CAROUSEL_PAGE_SIZE))}
            className="absolute -right-5 top-1/2 -translate-y-1/2 z-10 bg-white border border-[#bdcaba]/50 shadow-md rounded-full w-10 h-10 flex items-center justify-center hover:bg-[#eff4ff] transition-colors"
          >
            <span className="material-symbols-outlined text-[#565e74] text-[20px]">chevron_right</span>
          </button>
        )}

        {products.length > CAROUSEL_PAGE_SIZE && (
          <div className="flex justify-center gap-1.5 mt-4">
            {Array.from({ length: Math.ceil(products.length / CAROUSEL_PAGE_SIZE) }).map((_, i) => (
              <button
                key={i}
                onClick={() => setOffset(i * CAROUSEL_PAGE_SIZE)}
                className={`rounded-full transition-all ${
                  Math.floor(offset / CAROUSEL_PAGE_SIZE) === i
                    ? "bg-[#0b1c30] w-5 h-2"
                    : "bg-[#bdcaba] hover:bg-[#565e74] w-2 h-2"
                }`}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

export default function Home() {
  const [featuredProducts, setFeaturedProducts] = useState([]);
  const [saleProducts, setSaleProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [recentProducts, setRecentProducts] = useState([]);
  // Campañas de oferta vigentes, cada una con sus productos ya resueltos
  const [campaigns, setCampaigns] = useState([]);
  // Campañas vigentes con tarjeta grande arriba de las categorías (showCard)
  const [campaignCards, setCampaignCards] = useState([]);
  // IDs leídos una sola vez del localStorage (snapshot inmutable)
  const recentIds = useState(() => getRecentIds(4))[0];
  const [slides, setSlides] = useState([]);
  const [currentSlide, setCurrentSlide] = useState(0);
  // Banners que ya se pueden bajar: el que se ve y el siguiente (para que la transición no muestre un
  // hueco). Antes los <img> de TODOS los banners se montaban con su foto de entrada (solo cambiaba la
  // opacidad), así que el celular bajaba todos los banners antes de mostrar el primero. Una vez
  // cargado, un banner queda en el set: volver a él no lo vuelve a pedir.
  const [loadedSlides, setLoadedSlides] = useState(() => new Set([0, 1]));
  const timerRef = useRef(null);
  const [featuredOffset, setFeaturedOffset] = useState(0);
  const [saleOffset, setSaleOffset] = useState(0);
  const { customer } = useCustomerAuth();
  const navigate = useNavigate();
  // Promos de descuento por monto vigentes con tarjeta (Productos → Descuento por monto), en la misma fila
  // que las campañas, con sus escalones. El servidor ya manda solo las de quien mira; el filtro de público
  // es para el admin que mira la tienda (a él le llegan todas). Va después de `customer`: lo usa.
  const promoCards = useCartPromos().filter(
    (p) => p.showCard !== false && promoAppliesTo(p, customer?.type) && (!p.endsAt || new Date(p.endsAt) > new Date())
  );

  useEffect(() => {
    const visibleFor = customer?.type || "MINORISTA";
    // Si el tipo de cliente cambia con un pedido en camino (cerrar sesión mientras carga), la respuesta
    // vieja no puede pisar a la nueva: un visitante se quedaría viendo los slides de mayoristas.
    let cancelled = false;
    Promise.all([
      productsApi.getAll({ featured: true, limit: 8, visibleFor }),
      productsApi.getAll({ homeOffer: true, limit: 8, visibleFor }),
      categoriesApi.getAll(),
      slidesApi.getAll({ visibleFor }),
    ])
      .then(([productsRes, saleRes, catsRes, slidesRes]) => {
        if (cancelled) return;
        setFeaturedProducts(productsRes.data.products);
        setSaleProducts(saleRes.data.products);
        setCategories(catsRes.data);
        setSlides(slidesRes.data);
        // Cada tipo de cliente tiene su lista: el índice anterior podría no existir en la nueva
        setCurrentSlide(0);
      })
      .catch(console.error)
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [customer?.type]);

  // Campañas de oferta vigentes: primero los metadatos (nombre, subtítulo, fin) y después los
  // productos de cada una vía ?offerId=N, que pasa por el mismo handler que el catálogo y por lo
  // tanto respeta visibilidad por tipo de cliente, stock y precios de variante.
  useEffect(() => {
    const visibleFor = customer?.type || "MINORISTA";
    let cancelled = false;

    offersApi.getActive()
      .then(async (res) => {
        // Tarjetas grandes arriba de las categorías: mismo filtro de público que las secciones, pero
        // con su propio flag (showCard) — una campaña puede tener tarjeta sin fila de productos.
        if (!cancelled) {
          setCampaignCards((res.data || []).filter(
            (o) => o.showCard && (o.appliesTo === "AMBOS" || o.appliesTo === visibleFor)
          ));
        }
        // Dos filtros sobre las campañas vigentes:
        //  - showInHome: el endpoint devuelve TODAS (el catálogo las usa para filtrar), así que la
        //    decisión de armar sección en la portada se toma acá.
        //  - público: una campaña "solo mayorista" no le muestra sección a un minorista — vería los
        //    productos sin ningún descuento y la sección sería una promesa incumplida.
        const relevant = (res.data || []).filter(
          (o) => o.showInHome && (o.appliesTo === "AMBOS" || o.appliesTo === visibleFor)
        );
        if (relevant.length === 0) {
          if (!cancelled) setCampaigns([]);
          return;
        }
        // El filtro ?offerId=N devuelve los productos que PERTENECEN a la campaña, que no es lo
        // mismo que los que terminaron CON descuento: el motor deja afuera a los que ya tenían una
        // oferta cargada a mano, a los que están en USD cuando el descuento es de monto fijo, y a
        // los que no tienen precio mayorista si la campaña es mayorista. Esos productos aparecían
        // igual bajo el título de la campaña, a precio lleno — la sección prometía un descuento que
        // esas cards no tenían. Se filtran acá con el mismo criterio que usa ProductCard para
        // decidir si muestra precio tachado (productEffectivePrice).
        const hasDiscount = (p) =>
          visibleFor === "MAYORISTA" && p.wholesalePrice
            ? p.wholesaleSalePrice != null && p.wholesaleSalePrice < p.wholesalePrice
            : p.salePrice != null && p.salePrice < p.price;

        const withProducts = await Promise.all(
          relevant.map(async (offer) => {
            try {
              // Antes: limit: 8 — se pedían justo los 8 que se muestran. Ahora se pide de más
              // porque el filtro de abajo puede descartar algunos, y quedaría la fila incompleta.
              const r = await productsApi.getAll({ offerId: offer.id, limit: 24, visibleFor });
              const products = (r.data.products || []).filter(hasDiscount).slice(0, 8);
              return { ...offer, products };
            } catch {
              return { ...offer, products: [] };
            }
          })
        );
        // Una campaña cuyos productos están todos sin stock (o no visibles para este cliente) no
        // renderiza una sección vacía.
        if (!cancelled) setCampaigns(withProducts.filter((c) => c.products.length > 0));
      })
      .catch(console.error);

    return () => { cancelled = true; };
  }, [customer?.type]);

  // Re-fetchea los productos recientes desde la API para tener _count correcto y poder
  // detectar variantes. No usamos el snapshot de localStorage porque puede carecer de _count.
  useEffect(() => {
    if (recentIds.length === 0) return;
    const visibleFor = customer?.type || "MINORISTA";
    Promise.all(recentIds.map((id) => productsApi.getById(id)))
      .then((results) => {
        const fresh = results
          .map((r) => ({
            ...r.data,
            // getById devuelve variants[] pero no _count — lo calculamos del array
            _count: { variants: (r.data.variants || []).length },
          }))
          .filter((p) => p.active !== false);
        setRecentProducts(fresh);
      })
      .catch(console.error);
  }, [recentIds, customer?.type]);

  // Auto-avance del carrusel. Se pausa mientras el carrusel no está a la vista (menos de la mitad
  // en pantalla): en el teléfono la franja de texto cambia de alto según el slide, y si siguiera
  // avanzando con la página scrolleada más abajo el contenido saltaría (Safari no compensa el scroll
  // cuando cambia el alto de algo que está más arriba).
  const heroRef = useRef(null);
  const [heroVisible, setHeroVisible] = useState(true);
  const hasSlides = slides.length > 0;
  useEffect(() => {
    const el = heroRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      ([entry]) => setHeroVisible(entry.intersectionRatio >= 0.5),
      { threshold: [0, 0.5, 1] }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasSlides]);

  const next = useCallback(() => {
    setCurrentSlide((prev) => (prev + 1) % Math.max(slides.length, 1));
  }, [slides.length]);

  useEffect(() => {
    if (slides.length <= 1 || !heroVisible) return;
    timerRef.current = setInterval(next, 5000);
    return () => clearInterval(timerRef.current);
  }, [slides.length, next, heroVisible]);

  const goTo = (idx) => {
    clearInterval(timerRef.current);
    setCurrentSlide(idx);
    if (slides.length > 1 && heroVisible) timerRef.current = setInterval(next, 5000);
  };

  // ── Carrusel en el teléfono ──
  // Proporción del recuadro: la de la versión para celular (medidas guardadas al subirla, así no
  // salta al cargar). Si ningún slide tiene versión de celular, la del banner ancho (3:1): se ve
  // completo, sin recortar. Antes el recuadro tenía 220 px de alto mínimo y la imagen ancha se
  // agrandaba para llenarlo, cortando los costados (y el texto de los flyers).
  const heroMobile = slides.find((s) => s.mobileImage && s.mobileWidth && s.mobileHeight);
  const heroMobileRatio = heroMobile ? `${heroMobile.mobileWidth} / ${heroMobile.mobileHeight}` : "3 / 1";
  // Título/subtítulo: en el teléfono van en una franja debajo de la imagen (encima se pisaban con
  // el texto propio de los flyers). En compu y tablet siguen encima, como siempre.
  const heroHasCaptions = slides.some((s) => s.title || s.subtitle);
  // Alto de la franja de texto: el del texto del slide actual (0 si no tiene), medido del DOM para
  // poder animarlo. Se vuelve a medir si cambia el ancho (girar el teléfono) o carga la tipografía.
  const captionRefs = useRef([]);
  const [captionH, setCaptionH] = useState(null);
  useLayoutEffect(() => {
    const measure = () => setCaptionH(captionRefs.current[currentSlide]?.offsetHeight ?? 0);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    captionRefs.current.forEach((el) => el && ro.observe(el));
    return () => ro.disconnect();
  }, [currentSlide, slides]);

  // Habilitar la foto del banner actual y la del siguiente (ver loadedSlides)
  useEffect(() => {
    if (!slides.length) return;
    const next = (currentSlide + 1) % slides.length;
    setLoadedSlides((prev) => (prev.has(currentSlide) && prev.has(next) ? prev : new Set([...prev, currentSlide, next])));
  }, [currentSlide, slides.length]);

  // Deslizar con el dedo para cambiar de slide (en el teléfono no hay flechas)
  const heroTouch = useRef(null);
  const heroSwiped = useRef(false);
  const onHeroTouchStart = (e) => {
    const t = e.touches[0];
    heroTouch.current = { x: t.clientX, y: t.clientY };
    heroSwiped.current = false;
  };
  const onHeroTouchEnd = (e) => {
    const start = heroTouch.current;
    heroTouch.current = null;
    if (!start || slides.length < 2) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      heroSwiped.current = true; // que el deslizamiento no cuente como toque en el slide
      goTo(dx < 0 ? (currentSlide + 1) % slides.length : (currentSlide - 1 + slides.length) % slides.length);
    }
  };

  const handleSlideClick = (slide) => {
    if (heroSwiped.current) { heroSwiped.current = false; return; }
    if (!slide.url) return;
    if (slide.url.startsWith("http")) {
      window.open(slide.url, "_blank", "noopener,noreferrer");
    } else {
      navigate(slide.url);
    }
  };

  // Antes: getCategoryEmoji — mapeaba slug a emoji para cada categoría.
  // Comentado porque fue reemplazado por getCategoryIcon (Material Symbols) según el template.
  /*
  const getCategoryEmoji = (slug) => {
    const s = slug.toLowerCase();
    if (s.includes("auricular") || s.includes("audifonos") || s.includes("headphone")) return "🎧";
    if (s.includes("cable"))                                                             return "🔌";
    if (s.includes("cargador") || s.includes("carga"))                                  return "⚡";
    if (s.includes("almacenamiento") || s.includes("disco") || s.includes("pendrive") || s.includes("memoria")) return "💾";
    if (s.includes("periferico") || s.includes("mouse") || s.includes("teclado"))       return "🖱️";
    if (s.includes("accesorio"))                                                         return "📱";
    if (s.includes("parlante") || s.includes("altavoz") || s.includes("bocina") || s.includes("speaker")) return "🔊";
    if (s.includes("adaptador") || s.includes("hub") || s.includes("conversor"))        return "🔄";
    if (s.includes("bateria") || s.includes("pila") || s.includes("powerbank"))         return "🔋";
    if (s.includes("notebook") || s.includes("laptop") || s.includes("computadora") || s.includes("pc")) return "💻";
    if (s.includes("celular") || s.includes("smartphone") || s.includes("movil"))       return "📱";
    if (s.includes("tablet") || s.includes("ipad"))                                     return "📟";
    if (s.includes("camara") || s.includes("foto") || s.includes("video"))              return "📷";
    if (s.includes("impresora") || s.includes("scanner"))                               return "🖨️";
    if (s.includes("red") || s.includes("router") || s.includes("wifi") || s.includes("ethernet")) return "📶";
    if (s.includes("monitor") || s.includes("pantalla") || s.includes("display"))      return "🖥️";
    if (s.includes("gaming") || s.includes("juego") || s.includes("control") || s.includes("joystick") || s.includes("consola")) return "🎮";
    if (s.includes("iluminacion") || s.includes("lampara") || s.includes("luz"))       return "💡";
    if (s.includes("funda") || s.includes("protector") || s.includes("case"))          return "🛡️";
    if (s.includes("soporte") || s.includes("stand") || s.includes("base"))            return "🗜️";
    if (s.includes("limpieza") || s.includes("mantenimiento"))                          return "🧹";
    if (s.includes("audio") || s.includes("microfono") || s.includes("mic"))           return "🎙️";
    return "📦";
  };
  */

  // El mapeo slug → ícono (Material Symbols) de las cards de categoría se movió a
  // utils/categoryIcon.js para usarlo también en la barra inferior del celular.

  return (
    <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
      <SiteMeta />
      <Navbar />

      {/* ── Carrusel hero ─────────────────────────────────────────────────── */}
      {slides.length > 0 ? (
        <div>
        {/* Antes: style={{ aspectRatio: "1920 / 600", minHeight: "220px" }} en todos los tamaños.
            Ahora: en el teléfono la proporción de la versión de celular (o 3:1), con tope de 70% del alto
            de la pantalla (celular acostado); en md+ 3:1.
            Antes en md+: md:aspect-[1920/600]. Los flyers se diseñan en 1920×640 (3:1): con 1920/600 se
            cortaban ~20 px arriba y abajo (en el de Cyber Week, la franja de arriba salía cortada a la
            mitad). Con 3:1 entran enteros. */}
        <section
          ref={heroRef}
          className="relative w-full overflow-hidden bg-[#0b1c30] aspect-[var(--hero-m)] max-h-[70vh] md:aspect-[1920/640] md:min-h-[220px] md:max-h-none touch-pan-y touch-pinch-zoom"
          style={{ "--hero-m": heroMobileRatio }}
          onTouchStart={onHeroTouchStart}
          onTouchEnd={onHeroTouchEnd}
        >
          {/* Slides */}
          {slides.map((slide, idx) => (
            <div
              key={slide.id}
              onClick={() => handleSlideClick(slide)}
              className={`absolute inset-0 transition-opacity duration-700 ${
                idx === currentSlide ? "opacity-100 z-10" : "opacity-0 z-0"
              } ${slide.url ? "cursor-pointer" : ""}`}
            >
              {/* Fondo desenfocado: rellena el espacio sin importar la proporción de la imagen.
                  <picture>: en el teléfono usa la versión de celular si el slide la tiene. */}
              {/* Las fotos solo se piden si el banner está en loadedSlides (el actual o el siguiente):
                  sin src el navegador no baja nada. Antes: src={getImageUrl(slide.image)} siempre. */}
              {/* Antes las dos <picture> usaban getImageUrl(slide.image) / getImageUrl(slide.mobileImage): la
                  versión guardada al subir, achicada y muy comprimida (ver cloudinaryBanner). Ahora salen del
                  original con la mejor calidad. El fondo desenfocado lleva el mismo srcSet que la imagen
                  principal: el navegador elige el mismo archivo y lo baja una sola vez. */}
              <picture>
                {slide.mobileImage && loadedSlides.has(idx) && <source media="(max-width: 767px)" srcSet={cloudinaryBanner(getImageUrl(slide.mobileImage), 1080)} />}
                <img
                  src={loadedSlides.has(idx) ? cloudinaryBanner(getImageUrl(slide.image), 1920) : undefined}
                  srcSet={loadedSlides.has(idx) ? `${cloudinaryBanner(getImageUrl(slide.image), 1920)} 1920w, ${cloudinaryBanner(getImageUrl(slide.image), 3840)} 3840w` : undefined}
                  sizes="100vw"
                  alt=""
                  aria-hidden="true"
                  className="absolute inset-0 w-full h-full object-cover scale-110 blur-2xl opacity-70 pointer-events-none"
                />
              </picture>
              {/* Imagen principal. En el teléfono "contain": nunca se corta (si la proporción no coincide,
                  el fondo desenfocado rellena). En md+ "cover" como siempre.
                  srcSet: en pantallas de alta densidad (notebooks con escala de Windows, Mac, 4K) pide hasta
                  3840 de ancho. Solo se nota si el flyer se subió a ese tamaño; si mide 1920, Cloudinary
                  devuelve el de 1920 (c_limit nunca agranda). */}
              <picture>
                {slide.mobileImage && loadedSlides.has(idx) && <source media="(max-width: 767px)" srcSet={cloudinaryBanner(getImageUrl(slide.mobileImage), 1080)} />}
                <img
                  src={loadedSlides.has(idx) ? cloudinaryBanner(getImageUrl(slide.image), 1920) : undefined}
                  srcSet={loadedSlides.has(idx) ? `${cloudinaryBanner(getImageUrl(slide.image), 1920)} 1920w, ${cloudinaryBanner(getImageUrl(slide.image), 3840)} 3840w` : undefined}
                  sizes="100vw"
                  alt={slide.title || ""}
                  className="absolute inset-0 w-full h-full object-contain md:object-cover z-10"
                />
              </picture>
              {/* Gradiente para legibilidad del texto (solo md+: en el teléfono el texto va debajo) */}
              {(slide.title || slide.subtitle) && (
                <div className="hidden md:block absolute inset-0 z-20 bg-gradient-to-t from-black/70 via-black/20 to-transparent" />
              )}
              {/* Texto superpuesto (solo md+) */}
              {(slide.title || slide.subtitle) && (
                <div className="hidden md:block absolute bottom-0 left-0 right-0 p-8 text-white z-30">
                  <div className="max-w-4xl mx-auto">
                    {slide.title && (
                      <h2 className="text-3xl md:text-5xl font-extrabold mb-2 drop-shadow-lg">
                        {slide.title}
                      </h2>
                    )}
                    {slide.subtitle && (
                      <p className="text-lg md:text-xl text-white/85 drop-shadow">
                        {slide.subtitle}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}

          {/* Flechas de navegación — antes: SVG chevron; ahora: Material Symbol */}
          {slides.length > 1 && (
            <>
              <button
                onClick={(e) => { e.stopPropagation(); goTo((currentSlide - 1 + slides.length) % slides.length); }}
                aria-label="Slide anterior"
                className="hidden md:flex absolute left-6 top-1/2 -translate-y-1/2 z-20 bg-[#0b1c30]/50 hover:bg-[#00873a] text-white rounded-full w-10 h-10 items-center justify-center transition-colors"
              >
                {/*
                  Antes: SVG chevron inline
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                  </svg>
                */}
                <span className="material-symbols-outlined">chevron_left</span>
              </button>
              <button
                onClick={(e) => { e.stopPropagation(); goTo((currentSlide + 1) % slides.length); }}
                aria-label="Slide siguiente"
                className="hidden md:flex absolute right-6 top-1/2 -translate-y-1/2 z-20 bg-[#0b1c30]/50 hover:bg-[#00873a] text-white rounded-full w-10 h-10 items-center justify-center transition-colors"
              >
                {/*
                  Antes: SVG chevron inline
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                */}
                <span className="material-symbols-outlined">chevron_right</span>
              </button>
            </>
          )}

          {/* Puntos de navegación (md+; en el teléfono van en la franja de abajo, así no tapan el flyer) */}
          {slides.length > 1 && (
            <div className="hidden md:flex absolute bottom-4 left-0 right-0 z-20 justify-center gap-2">
              {slides.map((_, idx) => (
                <button
                  key={idx}
                  onClick={(e) => { e.stopPropagation(); goTo(idx); }}
                  className={`rounded-full transition-all ${
                    idx === currentSlide
                      /* Antes: bg-white w-6 h-2 — ahora verde del sistema de diseño */
                      ? "bg-[#62df7d] w-6 h-2"
                      : "bg-white/50 hover:bg-white/75 w-2 h-2"
                  }`}
                />
              ))}
            </div>
          )}
        </section>

        {/* ── Franja del teléfono: título/subtítulo del slide actual + puntos ──
            Antes: todos los textos apilados en la misma celda, así la franja tomaba siempre el alto del
            más largo, y los slides sin texto dejaban un bloque vacío. Ahora el alto sigue al slide
            actual (captionH, con animación): con texto, texto + puntos; sin texto, solo los puntos.
            Los textos siguen apilados para el fundido entre uno y otro. */}
        {(heroHasCaptions || slides.length > 1) && (
          <div className="md:hidden bg-[#0b1c30] text-white">
            {heroHasCaptions && (
              <div
                className="overflow-hidden transition-[height] duration-500 ease-out motion-reduce:transition-none"
                style={captionH === null ? undefined : { height: captionH }}
              >
                <div className="grid">
                  {slides.map((slide, idx) => {
                    const hasText = !!(slide.title || slide.subtitle);
                    return (
                      <div
                        key={slide.id}
                        ref={(el) => { captionRefs.current[idx] = el; }}
                        aria-hidden={idx !== currentSlide}
                        onClick={() => handleSlideClick(slide)}
                        className={`[grid-area:1/1] self-start transition-opacity duration-700 ${hasText ? `px-4 pt-3 ${slides.length > 1 ? "" : "pb-3"}` : ""} ${idx === currentSlide ? "opacity-100" : "opacity-0 pointer-events-none"} ${slide.url ? "cursor-pointer" : ""}`}
                      >
                        {slide.title && <p className="text-base font-bold leading-snug line-clamp-1">{slide.title}</p>}
                        {slide.subtitle && <p className="mt-0.5 text-sm leading-snug text-white/75 line-clamp-2">{slide.subtitle}</p>}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {slides.length > 1 && (
              <div className="flex justify-center gap-2 py-2.5">
                {slides.map((_, idx) => (
                  <button
                    key={idx}
                    onClick={() => goTo(idx)}
                    aria-label={`Ir al slide ${idx + 1}`}
                    className={`rounded-full transition-all ${idx === currentSlide ? "bg-[#62df7d] w-6 h-2" : "bg-white/40 w-2 h-2"}`}
                  />
                ))}
              </div>
            )}
          </div>
        )}
        </div>
      ) : (
        /* Hero estático si no hay slides configurados */
        /* Antes: from-slate-900 via-blue-950 — actualizado a tokens del sistema de diseño */
        <section className="bg-gradient-to-br from-[#0b1c30] via-[#0b1c30] to-[#006b2c]/40 text-white py-20 px-4">
          <div className="max-w-4xl mx-auto text-center">
            <h1 className="text-4xl md:text-6xl font-extrabold mb-6 leading-tight">
              Tecnología que
              {/* Antes: text-blue-400 — actualizado a verde */}
              <span className="text-[#62df7d]"> conecta </span>
              tu mundo
            </h1>
            <p className="text-white/70 text-lg md:text-xl mb-8 max-w-2xl mx-auto">
              Cables, auriculares, cargadores y accesorios de alta calidad.
              Envíos a todo Argentina.
            </p>
            <div className="flex flex-col sm:flex-row gap-4 justify-center">
              {/* Antes: btn-primary genérico — actualizado a tokens del sistema */}
              <Link to="/catalogo" className="bg-[#00873a] hover:brightness-110 text-white font-bold px-8 py-3 rounded-xl transition-all text-lg">
                Ver catálogo completo
              </Link>
              <Link
                to="/catalogo?featured=true"
                className="bg-white/10 hover:bg-white/20 text-white border border-white/30 font-semibold px-8 py-3 rounded-xl transition-colors"
              >
                Productos destacados
              </Link>
            </div>
          </div>
        </section>
      )}

      <main className="flex-1 max-w-[1280px] mx-auto px-6 py-12 w-full">

        {/* Campañas vigentes: una tarjeta grande por campaña (estilo y color elegidos en Admin → Ofertas).
            También las promos por monto, primero, con sus escalones (estilo elegido en Productos →
            Descuento por monto); llevan al catálogo completo porque cuentan todos los productos.
            Antes la fila se armaba solo con campaignCards (cantidad, columnas y "solo"). */}
        {campaignCards.length + promoCards.length > 0 && (
          <section className={`mb-10 grid gap-4 ${
            campaignCards.length + promoCards.length === 1 ? "grid-cols-1" : campaignCards.length + promoCards.length === 2 ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1 md:grid-cols-2 lg:grid-cols-3"
          }`}>
            {promoCards.map((promo) => {
              const tiers = normalizePromoTiers(promo.tiers);
              return (
                <CampaignCard
                  key={`promo-${promo.id}`}
                  offer={promo}
                  // "Hasta 10% OFF" con el escalón más alto (o "5% OFF" si hay uno solo)
                  badge={{ value: tiers[tiers.length - 1]?.percent || 0, upTo: tiers.length > 1 }}
                  tiers={tiers}
                  to="/catalogo"
                  cta="Ver productos"
                  solo={campaignCards.length + promoCards.length === 1}
                />
              );
            })}
            {campaignCards.map((offer) => (
              <CampaignCard
                key={offer.id}
                offer={offer}
                badge={badgeFor(offer, customer?.type || "MINORISTA")}
                // Antes: solo={campaignCards.length === 1} — ahora cuenta también las promos de la misma fila
                solo={campaignCards.length + promoCards.length === 1}
              />
            ))}
          </section>
        )}

        {/* Categorías */}
        {categories.length > 0 && (
          <section className="mb-14">
            {/* Antes: text-slate-900 — actualizado a text-[#0b1c30] */}
            <h2 className="text-2xl font-bold text-[#0b1c30] mb-6">Explorar por categoría</h2>
            {/* Antes: card p-4 text-center (card blanca) + emoji + text-blue-600 hover */}
            {/* Ahora: card oscura bg-[#0b1c30] + Material Symbol icon + hover verde según template */}
            {/* Cada tarjeta puede tener un estilo propio (fuego, oferta, etc.) elegido en
                Admin → Categorías; las destacadas ocupan doble ancho y van primero. Antes era un
                <Link> fijo azul acá mismo; ahora lo resuelve CategoryCard. */}
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-4">
              {[...categories]
                .sort((a, b) => (b.featured === true) - (a.featured === true))
                .map((cat) => (
                  <CategoryCard key={cat.id} cat={cat} icon={getCategoryIcon(cat.slug)} />
                ))}
            </div>
          </section>
        )}

        {/* Botón "Ver el catálogo" */}
        {/* Antes: gradiente secondary con emoji 🛒 + SVG arrow — actualizado a bg-[#00873a] + Material Symbols */}
        <div className="mb-14 -mt-6">
          <Link
            to="/catalogo"
            className="group w-full flex items-center justify-center gap-3 bg-[#00873a] hover:brightness-110 text-white font-bold px-8 py-4 rounded-xl shadow-lg transition-all duration-200 hover:-translate-y-0.5 text-base"
          >
            {/*
              Antes: emoji 🛒 + SVG chevron
              <span>🛒</span>
              <svg className="w-5 h-5 group-hover:translate-x-1 transition-transform duration-200" ...>...</svg>
            */}
            <span className="material-symbols-outlined">shopping_cart</span>
            Ver el catálogo completo
            <span className="material-symbols-outlined group-hover:translate-x-1 transition-transform duration-200">chevron_right</span>
          </Link>
        </div>

        {/* Productos destacados */}
        <section>
          <div className="mb-6">
            {/* Antes: text-slate-900 — actualizado a text-[#0b1c30] */}
            <h2 className="text-2xl font-bold text-[#0b1c30]">Productos destacados</h2>
          </div>

          {loading ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
              {[...Array(4)].map((_, i) => (
                <div key={i} className="bg-white rounded-xl border border-[#bdcaba]/30 animate-pulse">
                  {/* Antes: bg-slate-200 — actualizado a bg-[#dce9ff] */}
                  <div className="aspect-square bg-[#dce9ff]" />
                  <div className="p-4 space-y-2">
                    <div className="h-4 bg-[#dce9ff] rounded w-3/4" />
                    <div className="h-4 bg-[#dce9ff] rounded w-1/2" />
                  </div>
                </div>
              ))}
            </div>
          ) : featuredProducts.length > 0 ? (
            <div className="relative">
              {/* Flecha izquierda */}
              {featuredOffset > 0 && (
                <button
                  onClick={() => setFeaturedOffset((o) => Math.max(0, o - CAROUSEL_PAGE_SIZE))}
                  className="absolute -left-5 top-1/2 -translate-y-1/2 z-10 bg-white border border-[#bdcaba]/50 shadow-md rounded-full w-10 h-10 flex items-center justify-center hover:bg-[#eff4ff] transition-colors"
                >
                  {/*
                    Antes: SVG chevron
                    <svg className="w-5 h-5 text-slate-600" ...>...</svg>
                  */}
                  <span className="material-symbols-outlined text-[#565e74] text-[20px]">chevron_left</span>
                </button>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                {featuredProducts
                  .slice(featuredOffset, featuredOffset + CAROUSEL_PAGE_SIZE)
                  .map((p) => (
                    // Con la tarjeta llamativa de Destacado: el dueño la pidió acá también (07/12/2026).
                    // Antes se apagaba (skipHighlight="featured") porque todos son destacados.
                    <ProductCard key={p.id} product={p} />
                  ))}
              </div>

              {/* Flecha derecha */}
              {featuredOffset + CAROUSEL_PAGE_SIZE < featuredProducts.length && (
                <button
                  onClick={() => setFeaturedOffset((o) => Math.min(featuredProducts.length - CAROUSEL_PAGE_SIZE, o + CAROUSEL_PAGE_SIZE))}
                  className="absolute -right-5 top-1/2 -translate-y-1/2 z-10 bg-white border border-[#bdcaba]/50 shadow-md rounded-full w-10 h-10 flex items-center justify-center hover:bg-[#eff4ff] transition-colors"
                >
                  {/*
                    Antes: SVG chevron
                    <svg className="w-5 h-5 text-slate-600" ...>...</svg>
                  */}
                  <span className="material-symbols-outlined text-[#565e74] text-[20px]">chevron_right</span>
                </button>
              )}

              {/* Indicador de página */}
              {featuredProducts.length > CAROUSEL_PAGE_SIZE && (
                <div className="flex justify-center gap-1.5 mt-4">
                  {Array.from({ length: Math.ceil(featuredProducts.length / CAROUSEL_PAGE_SIZE) }).map((_, i) => (
                    <button
                      key={i}
                      onClick={() => setFeaturedOffset(i * CAROUSEL_PAGE_SIZE)}
                      className={`rounded-full transition-all ${
                        Math.floor(featuredOffset / CAROUSEL_PAGE_SIZE) === i
                          /* Antes: bg-blue-600 — actualizado a bg-[#0b1c30] */
                          ? "bg-[#0b1c30] w-5 h-2"
                          : "bg-[#bdcaba] hover:bg-[#565e74] w-2 h-2"
                      }`}
                    />
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="text-center py-16 text-[#565e74]">
              {/* Antes: emoji 📦 — reemplazado por Material Symbol */}
              {/* <p className="text-4xl mb-4">📦</p> */}
              <span className="material-symbols-outlined text-[56px] text-[#bdcaba] mb-4 block">inventory_2</span>
              <p>Próximamente habrá productos disponibles.</p>
              {/* Antes: text-blue-600 — actualizado a verde */}
              <Link to="/catalogo" className="text-[#006b2c] hover:underline mt-2 block">
                Ver catálogo
              </Link>
            </div>
          )}
        </section>

        {/* Ofertas — solo se renderiza si hay productos con onSale=true */}
        {saleProducts.length > 0 && (
          <section className="mt-14">
            <div className="mb-6 flex items-center gap-2">
              {/* Antes: emoji 🔥 — reemplazado por Material Symbol */}
              {/* <h2 className="text-2xl font-bold text-slate-900">🔥 Ofertas</h2> */}
              <span
                className="material-symbols-outlined text-orange-500"
                style={{ fontVariationSettings: "'FILL' 1", fontSize: 28 }}
              >local_fire_department</span>
              <h2 className="text-2xl font-bold text-[#0b1c30]">Ofertas</h2>
            </div>

            <div className="relative">
              {/* Flecha izquierda */}
              {saleOffset > 0 && (
                <button
                  onClick={() => setSaleOffset((o) => Math.max(0, o - CAROUSEL_PAGE_SIZE))}
                  className="absolute -left-5 top-1/2 -translate-y-1/2 z-10 bg-white border border-[#bdcaba]/50 shadow-md rounded-full w-10 h-10 flex items-center justify-center hover:bg-[#eff4ff] transition-colors"
                >
                  <span className="material-symbols-outlined text-[#565e74] text-[20px]">chevron_left</span>
                </button>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                {saleProducts
                  .slice(saleOffset, saleOffset + CAROUSEL_PAGE_SIZE)
                  .map((p) => (
                    // También con su tarjeta llamativa (pedido del dueño, 07/12/2026)
                    <ProductCard key={p.id} product={p} />
                  ))}
              </div>

              {/* Flecha derecha */}
              {saleOffset + CAROUSEL_PAGE_SIZE < saleProducts.length && (
                <button
                  onClick={() => setSaleOffset((o) => Math.min(saleProducts.length - CAROUSEL_PAGE_SIZE, o + CAROUSEL_PAGE_SIZE))}
                  className="absolute -right-5 top-1/2 -translate-y-1/2 z-10 bg-white border border-[#bdcaba]/50 shadow-md rounded-full w-10 h-10 flex items-center justify-center hover:bg-[#eff4ff] transition-colors"
                >
                  <span className="material-symbols-outlined text-[#565e74] text-[20px]">chevron_right</span>
                </button>
              )}

              {/* Indicador de página */}
              {saleProducts.length > CAROUSEL_PAGE_SIZE && (
                <div className="flex justify-center gap-1.5 mt-4">
                  {Array.from({ length: Math.ceil(saleProducts.length / CAROUSEL_PAGE_SIZE) }).map((_, i) => (
                    <button
                      key={i}
                      onClick={() => setSaleOffset(i * CAROUSEL_PAGE_SIZE)}
                      className={`rounded-full transition-all ${
                        Math.floor(saleOffset / CAROUSEL_PAGE_SIZE) === i
                          /* Antes: bg-orange-500 — actualizado a bg-[#0b1c30] */
                          ? "bg-[#0b1c30] w-5 h-2"
                          : "bg-[#bdcaba] hover:bg-[#565e74] w-2 h-2"
                      }`}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* Campañas de oferta vigentes — una sección por campaña, entre "Ofertas" y "Visto
            recientemente". Se arman solas: el admin define nombre, productos y fechas en
            /admin/productos/ofertas y la sección aparece y desaparece con la vigencia. */}
        {campaigns.map((offer) => (
          <CampaignSection key={offer.id} offer={offer} />
        ))}

        {/* Visitados recientemente */}
        {/* Antes: horizontal scroll con min-w-[280px] (cards enormes según template) */}
        {/* Ahora: grid igual que los demás carruseles — tamaño normal usando ProductCard */}
        {recentProducts.length > 0 && (
          <section className="mt-14">
            {/* Antes: text-slate-900 — actualizado a text-[#0b1c30] */}
            <h2 className="text-2xl font-bold text-[#0b1c30] mb-6">Visto recientemente</h2>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
              {recentProducts.map((p) => (
                <ProductCard key={p.id} product={p} />
              ))}
            </div>
          </section>
        )}

        {/* Banner Redes Sociales — SIN CAMBIOS por solicitud del usuario */}
        <section className="mt-16 grid grid-cols-1 sm:grid-cols-3 gap-4">

          {/* Instagram */}
          <a href="https://www.instagram.com/igwtstore/?hl=es" target="_blank" rel="noopener noreferrer"
            className="group relative rounded-2xl overflow-hidden p-6 flex items-center gap-4 transition-transform duration-200 hover:-translate-y-1"
            style={{ background: "linear-gradient(135deg,#833ab4,#fd1d1d,#fcb045)" }}>
            <div className="absolute inset-0 bg-black/20 group-hover:bg-black/10 transition-colors duration-200" />
            <div className="relative flex-shrink-0 w-12 h-12 bg-white/20 rounded-xl flex items-center justify-center">
              <svg className="w-6 h-6 text-white" fill="currentColor" viewBox="0 0 24 24">
                <path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/>
              </svg>
            </div>
            <div className="relative">
              <p className="text-white font-bold text-base leading-tight">Instagram</p>
              <p className="text-white/70 text-xs mt-0.5">@igwtstore</p>
            </div>
            <svg className="relative ml-auto w-4 h-4 text-white/50 group-hover:text-white group-hover:translate-x-1 transition-all duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </a>

          {/* TikTok */}
          <a href="https://www.tiktok.com/@igwtstore" target="_blank" rel="noopener noreferrer"
            className="group relative rounded-2xl overflow-hidden p-6 flex items-center gap-4 bg-black transition-transform duration-200 hover:-translate-y-1 border border-slate-700">
            <div className="absolute inset-0 bg-white/0 group-hover:bg-white/5 transition-colors duration-200" />
            <div className="relative flex-shrink-0 w-12 h-12 bg-white/10 rounded-xl flex items-center justify-center">
              <svg className="w-6 h-6 text-white" fill="currentColor" viewBox="0 0 24 24">
                <path d="M19.59 6.69a4.83 4.83 0 01-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 01-2.88 2.5 2.89 2.89 0 01-2.89-2.89 2.89 2.89 0 012.89-2.89c.28 0 .54.04.79.1V9.01a6.33 6.33 0 00-.79-.05 6.34 6.34 0 00-6.34 6.34 6.34 6.34 0 006.34 6.34 6.34 6.34 0 006.33-6.34V8.69a8.17 8.17 0 004.78 1.52V6.75a4.85 4.85 0 01-1.01-.06z"/>
              </svg>
            </div>
            <div className="relative">
              <p className="text-white font-bold text-base leading-tight">TikTok</p>
              <p className="text-white/50 text-xs mt-0.5">@igwtstore</p>
            </div>
            <svg className="relative ml-auto w-4 h-4 text-white/30 group-hover:text-white group-hover:translate-x-1 transition-all duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </a>

          {/* YouTube */}
          <a href="https://www.youtube.com/@igwtstore7143" target="_blank" rel="noopener noreferrer"
            className="group relative rounded-2xl overflow-hidden p-6 flex items-center gap-4 bg-red-600 transition-transform duration-200 hover:-translate-y-1">
            <div className="absolute inset-0 bg-black/10 group-hover:bg-black/0 transition-colors duration-200" />
            <div className="relative flex-shrink-0 w-12 h-12 bg-white/20 rounded-xl flex items-center justify-center">
              <svg className="w-6 h-6 text-white" fill="currentColor" viewBox="0 0 24 24">
                <path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/>
              </svg>
            </div>
            <div className="relative">
              <p className="text-white font-bold text-base leading-tight">YouTube</p>
              <p className="text-white/70 text-xs mt-0.5">@igwtstore7143</p>
            </div>
            <svg className="relative ml-auto w-4 h-4 text-white/50 group-hover:text-white group-hover:translate-x-1 transition-all duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </a>

        </section>

        {/* Banner MercadoPago */}
        {/* Antes: from-blue-600 to-blue-700 con emojis — actualizado a bg-[#316bf3] con Material Symbols */}
        {/*
          <section className="mt-6 bg-gradient-to-r from-blue-600 to-blue-700 rounded-2xl p-8 text-white text-center">
            <h3 className="text-2xl font-bold mb-2">Pagá con MercadoPago</h3>
            <p className="text-blue-100 mb-4">...</p>
            <div className="flex justify-center gap-4 text-3xl">
              <Ico name="credit_card" size="1em" /><Ico name="account_balance" size="1em" /><Ico name="payments" size="1em" />
            </div>
          </section>
        */}
        <section className="mt-6 bg-[#316bf3] rounded-xl p-10 text-center text-white">
          <h3 className="text-2xl font-bold mb-2">Pagá con MercadoPago</h3>
          <p className="text-white/80 mb-6">
            Tarjeta de crédito, débito, efectivo y más. Compra segura garantizada.
          </p>
          <div className="flex justify-center items-center gap-6">
            <span className="material-symbols-outlined" style={{ fontSize: 40 }}>credit_card</span>
            <span className="material-symbols-outlined" style={{ fontSize: 40 }}>account_balance</span>
            <span className="material-symbols-outlined" style={{ fontSize: 40 }}>payments</span>
          </div>
        </section>

      </main>

      {/* Footer: usamos nuestro componente Footer — NO el del template */}
      <Footer />
    </div>
  );
}
