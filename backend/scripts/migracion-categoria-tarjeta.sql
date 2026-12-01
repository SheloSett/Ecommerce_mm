-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: elegir con qué tarjeta se ven los productos de una categoría (categories.productHighlight)
-- Fecha: 2026-12-01
--
-- Qué hace (aditivo): agrega la columna productHighlight ('uniqueDeal' | 'hotSeller' | 'onSale' |
-- 'featured' | NULL) y copia lo que ya estaba marcado con el tilde anterior (uniqueDeal = true →
-- 'uniqueDeal', o sea "Oportunidades unicas!!" sigue igual). No borra nada: la columna vieja la borra
-- migracion-categoria-tarjeta-limpieza.sql, DESPUÉS del rebuild (el backend viejo todavía la lee).
--
-- Requiere migracion-categoria-oportunidad-unica.sql ya aplicada. Correrla ANTES del rebuild.
-- Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-categoria-tarjeta.sql
--
-- Es idempotente (IF NOT EXISTS; el UPDATE solo toca las que todavía no tienen tarjeta elegida).
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "productHighlight" TEXT;

UPDATE "categories" SET "productHighlight" = 'uniqueDeal'
WHERE "uniqueDeal" = true AND "productHighlight" IS NULL;
