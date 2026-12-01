-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: categoría cuyos productos se ven como "🔥 Oportunidad única" (categories.uniqueDeal)
-- Fecha: 2026-12-01
--
-- Qué hace (aditivo): agrega una columna booleana a categories que arranca en false, y la prende en la
-- categoría "Oportunidades unicas!!" (slug oportunidades-unicas), como pidió el dueño: todos sus
-- productos, también los que se agreguen después, se ven con la tarjeta negra y roja con fuego.
-- Se apaga o se prende desde Admin → Categorías.
--
-- Requiere migracion-oportunidad-unica.sql ya aplicada (01/12/2026). Correrla ANTES de desplegar el
-- backend que la usa (sin la columna, el listado de productos falla). Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-categoria-oportunidad-unica.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- Es idempotente (IF NOT EXISTS; el UPDATE deja el mismo resultado si se corre dos veces).
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "uniqueDeal" BOOLEAN NOT NULL DEFAULT false;

UPDATE "categories" SET "uniqueDeal" = true WHERE "slug" = 'oportunidades-unicas';
