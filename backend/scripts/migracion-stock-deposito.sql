-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: productos que "se consiguen del proveedor" (stock del depósito + ∞)
-- Fecha: 2026-12-10
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): agrega la columna depotBuffer a productos
-- y variantes. Vacía (null) = todo sigue como hoy. Ver backend/src/utils/depotStock.js.
--
-- Correrla ANTES de desplegar el backend que la usa. Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-stock-deposito.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "depotBuffer" INTEGER;
ALTER TABLE "product_variants" ADD COLUMN IF NOT EXISTS "depotBuffer" INTEGER;
