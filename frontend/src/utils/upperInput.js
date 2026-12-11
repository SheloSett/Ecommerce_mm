// Pasar a mayúsculas mientras se escribe, sin que el cursor salte al final (11/12/2026). El dueño, en «Publicar
// producto nuevo»: «si escribo en la mitad me lleva al final del texto». Con onChange={(e) => set(e.target.value
// .toUpperCase())}, al escribir una minúscula el valor cambia y React lo vuelve a poner entero en el campo: el
// cursor va al final. Acá se cambia el campo mismo y se deja el cursor donde estaba (pasar a mayúsculas no cambia
// el largo); como el campo ya tiene el valor nuevo, React no lo toca.
// Uso: onChange={(e) => setCode(upperKeepingCursor(e.target))}
export function upperKeepingCursor(el) {
  const value = String(el.value ?? "");
  const upper = value.toUpperCase();
  if (upper === value) return value;
  const start = el.selectionStart;
  const end = el.selectionEnd;
  el.value = upper;
  // Si cambió el largo (raro: «ß» → «SS») o el campo no tiene cursor, se deja como venga
  if (upper.length === value.length && start != null && end != null && typeof el.setSelectionRange === "function") {
    try { el.setSelectionRange(start, end); } catch { /* campos sin cursor (email, number) */ }
  }
  return upper;
}
