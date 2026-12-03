# Catálogo de mayoristas en la tienda — primera etapa

El panel permite consultar Jorgito/Impotekno y crear un borrador en el publicador, con foto real,
código de origen y costo. La lectura del sitio del proveedor sigue en Trastienda durante esta etapa.
El acceso está en **Productos → Catálogo de mayoristas** y **Publicar producto → Desde un mayorista**.
El menú Productos queda abierto durante el recorrido. Los accesos superiores permiten alternar entre
productos, fichas y mayoristas; el catálogo ofrece tarjetas o lista y paginación arriba y abajo.
Al abrir una ficha desde el catálogo, **Volver al catálogo de mayoristas** conserva la búsqueda, los
filtros, la página y la vista elegida. En celular, tocar una opción cierra el menú lateral.

## Qué hace

- Lee `GET /internal/suppliers/impotekno` de Trastienda por la red interna, usando la misma configuración
  `ML_PUBLICADOR_URL`, `ML_PUBLICADOR_HOST` y `ML_PUBLICADOR_KEY` que el acceso compartido de ML.
- Sólo admins con permiso Productos pueden consultar el catálogo o crear fichas. Las respuestas no se cachean.
- Muestra la última lectura correcta, buscador, rubros, fichas existentes, lista, costo con descuento y precio
  sugerido para ML. Actualizar lista vuelve a consultar lo guardado; no adelanta las lecturas de las 8 y 16.
- Una lectura fallida, ausente o de más de 24 horas se avisa y bloquea nuevas importaciones. Se pueden abrir
  las fichas que ya existen. Cada importación vuelve a comprobar la disponibilidad del producto.
- Crea una ficha y su foto en una transacción. Descarga sólo imágenes HTTPS de `impotekno.com/fotos/`, sin
  redirecciones, con tiempo y tamaño limitados; las limpia con el mismo procesamiento del publicador y las
  guarda en Cloudinary. Una descarga fallida no deja una ficha vacía. Un fallo de base retira la foto subida.
- Conserva `data.source` (proveedor, código, lista, costo y fecha de lectura) aunque se edite la ficha. Esa
  información no se envía al comprador ni a ML. Mantiene los códigos `IMP-…`; los códigos que se normalizan
  agregan una huella para evitar colisiones. Repetir la importación abre la ficha sin sobreescribirla.
- Asigna el proveedor **Jorgito (Impotekno)** (lo crea si no existe con ese nombre). El proveedor de compras
  se puede corregir desde la ficha; el origen del catálogo se conserva por separado.
- Deja stock **0**, datos/fotos/paquete/stock sin verificar, marca y modelo pendientes, precios de la web
  pendientes y visibilidad de la web apagada. Propone el precio de ML y un día de preparación. La persona
  revisa y publica por el flujo existente. No usa IA al importar ni estima características o medidas.
- Límite de 60 solicitudes de creación por hora por admin. La unicidad del SKU y una transacción protegen
  también de pedidos simultáneos; un doble clic en el mismo proceso comparte el trabajo.

## Puesta en marcha

1. Actualizar primero `igwt-publicador-ml` con el endpoint privado del catálogo. No necesita migración.
2. Verificar que `/internal/suppliers/impotekno` responde 404 desde internet y que la tienda puede leerlo
   por la red interna. No mostrar la clave ni descargar catálogos internos como archivos públicos.
3. Actualizar backend y frontend de la tienda. **Sin migración de base y sin variables nuevas** si el acceso
   compartido ya funciona. Respetar las operaciones en curso y el trabajo de las otras sesiones al desplegar.
4. Abrir el catálogo desde una cuenta con permiso Productos y revisar fecha y cantidades. Crear una ficha
   de un producto elegido por el dueño y comprobar foto/costo. Crear la ficha no publica ni cambia stock.

Si sólo se actualiza la tienda, se muestra que falta habilitar el catálogo hasta actualizar Trastienda.
El publicador normal sigue funcionando. Volver a una versión anterior de la tienda requiere una versión que
acepte `data.source` o dejar sin editar las fichas importadas: el validador anterior rechaza campos desconocidos.

## Lo que sigue

La pausa, reposición y actualización de precios del proveedor todavía pertenecen al panel anterior. Las fichas
creadas aquí **no** se agregan a `supplier_links`. Antes de trasladar esas funciones hay que separar stock propio
y disponibilidad del mayorista y definir un único responsable de actualizar web/ML. Luego se prueba una venta,
un faltante y una reposición con un producto autorizado. Trastienda sigue prestando el acceso de ML.

## Verificación

- `backend/test/publicadorMayoristas.test.js`: precios, importación, permisos reales de rutas, doble clic,
  reintento, lecturas viejas/fallidas, producto desaparecido, origen inalterable, fotos inválidas o grandes,
  errores de subida/base, carrera entre procesos y límite de la respuesta interna.
- Regresión: `publicadorPublish`, `publicadorRules`, `publicadorLector`, `mlAccount`.
- En Trastienda: pruebas de proveedores y del token interno; catálogo sólo de lectura y con autenticación.
- Pantalla probada con datos ficticios en Edge: buscar, paginar, crear, abrir existente, doble clic, error de
  descarga/reintento, lectura vieja, caída al actualizar, escritorio y celular sin desborde.
- Navegación: sección Productos activa, submenú único, vistas de tarjetas/lista, regreso desde una ficha
  conservando filtros y página, acceso a Mis fichas y apertura/cierre del menú en celular.
