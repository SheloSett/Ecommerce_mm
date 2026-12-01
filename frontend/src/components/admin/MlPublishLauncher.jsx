import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import { ProductCard } from "./MlMissingTab";
import MlPublishModal from "./MlPublishModal";

// "Publicar también en Mercado Libre" para UN producto, desde la ficha recién creada o desde el menú ⋮ del
// listado de productos (01/12/2026). Pedido del dueño: crear el producto una vez y que salga en la web y
// en Mercado Libre, pero si ya está publicado allá, vincularlo en vez de publicar otro.
//
// Primero pregunta si ya está en Mercado Libre: la misma búsqueda de "En la página y no en Mercado Libre"
// (mismo SKU, título parecido, lo que encontró la IA), con "Es esta" para vincular. Si no aparece o se
// descartan, "Publicar en Mercado Libre" abre MlPublishModal (borrador con IA, precio con la comisión,
// la placa de IGWT al final, una publicación por color, queda vinculada).
//
// props: productId, name (para el título mientras carga), onClose.

function errorText(err, fallback) {
  return err?.response?.data?.error || fallback;
}

export default function MlPublishLauncher({ productId, name, onClose }) {
  const [status, setStatus] = useState(null);
  const [info, setInfo] = useState(null); // { product } | { onMl: true }
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [publishing, setPublishing] = useState(null);

  const load = async () => {
    setError(null);
    try {
      const [s, m] = await Promise.all([mlApi.status(), mlApi.missingOne(productId)]);
      setStatus(s.data);
      setInfo(m.data);
    } catch (err) {
      setError(errorText(err, "No se pudo consultar Mercado Libre"));
    }
  };
  useEffect(() => { load(); }, [productId]); // eslint-disable-line react-hooks/exhaustive-deps

  const connected = status?.status === "CONECTADA";
  // Publicar necesita Observar o Activo (en Apagado no se toca Mercado Libre: ver mlPublish.session)
  const canPublish = connected && status?.mode !== "APAGADO";

  const link = async (p, c, variantId) => {
    setBusy(true);
    try {
      await mlApi.link(c.poolId, p.productId, variantId);
      toast.success("Vinculado con su publicación de Mercado Libre. Para compartir el stock, activalo en Productos → Mercado Libre.");
      await load();
    } catch (err) {
      toast.error(errorText(err, "No se pudo vincular"));
    } finally {
      setBusy(false);
    }
  };
  // "No es": se saca esa sugerencia ahí mismo (igual que en la lista)
  const dismiss = async (p, c) => {
    setBusy(true);
    try {
      await mlApi.dismissMatch(p.productId, c.poolId);
      setInfo((i) => i?.product ? { ...i, product: { ...i.product, candidates: i.product.candidates.filter((x) => x.poolId !== c.poolId) } } : i);
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"));
    } finally {
      setBusy(false);
    }
  };
  const skip = async (p) => {
    setBusy(true);
    try {
      await mlApi.skipProduct(p.productId, true);
      toast.success("Anotado: este producto no va en Mercado Libre");
      onClose();
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"));
    } finally {
      setBusy(false);
    }
  };

  if (publishing) {
    return <MlPublishModal product={publishing} onClose={() => { setPublishing(null); load(); }} onDone={() => load()} />;
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start sm:items-center justify-center p-3 overflow-y-auto" onClick={onClose}>
      <div className="w-full max-w-2xl bg-slate-50 rounded-2xl shadow-xl p-4 space-y-3" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-800">🤝 Publicar en Mercado Libre</h2>
            <p className="text-xs text-slate-500">{info?.product?.name || info?.name || name}</p>
          </div>
          <button type="button" onClick={onClose} className="p-2 rounded-lg hover:bg-slate-200 text-slate-500" title="Cerrar">✕</button>
        </div>

        {error && <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        {!error && (!status || !info) && <p className="text-sm text-slate-500">Buscando si ya está en Mercado Libre…</p>}

        {status && !connected && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">
            Mercado Libre no está conectado. Se conecta en <Link to="/admin/configuracion" className="underline font-semibold">Configuración → Mercado Libre</Link>.
          </div>
        )}
        {status && connected && status.mode === "APAGADO" && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">
            Mercado Libre está en <b>Apagado</b>: para publicar, pasalo a <b>Observar</b> en{" "}
            <Link to="/admin/configuracion" className="underline font-semibold">Configuración → Mercado Libre</Link>. (Observar no comparte el stock de nada.)
          </div>
        )}

        {info?.onMl && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-sm text-emerald-800">
            ✅ Ya está en Mercado Libre: todas sus variantes tienen una publicación vinculada. Se ve en{" "}
            <Link to="/admin/productos/mercadolibre" className="underline font-semibold">Productos → Mercado Libre</Link>.
          </div>
        )}

        {info?.product && (
          <>
            {info.product.skipped && (
              <div className="rounded-xl bg-slate-100 px-3 py-2 text-xs text-slate-600">Antes se marcó como "No va en Mercado Libre". Si lo publicás, se puede igual.</div>
            )}
            <ProductCard p={info.product} busy={busy} canPublish={canPublish}
              onLink={link} onDismiss={dismiss} onSkip={skip} onPublish={(p) => setPublishing(p)} />
          </>
        )}
      </div>
    </div>
  );
}
