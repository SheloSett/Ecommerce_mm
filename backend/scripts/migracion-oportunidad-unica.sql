-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: tilde "🔥 Oportunidad única" en la ficha del producto (products.uniqueDeal)
-- Fecha: 2026-12-01
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): agrega una columna booleana que
-- arranca en false para todos los productos. Con el tilde prendido, la tarjeta del producto en la tienda
-- se ve en negro y rojo con fuego.
--
-- Correrla ANTES de desplegar el backend que la usa (sin la columna, el listado de productos falla).
-- Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-oportunidad-unica.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- Es idempotente (IF NOT EXISTS).
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "uniqueDeal" BOOLEAN NOT NULL DEFAULT false;
