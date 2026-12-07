// Ícono de línea gruesa para la tienda (07/12/2026). El dueño eligió reemplazar los emojis que quedaban en la
// vista del cliente por íconos, en trazo grueso. Usa la misma fuente que el resto de la tienda (Material
// Symbols, cargada en index.html). Hereda el color del texto; size por defecto acompaña al texto de al lado.
export default function Ico({ name, size = "1.2em", className = "", style }) {
  return (
    <span
      className={`material-symbols-outlined ${className}`}
      aria-hidden="true"
      style={{ fontSize: size, lineHeight: 1, verticalAlign: "-0.22em", fontVariationSettings: "'wght' 600", ...style }}
    >
      {name}
    </span>
  );
}
