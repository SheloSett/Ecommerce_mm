-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: borra categories.uniqueDeal (el tilde de unas horas del 01/12/2026, reemplazado por
-- categories.productHighlight)
-- Fecha: 2026-12-01
--
-- Correrla DESPUÉS de migracion-categoria-tarjeta.sql y DESPUÉS del rebuild: el backend nuevo ya no lee
-- esta columna, el viejo sí (borrarla antes rompe el listado de productos mientras se arma la imagen).
-- Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-categoria-tarjeta-limpieza.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- Es idempotente (IF EXISTS).
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "categories" DROP COLUMN IF EXISTS "uniqueDeal";
