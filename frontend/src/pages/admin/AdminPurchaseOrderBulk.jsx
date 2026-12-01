import { useState, useEffect, useMemo } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import AdminLayout from "../../components/AdminLayout";
import PurchaseRoutePanel, { orderGroupsByRoute, stopPrefix, stopWalk, routeSummaryHtml, useCostVisibility } from "../../components/admin/PurchaseRoutePanel";
import LoadErrorRetry from "../../components/admin/LoadErrorRetry";
import { ordersApi, getImageUrl } from "../../services/api";
import toast from "react-hot-toast";
import { formatPrice } from "../../utils/formatPrice";
import { photoSizeCss, photoSizeControlsHtml, PHOTO_SIZE_KEYS } from "../../utils/printPhotoSize";
// Datos del pedido en la hoja: escapados (la variante y el nombre del cliente vienen del checkout)
import { escapeHtml as esc } from "../../utils/escapeHtml";

// Al imprimir, un proveedor con hasta esta cantidad de productos va entero en una hoja (no se parte).
// Con más, puede empezar donde haya lugar y seguir en la hoja siguiente (ver @media print).
const OC_KEEP_TOGETHER = 6;

// Costo efectivo del ítem: el guardado en la orden si tiene; si no, el de la variante; si no, el del producto.
const itemCost  = (item) => (item.cost ?? item.variant?.cost ?? item.product?.cost ?? 0);
// Moneda de ese costo: el costo guardado en el ítem es un snapshot en la moneda de la línea
// vendida; el costo maestro de la variante/producto vive en Product.currency. Antes no se miraba y
// todo salía con formato de pesos (un producto de USD 500 se imprimía "$ 500,00").
const itemCostCurrency = (item) =>
  ((item.cost != null ? (item.currency || "ARS") : (item.product?.currency || "ARS")) === "USD" ? "USD" : "ARS");

// ── Plata por moneda ────────────────────────────────────────────────────────
// Pesos y dólares nunca se suman entre sí (no hay cotización, ver formatPrice): los totales son un
// { ARS, USD } y se muestran en un renglón por moneda.
const emptyMoney = () => ({ ARS: 0, USD: 0 });
const moneyParts = (m) => {
  const parts = [];
  if (m.ARS || !m.USD) parts.push(formatPrice(m.ARS, "ARS"));
  if (m.USD) parts.push(formatPrice(m.USD, "USD"));
  return parts;
};
const moneyHtml = (m) => moneyParts(m).join("<br>");
const itemPhoto = (item) => (item.variant?.images?.[0]) || item.product?.images?.[0] || null;
// Proveedor: el de la variante si lo tiene, si no el del producto.
// Antes: item.variant?.supplier ?? item.product?.supplier — ahora primero el proveedor elegido para
// la línea en "Modificar pedido" (OrderItem.supplierId).
const itemSupplier = (item) => item.supplier ?? item.variant?.supplier ?? item.product?.supplier;
// Calle y teléfono del proveedor, junto al nombre (en pantalla y en la hoja impresa). Vacío si no
// tiene ninguno cargado. Antes no se mostraban y la dirección se escribía dentro del nombre.
const supplierContact = (g) => [g.street && `📍 ${g.street}`, g.phone && `📞 ${g.phone}`].filter(Boolean).join(" · ");
// Clave para consolidar el mismo producto/variante entre varias órdenes.
// Productos libres (o borrados, productId null): cada línea va sola. Antes todos daban la misma clave
// ("null::base::ARS") y quedaban juntos en una fila con el nombre del primero (01/12/2026).
const mergeKey = (item) => item.productId == null
  ? `free::${item.id}`
  : `${item.productId}::${item.variantId ?? "base"}::${itemCostCurrency(item)}`;

// "Orden de compra combinada": toma varias órdenes (?ids=1,2,3), junta sus productos AGRUPADOS por
// proveedor y SUMANDO cantidades del mismo producto entre ventas, para comprarle a cada proveedor
// todo lo necesario de una sola vez. Solo imprime — no toca la base ni el stock.
export default function AdminPurchaseOrderBulk() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const ids = useMemo(
    () => (searchParams.get("ids") || "").split(",").map((s) => parseInt(s.trim())).filter(Boolean),
    [searchParams]
  );

  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(() => new Set()); // claves de línea consolidada tildadas
  // failedIds (01/12/2026): pedidos que no se pudieron leer. Antes se descartaban con un toast pasajero
  // ("Algunas órdenes no se pudieron cargar", sin decir cuáles) y la hoja se imprimía con menos unidades
  // de las que había que comprar. Ahora quedan en un aviso fijo con Reintentar y no se deja imprimir
  // hasta que estén todos. Solo fallas de red o del servidor: los borrados (404) van en missingIds.
  const [failedIds, setFailedIds] = useState([]);
  // missingIds (01/12/2026): pedidos del ?ids= que el servidor dice que no existen (404, se borraron).
  // Antes caían en failedIds y la impresión quedaba trabada para siempre (Reintentar nunca los trae).
  // Ahora se listan aparte ("#12 ya no existe"), no traban la impresión y no entran en la hoja.
  const [missingIds, setMissingIds] = useState([]);
  const [retrying, setRetrying] = useState(false);

  // Pide cada pedido por separado: { ok: [pedidos leídos], failed: [ids que fallaron (red / 5xx)],
  // missing: [ids que no existen (404)] }
  // Antes: .catch(() => null) y { ok, failed } — un 404 contaba como falla
  const fetchOrders = (idsToLoad) =>
    Promise.all(idsToLoad.map((id) => ordersApi.getById(id)
      .then((r) => ({ order: r.data }))
      .catch((e) => ({ missing: e.response?.status === 404 }))))
      .then((results) => ({
        ok: results.filter((r) => r.order).map((r) => r.order),
        failed: idsToLoad.filter((_, i) => !results[i].order && !results[i].missing),
        missing: idsToLoad.filter((_, i) => results[i].missing),
      }));

  useEffect(() => {
    let alive = true;
    if (ids.length === 0) { setLoading(false); return; }
    setLoading(true);
    // Antes: Promise.all(ids.map(... .catch(() => null))) y `if (ok.length < ids.length) toast.error(...)`
    fetchOrders(ids)
      .then(({ ok, failed, missing }) => {
        if (!alive) return;
        setOrders(ok);
        setFailedIds(failed);
        setMissingIds(missing);
        if (failed.length) toast.error(`No se pudieron cargar los pedidos ${failed.map((id) => `#${id}`).join(", ")}`);
        // Por defecto todas las líneas seleccionadas
        const keys = new Set();
        for (const o of ok) for (const it of (o.items || [])) keys.add(mergeKey(it));
        setSelected(keys);
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reintentar solo los que fallaron y sumarlos a los que ya están (en el orden de la URL). Sus líneas
  // nuevas entran tildadas; las que ya estaban en pantalla quedan como el usuario las dejó.
  const retryFailed = () => {
    if (failedIds.length === 0 || retrying) return;
    setRetrying(true);
    const prevKeys = new Set(orders.flatMap((o) => (o.items || []).map(mergeKey)));
    fetchOrders(failedIds)
      .then(({ ok, failed, missing }) => {
        setOrders((prev) => {
          const byId = new Map([...prev, ...ok].map((o) => [o.id, o]));
          return ids.map((id) => byId.get(id)).filter(Boolean);
        });
        setSelected((prev) => {
          const n = new Set(prev);
          for (const o of ok) for (const it of (o.items || [])) { const k = mergeKey(it); if (!prevKeys.has(k)) n.add(k); }
          return n;
        });
        setFailedIds(failed);
        // Los que al reintentar resultan borrados pasan al aviso de "ya no existe" (no traban)
        if (missing.length) setMissingIds((prev) => ids.filter((id) => prev.includes(id) || missing.includes(id)));
        if (failed.length) toast.error(`Siguen sin cargar: ${failed.map((id) => `#${id}`).join(", ")}`);
        // Antes: else toast.success("Ya están todos los pedidos")
        else toast.success(missing.length ? "Ya están todos los pedidos que existen" : "Ya están todos los pedidos");
      })
      .finally(() => setRetrying(false));
  };

  // Aviso fijo con los pedidos que faltan (arriba de todo, y en lugar de la pantalla si no cargó ninguno)
  const failedBanner = failedIds.length > 0 && (
    <LoadErrorRetry
      message={`No se pudieron cargar ${failedIds.length === 1 ? "el pedido" : "los pedidos"} ${failedIds.map((id) => `#${id}`).join(", ")}`}
      detail={retrying
        ? "Reintentando…"
        : "Sus productos no están sumados abajo: no se puede imprimir la orden combinada hasta que carguen (si no, salen menos unidades de las que hay que comprar)."}
      onRetry={retrying ? undefined : retryFailed}
    />
  );
  // Aviso (no traba) de los pedidos borrados: se listan para que se sepa que no están en la hoja
  const missingBanner = missingIds.length > 0 && (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800" role="status">
      <p className="font-semibold">
        {missingIds.map((id) => `#${id}`).join(", ")} ya no {missingIds.length === 1 ? "existe" : "existen"}
      </p>
      <p className="mt-0.5 text-xs text-amber-700">Se borraron: sus productos no están sumados abajo ni salen en la hoja impresa.</p>
    </div>
  );

  // Consolidar: por proveedor → por producto/variante (sumando cantidades y anotando de qué pedidos viene).
  const groups = useMemo(() => {
    const supMap = new Map(); // key proveedor -> { key, name, lines: Map(mergeKey -> línea) }
    for (const order of orders) {
      for (const item of (order.items || [])) {
        const sup   = itemSupplier(item);
        const sKey  = sup?.id != null ? `s${sup.id}` : "none";
        const sName = sup?.name || "Sin proveedor";
        if (!supMap.has(sKey)) supMap.set(sKey, { key: sKey, name: sName, street: sup?.street || "", phone: sup?.phone || "", lines: new Map() });
        const lines = supMap.get(sKey).lines;
        const mKey  = mergeKey(item);
        if (!lines.has(mKey)) {
          lines.set(mKey, {
            key: mKey,
            name: item.product?.name || "Producto",
            variantLabel: item.variantLabel || null,
            photo: itemPhoto(item),
            currency: itemCostCurrency(item),
            qty: 0,
            totalCost: 0,       // Σ costo × cantidad (soporta costos distintos por pedido)
            orderIds: new Set(),
          });
        }
        const line = lines.get(mKey);
        line.qty       += item.quantity;
        line.totalCost += itemCost(item) * item.quantity;
        line.orderIds.add(order.id);
      }
    }
    // A array, ordenado: "Sin proveedor" al final
    return [...supMap.values()]
      .map((g) => ({ ...g, lines: [...g.lines.values()] }))
      .sort((a, b) => (a.key === "none" ? 1 : b.key === "none" ? -1 : a.name.localeCompare(b.name)));
  }, [orders]);

  // Orden de los proveedores (alfabético o por recorrido a pie, ver PurchaseRoutePanel). Entran al
  // recorrido los que tienen algo seleccionado; "Sin proveedor" no tiene dirección y va al final.
  const [route, setRoute] = useState(null);
  const routeGroups = useMemo(() => groups
    .filter((g) => g.key !== "none")
    .map((g) => ({
      key: g.key,
      name: g.name,
      street: g.street,
      units: g.lines.reduce((s, l) => (selected.has(l.key) ? s + l.qty : s), 0),
    }))
    .filter((g) => g.units > 0), [groups, selected]);
  const orderedGroups = useMemo(() => orderGroupsByRoute(groups, route), [groups, route]);
  // Costos en la hoja impresa, por proveedor (por defecto sí). Ver useCostVisibility.
  const { showsCosts, setShowsCosts, setAllCosts } = useCostVisibility();
  const costsAll  = groups.every((g) => showsCosts(g.key));
  const costsNone = groups.every((g) => !showsCosts(g.key));

  const allLines = groups.flatMap((g) => g.lines);
  const allSelected = allLines.length > 0 && allLines.every((l) => selected.has(l.key));
  const selectedCount = allLines.filter((l) => selected.has(l.key)).length;

  const toggle = (key) =>
    setSelected((prev) => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n; });
  const toggleGroup = (group, groupAllSel) =>
    setSelected((prev) => { const n = new Set(prev); group.lines.forEach((l) => groupAllSel ? n.delete(l.key) : n.add(l.key)); return n; });
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(allLines.map((l) => l.key)));

  const addLine = (acc, l) => { acc[l.currency] += l.totalCost; return acc; };
  const groupSubtotal = (g) => g.lines.reduce((acc, l) => (selected.has(l.key) ? addLine(acc, l) : acc), emptyMoney());
  const grandTotal = groups.reduce((acc, g) => {
    const sub = groupSubtotal(g);
    acc.ARS += sub.ARS; acc.USD += sub.USD;
    return acc;
  }, emptyMoney());

  // ── Impresión (consolidada, agrupada por proveedor) ──────────────────────────
  const handlePrint = () => {
    if (selectedCount === 0) return;
    // Con pedidos sin cargar la hoja saldría con menos unidades (ver failedIds)
    if (failedIds.length > 0) {
      toast.error(`Faltan cargar los pedidos ${failedIds.map((id) => `#${id}`).join(", ")}: tocá Reintentar`);
      return;
    }
    // En el orden elegido (alfabético o recorrido). Antes: const printGroups = groups
    const printGroups = orderedGroups
      .map((g) => ({ ...g, lines: g.lines.filter((l) => selected.has(l.key)) }))
      .filter((g) => g.lines.length > 0);

    const groupsHtml = printGroups.map((g) => {
      // Sin costos: la línea queda sin precio ni total y el proveedor sin subtotal.
      const withCosts = showsCosts(g.key);
      const rows = g.lines.map((line) => {
        // class="ph": el tamaño se elige en la hoja (Chico / Mediano / Grande, ver printPhotoSize.js).
        // Antes: width:48px;height:48px fijos, y la celda de la foto de 56px.
        const imgHtml = line.photo
          ? `<img src="${esc(getImageUrl(line.photo))}" alt="" class="ph" style="object-fit:cover;border-radius:6px;border:1px solid #e2e8f0" />`
          : `<div class="ph" style="background:#f1f5f9;border-radius:6px;border:1px solid #e2e8f0;display:flex;align-items:center;justify-content:center;font-size:18px">📦</div>`;
        const unit = line.qty > 0 ? line.totalCost / line.qty : 0;
        const variantHtml = line.variantLabel
          ? `<div style="font-size:10px;color:#64748b;margin-top:1px">${esc(line.variantLabel.split(" | ").join(" · "))}</div>`
          : "";
        const orders = [...line.orderIds].sort((a, b) => a - b).map((n) => `#${n}`).join(", ");
        return `
        <tr>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;vertical-align:middle;width:calc(var(--ph) + 16px)">${imgHtml}</td>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;vertical-align:middle">
            <div style="font-weight:600;font-size:12px;color:#1e293b">${esc(line.name)}</div>
            ${variantHtml}
            <div style="font-size:9px;color:#94a3b8;margin-top:1px">en ${orders}</div>
          </td>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;text-align:center;vertical-align:middle;white-space:nowrap">
            <div style="font-size:9px;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em">Cant.</div>
            <div style="font-size:15px;font-weight:800;color:#1e293b">${line.qty}</div>
          </td>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;text-align:right;vertical-align:middle;white-space:nowrap">
            ${withCosts ? `
            <div style="font-size:10px;color:#94a3b8">${formatPrice(unit, line.currency)} c/u</div>
            <div style="font-size:12px;font-weight:700;color:#1e293b">${formatPrice(line.totalCost, line.currency)}</div>` : ""}
          </td>
        </tr>`;
      }).join("");
      const subtotal = g.lines.reduce((acc, l) => addLine(acc, l), emptyMoney());
      const subtotalHtml = withCosts
        ? `<div style="text-align:right;padding:5px 10px;background:#f8fafc;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 6px 6px;font-size:11px">
          Subtotal ${esc(g.name)}: <strong style="font-size:13px;color:#1e293b">${moneyHtml(subtotal)}</strong>
        </div>`
        : "";
      // Con recorrido: número de parada delante del nombre y metros desde la parada anterior.
      const contact = [supplierContact(g), stopWalk(route, g.key)].filter(Boolean).join(" · ");
      return `
      <section class="${g.lines.length <= OC_KEEP_TOGETHER ? "oc-entera" : ""}" style="margin-bottom:12px">
        <div class="oc-titulo" style="background:#1e293b;color:#fff;padding:5px 10px;border-radius:6px 6px 0 0;display:flex;justify-content:space-between;align-items:baseline;gap:4px 12px;flex-wrap:wrap">
          <span style="font-size:11px;font-weight:800;letter-spacing:.03em;text-transform:uppercase">${stopPrefix(route, g.key)}🏭 ${esc(g.name)}</span>
          ${contact ? `<span style="font-size:11px;font-weight:600">${esc(contact)}</span>` : ""}
        </div>
        <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-top:none">
          <tbody>${rows}</tbody>
        </table>
        ${subtotalHtml}
      </section>`;
    }).join("");

    // El TOTAL suma solo los proveedores que se imprimen con costos (si sumara los otros, dejaría
    // adivinar lo que se ocultó). Si ninguno lleva costos, la hoja sale sin total.
    // Antes: const printTotal = printGroups.reduce(...) sobre todos los proveedores
    const costGroups = printGroups.filter((g) => showsCosts(g.key));
    const printTotal = costGroups.reduce((acc, g) => g.lines.reduce((a, l) => addLine(a, l), acc), emptyMoney());
    const withoutCosts = printGroups.filter((g) => !showsCosts(g.key)).map((g) => g.name);
    const totalHtml = costGroups.length === 0 ? "" : `
    <div style="font-size:16px;font-weight:900;text-align:right;line-height:1.35">TOTAL: ${moneyHtml(printTotal)}
      ${withoutCosts.length ? `<div style="font-size:10px;font-weight:600;opacity:.85">sin contar: ${withoutCosts.join(", ")}</div>` : ""}
    </div>`;
    const totalUnits = printGroups.reduce((s, g) => s + g.lines.reduce((ss, l) => ss + l.qty, 0), 0);
    const orderList  = orders.map((o) => `#${o.id}`).join(", ");

    const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Orden de compra combinada</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size: 12px; color: #1e293b; background: #f1f5f9; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .page { width: 720px; max-width: 100%; margin: 0 auto; background: #fff; padding: 28px; }
    .header { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding-bottom: 14px; border-bottom: 2px solid #1e40af; margin-bottom: 16px; }
    .logo-name { font-size: 18px; font-weight: 900; color: #1e40af; white-space: nowrap; }
    .doc-title { background: #1e40af; color: #fff; border-radius: 8px; padding: 5px 14px; font-size: 13px; font-weight: 900; white-space: nowrap; }
    .meta { font-size: 10px; color: #94a3b8; text-align: right; margin-top: 4px; }
    .grand { margin-top: 8px; padding: 10px 16px; background: #1e40af; color: #fff; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; }
    .footer { margin-top: 16px; padding-top: 10px; border-top: 1px solid #e2e8f0; color: #cbd5e1; font-size: 9px; text-align: center; }
    @page { size: A4 portrait; margin: 12mm; }
    @media print {
      html, body { width: 186mm; background: #fff; }
      .page { width: 186mm; max-width: 186mm; padding: 0; margin: 0 auto; }
      /* Antes: section { break-inside: avoid; } — un proveedor con muchos productos no entraba en lo que
         quedaba de la primera hoja, el navegador lo pasaba entero a la segunda y la primera salía casi
         vacía (solo el encabezado). Ahora solo los proveedores chicos van enteros; en los grandes no se
         corta un producto por la mitad ni queda el título del proveedor solo al pie de la hoja. */
      section.oc-entera { break-inside: avoid; }
      .oc-titulo { break-after: avoid; }
      section tr { break-inside: avoid; }
      .print-btn { display: none !important; }
    }
    ${photoSizeCss(48)}
  </style>
</head>
<body>
<div class="print-btn" style="position:fixed;top:12px;right:12px;z-index:9999;display:flex;align-items:center;gap:8px">
  ${photoSizeControlsHtml(PHOTO_SIZE_KEYS.purchases, 48)}
  <button onclick="window.print()" style="background:#1e40af;color:#fff;border:none;border-radius:8px;padding:10px 20px;font-size:14px;font-weight:700;cursor:pointer">🖨️ Imprimir</button>
</div>
<div class="page">
  <div class="header">
    <div><div class="logo-name">⚡ IGWT Store</div></div>
    <div>
      <div class="doc-title">Orden de compra combinada</div>
      <div class="meta">Pedidos ${orderList}</div>
    </div>
  </div>

  ${routeSummaryHtml(route, Object.fromEntries(printGroups.map((g) => [g.key, g.name])))}

  ${groupsHtml}

  <div class="grand">
    <div style="font-size:11px;opacity:.85">${totalUnits} unidad(es) a comprar · ${orders.length} pedido(s)</div>
    ${totalHtml}
  </div>

  <div class="footer">Orden de compra combinada generada el ${new Date().toLocaleString("es-AR")} · IGWT Store · Documento interno</div>
</div>
</body>
</html>`;

    const blob = new Blob([html], { type: "text/html" });
    const url  = URL.createObjectURL(blob);
    const win  = window.open(url, "_blank", "width=860,height=800");
    if (win) win.onload = () => { win.focus(); URL.revokeObjectURL(url); };
  };

  if (loading) {
    return (
      <AdminLayout>
        <div className="flex items-center justify-center py-32">
          <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
        </div>
      </AdminLayout>
    );
  }

  // Antes: si fallaban todos, decía "No hay órdenes para combinar"
  if (orders.length === 0 && failedIds.length > 0) {
    return (
      <AdminLayout>
        <div className="max-w-4xl mx-auto px-4 py-6 space-y-4">
          {failedBanner}
          {missingBanner}
          <button onClick={() => navigate("/admin/ordenes")} className="text-blue-600 hover:underline text-sm">
            ← Volver a pedidos
          </button>
        </div>
      </AdminLayout>
    );
  }

  if (orders.length === 0) {
    return (
      <AdminLayout>
        <div className="text-center py-32 text-slate-400">
          {/* 01/12/2026: si estaban todos borrados, dice cuáles */}
          {missingBanner && <div className="max-w-xl mx-auto px-4 mb-6 text-left">{missingBanner}</div>}
          <p className="text-lg">No hay órdenes para combinar</p>
          <button onClick={() => navigate("/admin/ordenes")} className="mt-4 text-blue-600 hover:underline text-sm">
            ← Volver a pedidos
          </button>
        </div>
      </AdminLayout>
    );
  }

  return (
    <AdminLayout>
      <div className="max-w-4xl mx-auto px-4 py-6 space-y-5">

        {/* Header */}
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3">
            <button
              onClick={() => navigate("/admin/ordenes")}
              className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-300 transition-colors"
              title="Volver a pedidos"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <div>
              <h1 className="text-2xl font-bold text-slate-800 dark:text-slate-100">Orden de compra combinada</h1>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Pedidos {orders.map((o) => `#${o.id}`).join(", ")} · productos agrupados por proveedor (cantidades sumadas)
              </p>
            </div>
          </div>
          {/* Antes: disabled={selectedCount === 0} — ahora también mientras falte algún pedido */}
          <button
            onClick={handlePrint}
            disabled={selectedCount === 0 || failedIds.length > 0}
            title={failedIds.length > 0 ? "Faltan cargar pedidos: tocá Reintentar en el aviso rojo" : undefined}
            className="flex items-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed rounded-xl transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
            </svg>
            Imprimir OC combinada
          </button>
        </div>

        {failedBanner}
        {missingBanner}

        {/* Toolbar */}
        <div className="flex items-center justify-between gap-3 flex-wrap bg-white dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-xl px-4 py-3">
          <div className="flex items-center gap-x-5 gap-y-2 flex-wrap">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input type="checkbox" checked={allSelected} onChange={toggleAll} className="w-4 h-4 accent-blue-600" />
              <span className="text-sm font-medium text-slate-700 dark:text-slate-200">Seleccionar todo</span>
            </label>
            {/* Costos en la hoja impresa para todos los proveedores de una vez (a medias si hay de los dos) */}
            <label className="flex items-center gap-2 cursor-pointer select-none" title="Destildalo para imprimir la hoja sin costos">
              <input
                type="checkbox"
                checked={costsAll}
                ref={(el) => { if (el) el.indeterminate = !costsAll && !costsNone; }}
                onChange={() => setAllCosts(groups.map((g) => g.key), !costsAll)}
                className="w-4 h-4 accent-blue-600"
              />
              <span className="text-sm font-medium text-slate-700 dark:text-slate-200">Costos en la hoja</span>
            </label>
          </div>
          <div className="text-sm text-slate-600 dark:text-slate-300">
            <span className="font-semibold">{selectedCount}</span> de {allLines.length} productos ·
            <span className="ml-1">Total: <span className="font-bold text-slate-800 dark:text-slate-100">{moneyParts(grandTotal).join(" + ")}</span></span>
          </div>
        </div>

        {/* Orden de los proveedores: alfabético o por recorrido a pie */}
        <PurchaseRoutePanel groups={routeGroups} onChange={setRoute} />

        {/* Grupos por proveedor, en el orden elegido */}
        {/* Antes: {groups.map((group) => { */}
        {orderedGroups.map((group) => {
          const groupAllSel = group.lines.every((l) => selected.has(l.key));
          return (
            <div key={group.key} className="bg-white dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-2xl overflow-hidden">
              <div className="flex items-center justify-between gap-3 px-4 py-3 bg-slate-50 dark:bg-slate-900/40 border-b border-slate-200 dark:border-slate-700">
                <label className="flex items-center gap-2.5 cursor-pointer select-none">
                  <input type="checkbox" checked={groupAllSel} onChange={() => toggleGroup(group, groupAllSel)} className="w-4 h-4 accent-blue-600" />
                  <div className="min-w-0">
                    <span className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                      {stopPrefix(route, group.key) && (
                        <span className="text-blue-600 dark:text-blue-400">{stopPrefix(route, group.key).trim()}</span>
                      )}
                      🏭 {group.name}
                      {group.key === "none" && (
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-amber-600 bg-amber-50 dark:bg-amber-500/10 dark:text-amber-300 border border-amber-200 dark:border-amber-500/30 px-1.5 py-0.5 rounded">
                          sin asignar
                        </span>
                      )}
                    </span>
                    {supplierContact(group) && (
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{supplierContact(group)}</div>
                    )}
                  </div>
                </label>
                <div className="flex items-center gap-3 flex-wrap justify-end">
                  {/* Si se destilda, la hoja impresa sale sin los costos de este proveedor */}
                  <label className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={showsCosts(group.key)}
                      onChange={(e) => setShowsCosts(group.key, e.target.checked)}
                      className="w-3.5 h-3.5 accent-blue-600"
                    />
                    Costos en la hoja
                  </label>
                  <span className="text-sm text-slate-500 dark:text-slate-400">
                    Subtotal: <span className="font-bold text-slate-800 dark:text-slate-100">{moneyParts(groupSubtotal(group)).join(" + ")}</span>
                  </span>
                </div>
              </div>

              <div className="divide-y divide-slate-100 dark:divide-slate-700/60">
                {group.lines.map((line) => {
                  const isSel = selected.has(line.key);
                  const unit = line.qty > 0 ? line.totalCost / line.qty : 0;
                  return (
                    <label
                      key={line.key}
                      className={`flex items-center gap-3 px-4 py-2.5 cursor-pointer transition-colors ${isSel ? "bg-blue-50/40 dark:bg-blue-500/5" : "opacity-55 hover:opacity-100"}`}
                    >
                      <input type="checkbox" checked={isSel} onChange={() => toggle(line.key)} className="w-4 h-4 accent-blue-600 shrink-0" />
                      {line.photo ? (
                        <img src={getImageUrl(line.photo)} alt="" className="w-12 h-12 object-cover rounded-lg border border-slate-200 dark:border-slate-600 shrink-0" />
                      ) : (
                        <div className="w-12 h-12 rounded-lg border border-slate-200 dark:border-slate-600 bg-slate-100 dark:bg-slate-700 flex items-center justify-center text-xl shrink-0">📦</div>
                      )}
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-semibold text-slate-800 dark:text-slate-100 truncate">{line.name}</div>
                        {line.variantLabel && (
                          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{line.variantLabel.split(" | ").join(" · ")}</div>
                        )}
                        <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">
                          {formatPrice(unit, line.currency)} c/u · en {[...line.orderIds].sort((a, b) => a - b).map((n) => `#${n}`).join(", ")}
                        </div>
                      </div>
                      <div className="text-center shrink-0">
                        <div className="text-[9px] uppercase tracking-wide text-slate-400">Cant.</div>
                        <div className="text-base font-bold text-slate-800 dark:text-slate-100">{line.qty}</div>
                      </div>
                      <div className="text-right shrink-0 w-24">
                        <div className="text-sm font-bold text-slate-800 dark:text-slate-100">{formatPrice(line.totalCost, line.currency)}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })}

        <div className="flex items-center justify-between gap-3 px-5 py-3 bg-blue-600 text-white rounded-xl">
          <span className="text-sm opacity-90">Total de la compra combinada ({selectedCount} producto{selectedCount !== 1 ? "s" : ""})</span>
          <span className="text-xl font-extrabold text-right leading-tight">
            {moneyParts(grandTotal).map((t) => <div key={t}>{t}</div>)}
          </span>
        </div>
      </div>
    </AdminLayout>
  );
}
