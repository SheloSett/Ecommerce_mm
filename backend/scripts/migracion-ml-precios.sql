-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: precio de las publicaciones de Mercado Libre (ml_listings.price / currency)
-- Fecha: 2026-11-30
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): agrega el precio y la moneda de cada
-- publicación, para verlos en Productos → Mercado Libre (el dueño: "no veo foto ni precio ni stock").
-- Se completan al tocar "Traer publicaciones".
--
-- Requiere migracion-mercadolibre.sql ya aplicada. Correrla ANTES de desplegar el backend que la usa
-- (sin las columnas, "Traer publicaciones" falla). Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-ml-precios.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- Es idempotente (IF NOT EXISTS).
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "ml_listings" ADD COLUMN IF NOT EXISTS "price" DOUBLE PRECISION;
ALTER TABLE "ml_listings" ADD COLUMN IF NOT EXISTS "currency" TEXT;
