const { Prisma } = require("@prisma/client");
const { normalizeRule, ruleProductIds, describeRule } = require("../utils/categoryRules");
// Helpers de jerarquía: el anidado ya no está topeado en dos niveles, así que armar el árbol y
// validar que un movimiento no cierre un ciclo necesita recursión. Ver utils/categoryTree.js.
const { buildTree, wouldCreateCycle } = require("../utils/categoryTree");

const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)

// Convierte un nombre a slug (ej: "Cables USB" → "cables-usb")
function toSlug(name) {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // Quita tildes
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

// Filtro "qué ve realmente el cliente": visibilidad (AMBOS o su tipo) + stock (del producto o de una
// variante visible). DEBE coincidir con el filtro de la grilla en product.controller > getProducts():
// si se cambia uno, cambiar el otro, o los conteos de categoría dejan de coincidir con lo que se muestra.
// Si no se envía visibleFor (admin/legacy), devuelve {} → cuenta todos los activos (comportamiento previo).
function publicVisibilityWhere(visibleFor) {
  if (visibleFor !== "MAYORISTA" && visibleFor !== "MINORISTA") return {};
  const visibleSet = ["AMBOS", visibleFor];
  return {
    visibility: { in: visibleSet },
    AND: [{
      OR: [
        { stockUnlimited: true },
        { AND: [{ variants: { none: { active: true, visibility: { in: visibleSet } } } }, { stock: { gt: 0 } }] },
        { variants: { some: { active: true, visibility: { in: visibleSet }, OR: [{ stockUnlimited: true }, { stock: { gt: 0 } }] } } },
      ],
    }],
  };
}

// GET /api/categories
// Retorna categorías de nivel superior con sus subcategorías anidadas
async function getCategories(req, res) {
  try {
    // visibleFor (MINORISTA/MAYORISTA) hace que el conteo refleje solo lo que ese cliente ve realmente
    // (excluye productos solo-mayorista/minorista y sin stock), igual que la grilla.
    const { visibleFor } = req.query;
    // all=true (admin): cuenta TODOS los productos vinculados (activos + inactivos, sin filtrar
    // visibilidad ni stock). Sirve para el panel de categorías, donde importa cuántos están asignados.
    // Sin all: cuenta solo lo que el cliente ve realmente (activos + visibilidad + stock), como la grilla.
    const countAll = req.query.all === "true";
    // Antes: where: { active: true } — contaba todos los activos, sin filtrar visibilidad ni stock.
    const productCountWhere = countAll ? {} : { active: true, ...publicVisibilityWhere(visibleFor) };

    // Antes se traían solo las raíces con UN nivel de hijas anidado:
    //
    //   const categories = await prisma.category.findMany({
    //     where: { parentId: null },
    //     include: {
    //       _count: { select: { products: { where: productCountWhere } } },
    //       children: {
    //         include: { _count: { select: { products: { where: productCountWhere } } } },
    //         orderBy: { name: "asc" },
    //       },
    //     },
    //     orderBy: { name: "asc" },
    //   });
    //
    // Con el anidado libre eso ya no alcanza: una categoría de tercer nivel no aparecía en ningún
    // lado de la respuesta. Ahora se traen TODAS planas con su conteo y el árbol se arma en memoria
    // (son decenas de filas; ver utils/categoryTree.js).
    const flat = await prisma.category.findMany({
      include: {
        // Contar solo los productos que el cliente ve realmente (activos + visibilidad + stock)
        _count: { select: { products: { where: productCountWhere } } },
      },
      orderBy: { name: "asc" },
    });

    // Categorías con regla: el conteo suma los productos que cumplen la regla y NO están ya
    // asignados a mano (para no contarlos dos veces). Son pocas categorías, una consulta cada una.
    for (const cat of flat) {
      if (!cat.rule) continue;
      const ids = await ruleProductIds(prisma, cat.rule, { visibleFor });
      if (ids.length === 0) continue;
      const extra = await prisma.product.count({
        where: { id: { in: ids }, ...productCountWhere, NOT: { categories: { some: { id: cat.id } } } },
      });
      cat._count = { ...(cat._count || {}), products: (cat._count?.products || 0) + extra };
    }

    const tree = buildTree(flat);

    // totalProducts: productos propios + los de TODA la descendencia, no solo los hijos directos.
    // Antes era `own + children`, que con tres niveles dejaba los nietos sin contar. Se calcula de
    // abajo hacia arriba aprovechando que `buildTree` ya devuelve los hijos resueltos.
    const withTotals = (nodes) =>
      nodes.map((cat) => {
        const children = withTotals(cat.children);
        const own = cat._count?.products || 0;
        const descendants = children.reduce((sum, ch) => sum + ch.totalProducts, 0);
        return { ...cat, children, totalProducts: own + descendants };
      });

    res.json(withTotals(tree));
  } catch (err) {
    console.error("getCategories error:", err);
    res.status(500).json({ error: "Error al obtener categorías" });
  }
}

// POST /api/categories
// Apariencia de la tarjeta en el Home: valida y normaliza lo que manda el admin.
const CARD_STYLES = ["normal", "fire", "sale", "fresh", "premium", "bolt", "neon", "ice"];
// Tarjetas llamativas de producto que puede imponer una categoría (las mismas que los tildes de la ficha)
const PRODUCT_HIGHLIGHTS = ["uniqueDeal", "hotSeller", "onSale", "featured"];
function cardFields(body, partial = false) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const text = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 40) : null);
  if (!partial || has("cardStyle")) out.cardStyle = CARD_STYLES.includes(body.cardStyle) ? body.cardStyle : "normal";
  if (!partial || has("featured")) out.featured = body.featured === true || body.featured === "true";
  // productHighlight: con qué tarjeta llamativa se ven en la tienda todos sus productos ("" o null = cada
  // uno según sus tildes). Antes (unas horas): uniqueDeal booleano, solo Oportunidad única.
  if (!partial || has("productHighlight")) {
    out.productHighlight = PRODUCT_HIGHLIGHTS.includes(body.productHighlight) ? body.productHighlight : null;
  }
  if (!partial || has("badgeText")) out.badgeText = text(body.badgeText);
  if (!partial || has("ribbonText")) out.ribbonText = text(body.ribbonText);
  // Ícono: nombre de Material Symbols (letras, números, guion bajo). Vacío = automático.
  if (!partial || has("icon")) out.icon = typeof body.icon === "string" && /^[a-z0-9_]{1,60}$/.test(body.icon.trim()) ? body.icon.trim() : null;
  return out;
}

// Acepta parentId opcional para crear una subcategoría
async function createCategory(req, res) {
  try {
    // hidden: oculta los productos de esta categoría del listado general del catálogo
    const { name, parentId, hidden } = req.body;

    if (!name) {
      return res.status(400).json({ error: "El nombre es requerido" });
    }

    const slug = toSlug(name);

    // Si se provee parentId, verificar que la categoría padre exista
    if (parentId) {
      const parent = await prisma.category.findUnique({ where: { id: parseInt(parentId) } });
      if (!parent) {
        return res.status(400).json({ error: "La categoría padre no existe" });
      }
      // Antes acá había un tope de anidado:
      //   if (parent.parentId !== null) {
      //     return res.status(400).json({ error: "No se puede crear una subcategoría de una subcategoría" });
      //   }
      // Se levantó a pedido: la jerarquía ahora puede tener la profundidad que haga falta
      // (ej: Audio › Auriculares › Inalámbricos). No hace falta chequear ciclos en el ALTA porque
      // la categoría todavía no existe y por lo tanto no puede tener descendencia — solo puede
      // colgar de algo que ya está. El chequeo de ciclos sí es obligatorio al EDITAR (ver abajo).
    }

    const category = await prisma.category.create({
      data: {
        name,
        slug,
        // parentId puede ser null (categoría raíz) o un entero (subcategoría)
        parentId: parentId ? parseInt(parentId) : null,
        hidden: hidden === true || hidden === "true",
        ...cardFields(req.body),
        // Regla automática (null = categoría normal)
        rule: normalizeRule(req.body.rule) ?? Prisma.DbNull,
      },
    });

    res.status(201).json(category);
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(400).json({ error: "Ya existe una categoría con ese nombre" });
    }
    console.error("createCategory error:", err);
    res.status(500).json({ error: "Error al crear la categoría" });
  }
}

// PUT /api/categories/:id
// Permite cambiar nombre y/o categoría padre
async function updateCategory(req, res) {
  try {
    const { id } = req.params;
    // hidden: oculta los productos de esta categoría del listado general del catálogo
    const { name, parentId, hidden } = req.body;

    if (!name) {
      return res.status(400).json({ error: "El nombre es requerido" });
    }

    // Antes:
    //   if (parentId && parseInt(parentId) === parseInt(id)) → "no puede ser su propio padre"
    //   if (parent.parentId !== null)                        → "No se puede anidar más de un nivel"
    //
    // Con el tope de dos niveles, prohibir "ser su propio padre" alcanzaba: el padre siempre tenía
    // que ser una raíz, así que no había forma de armar un ciclo más largo. Sin tope sí la hay
    // (poner A bajo B y después B bajo A), y a partir de ese momento CUALQUIER recorrido recursivo
    // —armar el árbol, juntar descendientes, armar el breadcrumb— queda girando para siempre y
    // cuelga el request. wouldCreateCycle() sube por toda la cadena de ancestros del padre
    // propuesto y rechaza el movimiento antes de escribir; también cubre el caso "su propio padre".
    if (parentId) {
      const parent = await prisma.category.findUnique({ where: { id: parseInt(parentId) } });
      if (!parent) {
        return res.status(400).json({ error: "La categoría padre no existe" });
      }
      if (await wouldCreateCycle(prisma, parseInt(id), parseInt(parentId))) {
        return res.status(400).json({
          error: "No se puede mover una categoría dentro de sí misma o de una de sus subcategorías",
        });
      }
    }

    const slug = toSlug(name);

    const category = await prisma.category.update({
      where: { id: parseInt(id) },
      data: {
        name,
        slug,
        // parentId: null elimina el padre (convierte en categoría raíz); número asigna padre
        parentId: parentId ? parseInt(parentId) : null,
        // Solo se toca si vino en el body (undefined = no modificar)
        ...(hidden !== undefined ? { hidden: hidden === true || hidden === "true" } : {}),
        ...cardFields(req.body, true),
        // Solo se toca si vino en el body (undefined = no modificar); null borra la regla
        ...(req.body.rule !== undefined ? { rule: normalizeRule(req.body.rule) ?? Prisma.DbNull } : {}),
      },
    });

    res.json(category);
  } catch (err) {
    if (err.code === "P2002") {
      return res.status(400).json({ error: "Ya existe una categoría con ese nombre" });
    }
    console.error("updateCategory error:", err);
    res.status(500).json({ error: "Error al actualizar la categoría" });
  }
}

// DELETE /api/categories/:id
async function deleteCategory(req, res) {
  try {
    const { id } = req.params;

    // Verificar que no tenga productos asociados.
    // Antes: where: { categoryId: parseInt(id) } — pero Product ya NO tiene categoryId (se migró a la
    // relación M2M categories[]), así que esa query tiraba error de Prisma → 500 al borrar CUALQUIER
    // categoría. Ahora se cuenta por la relación M2M.
    const count = await prisma.product.count({ where: { categories: { some: { id: parseInt(id) } } } });
    if (count > 0) {
      return res.status(400).json({
        error: `No se puede eliminar: tiene ${count} producto(s) asociado(s). Primero reasigna o elimina los productos.`,
      });
    }

    // Verificar que no tenga subcategorías
    const childCount = await prisma.category.count({ where: { parentId: parseInt(id) } });
    if (childCount > 0) {
      return res.status(400).json({
        error: `No se puede eliminar: tiene ${childCount} subcategoría(s). Primero elimínalas.`,
      });
    }

    await prisma.category.delete({ where: { id: parseInt(id) } });

    res.json({ message: "Categoría eliminada" });
  } catch (err) {
    console.error("deleteCategory error:", err);
    res.status(500).json({ error: "Error al eliminar la categoría" });
  }
}

// GET /api/categories/rule-matches/:productId — Admin: categorías con regla en las que cae ese
// producto AHORA. La regla no se guarda en el producto (se evalúa al consultar), así que la ficha
// no la tenía tildada y parecía que el producto no estaba en esa categoría. Esto le permite a la
// ficha mostrarla como "automática" sin asignarla a mano.
async function getRuleMatchesForProduct(req, res) {
  try {
    const productId = parseInt(req.params.productId);
    const product = await prisma.product.findUnique({ where: { id: productId }, select: { visibility: true } });
    if (!product) return res.status(404).json({ error: "Producto no encontrado" });

    // Las reglas de oferta y de precio miran otro precio según el tipo de cliente: se evalúa con
    // cada público al que se le vende el producto y alcanza con que cumpla en uno.
    const publicos = product.visibility === "MAYORISTA" ? ["MAYORISTA"]
      : product.visibility === "MINORISTA" ? ["MINORISTA"]
      : ["MINORISTA", "MAYORISTA"];

    const conRegla = (await prisma.category.findMany({ select: { id: true, name: true, rule: true } })).filter((c) => c.rule);
    const matches = [];
    for (const cat of conRegla) {
      for (const visibleFor of publicos) {
        const ids = await ruleProductIds(prisma, cat.rule, { visibleFor });
        if (ids.includes(productId)) {
          matches.push({ id: cat.id, name: cat.name, description: describeRule(cat.rule) });
          break;
        }
      }
    }
    res.json(matches);
  } catch (err) {
    console.error("getRuleMatchesForProduct error:", err);
    res.status(500).json({ error: "Error al calcular las categorías automáticas" });
  }
}

module.exports = { getCategories, createCategory, updateCategory, deleteCategory, getRuleMatchesForProduct };
