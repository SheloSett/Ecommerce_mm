import { useState, useEffect, useRef } from "react";
import { slidesApi, settingsApi, getImageUrl } from "../../services/api";
import FileDropZone from "./FileDropZone";
import { useSiteConfig } from "../../context/SiteConfigContext";
import { bannerToggled, bannersChanged } from "../../utils/announcementBanners";
import { BANNER_THEMES, bannerTheme } from "../../utils/bannerTheme";
import { BannerRow } from "../AnnouncementBar";
import toast from "react-hot-toast";
import LoadErrorRetry from "./LoadErrorRetry";

// ── Constantes para el banner de anuncio ───────────────────────────────────────
const BG_OPTIONS = [
  { key: "blue",   label: "Azul",     cls: "bg-blue-600" },
  { key: "green",  label: "Verde",    cls: "bg-emerald-600" },
  { key: "amber",  label: "Amarillo", cls: "bg-amber-400" },
  { key: "red",    label: "Rojo",     cls: "bg-red-600" },
  { key: "slate",  label: "Oscuro",   cls: "bg-slate-800" },
  { key: "black",  label: "Negro",    cls: "bg-black" },
  { key: "purple", label: "Violeta",  cls: "bg-purple-600" },
];
const TEXT_OPTIONS = [
  { key: "white",  label: "Blanco",   cls: "bg-white border border-slate-200" },
  { key: "black",  label: "Negro",    cls: "bg-black" },
  { key: "yellow", label: "Amarillo", cls: "bg-yellow-300" },
  { key: "amber",  label: "Ámbar",    cls: "bg-amber-900" },
  { key: "slate",  label: "Gris",     cls: "bg-slate-400" },
];
const SCROLL_OPTIONS = [
  { key: "none",   label: "Estático",            icon: "⏹" },
  { key: "ltr",    label: "Izquierda → Derecha", icon: "→" },
  { key: "rtl",    label: "Derecha → Izquierda", icon: "←" },
  { key: "bounce", label: "Rebote",              icon: "↔" },
];
const VISIBILITY_OPTIONS = [
  { key: "AMBOS",     label: "Todos",      icon: "👥" },
  { key: "MINORISTA", label: "Minoristas", icon: "🛍" },
  { key: "MAYORISTA", label: "Mayoristas", icon: "🏭" },
];

const EMPTY_SLIDE = { title: "", subtitle: "", url: "", active: true, visibility: "AMBOS" };
// Orden de los slides: por `order` y, si se repite, por antigüedad (id). Mismo criterio que el
// carrusel del inicio (getSlides en el backend), para que el panel muestre lo mismo que la tienda.
const bySlideOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id - b.id;
const newBanner = () => ({
  id: Date.now().toString(),
  active: true, text: "", linkText: "", url: "",
  theme: "normal", bgColor: "blue", textColor: "white", scrollDir: "rtl", visibleFor: "AMBOS",
});

// ── Sub-componente: "Visible para" (lo usan los banners de anuncio y los slides) ──
function VisibilityPicker({ value, onChange }) {
  return (
    <div>
      <label className="block text-sm font-medium text-slate-700 mb-2">Visible para</label>
      <div className="flex flex-wrap gap-2">
        {VISIBILITY_OPTIONS.map((o) => (
          <button key={o.key} type="button" onClick={() => onChange(o.key)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border-2 text-sm font-medium transition-all ${value === o.key ? "border-blue-500 ring-2 ring-blue-200 bg-blue-50 text-blue-700" : "border-slate-200 hover:border-slate-300"}`}>
            <span>{o.icon}</span>{o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Sub-componente: card de un banner individual ───────────────────────────────
function BannerCard({ banner, onChange, onDelete, onToggleActive, toggleDisabled, index }) {
  const update = (field, value) => onChange({ ...banner, [field]: value });
  const theme = bannerTheme(banner);
  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className="text-xs font-bold text-slate-400 uppercase tracking-widest">Banner {index + 1}</span>
          <button type="button" onClick={onToggleActive} disabled={toggleDisabled}
            className={`relative inline-flex h-6 w-10 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-60 ${banner.active ? "bg-blue-500" : "bg-slate-300"}`}>
            <span className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transform transition-transform ${banner.active ? "translate-x-5" : "translate-x-1"}`} />
          </button>
          <span className="text-xs text-slate-500">{banner.active ? "Activo" : "Inactivo"}</span>
        </div>
        <button type="button" onClick={onDelete} className="text-red-400 hover:text-red-600 text-sm font-medium transition-colors">Eliminar</button>
      </div>

      <VisibilityPicker value={banner.visibleFor} onChange={(v) => update("visibleFor", v)} />

      <div>
        <label className="block text-sm font-medium text-slate-700 mb-1">Texto <span className="text-red-500">*</span></label>
        <input type="text" value={banner.text} onChange={(e) => update("text", e.target.value)}
          placeholder='Ej: "Envío gratis en compras mayores a $50.000 — ver más"' className="input w-full" />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Palabra con link <span className="text-slate-400">— opcional</span></label>
          <input type="text" value={banner.linkText} onChange={(e) => update("linkText", e.target.value)} placeholder='Ej: "ver más"' className="input w-full" />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">URL del link <span className="text-slate-400">— opcional</span></label>
          <input type="text" value={banner.url} onChange={(e) => update("url", e.target.value)} placeholder='Ej: "/envios"' className="input w-full" />
        </div>
      </div>

      <div>
        <label className="block text-xs font-medium text-slate-700 mb-2">Estilo</label>
        <div className="flex flex-wrap gap-2">
          {BANNER_THEMES.map((t) => (
            <button key={t.key} type="button" onClick={() => update("theme", t.key)} title={t.hint}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl border-2 text-xs font-medium transition-all ${theme.key === t.key ? "border-blue-500 ring-2 ring-blue-200 bg-blue-50 text-blue-700" : "border-slate-200 hover:border-slate-300"}`}>
              <span className="material-symbols-outlined text-[15px] leading-none" aria-hidden="true">{t.icon}</span>{t.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-slate-400 mt-1.5 leading-snug">{theme.hint}</p>
      </div>

      {/* Los colores son solo del estilo Normal: los especiales traen los suyos */}
      {theme.key === "normal" && (
        <>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-2">Color de fondo</label>
            <div className="flex flex-wrap gap-2">
              {BG_OPTIONS.map((c) => (
                <button key={c.key} type="button" onClick={() => update("bgColor", c.key)}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl border-2 text-xs font-medium transition-all ${banner.bgColor === c.key ? "border-blue-500 ring-2 ring-blue-200" : "border-slate-200 hover:border-slate-300"}`}>
                  <span className={`w-3 h-3 rounded-full ${c.cls}`} />{c.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-2">Color de letra</label>
            <div className="flex flex-wrap gap-2">
              {TEXT_OPTIONS.map((c) => (
                <button key={c.key} type="button" onClick={() => update("textColor", c.key)}
                  className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl border-2 text-xs font-medium transition-all ${banner.textColor === c.key ? "border-blue-500 ring-2 ring-blue-200" : "border-slate-200 hover:border-slate-300"}`}>
                  <span className={`w-3 h-3 rounded-full ${c.cls}`} />{c.label}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      <div>
        <label className="block text-xs font-medium text-slate-700 mb-2">Movimiento</label>
        <div className="flex gap-2">
          {SCROLL_OPTIONS.map((o) => (
            <button key={o.key} type="button" onClick={() => update("scrollDir", o.key)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl border-2 text-xs font-medium transition-all ${banner.scrollDir === o.key ? "border-blue-500 ring-2 ring-blue-200 bg-blue-50 text-blue-700" : "border-slate-200 hover:border-slate-300"}`}>
              <span>{o.icon}</span>{o.label}
            </button>
          ))}
        </div>
      </div>

      {banner.text && (
        <div>
          <p className="text-xs font-medium text-slate-500 uppercase tracking-wide mb-1.5">Vista previa</p>
          <BannerRow banner={banner} preview />
        </div>
      )}
    </div>
  );
}

// ── Componente principal exportado (sin AdminLayout) ──────────────────────────
export default function CarouselSectionContent() {
  const { refetch } = useSiteConfig();

  // ── Estado de slides ────────────────────────────────────────────────────────
  const [slides, setSlides]           = useState([]);
  const [loadingSlides, setLoadingSlides] = useState(true);
  const [showModal, setShowModal]     = useState(false);
  const [editing, setEditing]         = useState(null);
  const [form, setForm]               = useState(EMPTY_SLIDE);
  const [saving, setSaving]           = useState(false);
  const [imageFiles, setImageFiles]   = useState([]);
  const [imagePreviews, setImagePreviews] = useState([]);
  const fileInputRef = useRef(null);
  // Versión para celular (opcional): archivo nuevo, su vista previa y si se pidió quitar la actual
  const [mobileFile, setMobileFile] = useState(null);
  const [mobilePreview, setMobilePreview] = useState(null);
  const [removeMobile, setRemoveMobile] = useState(false);
  const mobileInputRef = useRef(null);

  // ── Estado de banners de anuncio ────────────────────────────────────────────
  const [banners, setBanners]         = useState([]);
  // Lo último guardado: para saber si hay cambios en pantalla y para guardar solo el interruptor
  const [savedBanners, setSavedBanners] = useState([]);
  const [loadingBanners, setLoadingBanners] = useState(true);
  const [savingBanners, setSavingBanners]   = useState(false);
  const bannersDirty = bannersChanged(banners, savedBanners);

  // Refrescar o cerrar con cambios sin guardar: que el navegador pregunte antes de perderlos
  useEffect(() => {
    if (!bannersDirty) return;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [bannersDirty]);

  // ── Tab activo dentro de la sección ────────────────────────────────────────
  const [tab, setTab] = useState("slides");

  // Errores de carga (01/12/2026). Antes un error al leer los banners solo hacía console.error y la lista
  // quedaba vacía ("No hay banners"): al agregar uno y tocar "Guardar banners" se borraban los que ya
  // estaban. Y si fallaban los slides se veía "No hay slides creados" y el slide nuevo se numeraba como
  // si fuera el primero. Ahora se muestra "No se pudo cargar — Reintentar" en lugar de la lista.
  const [slidesError, setSlidesError]   = useState(false);
  const [bannersError, setBannersError] = useState(false);

  useEffect(() => {
    loadSlides();
    loadBanners();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function loadBanners() {
    setLoadingBanners(true);
    setBannersError(false);
    settingsApi.get().then((res) => {
      let loaded = [];
      if (res.data.announcementBanners) {
        try {
          const parsed = JSON.parse(res.data.announcementBanners);
          if (Array.isArray(parsed)) loaded = parsed;
        } catch { /* queda vacío */ }
      } else if (res.data.announcementText) {
        loaded = [{
          id: "legacy", active: res.data.announcementActive === "true",
          text: res.data.announcementText || "", linkText: res.data.announcementLinkText || "",
          url: res.data.announcementUrl || "", bgColor: res.data.announcementBgColor || "blue",
          textColor: res.data.announcementTextColor || "white",
          scrollDir: res.data.announcementScrollDir || "rtl", visibleFor: "AMBOS",
        }];
      }
      setBanners(loaded);
      setSavedBanners(loaded);
    // Antes: .catch(console.error) — ver bannersError arriba
    }).catch((err) => { console.error(err); setBannersError(true); }).finally(() => setLoadingBanners(false));
  }

  // ── Slides: funciones ────────────────────────────────────────────────────────
  async function loadSlides() {
    setLoadingSlides(true);
    setSlidesError(false);
    try {
      const res = await slidesApi.getAll({ all: "true" });
      setSlides(res.data);
    // Antes: catch { toast.error("Error al cargar slides"); } — y abajo decía "No hay slides creados"
    } catch { toast.error("Error al cargar slides"); setSlidesError(true); }
    finally { setLoadingSlides(false); }
  }

  function resetMobile() {
    setMobileFile(null); setMobilePreview(null); setRemoveMobile(false);
  }

  function openCreate() {
    setEditing(null); setForm(EMPTY_SLIDE);
    setImageFiles([]); setImagePreviews([]);
    resetMobile();
    setShowModal(true);
  }

  function openEdit(slide) {
    setEditing(slide);
    setForm({ title: slide.title || "", subtitle: slide.subtitle || "", url: slide.url || "", active: slide.active, visibility: slide.visibility || "AMBOS" });
    setImageFiles([]); setImagePreviews([]);
    resetMobile();
    setShowModal(true);
  }

  // Solo imágenes: el accept del input filtra lo que se elige, pero no lo que se arrastra
  const onlyImages = (files) => files.filter((f) => f.type.startsWith("image/"));

  function handleMobileFiles(list) {
    const f = onlyImages(list)[0];
    if (!f) return;
    setMobileFile(f);
    setMobilePreview(URL.createObjectURL(f));
    setRemoveMobile(false);
  }

  // Antes: handleFileChange(e) leía e.target.files del input; ahora recibe los archivos del recuadro
  // (elegidos o arrastrados). El recuadro ya resetea el input.
  function handleFiles(list) {
    const files = onlyImages(list);
    if (!files.length) return;
    if (editing) {
      setImageFiles([files[0]]);
      setImagePreviews([URL.createObjectURL(files[0])]);
    } else {
      setImageFiles((prev) => [...prev, ...files]);
      setImagePreviews((prev) => [...prev, ...files.map((f) => URL.createObjectURL(f))]);
    }
  }

  function removePreview(idx) {
    setImageFiles((prev) => prev.filter((_, i) => i !== idx));
    setImagePreviews((prev) => prev.filter((_, i) => i !== idx));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (editing) {
      setSaving(true);
      try {
        const fd = new FormData();
        if (imageFiles[0]) fd.append("image", imageFiles[0]);
        if (mobileFile) fd.append("mobileImage", mobileFile);
        else if (removeMobile) fd.append("removeMobileImage", "true");
        fd.append("title", form.title); fd.append("subtitle", form.subtitle);
        fd.append("url", form.url); fd.append("active", form.active ? "true" : "false");
        fd.append("visibility", form.visibility);
        await slidesApi.update(editing.id, fd);
        toast.success("Slide actualizado");
        setShowModal(false); loadSlides();
      } catch (err) { toast.error(err.response?.data?.error || "Error al guardar"); }
      finally { setSaving(false); }
    } else {
      if (imageFiles.length === 0) { toast.error("Seleccioná al menos una imagen"); return; }
      setSaving(true);
      let created = 0;
      try {
        for (let i = 0; i < imageFiles.length; i++) {
          const fd = new FormData();
          fd.append("image", imageFiles[i]); fd.append("title", form.title);
          if (mobileFile && imageFiles.length === 1) fd.append("mobileImage", mobileFile);
          fd.append("subtitle", form.subtitle); fd.append("url", form.url);
          fd.append("active", form.active ? "true" : "false");
          fd.append("visibility", form.visibility);
          // Al final de la lista: el siguiente al número más alto. Antes: slides.length + i, que
          // chocaba con el de un slide existente si había huecos (slides borrados) o si la lista
          // todavía no había cargado (daba 0), y después ese slide no se podía mover.
          fd.append("order", Math.max(-1, ...slides.map((s) => s.order ?? 0)) + 1 + i);
          await slidesApi.create(fd); created++;
        }
        toast.success(`${created} slide${created !== 1 ? "s" : ""} creado${created !== 1 ? "s" : ""}`);
        setShowModal(false); loadSlides();
      } catch (err) { toast.error(err.response?.data?.error || "Error al guardar"); }
      finally { setSaving(false); }
    }
  }

  async function handleDelete(slide) {
    if (!window.confirm("¿Eliminar este slide?")) return;
    try {
      await slidesApi.remove(slide.id);
      setSlides((prev) => prev.filter((s) => s.id !== slide.id));
      toast.success("Slide eliminado");
    } catch { toast.error("Error al eliminar"); }
  }

  async function handleToggleActive(slide) {
    try {
      const fd = new FormData();
      fd.append("active", !slide.active ? "true" : "false");
      await slidesApi.update(slide.id, fd);
      setSlides((prev) => prev.map((s) => s.id === slide.id ? { ...s, active: !s.active } : s));
    } catch { toast.error("Error al actualizar"); }
  }

  // Antes se intercambiaban los números de `order` de los dos slides. Si tenían el mismo número
  // (pasaba con los slides nuevos, que se creaban con slides.length y chocaban con uno viejo), el
  // intercambio no cambiaba nada y el slide no se movía. Ahora se arma la lista con los dos
  // cambiados de lugar y se renumera todo 0, 1, 2…: los repetidos se arreglan en el primer
  // movimiento. Solo se guardan los slides cuyo número cambió.
  async function handleMove(slide, direction) {
    const next = [...slides].sort(bySlideOrder);
    const idx = next.findIndex((s) => s.id === slide.id);
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= next.length) return;
    [next[idx], next[targetIdx]] = [next[targetIdx], next[idx]];
    await saveOrder(next);
  }

  // Guarda un orden nuevo: renumera 0, 1, 2… y guarda solo los slides cuyo número cambió. Antes estaba
  // adentro de handleMove; ahora la usan también el arrastre. Se muestra el orden nuevo enseguida y, si
  // algo falla, se vuelve a lo guardado.
  async function saveOrder(next) {
    const changed = next.map((s, i) => ({ s, i })).filter(({ s, i }) => s.order !== i);
    if (changed.length === 0) return;
    setSlides(next.map((s, i) => ({ ...s, order: i })));
    try {
      await Promise.all(changed.map(({ s, i }) => {
        const fd = new FormData();
        fd.append("order", i);
        return slidesApi.update(s.id, fd);
      }));
    } catch {
      toast.error("Error al reordenar");
      loadSlides(); // volver a lo que quedó guardado
    }
  }

  // Arrastrar para ordenar (pedido de la clienta, 26/11/2026: "más fácil cambiar el orden, algo como
  // arrastrarlas"). Arrastre nativo del navegador, como las fotos de los productos (AdminProducts.jsx):
  // anda con el mouse; en el celular quedan las flechitas. drag = el que se arrastra; over = sobre cuál y
  // si va antes o después (según la mitad de la tarjeta donde está el puntero), para la línea azul.
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null); // { id, after }
  function handleDrop(target) {
    if (drag == null || !over || drag === target.id) { setDrag(null); setOver(null); return; }
    const list = [...slides].sort(bySlideOrder);
    const moving = list.find((s) => s.id === drag);
    const rest = list.filter((s) => s.id !== drag);
    const at = rest.findIndex((s) => s.id === target.id) + (over.after ? 1 : 0);
    rest.splice(at, 0, moving);
    setDrag(null);
    setOver(null);
    saveOrder(rest);
  }

  // ── Banners: funciones ───────────────────────────────────────────────────────
  async function handleSaveBanners() {
    for (const b of banners) {
      if (b.active && !b.text.trim()) { toast.error(`Banner ${banners.indexOf(b) + 1}: escribí un texto`); return; }
      if (b.linkText && b.text && !b.text.includes(b.linkText)) {
        toast.error(`Banner ${banners.indexOf(b) + 1}: "${b.linkText}" no aparece en el texto`); return;
      }
    }
    setSavingBanners(true);
    try {
      await settingsApi.update({ announcementBanners: JSON.stringify(banners) });
      setSavedBanners(banners);
      refetch();
      toast.success("Banners guardados");
    } catch { toast.error("Error al guardar"); }
    finally { setSavingBanners(false); }
  }

  // Prender o apagar se guarda al tocar, como el "Visible" de los slides. Antes solo cambiaba en pantalla hasta
  // tocar "Guardar banners", al final de la lista: al refrescar, el banner seguía como estaba.
  // Lo demás que esté sin guardar sigue esperando el botón (ver bannerToggled).
  async function handleToggleBanner(banner) {
    const active = !banner.active;
    const setActiveOnScreen = (value) =>
      setBanners((prev) => prev.map((b) => (b.id === banner.id ? { ...b, active: value } : b)));
    setActiveOnScreen(active);
    const nextSaved = bannerToggled(savedBanners, banner.id, active);
    if (!nextSaved) return; // recién creado: se guarda entero con el botón
    setSavingBanners(true);
    try {
      await settingsApi.update({ announcementBanners: JSON.stringify(nextSaved) });
      setSavedBanners(nextSaved);
      refetch();
      toast.success(active ? "Banner activado" : "Banner desactivado");
    } catch {
      setActiveOnScreen(!active);
      toast.error("No se pudo guardar: el banner sigue como estaba");
    } finally { setSavingBanners(false); }
  }

  // Antes: .sort((a, b) => a.order - b.order) — con números repetidos el orden quedaba al azar.
  const sorted = [...slides].sort(bySlideOrder);

  return (
    <div className="space-y-5">

      {/* ── Tabs: Slides / Banners ─────────────────────────────────────── */}
      <div className="flex gap-1 bg-slate-100 rounded-xl p-1 w-fit">
        {[
          { id: "slides",  label: "🖼️ Slides" },
          { id: "banners", label: "📢 Banners de anuncio" },
        ].map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all ${
              tab === t.id ? "bg-white shadow text-slate-800" : "text-slate-500 hover:text-slate-700"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ── Tab Slides ─────────────────────────────────────────────────── */}
      {tab === "slides" && (
        <>
          <div className="flex items-center justify-between">
            <p className="text-slate-500 text-sm">
              {/* Antes: siempre "{slides.length} slides" (decía "0 slides" si no se pudieron leer) */}
              {slidesError ? "Los slides no se pudieron leer" : `${slides.length} slide${slides.length !== 1 ? "s" : ""}`} · se muestran en el carrusel del inicio
            </p>
            {/* Sin la lista no se sabe qué número de orden le toca al nuevo: se crea cuando cargue */}
            <button onClick={openCreate} disabled={slidesError || loadingSlides} className="btn-primary disabled:opacity-50">+ Nuevo slide</button>
          </div>

          {loadingSlides ? (
            <div className="text-center py-12 text-slate-400">Cargando...</div>
          ) : slidesError ? (
            <LoadErrorRetry message="No se pudieron cargar los slides" onRetry={loadSlides} />
          ) : sorted.length === 0 ? (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-12 text-center text-slate-400">
              <p className="text-4xl mb-3">🖼️</p>
              <p className="font-medium">No hay slides creados</p>
              <p className="text-sm mt-1">Creá el primero con el botón de arriba</p>
            </div>
          ) : (
            <div className="space-y-3">
              {sorted.length > 1 && (
                <p className="text-xs text-slate-400">Arrastrá un slide (de cualquier parte) para cambiarlo de lugar. Se guarda solo.</p>
              )}
              {sorted.map((slide, idx) => (
                // Antes: un <div> sin arrastre (solo las flechitas). La línea azul de arriba o de abajo marca
                // dónde va a quedar el que se arrastra.
                <div
                  key={slide.id}
                  draggable
                  onDragStart={(e) => {
                    setDrag(slide.id);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", String(slide.id)); // Firefox no arrastra sin esto
                  }}
                  onDragOver={(e) => {
                    if (drag == null) return;
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    const after = e.clientY > r.top + r.height / 2;
                    if (over?.id !== slide.id || over?.after !== after) setOver({ id: slide.id, after });
                  }}
                  onDrop={(e) => { e.preventDefault(); handleDrop(slide); }}
                  onDragEnd={() => { setDrag(null); setOver(null); }}
                  className={`relative bg-white rounded-2xl border border-slate-200 shadow-sm p-4 flex items-center gap-4 cursor-grab active:cursor-grabbing transition-opacity ${!slide.active ? "opacity-60" : ""} ${drag === slide.id ? "!opacity-30" : ""}`}
                >
                  {over?.id === slide.id && drag !== slide.id && (
                    <div className={`absolute left-2 right-2 h-1 rounded-full bg-blue-500 pointer-events-none ${over.after ? "-bottom-2" : "-top-2"}`} />
                  )}
                  {/* Manija: muestra que se puede agarrar */}
                  <span className="text-slate-300 select-none text-lg leading-none flex-shrink-0" aria-hidden="true">⠿</span>
                  <div className="w-32 h-20 rounded-xl overflow-hidden bg-slate-100 flex-shrink-0">
                    {/* draggable={false}: si no, el navegador arrastra la foto sola en vez de la tarjeta */}
                    <img src={getImageUrl(slide.image)} alt="" draggable={false} className="w-full h-full object-cover" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-slate-800 truncate">
                      {slide.title || <span className="text-slate-400 italic">Sin título</span>}
                    </p>
                    {slide.subtitle && <p className="text-sm text-slate-500 truncate">{slide.subtitle}</p>}
                    {slide.url && <p className="text-xs text-blue-500 truncate mt-0.5">{slide.url}</p>}
                    {slide.mobileImage ? (
                      <span className="inline-block mt-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">📱 Con versión para celular</span>
                    ) : (
                      <span className="inline-block mt-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-50 text-amber-700">📱 Sin versión para celular</span>
                    )}
                    {(() => {
                      const vis = VISIBILITY_OPTIONS.find((o) => o.key === slide.visibility) || VISIBILITY_OPTIONS[0];
                      return (
                        <span className={`inline-block mt-1 ml-1 text-[11px] font-medium px-2 py-0.5 rounded-full ${vis.key === "AMBOS" ? "bg-slate-100 text-slate-600" : "bg-blue-50 text-blue-700"}`}>
                          {vis.icon} {vis.key === "AMBOS" ? "Todos" : `Solo ${vis.label.toLowerCase()}`}
                        </span>
                      );
                    })()}
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <div className="flex flex-col gap-0.5">
                      <button onClick={() => handleMove(slide, "up")} disabled={idx === 0}
                        className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-20 disabled:cursor-not-allowed">
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
                      </button>
                      <button onClick={() => handleMove(slide, "down")} disabled={idx === sorted.length - 1}
                        className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-20 disabled:cursor-not-allowed">
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
                      </button>
                    </div>
                    <button onClick={() => handleToggleActive(slide)}
                      className={`text-xs font-semibold px-2.5 py-1 rounded-full transition-colors ${slide.active ? "bg-green-100 text-green-700 hover:bg-green-200" : "bg-slate-100 text-slate-500 hover:bg-slate-200"}`}>
                      {slide.active ? "Visible" : "Oculto"}
                    </button>
                    <button onClick={() => openEdit(slide)} className="p-2 text-slate-400 hover:text-blue-600 transition-colors">
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536M9 13l6.586-6.586a2 2 0 012.828 2.828L11.828 15.828a2 2 0 01-1.414.586H8v-2.414a2 2 0 01.586-1.414z" /></svg>
                    </button>
                    <button onClick={() => handleDelete(slide)} className="p-2 text-slate-400 hover:text-red-600 transition-colors">
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* ── Tab Banners ────────────────────────────────────────────────── */}
      {tab === "banners" && (
        <>
          <p className="text-sm text-slate-500">
            Los banners aparecen debajo del navbar, apilados uno sobre otro. Podés crear uno por tipo de cliente.
          </p>

          {loadingBanners ? (
            <div className="text-center py-12 text-slate-400">Cargando...</div>
          ) : bannersError ? (
            // Sin los banners guardados no se muestra la lista ni "Guardar banners": guardar borraría los que hay
            <LoadErrorRetry
              message="No se pudieron cargar los banners de anuncio"
              detail="No se muestra la lista para no guardar encima de los banners que ya están."
              onRetry={loadBanners}
            />
          ) : (
            <>
              {banners.length === 0 && (
                <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-8 text-center text-slate-400 text-sm">
                  No hay banners. Creá uno con el botón de abajo.
                </div>
              )}
              <div className="space-y-4">
                {banners.map((b, i) => (
                  <BannerCard
                    key={b.id} banner={b} index={i}
                    onChange={(updated) => setBanners((prev) => prev.map((x) => x.id === b.id ? updated : x))}
                    onDelete={() => setBanners((prev) => prev.filter((x) => x.id !== b.id))}
                    onToggleActive={() => handleToggleBanner(b)}
                    toggleDisabled={savingBanners}
                  />
                ))}
              </div>
              {/* Con cambios sin guardar la barra queda pegada abajo: el botón estaba al final de una lista larga */}
              <div className={`flex flex-wrap items-center justify-between gap-3 pt-2 ${bannersDirty ? "sticky bottom-4 z-10 rounded-xl border border-amber-200 bg-amber-50 p-3 shadow-lg" : ""}`}>
                <button type="button" onClick={() => setBanners((prev) => [...prev, newBanner()])}
                  className="px-4 py-2 rounded-xl border-2 border-dashed border-slate-300 text-slate-500 hover:border-blue-400 hover:text-blue-600 text-sm font-medium transition-colors">
                  + Agregar banner
                </button>
                <div className="flex flex-wrap items-center gap-3">
                  {bannersDirty && <span className="text-sm font-medium text-amber-700">Tenés cambios sin guardar</span>}
                  <button onClick={handleSaveBanners} disabled={savingBanners}
                    className="px-6 py-2.5 bg-blue-600 text-white font-semibold rounded-xl hover:bg-blue-700 disabled:opacity-50 transition-colors">
                    {savingBanners ? "Guardando…" : "Guardar banners"}
                  </button>
                </div>
              </div>
            </>
          )}
        </>
      )}

      {/* ── Modal crear/editar slide ───────────────────────────────────── */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <h2 className="text-lg font-bold text-slate-800">{editing ? "Editar slide" : "Nuevo slide"}</h2>
              <button onClick={() => setShowModal(false)} className="text-slate-400 hover:text-slate-600 text-xl font-bold">×</button>
            </div>
            <form onSubmit={handleSubmit} className="p-6 space-y-5">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-2">
                  {editing ? "Imagen" : "Imágenes"}
                  {!editing && <span className="text-slate-400 font-normal ml-1">— podés seleccionar varias</span>}
                  {!editing && <span className="text-red-500 ml-1">*</span>}
                </label>
                {editing && (
                  <div className="mb-3 w-full h-40 rounded-xl overflow-hidden bg-slate-100">
                    <img src={imagePreviews[0] || getImageUrl(editing.image?.startsWith("http") ? editing.image : `/uploads/${editing.image}`)} alt="" className="w-full h-full object-cover" />
                  </div>
                )}
                {!editing && imagePreviews.length > 0 && (
                  <div className="grid grid-cols-3 gap-2 mb-3">
                    {imagePreviews.map((src, idx) => (
                      <div key={idx} className="relative group aspect-video rounded-lg overflow-hidden bg-slate-100">
                        <img src={src} alt="" className="w-full h-full object-cover" />
                        <button type="button" onClick={() => removePreview(idx)}
                          className="absolute top-1 right-1 bg-black/60 hover:bg-red-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs opacity-0 group-hover:opacity-100 transition-opacity">×</button>
                      </div>
                    ))}
                  </div>
                )}
                {/* Antes: recuadro punteado solo con clic + <input> aparte. Ahora también se puede arrastrar. */}
                <FileDropZone
                  accept="image/*"
                  multiple={!editing}
                  onFiles={handleFiles}
                  inputRef={fileInputRef}
                  icon="add_photo_alternate"
                  title={editing ? "Arrastrá la imagen o hacé clic para cambiarla"
                    : imagePreviews.length > 0 ? `${imagePreviews.length} imagen${imagePreviews.length !== 1 ? "es" : ""} · arrastrá o hacé clic para agregar más`
                    : "Arrastrá las imágenes o hacé clic para elegirlas"}
                  // Antes: hint="JPG, PNG, WEBP · recomendado 1920×600px". El carrusel ahora es 3:1 (los flyers
                  // se diseñan en 1920×640) y al doble se ve nítido también en pantallas de alta densidad.
                  hint="PNG recomendado · 3840×1280 px (o 1920×640) · hasta 5 MB"
                />
              </div>

              {/* ── Versión para celular (opcional) ── */}
              {(editing || imageFiles.length <= 1) ? (
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    Imagen para celular <span className="text-slate-400 font-normal">— opcional</span>
                  </label>
                  <p className="text-xs text-slate-400 mb-2 leading-snug">
                    En los teléfonos se muestra esta en lugar de la imagen ancha, que ahí queda chica. Formato vertical
                    1080×1350 o cuadrado 1080×1080, con el mismo diseño reacomodado. Conviene usar el mismo formato en
                    todos los slides. Si no la cargás, en el teléfono se ve la imagen ancha completa, más chica.
                  </p>
                  {(mobilePreview || (editing?.mobileImage && !removeMobile)) && (
                    <div className="relative inline-block mb-2">
                      <img
                        src={mobilePreview || getImageUrl(editing.mobileImage)}
                        alt=""
                        className="h-40 w-auto rounded-xl border border-slate-200 bg-slate-100 object-contain"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          if (mobileFile) { setMobileFile(null); setMobilePreview(null); }
                          else setRemoveMobile(true);
                        }}
                        className="absolute top-1 right-1 bg-black/60 hover:bg-red-600 text-white rounded-full w-6 h-6 flex items-center justify-center text-sm"
                        title={mobileFile ? "Descartar esta imagen" : "Quitar la imagen para celular"}
                      >
                        ×
                      </button>
                    </div>
                  )}
                  <FileDropZone
                    accept="image/*"
                    multiple={false}
                    onFiles={handleMobileFiles}
                    inputRef={mobileInputRef}
                    icon="smartphone"
                    title={mobilePreview || (editing?.mobileImage && !removeMobile)
                      ? "Arrastrá o hacé clic para cambiar la imagen para celular"
                      : "Arrastrá la imagen para celular o hacé clic para elegirla"}
                    hint="Vertical 1080×1350 o cuadrada 1080×1080"
                  />
                  {removeMobile && !mobileFile && (
                    <p className="text-xs text-amber-600 mt-1">Se va a quitar la imagen para celular al guardar.</p>
                  )}
                </div>
              ) : (
                <p className="text-xs text-slate-500 bg-slate-50 rounded-lg px-3 py-2">
                  📱 La imagen para celular se carga de a un slide: después de crearlos, editá cada uno.
                </p>
              )}

              {!editing && imagePreviews.length > 1 && (
                <p className="text-xs text-amber-600 bg-amber-50 rounded-lg px-3 py-2">
                  El título, subtítulo, URL y a quién se le muestran se aplicarán a todos los slides. Podés editarlos individualmente después.
                </p>
              )}

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Título <span className="text-slate-400 font-normal">— opcional</span></label>
                <input type="text" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="ej: Nuevos productos de verano" className="input" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Subtítulo <span className="text-slate-400 font-normal">— opcional</span></label>
                <input type="text" value={form.subtitle} onChange={(e) => setForm({ ...form, subtitle: e.target.value })} placeholder="ej: Hasta 30% de descuento" className="input" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">URL al hacer click <span className="text-slate-400 font-normal">— opcional</span></label>
                <input type="text" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="ej: /catalogo" className="input" />
              </div>
              <VisibilityPicker value={form.visibility} onChange={(v) => setForm({ ...form, visibility: v })} />
              <div className="flex items-center gap-3">
                <input type="checkbox" id="slide-active-modal" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} className="w-4 h-4 accent-blue-600" />
                <label htmlFor="slide-active-modal" className="text-sm font-medium text-slate-700">Visible en el carrusel</label>
              </div>
              <div className="flex gap-3 pt-2">
                <button type="button" onClick={() => setShowModal(false)} className="btn-secondary flex-1" disabled={saving}>Cancelar</button>
                <button type="submit" className="btn-primary flex-1" disabled={saving}>
                  {saving ? "Guardando..." : editing ? "Guardar cambios" : imageFiles.length > 1 ? `Crear ${imageFiles.length} slides` : "Crear slide"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
