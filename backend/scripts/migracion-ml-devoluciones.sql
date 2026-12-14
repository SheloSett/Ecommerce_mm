-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: devoluciones de las ventas de Mercado Libre
-- Fecha: 2026-12-14
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): agrega a ml_sales lo que dice Mercado Libre de la
-- devolución de una venta cancelada después de salir (el envío de vuelta, cuántas vuelven, lo que costó) y lo que se
-- contestó en «¿Llegó bien?». Vacío = todavía no se leyó: el backend lo lee solo, también para las ventas viejas.
-- Ver backend/src/services/ml/mlReturns.js.
--
-- Correrla ANTES de desplegar el backend que la usa. Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-ml-devoluciones.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "ml_sales" ADD COLUMN IF NOT EXISTS "returnInfo" JSONB;
