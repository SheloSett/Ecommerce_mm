-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: impuestos y envío Flex en «lo que te deja» cada venta de Mercado Libre
-- Fecha: 2026-12-11
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): agrega a ml_sales lo que descuenta Mercado
-- Pago (impuestos y retenciones) y lo que entra por el envío en Flex. Vacío = todavía no se sabe: el backend lo
-- trae solo, de a poco, también para las ventas viejas. Ver backend/src/services/ml/mlSales.js.
--
-- Correrla ANTES de desplegar el backend que la usa. Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-ml-impuestos.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE "ml_sales" ADD COLUMN IF NOT EXISTS "taxes" DOUBLE PRECISION;
ALTER TABLE "ml_sales" ADD COLUMN IF NOT EXISTS "taxesAt" TIMESTAMP(3);
ALTER TABLE "ml_sales" ADD COLUMN IF NOT EXISTS "money" JSONB;
