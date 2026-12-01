-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: el publicador adentro de la tienda (pub_fichas, pub_fotos)
-- Fecha: 2026-12-01
--
-- Qué hace (100 % aditivo, no borra ni modifica datos existentes): crea las fichas del publicador (un producto
-- en preparación para Mercado Libre y la web) y sus fotos. Ver backend/src/services/publicador/.
--
-- Correrla ANTES de desplegar el backend que la usa. Desde ~/Ecommerce_mm en el VPS:
--   docker exec -i igwtstore_db psql -U ecommerce_user -d ecommerce_db \
--     --single-transaction -v ON_ERROR_STOP=1 < backend/scripts/migracion-publicador.sql
--
-- Después, el paso 0 de DEPLOY.md (prisma migrate diff) tiene que dar "-- This is an empty migration."
-- Es idempotente (IF NOT EXISTS en todo).
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS "pub_fichas" (
    "id" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "state" TEXT NOT NULL DEFAULT 'draft',
    "result" JSONB,
    "productId" INTEGER,
    "createdBy" TEXT,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "pub_fichas_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "pub_fichas_sku_key" ON "pub_fichas"("sku");
CREATE INDEX IF NOT EXISTS "pub_fichas_state_idx" ON "pub_fichas"("state");
CREATE INDEX IF NOT EXISTS "pub_fichas_updatedAt_idx" ON "pub_fichas"("updatedAt");

CREATE TABLE IF NOT EXISTS "pub_fotos" (
    "id" TEXT NOT NULL,
    "fichaId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pub_fotos_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "pub_fotos_fichaId_position_idx" ON "pub_fotos"("fichaId", "position");
DO $$ BEGIN
  ALTER TABLE "pub_fotos" ADD CONSTRAINT "pub_fotos_fichaId_fkey" FOREIGN KEY ("fichaId") REFERENCES "pub_fichas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
