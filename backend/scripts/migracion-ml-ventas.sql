-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: ventas de Mercado Libre en el panel (ml_sales)
-- Fecha: 2026-12-07
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): crea la tabla donde se guardan las ventas
-- de Mercado Libre que se muestran en Órdenes. Ver backend/src/services/ml/mlSales.js.
--
-- Correrla ANTES de desplegar el backend que la usa. Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-ml-ventas.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "ml_sales" (
    "id" SERIAL NOT NULL,
    "orderId" TEXT NOT NULL,
    "packId" TEXT,
    "status" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL,
    "dateClosed" TIMESTAMP(3),
    "lastUpdated" TIMESTAMP(3),
    "buyerId" TEXT,
    "buyerNickname" TEXT,
    "buyerName" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'ARS',
    "total" DOUBLE PRECISION NOT NULL,
    "paid" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "saleFee" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "shippingCost" DOUBLE PRECISION,
    "shippingId" TEXT,
    "items" JSONB NOT NULL,
    "payments" JSONB,
    "shipping" JSONB,
    "billing" JSONB,
    "detailsAt" TIMESTAMP(3),
    "detailsError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ml_sales_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ml_sales_orderId_key" ON "ml_sales"("orderId");
CREATE INDEX IF NOT EXISTS "ml_sales_dateCreated_idx" ON "ml_sales"("dateCreated");
