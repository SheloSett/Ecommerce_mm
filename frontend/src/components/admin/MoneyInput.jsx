import { useEffect, useState } from "react";
import { typeMoneyAt, parseMoney, showMoney, readPasted } from "../../utils/moneyTyping";

// Casilla de plata con los puntos de miles automáticos (18/12/2026): se escribe 109999,99 y se ve 109.999,99. value
// es el número; onChange recibe el número. Ver utils/moneyTyping.js. La usan el publicador y «Crear en la web».
export default function MoneyInput({ value, onChange, className, ...rest }) {
  const n = Number(value) || 0;
  const [text, setText] = useState(showMoney(n));
  // Si el valor cambia desde afuera (lo cargó Claude, se recargó la ficha), mostrar el nuevo
  useEffect(() => { if (parseMoney(text) !== n) setText(showMoney(n)); }, [n]); // eslint-disable-line react-hooks/exhaustive-deps

  // Al agregar o sacar un punto, el cursor se queda después del número que se escribió (no salta al final). Como en
  // utils/upperInput.js: se cambia la casilla en el momento y se pone el cursor; como ya tiene el texto nuevo, React
  // no la vuelve a escribir (si la escribiera, el cursor iría al final).
  const put = (el, next) => {
    el.value = next.text;
    try { el.setSelectionRange(next.caret, next.caret); } catch { /* sin cursor */ }
    setText(next.text);
    onChange(parseMoney(next.text));
  };

  return (
    <input inputMode="decimal" autoComplete="off" value={text} className={className} {...rest}
      onChange={(e) => put(e.target, typeMoneyAt(e.target.value, e.target.selectionStart))}
      onPaste={(e) => {
        // Pegado sobre la casilla vacía o con todo marcado: ahí sí se sabe si el punto es de miles o de centavos
        // (109999.99 de Mercado Libre no se vuelve 10.999.999). Pegado en el medio de un número: como si se tipeara.
        const el = e.currentTarget;
        const whole = !el.value || (el.selectionStart === 0 && el.selectionEnd === el.value.length);
        const pasted = readPasted(e.clipboardData?.getData("text"));
        if (!whole || pasted == null) return;
        e.preventDefault();
        const t = showMoney(pasted);
        put(el, { text: t, caret: t.length });
      }} />
  );
}
