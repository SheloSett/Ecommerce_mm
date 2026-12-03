# Stock central, Mercado Libre y ARCA: lo que falta y las dudas

## Estado al 30/11/2026 (leer primero; lo de abajo es la historia)

Decisión del dueño (30/11): pasar **todo el publicador** (trastienda.igwtstore.com.ar, repo igwt-publicador-ml)
a la tienda, de a un paso por vez y avisándole antes de cada despliegue. Orden:

1. [x] **Stock central** en producción (30/11, migracion-stock-movimientos.sql). Probado en la web con una venta
       manual: el historial anota venta y carga a mano con quién. Arreglado ese día: eliminar un pedido devuelve
       el stock (AVANCES 236).
2. [~] **Mercado Libre** en producción (30/11, migracion-mercadolibre.sql + migracion-ml-precios.sql). Conexión
       prestada por trastienda (`ML_TOKEN_SOURCE=publicador`; clave compartida `IGWT_INTERNAL_KEY` /
       `ML_PUBLICADOR_KEY` ya cargada en los dos `.env` del VPS; `/internal/*` da 404 desde internet, comprobado).
       Cuenta **conectada**, modo **Apagado**. Traídas 875 publicaciones (136 activas; 19 de ellas con variaciones
       del formato viejo). Revisión de seguridad (nada grave) y de errores (8 arreglados, AVANCES 240) antes de salir.
   - [ ] Vincular las publicaciones activas con sus productos (Productos → 🤝 Mercado Libre). Ofrecido: botón
         "Vincular todas las que coinciden por SKU" (el dueño todavía no contestó).
   - [ ] Modo **Observar** unos días (Configuración → Mercado Libre) y revisar la bitácora con el dueño.
   - [ ] **Activo**: primero una publicación de prueba barata, después el resto.
   - [ ] Las 19 con variaciones del formato viejo: escribirles el stock mandando TODAS las variaciones (un PUT
         que omite una la borra) y probarlo con una publicación de prueba.
   - [ ] Traspasar un vínculo cuando Mercado Libre pasa la publicación a otro grupo.
3. [ ] Publicar en la web y en ML a la vez (si ya está en ML, vincular en vez de publicar) + alta desde fotos con IA.
4. [ ] Preguntas de ML con respuesta sugerida por IA.
5. [ ] Avisos de ventas, reclamos y mensajes.
6. [~] Proveedores (Jorgito): preparada la primera etapa de [catálogo a ficha](catalogo-mayoristas.md) (03/12).
       Reutiliza la lectura de Trastienda; no automatiza stock ni publica. Pendientes: despliegue, prueba real
       autorizada, seguimiento coordinado con stock central, comparar precios, tendencias y tablero.
7. [ ] Apagar trastienda (la tienda se queda con la conexión de ML y los respaldos).

Dónde se trabaja: desde el 30/11 la rama `mercadolibre-stock` está en `main` (desplegada). Seguir sobre main
(en esta PC, el worktree `.claude/worktrees/mercadolibre-stock`, subiendo con `git push origin HEAD:main`,
porque en la carpeta principal suele haber otra sesión trabajando). Trastienda se actualiza en el VPS con
`cd /srv/igwt-equipo && git pull --ff-only && docker compose --project-directory /srv/igwt-equipo -f deploy/compose.vps.yaml up -d --build`.
Sus tests corren en Windows con un `fcntl.py` falso en PYTHONPATH y `PYTHONUTF8=1` (3 tests de permisos y
respaldo fallan solo en Windows, también en su main).

Actualizado el 25/11/2026. Plan aprobado: [plan.md](plan.md) (copia del plan de esa sesión).
El avance real es el `git log` de cada rama. Las tres ramas están en GitHub desde el 11/11/2026, **sin
desplegar**: el dueño dijo "todavía no" y quiere seguir desde otra computadora, con una guía para probar
y vincular (https://claude.ai/artifact/QR2smbHsBBskC6EPjKfeKC, privada). Estas notas se borran cuando
las tres etapas estén en producción.

## Dónde está cada cosa

| Rama | Carpeta (worktree) | Estado |
|---|---|---|
| `stock-central` (Etapa 0) | `Ecommerce_mm\.claude\worktrees\stock-central` | Terminada, revisada (código y seguridad), probada en el navegador. Esperando el OK para desplegar. |
| `mercadolibre-stock` (Etapa 1) | `Ecommerce_mm\.claude\worktrees\mercadolibre-stock` | Programada y revisada; arreglados los 8 hallazgos. Sale de stock-central. Falta probar contra Mercado Libre de verdad. |
| `facturacion-arca` (Etapa 2) | `Ecommerce_mm\.claude\worktrees\facturacion-arca` | Pasos 2.1 (documento del checkout) y 2.2 (cuentas puras) hechos. Sale de stock-central. |

En otra computadora: `git fetch` y un worktree por rama (`git worktree add .claude/worktrees/<rama> <rama>`),
con `npm ci` en `backend` y `frontend`.

Pruebas: `npm test` desde `backend` y desde `frontend`, también con Node 22 (es la versión del build de
Docker: un test puede pasar con Node 24 y frenar el deploy). Además se probó a mano, fuera de `npm test`:
50 ventas simultáneas y transacciones cruzadas contra un Postgres de verdad, el motor de Mercado Libre
completo contra un Postgres de verdad con un Mercado Libre simulado (`backend/test/helpers/fakeMl.js`), y
las pantallas en Edge. Esos scripts quedaron en la computadora donde se hicieron.

## Lo que falta

### Etapa 0 (stock central)
- [ ] OK del dueño para mergear a main y desplegar. Antes del rebuild: `migracion-stock-movimientos.sql` (ver DEPLOY.md). Black Friday es el 27/11: si sale, que sea con varios días de margen.
- [ ] Después del deploy: mirar el historial de stock de un producto con ventas reales y que el panel no avise "falta la tabla".
- [ ] En `auditoria-igwt-pendientes.md`, marcar M14 como hecho cuando se despliegue.
- [ ] Queda como estaba (anotado en AVANCES 198): cambiar el VALOR de un atributo (Rojo → Bordó) recrea la variante con stock 0. Arreglo posible: acción "renombrar valor" en el editor de variantes.

### Etapa 1 (Mercado Libre)
Trámites del dueño (te guío cuando lo pida):
- [ ] Crear la aplicación NUEVA de la tienda en developers.mercadolibre.com.ar (no la del publicador). Dirección de vuelta: `https://igwtstore.com.ar/admin/mercadolibre/conectar`. Avisos: `https://igwtstore.com.ar/api/ml/webhook/<ML_WEBHOOK_TOKEN>`, tópico `items` (y `stock_locations` si lo ofrece). Permisos: lectura, escritura, acceso sin conexión. PKCE activado.
- [ ] Una publicación de prueba barata y pausada.
Servidor:
- [ ] Variables en `backend/.env` del VPS: `SECRETS_KEY` (guardarla también fuera del VPS), `ML_SYNC_ENABLED=1`, `ML_APP_ID`, `ML_CLIENT_SECRET`, `ML_REDIRECT_URI`, `ML_WEBHOOK_TOKEN`, `ML_EXPECTED_USER_ID` (el de IGWTSTORE: 419831750, sale de `igwt-publicador-ml/equipo/gateway.py`).
- [ ] Deploy (necesita la Etapa 0 en producción) + `migracion-mercadolibre.sql` antes del rebuild.
Puesta en marcha (DEPLOY.md, "Mercado Libre: stock compartido"):
- [ ] Conectar → Traer publicaciones → Vincular (no cambia nada) → modo **Observar** varios días → **Activo** con la publicación de prueba → un producto real de poco movimiento → el resto.
Código que quedó para después:
- [ ] Variaciones del modelo viejo: hoy se observan pero no se activan ni se escriben (un PUT con `variations` borra las que no van en la lista). Habilitar mandando TODOS los ids y probándolo con una publicación de prueba con variaciones. Ver primero si quedan publicaciones así.
- [ ] Avisar en el editor de variantes antes de regenerar las de un producto vinculado (hoy el motor lo detecta después: vínculo ROTO, nunca manda 0).
- [ ] Etiqueta "ML" en Productos para los vinculados.
- [ ] Si en Observar se ve que los vendidos suben tarde (al pagarse), llevar la cuenta de las "bajas sin venta" para no descontar dos veces cuando hay una escritura en el medio (o el libro de órdenes del plan, `ml_orders`).
- [ ] Ajustar `settleMs` (20 s), `staleMs` (2 min) y `maxWaitMs` (5 min) con lo que muestre la bitácora (`services/ml/mlRules.js`, DEFAULTS).

### Etapa 2 (ARCA)
- [ ] 2.3 Acceso a ARCA (WSAA con node-forge, transporte con ECDHE, configuración) en homologación. `secretBox` ya está en la rama.
- [ ] 2.4 Emisión y reconciliación · 2.5 PDF con QR y mail · 2.6 bloqueo del pedido facturado (`orders.arcaLockedAt` ya está en la migración) · 2.7 nota de crédito · 2.8 producción.
- [ ] Trámites del dueño: WSASS (homologación) con la clave fiscal de UNA PERSONA; punto de venta NUEVO para web services; certificado de producción; datos (CUIT y razón social exactos, nombre de fantasía, domicilio, IIBB, inicio de actividades, CUIT de quien prueba).
- [ ] El arreglo del documento en el checkout (rama facturacion-arca, commit "el documento del cliente ya no se pierde") podría salir antes, solo, con `migracion-arca.sql` (hoy solo agrega 3 columnas a orders).

### Etiquetas de la moto
- [ ] Falta el nombre o la página de la mensajería, y si tiene API o carga masiva (Excel). Imprimen en térmica 10x15. Ver el final del plan.

## Dudas

Mercado Libre (comprobar en Observar o con la publicación de prueba antes de Activo):
- ¿`sold_quantity` es exacto con el token del vendedor y se mueve junto con el stock? ¿Cuándo sube: al crear la orden o al pagarse? (Todo el cierre de cuentas después de escribir depende de esto.)
- ¿La respuesta del PUT trae el número nuevo? (Si no, cada escritura queda "sin confirmar" hasta la lectura siguiente: anda, pero más lento.)
- ¿Cuánto tarda Mercado Libre en mostrar el número escrito? ¿Puede dar una lectura vieja más de 2 minutos?
- ¿Mercado Libre deja crear una segunda aplicación para la misma cuenta? ¿Tiene PKCE?
- ¿Llegan los avisos pasando por Cloudflare? Si no, usar `igwtstore.82-25-74-242.sslip.io`.
- ¿Qué hace el stock de Mercado Libre cuando se cancela una venta (antes y después del despacho)?
- ¿Con stock 0 se pausa sola y con más de 0 se reactiva sola?
- ¿Las dos aplicaciones (tienda y publicador) comparten el límite de pedidos? (La documentación dice que el límite es por aplicación.)
- ¿Quedan publicaciones con variaciones del modelo viejo?

ARCA (para el contador):
- Envío: ¿IVA 21 %, prorrateado o no gravado? (El código asume 21 % contenido, configurable.)
- Ítems cargados a mano sin producto: ¿21 %? (Asumido.)
- ¿Habilitados para factura A común? ¿Clientes con factura de crédito MiPyME? ¿Son agentes de percepción? (Asumido que no.)
- Tope para facturar a consumidor final sin documento (el código usa $10.000.000, de fuentes secundarias).
- Un mayorista que pagó sin pedir factura y después la pide: ¿mismo total con el IVA adentro?
- Sin verificar en el manual: si ARCA redondea base × alícuota antes de comparar con el IVA; la forma real de las respuestas FEParamGet; el código 602 en FECompConsultar.

Del dueño:
- ¿Cuándo sale la Etapa 0? (Dijo "todavía no" el 11/11.)
- ¿Sale antes, solo, el arreglo del documento del checkout?

## 25/11/2026: el publicador adentro de la web, por partes (rama mercadolibre-stock, sin desplegar)
Pedido del dueño (24/11): stock vinculado entre los dos, saber qué productos de la página no están en Mercado
Libre (aunque estén con otro nombre) y un botón para publicarlos, con la IA. Decisiones: el precio de Mercado Libre
se pregunta cada vez (suele ser más caro por la comisión: mostrarla); publican los admins con permiso de Productos.
- [x] 1. Una sola conexión (e680cbf): con `ML_TOKEN_SOURCE=publicador` la tienda le pide el acceso al publicador
  (`GET /internal/ml-token`, rama `tienda-token` del publicador, commit 17646f5, sin subir). Para desplegar: en el
  publicador `IGWT_INTERNAL_KEY` (32+ caracteres) y `respond /internal/* 404` en `/srv/proxy/sites/igwt-equipo.caddy`;
  en la tienda `ML_SYNC_ENABLED=1`, `ML_TOKEN_SOURCE=publicador`, `ML_PUBLICADOR_HOST`, `ML_PUBLICADOR_KEY` (la misma
  clave), `ML_EXPECTED_USER_ID=419831750`.
- [x] 2. Pestaña "En la página y no en Mercado Libre" (AVANCES 238): candidatos por SKU, título y "Buscar parecidos
  con IA" (Claude, `ANTHROPIC_API_KEY` que ya está; `ML_AI_MODEL` opcional). Tabla nueva `ml_product_notes` dentro
  de `migracion-mercadolibre.sql`.
- [ ] Probar "Buscar parecidos con IA" y "Publicar" contra la IA y Mercado Libre de verdad (todo lo probado fue simulado): publicar primero un producto barato, revisar la publicación en Mercado Libre y borrarla si algo no quedó bien. El borrador con IA puede tardar cerca de un minuto: si Cloudflare corta a los 100 s, pasarlo a segundo plano como la búsqueda. Costo
  estimado: menos de US$ 1 cada 300 productos.
- [x] 3. Botón "Publicar en Mercado Libre" con la IA (AVANCES 239). Lo que quedó para después: fotos distintas por color (hoy van las mismas fotos del producto en todas), un precio distinto por color, variantes de dos características (color y talle), y el costo de envío que cobra Mercado Libre. Antes: categoría (domain_discovery), atributos obligatorios, título
  con family_name, descripción con el membrete y el pie de siempre, precio preguntado cada vez mostrando la comisión
  (listing_prices), un color = una publicación, validar antes de publicar, y que quede vinculada sola. Reglas del
  publicador a copiar: gold_special, retiro en persona sin envío gratis, SELLER_SKU sku-código, sin MAIN_COLOR, sin
  emojis, IVA 21 % e impuesto de importación 0 %, medidas del paquete con +2/+2/+1 cm, hasta 10 fotos, R36s nunca
  menos de $119.990.
- [x] Revisión de seguridad y de errores de las tres partes (25/11): arreglado en 0e5a856 (no publicar dos veces la misma variante, buscar el SKU en Mercado Libre antes, respetar el modo Apagado, R36s por nombre, precio con centavos) y en el publicador 128b27f (bloqueo de /internal/ en su Caddyfile).
- [ ] Al desplegar el publicador: comprobar desde afuera que `https://<dominio del panel>/internal/ml-token` dé 404.
- [ ] Para publicar, el modo de Mercado Libre tiene que estar en Observar o Activo (en Apagado no se escribe nada en Mercado Libre ni se activa un vínculo; traer publicaciones y la ventana de Activar sí leen). En Observar queda vinculada y activada, pero el stock se empieza a compartir recién en Activo.
- [x] Antes de mergear a main: revisión de seguridad y de errores de toda la rama (30/11). Seguridad: nada grave. Errores: 8 hallazgos, arreglados (AVANCES 240, test/mlRevision.test.js y mlPublish.test.js).
- [ ] Traspasar un vínculo cuando Mercado Libre pasa la publicación a otro grupo (hoy: desactivar, desvincular, vincular y activar el pozo nuevo a mano; al activarlo las ventas de ML del medio no se descuentan solas).
