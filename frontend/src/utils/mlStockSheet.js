// Hoja para contar stock (09/12/2026). El dueño vinculó publicaciones de Mercado Libre con productos de la web
// y, antes de activar cada una, tiene que ver cuál de los dos números es el real: se imprime la lista que está
// en pantalla con los dos stocks y un casillero para anotar lo contado. Arma el HTML; lo abre la pantalla.
import { escapeHtml as esc } from "./escapeHtml.js";
import { mlUnitStockLabel } from "./depotStock.js";

// Solo fotos de Mercado Libre por https (lo mismo que acepta el panel al mostrarlas).
const photo = (url) => (/^https:\/\/[a-z0-9.-]+\.mlstatic\.com\//i.test(String(url || "")) ? url : null);

/** El stock de Mercado Libre de un pozo: mlQty (desde el 14/12/2026 la lectura más nueva, del motor o de "Traer publicaciones") o, si no viene, el de la publicación. */
export function mlStockOf(pool) {
  if (pool?.mlQty != null) return pool.mlQty;
  const q = (pool?.listings || []).find((l) => Number.isInteger(l.quantity))?.quantity;
  return q ?? null;
}

/** Filas de la hoja, ordenadas por el nombre del producto de la web (o el título, si no está vinculada). */
export function sheetRows(pools) {
  return (pools || []).map((p) => {
    const l = (p.listings || [])[0] || {};
    return {
      title: l.title || "",
      itemId: l.itemId || "",
      mlSku: l.sku || "",
      thumbnail: photo(l.thumbnail),
      mlStock: mlStockOf(p),
      webName: p.unit?.name || "",
      webSku: p.unit?.sku || p.unit?.productSku || "",
      // Antes: p.unit.stockUnlimited ? "∞" : p.unit.qty. Ahora "∞ · depósito 3" si se consigue del proveedor
      webStock: mlUnitStockLabel(p.unit),
      state: !p.productId ? "Sin vincular" : p.active ? "Compartiendo stock" : "Vinculada, sin activar",
    };
  }).sort((a, b) => (a.webName || a.title).localeCompare(b.webName || b.title, "es"));
}

/** El HTML de la hoja. title: qué lista es ("Vinculadas · activas"). */
export function stockSheetHtml(pools, { title = "", date = new Date() } = {}) {
  const rows = sheetRows(pools);
  const cell = (v) => (v == null || v === "" ? "—" : esc(v));
  const body = rows.map((r, i) => `<tr>
    <td class="n">${i + 1}</td>
    <td class="ph">${r.thumbnail ? `<img src="${esc(r.thumbnail)}" alt="">` : ""}</td>
    <td><b>${cell(r.webName || r.title)}</b>${r.webName ? `<div class="s">ML: ${cell(r.title)}</div>` : ""}<div class="s">${[r.webSku ? `SKU web ${esc(r.webSku)}` : "", r.mlSku ? `SKU ML ${esc(r.mlSku)}` : "", esc(r.itemId), esc(r.state)].filter(Boolean).join(" · ")}</div></td>
    <td class="num">${cell(r.mlStock)}</td>
    <td class="num">${cell(r.webStock)}</td>
    <td class="box"></td>
    <td class="note"></td>
  </tr>`).join("");
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Stock para contar</title><style>
*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#111;margin:14px}
h1{font-size:16px;margin:0 0 2px}p{margin:0 0 10px;color:#444}
table{width:100%;border-collapse:collapse}th,td{border:1px solid #999;padding:4px 6px;vertical-align:middle}
th{background:#eee;font-size:10px;text-transform:uppercase;text-align:left}
td.n{width:24px;text-align:center;color:#666}td.ph{width:46px;padding:2px;text-align:center}td.ph img{width:40px;height:40px;object-fit:contain}
td.num{width:58px;text-align:center;font-size:14px;font-weight:bold}td.box{width:70px}td.note{width:120px}
.s{font-size:9px;color:#555;margin-top:1px}tr{page-break-inside:avoid}
.bar{margin-bottom:10px}.bar button{font-size:13px;padding:6px 14px}
@media print{.bar{display:none}body{margin:6mm}}
</style></head><body>
<div class="bar"><button onclick="window.print()">Imprimir</button></div>
<h1>Stock para contar · Mercado Libre y la web</h1>
<p>${esc(title)} · ${rows.length} publicaci${rows.length === 1 ? "ón" : "ones"} · ${esc(new Date(date).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" }))}. Anotá en "Contado" lo que hay de verdad; ese es el número que se elige al activar.</p>
<table><thead><tr><th>#</th><th>Foto</th><th>Producto</th><th>Mercado Libre</th><th>Web</th><th>Contado</th><th>Notas</th></tr></thead><tbody>${body}</tbody></table>
</body></html>`;
}
