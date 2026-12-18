// Plata mientras se escribe (18/12/2026, el dueño: «el tipeo numérico, que sea automático»). Antes las casillas de
// precio mostraban 109999,99 sin puntos y había que contar los ceros. Ahora los puntos de miles se ponen solos:
// 109999,99 → 109.999,99. La coma separa los centavos (hasta 2). Los puntos que se tipean son de miles y se vuelven
// a poner, salvo uno al final después de 4 números o más (109999. → 109.999,): ese es el del teclado numérico y se
// toma como la coma. Con 1 a 3 números («1.» de 1.234) no se sabe y gana el de miles, para que escribir los puntos
// a mano siga andando.

const groups = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");

/** Lo escrito → el texto con puntos de miles. */
export function typeMoney(raw) {
  let s = String(raw ?? "").replace(/[^\d.,]/g, "");
  if (!s.includes(",") && s.endsWith(".")) s = s.replace(/\D/g, "").length >= 4 ? `${s.slice(0, -1)},` : s.slice(0, -1);
  const comma = s.indexOf(",");
  const intDigits = (comma < 0 ? s : s.slice(0, comma)).replace(/\D/g, "").replace(/^0+(?=\d)/, "");
  if (comma < 0) return intDigits ? groups(intDigits) : "";
  const dec = s.slice(comma + 1).replace(/\D/g, "").slice(0, 2);
  return `${groups(intDigits || "0")},${dec}`;
}

/**
 * Igual que typeMoney, y dónde queda el cursor: después de la misma cantidad de números (y coma) que tenía antes.
 * Sin esto, al agregar un punto el cursor saltaba al final.
 */
export function typeMoneyAt(raw, caret) {
  const text = typeMoney(raw);
  const s = String(raw ?? "");
  const at = caret == null ? s.length : caret;
  if (at >= s.length) return { text, caret: text.length };
  const wanted = (s.slice(0, at).match(/[\d,]/g) || []).length;
  let seen = 0;
  let pos = 0;
  while (pos < text.length && seen < wanted) {
    if (/[\d,]/.test(text[pos])) seen++;
    pos++;
  }
  return { text, caret: pos };
}

/**
 * Un precio pegado (de un mail, de Mercado Libre, de una planilla) → el número, o null si no se entiende. Al pegar
 * sí se puede saber qué es el punto: 109999.99 → 109999,99; 1.234 → 1234; 1.234,5 → 1234,5; 1,234.5 → 1234,5.
 */
export function readPasted(raw) {
  let t = String(raw ?? "").replace(/[^\d.,]/g, "");
  if (!/\d/.test(t)) return null;
  const lastDot = t.lastIndexOf(".");
  const lastComma = t.lastIndexOf(",");
  if (lastComma >= 0 && lastDot > lastComma) t = t.replace(/,/g, ""); // 1,234.56
  else if (lastComma >= 0) t = t.replace(/\./g, "").replace(",", "."); // 1.234,56
  else if ((t.match(/\./g) || []).length > 1 || /^\d{1,3}\.\d{3}$/.test(t)) t = t.replace(/\./g, ""); // 1.234 / 1.234.567
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

/** El texto de la casilla → el número (0 si está vacía). */
export function parseMoney(text) {
  const t = String(text ?? "").replace(/\./g, "").replace(",", ".");
  const n = Number(t);
  return t && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
}

/** El número → el texto para la casilla: 109999.99 → "109.999,99", 1500 → "1.500", 0 → "". */
export function showMoney(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  if (!(v > 0)) return "";
  const [int, dec] = v.toFixed(2).split(".");
  return dec === "00" ? groups(int) : `${groups(int)},${dec}`;
}
