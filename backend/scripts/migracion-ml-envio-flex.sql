-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: gasto de la moto en las ventas Flex de Mercado Libre
-- Fecha: 2026-12-14
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): agrega a ml_sales el gasto del envío en moto de
-- una venta Flex (zona y precio de Configuración → Envíos, guardado el día que se calcula). Vacío = todavía no se
-- calculó: el backend lo hace solo, también para las ventas viejas. Ver backend/src/services/ml/mlFlexDelivery.js.
--
-- Correrla ANTES de desplegar el backend que la usa. Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-ml-envio-flex.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "ml_sales" ADD COLUMN IF NOT EXISTS "delivery" JSONB;
