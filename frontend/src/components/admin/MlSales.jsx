import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import toast from "react-hot-toast";
import { mlApi } from "../../services/api";
import { saleBadge, returnText, returnAsk, shippingText, paymentText, buyerText, saleMoney, canPrintLabel } from "../../utils/mlSales";
import { formatPrice } from "../../utils/formatPrice";
import LoadErrorRetry from "./LoadErrorRetry";
import { saveBlob, openPdf, blobErrorText } from "../../utils/mlLabels";
import { MlConversationModal } from "./MlInbox"; // los mensajes con el comprador (09/12/2026)
import { useBadges } from "../../context/BadgeContext";
import { packOf } from "../../utils/mlInbox";

// Ventas de Mercado Libre adentro de Órdenes → Todos los pedidos (07/12/2026). Pedido del dueño: verlas junto
// con los pedidos de la tienda, resaltadas, con los datos del cliente, de facturación, lo que pagó y lo que
// deja. Solo se muestran: no son pedidos de la tienda (no se aprueban, modifican ni borran desde acá).

const TONE = {
  green: "bg-green-100 text-green-800", red: "bg-red-100 text-red-700", amber: "bg-amber-100 text-amber-800", slate: "bg-slate-100 text-slate-600",
};
const when = (iso) => (iso ? new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const errorText = (err, fallback) => err?.response?.data?.error || fallback;

// Surtido (09/12/2026): la publicación está vinculada con el producto entero (en Mercado Libre es una sola y en
// la web tiene colores). El sistema no sabe qué color salió: acá se dice cuántas de cada variante se mandaron
// y recién ahí se descuenta el stock de la web. Queda anotado en la venta; se puede deshacer.
function AssortedBox({ orderId, index, item, paid, onChanged }) {
  const need = item.quantity * (item.product.unitsPerSale || 1);
  const [qty, setQty] = useState({});
  const [busy, setBusy] = useState(false);
  const total = Object.values(qty).reduce((a, n) => a + (parseInt(n, 10) || 0), 0);
  const variants = item.product.variants || [];

  if (Array.isArray(item.picked)) {
    const undo = async () => {
      if (!confirm("¿Deshacer el descuento? Las unidades vuelven al stock de la web.")) return;
      setBusy(true);
      try { await mlApi.saleAssortedUndo(orderId, index); toast.success("Deshecho: el stock volvió a la web"); onChanged(); }
      catch (err) { toast.error(errorText(err, "No se pudo deshacer")); }
      finally { setBusy(false); }
    };
    return (
      <div className="mt-1 rounded-lg bg-emerald-50 border border-emerald-200 px-2 py-1.5 text-xs text-emerald-900">
        Stock descontado: {item.picked.map((p) => `${p.qty} ${p.label}`).join(", ")}{item.pickedBy ? ` · ${item.pickedBy}` : ""}.{" "}
        <button type="button" onClick={undo} disabled={busy} className="underline font-semibold disabled:opacity-50">Deshacer</button>
      </div>
    );
  }
  if (!paid) return null;
  const submit = async () => {
    setBusy(true);
    try {
      const picks = variants.map((v) => ({ variantId: v.id, qty: parseInt(qty[v.id], 10) || 0 })).filter((p) => p.qty > 0);
      const r = await mlApi.saleAssorted(orderId, index, picks);
      if (r.data.short?.length) toast.error(`Descontado, pero no alcanzaba el stock: ${r.data.short.join("; ")}. Quedó en 0.`, { duration: 9000 });
      else toast.success("Stock descontado");
      onChanged();
    } catch (err) {
      toast.error(errorText(err, "No se pudo descontar"), { duration: 8000 });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1 rounded-lg bg-amber-50 border border-amber-300 p-2 space-y-2">
      <div className="text-xs font-semibold text-amber-900">¿Qué mandaste? Tiene que sumar {need}. Recién ahí se descuenta el stock de la web.</div>
      {variants.length === 0 && <div className="text-xs text-red-700">El producto de la web no tiene variantes activas.</div>}
      <div className="flex flex-wrap gap-2">
        {variants.map((v) => (
          <label key={v.id} className="flex items-center gap-1 rounded-lg bg-white border border-slate-200 px-2 py-1 text-xs text-slate-700">
            {v.label} <span className="text-slate-400">({v.unlimited ? "∞" : v.qty})</span>
            <input type="number" min="0" max={need} value={qty[v.id] ?? ""} onChange={(e) => setQty((q) => ({ ...q, [v.id]: e.target.value }))}
              className="w-14 rounded border border-slate-300 px-1 py-0.5 text-sm" />
          </label>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" onClick={submit} disabled={busy || total !== need} className="px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-semibold disabled:opacity-50">
          {busy ? "Descontando…" : "Descontar del stock"}
        </button>
        <span className={`text-xs ${total === need ? "text-emerald-700" : "text-slate-500"}`}>Cargaste {total} de {need}</span>
        {need === 1 && variants.length > 0 && <span className="text-xs text-slate-500">Poné 1 en el color que mandaste.</span>}
      </div>
    </div>
  );
}

/**
 * Devolución (14/12/2026). Pedido del dueño: «un botón que me diga si llegó bien; si no, no se suma; si son varios
 * productos pregunta por cada uno, y si es en cantidad cuántos llegaron bien; de entrada, lo que tenía que volver».
 * Lo que llegó bien se suma al stock de la web (si la web había descontado esa venta: si no, dice por qué).
 */
function ReturnBox({ sale, onChanged }) {
  const ret = sale.ret;
  const plan = ret.plan || [];
  const items = sale.items || [];
  const added = new Map((ret.mlAdded || []).map((a) => [a.index, a.qty]));
  // De entrada, lo que tenía que volver (en un surtido, por variante)
  const [ok, setOk] = useState(() => Object.fromEntries(plan.map((l) => [l.index, l.assorted ? Object.fromEntries(l.variants.map((v) => [v.variantId, String(v.expected)])) : String(l.expected)])));
  const [skip, setSkip] = useState({});
  const [busy, setBusy] = useState(false);
  const titleOf = (i) => items[i]?.product?.name || items[i]?.title || `Producto ${i + 1}`;

  if (ret.check) {
    return (
      <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 space-y-1">
        <h4 className="text-xs font-bold uppercase text-emerald-800">Devolución revisada</h4>
        <p className="text-xs text-emerald-900">{when(ret.check.at)}{ret.check.by ? ` · ${ret.check.by}` : ""}</p>
        {ret.check.lines.map((l) => (
          <div key={l.index} className="text-sm text-emerald-950">
            <b>{titleOf(l.index)}</b>: llegaron bien {l.ok} de {l.expected}
            {l.variants ? ` (${l.variants.map((v) => `${v.ok} ${v.label}`).join(", ")})` : ""}.{" "}
            {l.added > 0 ? `Se sumaron ${l.added} al stock de la web.` : l.why ? <span className="text-amber-800">No se sumó al stock: {l.why}.</span> : "No se sumó nada al stock."}
          </div>
        ))}
      </div>
    );
  }

  const box = (tone, children) => <div className={`rounded-xl border p-3 space-y-2 ${tone}`}>{children}</div>;
  const head = <h4 className="text-xs font-bold uppercase text-slate-600">Devolución</h4>;
  if (ret.comesBack !== true) {
    return box(ret.comesBack === false ? "border-slate-200 bg-slate-50" : "border-amber-300 bg-amber-50", <>{head}<p className="text-sm text-slate-700">{returnText(ret, sale)}</p></>);
  }
  if (ret.planError) return box("border-red-200 bg-red-50", <>{head}<p className="text-sm text-red-700">{ret.planError}</p></>);

  const numOf = (v) => (v === "" || v == null ? NaN : Number(v));
  const valid = plan.every((l) => (l.assorted
    ? l.variants.every((v) => Number.isInteger(numOf(ok[l.index]?.[v.variantId])) && numOf(ok[l.index][v.variantId]) >= 0 && numOf(ok[l.index][v.variantId]) <= v.picked)
      && l.variants.reduce((a, v) => a + numOf(ok[l.index][v.variantId]), 0) <= l.expected
    : Number.isInteger(numOf(ok[l.index])) && numOf(ok[l.index]) >= 0 && numOf(ok[l.index]) <= l.expected));
  const submit = async () => {
    setBusy(true);
    try {
      const lines = plan.map((l) => (l.assorted
        ? { index: l.index, variants: l.variants.map((v) => ({ variantId: v.variantId, ok: numOf(ok[l.index][v.variantId]) })) }
        : { index: l.index, ok: numOf(ok[l.index]), ...(skip[l.index] ? { skip: true } : {}) }));
      const r = await mlApi.saleReturnCheck(sale.orderId, lines);
      const sum = (r.data.check?.lines || []).reduce((a, l) => a + (l.added || 0), 0);
      toast.success(sum > 0 ? `Listo: se sumaron ${sum} al stock de la web` : "Listo: quedó revisada");
      onChanged();
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar"), { duration: 8000 });
    } finally {
      setBusy(false);
    }
  };
  const setLine = (i, v) => setOk((o) => ({ ...o, [i]: v }));
  const setVar = (i, id, v) => setOk((o) => ({ ...o, [i]: { ...o[i], [id]: v } }));
  return box("border-amber-300 bg-amber-50", (
    <>
      <h4 className="text-xs font-bold uppercase text-amber-900">Devolución: ¿llegó bien?</h4>
      <p className="text-sm text-amber-950">{returnText(ret, sale)} {returnAsk(ret)}</p>
      {plan.map((l) => (
        <div key={l.index} className="rounded-lg bg-white border border-amber-200 p-2 space-y-1">
          <div className="text-sm font-semibold text-slate-800">{titleOf(l.index)}</div>
          <div className="text-xs text-slate-500">Tenían que volver {l.expected}{l.unitsPerSale > 1 ? ` (${l.expected / l.unitsPerSale} pack${l.expected / l.unitsPerSale === 1 ? "" : "s"} de ${l.unitsPerSale})` : ""}.</div>
          {l.assorted ? (
            <div className="flex flex-wrap gap-2">
              {l.variants.map((v) => (
                <label key={v.variantId} className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-xs text-slate-700">
                  {v.label} <span className="text-slate-400">(salieron {v.picked})</span> llegaron bien
                  <input type="number" min="0" max={v.picked} value={ok[l.index]?.[v.variantId] ?? ""} onChange={(e) => setVar(l.index, v.variantId, e.target.value)}
                    aria-label={`${v.label}: cuántos llegaron bien`} className="w-14 rounded border border-slate-300 px-1 py-0.5 text-sm" />
                </label>
              ))}
            </div>
          ) : (
            <label className="flex items-center gap-2 text-xs text-slate-700">
              Llegaron bien
              <input type="number" min="0" max={l.expected} value={ok[l.index] ?? ""} onChange={(e) => setLine(l.index, e.target.value)}
                aria-label={`${titleOf(l.index)}: cuántos llegaron bien`} className="w-16 rounded border border-slate-300 px-1 py-0.5 text-sm" />
              de {l.expected}
            </label>
          )}
          {!l.add && <p className="text-[11px] text-amber-800">No se va a sumar al stock: {l.why}.</p>}
          {l.add && added.has(l.index) && (
            <div className="rounded bg-amber-100 px-2 py-1 text-[11px] text-amber-900 space-y-1">
              <div>Ojo: después de la devolución, en Mercado Libre se le sumaron {added.get(l.index)} a esta publicación y la web las copió. Si fue por esta devolución, ya están en el stock.</div>
              <label className="flex items-center gap-1 font-semibold">
                <input type="checkbox" checked={!!skip[l.index]} onChange={(e) => setSkip((s) => ({ ...s, [l.index]: e.target.checked }))} />
                Ya están sumadas: no sumarlas de nuevo
              </label>
            </div>
          )}
        </div>
      ))}
      <div className="flex items-center gap-2">
        <button type="button" onClick={submit} disabled={busy || !valid || !plan.length} className="px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-semibold disabled:opacity-50">
          {busy ? "Guardando…" : "Confirmar lo que llegó bien"}
        </button>
        {!valid && <span className="text-xs text-red-700">Revisá los números: no pueden ser más de los que volvían.</span>}
      </div>
    </>
  ));
}

/** Fila de la tabla de pedidos (11 columnas, las mismas que una orden). */
// selected / onToggleSelect: la casilla para bajar las etiquetas de varias ventas juntas (09/12/2026). Solo en las
// que todavía se pueden imprimir.
export function MlSaleRow({ sale, onOpen, selected = false, onToggleSelect }) {
  const st = saleBadge(sale); // una devuelta dice «Devuelta» (14/12/2026)
  const units = (sale.items || []).reduce((s, it) => s + it.quantity, 0);
  const photo = (sale.items || [])[0]?.thumbnail || (sale.items || [])[0]?.product?.image || null;
  const selectable = !!onToggleSelect && canPrintLabel(sale);
  return (
    // Sin fondo de color (el dueño: "que esté en amarillo no", se confunde con los pedidos nuevos): alcanza con el
    // canal en amarillo. La casilla es solo para las etiquetas (las otras acciones en lote son de los pedidos de
    // la tienda). Antes: sin casilla.
    <tr onClick={onOpen} className={`border-b border-slate-50 hover:bg-slate-50 cursor-pointer transition-colors ${selected ? "bg-slate-50" : ""}`}>
      <td className="px-4 py-3" onClick={(e) => selectable && e.stopPropagation()}>
        {selectable && (
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onToggleSelect(sale.orderId)}
            title="Elegir para bajar su etiqueta junto con otras"
            aria-label={`Elegir la etiqueta de la venta ${sale.orderId}`}
            className="w-4 h-4 accent-slate-800 cursor-pointer"
          />
        )}
      </td>
      <td className="px-4 py-3 font-mono text-xs font-semibold text-slate-600 whitespace-nowrap" title={`Venta ${sale.orderId} de Mercado Libre`}>ML …{sale.orderId.slice(-6)}</td>
      <td className="px-4 py-3">
        <div className="flex items-center gap-2">
          {photo ? <img src={photo} alt="" className="w-9 h-9 rounded-md object-contain bg-white border border-slate-200 shrink-0" /> : <div className="w-9 h-9 rounded-md bg-slate-100 shrink-0" />}
          <div className="min-w-0">
            <div className="font-medium text-slate-800">{buyerText(sale)}</div>
            <div className="text-xs text-slate-500 truncate max-w-[16rem]">{units} u. · {(sale.items || [])[0]?.title}{(sale.items || []).length > 1 ? ` (+${sale.items.length - 1})` : ""}</div>
          </div>
        </div>
      </td>
      <td className="px-4 py-3 hidden lg:table-cell text-xs text-slate-500">Minorista</td>
      <td className="px-4 py-3 hidden lg:table-cell"><span className="px-2 py-0.5 rounded-full bg-yellow-300 text-yellow-950 text-xs font-semibold whitespace-nowrap">Mercado Libre</span></td>
      <td className="px-4 py-3 hidden sm:table-cell text-xs text-slate-600">{paymentText(sale)}</td>
      <td className="px-4 py-3 hidden lg:table-cell text-xs text-slate-600">{shippingText(sale)}</td>
      <td className="px-4 py-3 whitespace-nowrap">
        <div className="font-semibold text-slate-800">{formatPrice(sale.total)}</div>
        {(sale.status !== "cancelled" || sale.ret) && <div className="text-[11px] text-slate-500">{sale.netPending ? "te deja ML: calculando…" : `te deja ML ${formatPrice(sale.net)}`}</div>}
        {sale.assortedPending && <div className="text-[11px] font-semibold text-amber-700">Falta descontar el surtido</div>}
        {/* Devuelta: resaltada hasta revisar si llegó bien (14/12/2026, el dueño: «dejalo como resaltado para chequear») */}
        {sale.ret?.pending && <div className="text-[11px] font-semibold text-amber-700">Devolución: falta revisar si llegó bien</div>}
        {/* Pagada que no suma en el Dashboard: por qué (14/12/2026, los links del Dashboard llevan acá) */}
        {/* La devolución sin revisar ya tiene su renglón: no se repite (14/12/2026) */}
        {(() => { const why = (sale.uncounted || []).filter((w) => !(sale.ret?.pending && w === "falta revisar si llegó bien la devolución")); return why.length > 0 && <div className="text-[11px] text-amber-700 whitespace-normal max-w-[13rem]">No suma en el Dashboard: {why.join("; ")}</div>; })()}
      </td>
      <td className="px-4 py-3"><span className={`px-2 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap ${TONE[st.tone]}`}>{st.text}</span></td>
      <td className="px-4 py-3 hidden sm:table-cell text-xs text-slate-500 whitespace-nowrap">{when(sale.dateCreated)}</td>
      <td className="px-4 py-3 text-right">
        <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(); }} className="px-3 py-1.5 rounded-lg bg-slate-100 text-xs font-semibold text-slate-700 hover:bg-slate-200 whitespace-nowrap">Ver detalle</button>
      </td>
    </tr>
  );
}

/**
 * Las etiquetas de las ventas elegidas (09/12/2026): un .zip con todas (el .txt para la térmica de 10x15 y el PDF
 * con la hoja de control completa), o el PDF para verlo. printableCount: cuántas de la lista se pueden imprimir,
 * para "Elegir todas".
 */
export function MlLabelsBar({ count, printableCount, busy, onZip, onPdf, onSelectAll, onClear }) {
  if (!count && !printableCount) return null;
  if (!count) {
    return (
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-slate-600">
        <span>{printableCount} venta{printableCount === 1 ? "" : "s"} de Mercado Libre con la etiqueta lista para imprimir.</span>
        <button type="button" onClick={onSelectAll} className="px-3 py-1 rounded-lg border border-slate-300 bg-white font-semibold text-slate-700 hover:bg-slate-50">Elegir todas</button>
      </div>
    );
  }
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-sm">
      <span className="font-semibold text-slate-800">{count} venta{count === 1 ? "" : "s"} de Mercado Libre elegida{count === 1 ? "" : "s"}</span>
      {count < printableCount && <button type="button" onClick={onSelectAll} className="text-xs font-semibold text-slate-600 underline">Elegir las {printableCount}</button>}
      <div className="ml-auto flex flex-wrap gap-2">
        <button type="button" onClick={onZip} disabled={!!busy} title="El .txt para la impresora térmica de 10x15 y el PDF con la hoja de control completa" className="px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-semibold disabled:opacity-50">
          {busy === "zip" ? "Trayendo las etiquetas…" : "Descargar etiquetas (.zip)"}
        </button>
        <button type="button" onClick={onPdf} disabled={!!busy} className="px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-slate-700 text-xs font-semibold hover:bg-slate-100 disabled:opacity-50">
          {busy === "pdf" ? "Abriendo…" : "Ver PDF"}
        </button>
        <button type="button" onClick={onClear} disabled={!!busy} className="px-2 text-xs text-slate-500 hover:text-slate-800">Cancelar</button>
      </div>
    </div>
  );
}

/** Renglón arriba de la tabla: cuántas ventas de ML hay, cuándo se trajeron y el botón para actualizar. */
export function MlSalesBar({ info, error, busy, onRefresh, onRetry }) {
  if (error) return <LoadErrorRetry compact message={`Ventas de Mercado Libre: ${error}`} onRetry={onRetry} className="mb-3" />;
  if (!info) return null;
  const sync = info.sync || {};
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-yellow-200 bg-yellow-50 px-3 py-2 text-xs text-yellow-900">
      {/* Antes: "…traídas, intercaladas por fecha." y el aviso "En este tramo hay más de las que se muestran" (cuando
          iban mezcladas con los pedidos de la web; desde el 09/12/2026 están en su pestaña, por páginas) */}
      <span><b>Mercado Libre:</b> {info.total} venta{info.total === 1 ? "" : "s"} traída{info.total === 1 ? "" : "s"}.</span>
      {sync.at && sync.ok && <span className="text-yellow-800/80">Actualizado {when(sync.at)}.</span>}
      {sync.ok === false && <span className="font-semibold text-red-700">No se pudieron traer las últimas: {sync.error}</span>}
      <button type="button" onClick={onRefresh} disabled={busy} className="ml-auto px-3 py-1 rounded-lg bg-yellow-400 hover:bg-yellow-500 text-slate-900 font-semibold disabled:opacity-50">{busy ? "Trayendo…" : "Actualizar"}</button>
    </div>
  );
}

function Row({ label, children, strong }) {
  return <div className={`flex justify-between gap-4 text-sm ${strong ? "font-bold text-slate-900" : "text-slate-700"}`}><span>{label}</span><span className="text-right">{children}</span></div>;
}

/**
 * Flex: lo que se le paga a la moto (14/12/2026, el dueño: "en los gastos de los pedidos de Mercado Libre Flex hay que
 * agregar el gasto de envío, los tenemos cargados por zona"). La zona sale sola de la dirección (como en el checkout de
 * la web) y queda guardada con el precio de ese día; acá se ve y se puede cambiar a mano. Si no se pudo saber, se dice
 * por qué y se pide elegirla: nunca se pone 0 por las dudas.
 */
function MlFlexDelivery({ sale, onSaved }) {
  const mv = sale.moneyView || {};
  const d = mv.delivery;
  const [editing, setEditing] = useState(false);
  const [zoneId, setZoneId] = useState("");
  const [saving, setSaving] = useState(false);
  const zones = sale.deliveryZones;
  const choosing = editing || !d;
  const save = async () => {
    if (!zoneId) return;
    setSaving(true);
    try {
      await mlApi.saleDelivery(sale.orderId, zoneId);
      toast.success("Listo: guardada la zona de la moto");
      setEditing(false);
      setZoneId("");
      onSaved();
    } catch (err) {
      toast.error(errorText(err, "No se pudo guardar la zona"), { duration: 8000 });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="space-y-1">
      <Row label={d ? `Envío en moto (${d.zoneName})` : "Envío en moto"}>{d ? `− ${formatPrice(d.price)}` : <span className="text-amber-700">falta la zona</span>}</Row>
      {d && !editing && (
        <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500 pl-3">
          <span>{d.manual ? `Elegida a mano${d.by ? ` por ${d.by}` : ""}.` : d.review ? "Salió de la localidad (no del código postal): revisala." : "Salió de la dirección de entrega."}</span>
          <button type="button" onClick={() => setEditing(true)} className="font-semibold text-blue-600 underline">Cambiar</button>
        </div>
      )}
      {!d && mv.deliveryError && <p className="text-[11px] text-amber-700 pl-3">No se pudo saber la zona: {mv.deliveryError}</p>}
      {!d && !mv.deliveryError && <p className="text-[11px] text-amber-700 pl-3">Todavía no se calculó la zona.</p>}
      {choosing && (
        zones == null ? (
          <p className="text-[11px] text-red-600 pl-3">No se pudieron leer las zonas de Configuración → Envíos. Cerrá y volvé a abrir la venta.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2 pl-3">
            <select value={zoneId} onChange={(e) => setZoneId(e.target.value)} aria-label="Zona de la moto" className="input text-xs py-1.5 w-auto">
              <option value="">Elegí la zona…</option>
              {zones.map((z) => <option key={z.id} value={z.id}>{z.name} — {formatPrice(z.price)}</option>)}
              <option value="none">Sin gasto (no se pagó moto)</option>
            </select>
            <button type="button" onClick={save} disabled={!zoneId || saving} className="px-3 py-1.5 rounded-lg bg-slate-800 text-white text-xs font-semibold disabled:opacity-50">{saving ? "Guardando…" : "Guardar"}</button>
            {editing && <button type="button" onClick={() => { setEditing(false); setZoneId(""); }} className="text-xs text-slate-500 underline">Cancelar</button>}
          </div>
        )
      )}
    </div>
  );
}

/** El detalle de una venta. */
// onChanged: algo de la venta cambió (se descontó un surtido): para que la lista de atrás se actualice.
export function MlSaleModal({ orderId, onClose, onChanged }) {
  const { fetchBadges } = useBadges(); // contestar o marcar leída cambia el contador del menú
  const [sale, setSale] = useState(null);
  const [error, setError] = useState("");
  const [printing, setPrinting] = useState(null); // "zip" | "pdf" mientras se trae
  const [chat, setChat] = useState(false); // la conversación con el comprador (09/12/2026)
  const load = () => {
    setError("");
    mlApi.sale(orderId).then((r) => setSale(r.data.sale)).catch((err) => setError(errorText(err, "No se pudo cargar la venta")));
  };
  useEffect(() => { load(); }, [orderId]); // eslint-disable-line react-hooks/exhaustive-deps

  // "zip": el .txt para la térmica de 10x15 y el PDF, como lo baja Mercado Libre; "pdf": abrir el PDF (09/12/2026).
  // Antes: solo abría el PDF.
  const getLabel = async (format) => {
    setPrinting(format);
    try {
      const r = await mlApi.saleLabel(orderId, format);
      if (format === "zip") saveBlob(r.data, `etiqueta-ml-${orderId}.zip`, "application/zip");
      else if (!openPdf(r.data)) toast.error("El navegador bloqueó la ventana de la etiqueta: permití las ventanas emergentes.");
    } catch (err) {
      // El error viene como archivo (se pidió un archivo): leerle el texto
      toast.error(await blobErrorText(err, "No se pudo traer la etiqueta"), { duration: 8000 });
    } finally {
      setPrinting(null);
    }
  };

  const st = sale ? saleBadge(sale) : null;
  const gone = sale?.status === "cancelled" && !sale?.ret; // cancelada antes de salir: no deja nada (14/12/2026)
  const money = sale ? saleMoney(sale) : null;
  const mv = sale?.moneyView || {}; // el detalle de lo que queda (impuestos, envío Flex), lo arma el backend
  const ship = sale?.shipping;
  const bill = sale?.billing;
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-3 overflow-y-auto" onClick={onClose}>
      <div className="w-full max-w-3xl bg-white rounded-2xl shadow-xl my-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-100 bg-yellow-50 rounded-t-2xl">
          <div>
            <h3 className="font-bold text-slate-800">Venta de Mercado Libre {orderId}</h3>
            {sale && <p className="text-xs text-slate-500">{when(sale.dateCreated)}{sale.packId ? ` · carrito ${sale.packId}` : ""}</p>}
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 text-xl" title="Cerrar">✕</button>
        </div>
        <div className="p-5 space-y-4">
          {error && <LoadErrorRetry message={error} onRetry={load} />}
          {!sale && !error && <p className="text-sm text-slate-500">Cargando…</p>}
          {sale && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${TONE[st.tone]}`}>{st.text}</span>
                <span className="text-xs text-slate-500">{paymentText(sale)} · {shippingText(sale)}</span>
                <button type="button" onClick={() => setChat(true)} className="ml-auto px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700">Mensajes con el comprador</button>
                <a href={`https://www.mercadolibre.com.ar/ventas/${sale.orderId}/detalle`} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-600 underline">Abrir en Mercado Libre</a>
              </div>
              {sale.detailsError && <p className="rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-900">Todavía no se pudieron traer el envío o la facturación ({sale.detailsError}). Se vuelve a intentar solo en unos minutos.</p>}

              <div className="grid sm:grid-cols-2 gap-4">
                <div className="rounded-xl border border-slate-200 p-3 space-y-1">
                  <h4 className="text-xs font-bold uppercase text-slate-500">Comprador</h4>
                  <div className="text-sm font-semibold text-slate-800">{buyerText(sale)}</div>
                  {sale.buyerNickname && <div className="text-xs text-slate-500">Usuario: {sale.buyerNickname}</div>}
                  {ship?.phone && !/^x+$/i.test(ship.phone) && <div className="text-xs text-slate-600">Tel.: {ship.phone}</div>}
                  <p className="text-[11px] text-slate-400">Mercado Libre no entrega el email del comprador.</p>
                </div>
                <div className="rounded-xl border border-slate-200 p-3 space-y-1">
                  <h4 className="text-xs font-bold uppercase text-slate-500">Datos para la factura</h4>
                  {bill?.denied ? (
                    <div className="text-xs text-slate-500">Mercado Libre no deja ver los datos de facturación de esta venta con el acceso actual. Están en Mercado Libre, en el detalle de la venta.</div>
                  ) : bill ? (
                    <>
                      <div className="text-sm font-semibold text-slate-800">{bill.name || "—"}</div>
                      <div className="text-xs text-slate-600">{[bill.docType, bill.docNumber].filter(Boolean).join(" ") || "Sin documento"}</div>
                      {bill.taxType && <div className="text-xs text-slate-600">{bill.taxType}</div>}
                      {bill.address && <div className="text-xs text-slate-600">{bill.address}</div>}
                    </>
                  ) : <div className="text-xs text-slate-500">{sale.detailsAt ? "Mercado Libre no informó datos de facturación para esta venta." : "Todavía no se trajeron."}</div>}
                </div>
              </div>

              {/* Devuelta (14/12/2026): arriba de todo lo demás, para revisarla */}
              {sale.ret && <ReturnBox key={sale.ret.check ? "revisada" : "pendiente"} sale={sale} onChanged={() => { load(); onChanged?.(); }} />}

              <div className="rounded-xl border border-slate-200 p-3 space-y-2">
                <h4 className="text-xs font-bold uppercase text-slate-500">Productos</h4>
                {(sale.items || []).map((it, i) => (
                  <div key={i} className="flex gap-3 items-start border-b border-slate-100 last:border-0 pb-2 last:pb-0">
                    {it.thumbnail || it.product?.image ? <img src={it.thumbnail || it.product.image} alt="" className="w-16 h-16 rounded-lg object-contain bg-white border border-slate-200" /> : <div className="w-16 h-16 rounded-lg bg-slate-100" />}
                    <div className="flex-1 min-w-0 text-sm">
                      <div className="font-medium text-slate-800">{it.title}</div>
                      <div className="text-xs text-slate-500">{[it.variation, it.sku ? `SKU ${it.sku}` : null, it.itemId].filter(Boolean).join(" · ")}</div>
                      {it.product
                        ? <div className="text-xs text-emerald-700">En la web: <Link to={`/admin/productos?search=${encodeURIComponent(it.product.sku || it.product.name)}`} className="underline">{it.product.name}</Link>{it.product.variant ? ` (${it.product.variant})` : ""}{it.product.unitsPerSale > 1 ? ` · pack de ${it.product.unitsPerSale}${it.product.assorted ? " surtido" : ""}` : ""}{it.cost != null ? ` · costo de esta venta ${formatPrice(it.cost)}` : it.product.cost != null ? ` · costo ${formatPrice(it.product.cost, it.product.currency)}` : " · sin costo cargado"}</div>
                        : (
                          <div className="text-xs text-amber-700">
                            Sin vincular con un producto de la web (no se sabe el costo).{" "}
                            {it.itemId && <Link to={`/admin/productos/mercadolibre?q=${encodeURIComponent(it.itemId)}`} className="font-semibold text-blue-700 underline">Vincular o crear en la web</Link>}
                          </div>
                        )}
                      {it.product?.assorted && <AssortedBox orderId={sale.orderId} index={i} item={it} paid={sale.status === "paid"} onChanged={() => { load(); onChanged?.(); }} />}
                    </div>
                    <div className="text-right text-sm whitespace-nowrap"><div>{it.quantity} × {formatPrice(it.unitPrice)}</div><div className="font-semibold">{formatPrice(it.quantity * it.unitPrice)}</div></div>
                  </div>
                ))}
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div className="rounded-xl border border-slate-200 p-3 space-y-1">
                  <h4 className="text-xs font-bold uppercase text-slate-500">La plata</h4>
                  <Row label="Pagó el comprador">{formatPrice(sale.paid || sale.total)}</Row>
                  <Row label="Productos">{formatPrice(sale.total)}</Row>
                  <Row label="Comisión de Mercado Libre">− {formatPrice(sale.saleFee)}</Row>
                  {/* El envío (11/12/2026): en Flex entra plata (lo que pagó el comprador o la bonificación de Mercado Libre).
                      En un paquete el envío es uno para varias ventas y va en una sola (moneyView.shipHere). */}
                  {sale.shippingId && mv.shipHere === false ? (
                    <Row label="Envío">va en la venta …{String(mv.shipLead).slice(-6)} del mismo paquete</Row>
                  ) : (
                    <>
                      {mv.buyerPaid > 0 && <Row label="Envío Flex que pagó el comprador">+ {formatPrice(mv.buyerPaid)}</Row>}
                      {mv.bonus > 0 && <Row label="Bonificación por envío (Flex)">+ {formatPrice(mv.bonus)}</Row>}
                      {mv.flexCharge > 0 && <Row label="Cargo de Flex">− {formatPrice(mv.flexCharge)}</Row>}
                      <Row label="Envío a tu cargo">{sale.shippingCost == null ? "calculando…" : `− ${formatPrice(sale.shippingCost)}`}</Row>
                      {mv.refund?.shipping > 0 && <Row label="Envío devuelto">+ {formatPrice(mv.refund.shipping)}</Row>}
                    </>
                  )}
                  {/* Lo devuelto (14/12/2026): lo que se le devolvió al comprador se resta; lo que Mercado Libre le devolvió a la
                      tienda se suma; y el envío de vuelta, si lo pagó la tienda */}
                  {mv.refund?.amount > 0 && <Row label="Devuelto al comprador">− {formatPrice(mv.refund.amount)}</Row>}
                  {mv.refund?.fee > 0 && <Row label="Comisión devuelta">+ {formatPrice(mv.refund.fee)}</Row>}
                  {sale.ret && (sale.ret.shipmentId || mv.returnCharge == null) && (
                    <Row label="Envío de vuelta">{mv.returnCharge == null ? "calculando…" : mv.returnCharge > 0 ? `− ${formatPrice(mv.returnCharge)}` : `lo pagó otro${sale.ret.shipCost?.total > 0 ? ` (${formatPrice(sale.ret.shipCost.total)})` : ""}`}</Row>
                  )}
                  {!gone && (
                    <Row label="Impuestos y retenciones">{sale.taxes == null ? (mv.taxesError ? "no se pudieron leer" : "calculando…") : `− ${formatPrice(Math.round((sale.taxes + (mv.shipHere !== false ? mv.bonusTax || 0 : 0)) * 100) / 100)}`}</Row>
                  )}
                  {sale.taxes != null && (mv.taxLines?.length > 0 || (mv.shipHere !== false && mv.bonusTax > 0)) && (
                    <div className="pl-3 space-y-0.5">
                      {mv.taxLines.map((l) => <div key={l.label} className="flex justify-between gap-4 text-[11px] text-slate-500"><span>{l.label}</span><span>− {formatPrice(l.amount)}</span></div>)}
                      {mv.shipHere !== false && mv.bonusTax > 0 && <div className="flex justify-between gap-4 text-[11px] text-slate-500"><span>Créditos y débitos por la bonificación de envío</span><span>− {formatPrice(mv.bonusTax)}</span></div>}
                    </div>
                  )}
                  {mv.taxesError && sale.taxes == null && <p className="text-[11px] text-amber-700">No se pudieron leer los impuestos en Mercado Pago ({mv.taxesError}). Se vuelve a probar solo cada 15 minutos.</p>}
                  <div className="border-t border-slate-200 pt-1"><Row label="Te deja Mercado Libre" strong>{money.net == null ? "calculando…" : formatPrice(money.net)}</Row></div>
                  <p className="text-[11px] text-slate-400">
                    Es lo mismo que el «Total» del detalle de cobro de Mercado Libre{mv.together > 1 ? ` (en un paquete, Mercado Libre muestra el total de las ${mv.together} ventas juntas)` : ""}. Todavía no resta el costo del producto{mv.flex && !gone ? " ni la moto (van abajo)" : " (va abajo)"}.
                  </p>
                  {gone && <p className="text-[11px] text-slate-500">Cancelada antes de salir: Mercado Libre le devolvió todo al comprador y la venta no deja nada.</p>}
                  {money.cost != null && <Row label={sale.ret ? "Costo de lo que no volvió bien" : "Costo (guardado en la venta)"}>− {formatPrice(money.cost)}</Row>}
                  {/* Flex: la moto (14/12/2026). En un paquete va en una sola venta, como el envío. */}
                  {mv.flex && !gone && (mv.shipHere === false
                    ? <Row label="Envío en moto">va en la venta …{String(mv.shipLead).slice(-6)} del mismo paquete</Row>
                    : <MlFlexDelivery sale={sale} onSaved={() => { load(); onChanged?.(); }} />)}
                  {money.profit != null && <Row label="Ganancia estimada" strong><span className={money.profit < 0 ? "text-red-600" : "text-emerald-700"}>{formatPrice(money.profit)}</span></Row>}
                  {money.missing && !gone && <p className="text-[11px] text-amber-700">{money.missing}</p>}
                </div>
                <div className="rounded-xl border border-slate-200 p-3 space-y-1">
                  <h4 className="text-xs font-bold uppercase text-slate-500">Entrega</h4>
                  {!sale.shippingId ? <div className="text-sm text-slate-600">Sin envío de Mercado Libre: se entrega en mano o se acuerda con el comprador.</div> : ship ? (
                    <>
                      <div className="text-sm font-semibold text-slate-800">{shippingText(sale)}</div>
                      {ship.receiver && <div className="text-xs text-slate-600">Recibe: {ship.receiver}</div>}
                      {ship.address && <div className="text-xs text-slate-600">{ship.address}</div>}
                      {ship.comment && <div className="text-xs text-slate-500">Nota: {ship.comment}</div>}
                      {ship.tracking && <div className="text-xs text-slate-600">Seguimiento: {ship.tracking}{ship.trackingMethod ? ` (${ship.trackingMethod})` : ""}</div>}
                    </>
                  ) : <div className="text-xs text-slate-500">Todavía no se trajo el envío.</div>}
                  {sale.shippingId && !canPrintLabel(sale) && (
                    <p className="text-[11px] text-slate-400 pt-1">La etiqueta solo se puede imprimir antes de despachar el paquete.</p>
                  )}
                  {canPrintLabel(sale) && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button type="button" onClick={() => getLabel("zip")} disabled={!!printing} title="El .txt para la impresora térmica de 10x15 y el PDF con la hoja de control, como lo baja Mercado Libre" className="px-3 py-2 rounded-xl bg-slate-800 text-white text-xs font-semibold disabled:opacity-50">
                        {printing === "zip" ? "Trayendo la etiqueta…" : "Descargar etiqueta (.zip)"}
                      </button>
                      <button type="button" onClick={() => getLabel("pdf")} disabled={!!printing} className="px-3 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200 disabled:opacity-50">
                        {printing === "pdf" ? "Abriendo…" : "Ver PDF"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
      {chat && sale && <MlConversationModal pack={packOf(sale)} onClose={() => setChat(false)} onChanged={fetchBadges} />}
    </div>
  );
}
