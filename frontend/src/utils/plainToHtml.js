// Texto plano (la descripción de Mercado Libre) → HTML simple para el editor de la ficha de la web
// (01/12/2026, "Crear en la web" desde una publicación de Mercado Libre). Párrafos con <p>, renglones
// seguidos con <br> y las listas de guiones con <ul><li>. Todo se escapa: no pasa HTML del texto.
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function plainToHtml(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(esc).join("<br>")}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<ul>${list.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`); list = null; } };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { flushPara(); flushList(); continue; }
    const item = line.match(/^[-•*]\s+(.*)$/);
    if (item) {
      flushPara();
      (list ||= []).push(item[1]);
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return out.join("");
}
