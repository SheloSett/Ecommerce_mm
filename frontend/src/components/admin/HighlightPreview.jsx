import { useEffect, useState } from "react";
import ProductCard from "../ProductCard";
import { explainHighlight } from "../../utils/productHighlight";
import { flattenTree } from "../../utils/categoryTree";

// ─── "Cómo se ve en la tienda" (ficha del producto y Admin → Categorías) ──────────────────────────
// Pedido del dueño (01/12/2026): que el admin vea qué tarjeta va a tener un producto y POR QUÉ, para
// no confundirse cuando un tilde "no se ve" porque lo pisa otro (o una categoría). Junto al texto, una
// miniatura con la tarjeta REAL de la tienda (ProductCard), armada con lo que hay en el formulario.

// Miniatura de la tarjeta: la misma de la tienda, de 200 px de ancho, que no se puede tocar (inert:
// sin clics, sin foco, sin agregar al carrito ni a favoritos) y que los lectores de pantalla saltean
// (el texto de al lado ya lo explica). ProductCard en modo preview no mira el carrito, los favoritos
// ni la sesión de cliente del navegador del admin. No escribe "Visto recientemente" (eso lo hace la
// ficha pública del producto, no la tarjeta).
export function ProductCardPreview({ product }) {
  return (
    <div
      aria-hidden="true"
      // inert se pone a mano: React 18 no lo conoce como atributo booleano
      ref={(el) => el?.setAttribute("inert", "")}
      className="w-[200px] flex-shrink-0 select-none"
      style={{ pointerEvents: "none" }}
    >
      <ProductCard product={product} preview />
    </div>
  );
}

// Producto "virtual" para la miniatura, con lo que hay en el formulario de la ficha.
// categories: el árbol que ya carga la pantalla (trae productHighlight); se cruza con form.categoryIds.
// image: la primera foto (la ruta guardada o la URL local de la elegida).
// hasVariants: con variantes no se mira el stock del padre (igual que en la tienda).
export function previewFromForm({ form, categories, image = null, hasVariants = false, id = 0 }) {
  const ids = (form.categoryIds || []).map(String);
  const selected = flattenTree(categories || [])
    .filter((c) => ids.includes(String(c.id)))
    .map((c) => ({ id: c.id, name: c.name, productHighlight: c.productHighlight || null }));
  const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    id,
    slug: "vista-previa",
    name: form.name?.trim() || "Nombre del producto",
    price: num(form.price) ?? 0,
    salePrice: num(form.salePrice),
    currency: form.currency || "ARS",
    stock: parseInt(form.stock, 10) || 0,
    stockUnlimited: !!form.stockUnlimited,
    hasVariants,
    featured: !!form.featured,
    onSale: !!form.onSale,
    hotSeller: !!form.hotSeller,
    uniqueDeal: !!form.uniqueDeal,
    categories: selected,
    images: image ? [image] : [],
  };
}

// URL local de un archivo elegido (todavía sin subir), que se libera al cambiar o al cerrar
function useObjectUrl(file) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    if (!file) { setUrl(null); return undefined; }
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return url;
}

// Recuadro de la ficha: explicación + miniatura.
// product: el de previewFromForm, sin foto. imagePath: foto ya guardada (o URL local que la pantalla
// ya tiene). imageFile: archivo elegido y sin subir, si no hay imagePath.
export default function HighlightPreviewBox({ product, imagePath = null, imageFile = null }) {
  const fileUrl = useObjectUrl(imagePath ? null : imageFile);
  const image = imagePath || fileUrl;
  const card = { ...product, images: image ? [image] : [] };
  const { title, detail, notes } = explainHighlight(card);
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 p-3">
      <p className="text-sm font-semibold text-slate-700 dark:text-slate-200 mb-2">Cómo se ve en la tienda</p>
      <div className="flex flex-col sm:flex-row gap-3 sm:items-start">
        <div className="flex-1 min-w-0 space-y-1.5 text-sm leading-snug">
          <p className="font-semibold text-slate-800 dark:text-slate-100">{title}</p>
          {detail && <p className="text-slate-600 dark:text-slate-300">{detail}</p>}
          {notes.map((n) => (
            <p key={n} className="text-xs text-slate-500 dark:text-slate-400">{n}</p>
          ))}
          <p className="text-xs text-slate-400">La miniatura es la tarjeta de la tienda con lo que hay en el formulario, como la ve un cliente minorista.</p>
        </div>
        <div className="self-center sm:self-start">
          <ProductCardPreview product={card} />
        </div>
      </div>
    </div>
  );
}
