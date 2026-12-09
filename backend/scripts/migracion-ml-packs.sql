-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: publicaciones de Mercado Libre que son un pack (ml_pools.unitsPerSale, ml_pools.assorted)
-- Fecha: 2026-12-09
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): agrega al vínculo de una publicación
-- cuántas unidades del producto de la web son una venta (1 por defecto) y si se entrega surtido.
-- Ver backend/src/services/ml/mlPools.js.
--
-- Correrla ANTES de desplegar el backend que la usa. Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-ml-packs.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "ml_pools" ADD COLUMN IF NOT EXISTS "unitsPerSale" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "ml_pools" ADD COLUMN IF NOT EXISTS "assorted" BOOLEAN NOT NULL DEFAULT false;
