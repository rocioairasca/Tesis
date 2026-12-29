-- PRECIOS-01A: precios de referencia por producto (append-only, versionados por supersedes_id).
-- Separado de stock_batch_valuations (costo real de partida) y de products.price (legacy, ignorado).
--
-- Aditiva: no modifica ni reescribe tablas existentes. No hace backfill.
-- Requiere: companies, users, products. Aplicar ANTES de 20261229_planning_products_price.sql.
-- NO aplicada en ningun entorno: revisar y aplicar con el procedimiento normal de migraciones.
--
-- Acceso: SOLO el rol de conexion del backend (postgres, conexion directa). Se revoca todo a
-- PUBLIC, anon, authenticated y service_role; RLS habilitada sin policies como segunda barrera.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path=public,pg_catalog;

DO $$ BEGIN
  IF to_regclass('public.companies') IS NULL OR to_regclass('public.users') IS NULL
     OR to_regclass('public.products') IS NULL THEN
    RAISE EXCEPTION 'PRECIOS-01A requires companies, users and products';
  END IF;
END $$;

CREATE TABLE product_price_references (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  product_id     uuid NOT NULL REFERENCES products(id)  ON DELETE RESTRICT,
  unit_price     numeric(20,6) NOT NULL
                 CONSTRAINT product_price_references_price_check
                 CHECK (unit_price >= 0 AND unit_price <> 'NaN'::numeric),
  currency       text NOT NULL CHECK (currency IN ('USD','ARS')),
  unit           text NOT NULL CHECK (length(btrim(unit)) > 0),
  source         text NOT NULL CHECK (source IN ('list','contract','quote','invoice','other')),
  reference_date date NOT NULL,
  condition      text,
  iva_rate       numeric(5,4)
                 CONSTRAINT product_price_references_iva_check
                 CHECK (iva_rate IS NULL OR (iva_rate >= 0 AND iva_rate < 1)),
  notes          text,
  created_by     uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  supersedes_id  uuid,
  CONSTRAINT product_price_references_scope_key UNIQUE (company_id, product_id, id),
  -- La revision reemplazada debe ser de la misma empresa Y del mismo producto.
  -- MATCH SIMPLE: no se evalua cuando supersedes_id es NULL.
  CONSTRAINT product_price_references_supersedes_fkey
    FOREIGN KEY (company_id, product_id, supersedes_id)
    REFERENCES product_price_references (company_id, product_id, id) ON DELETE RESTRICT,
  CONSTRAINT product_price_references_not_self CHECK (supersedes_id IS NULL OR supersedes_id <> id)
);

CREATE INDEX product_price_references_lookup
  ON product_price_references (company_id, product_id, reference_date DESC);

-- Sin revisiones competidoras: una referencia solo puede tener UNA sucesora.
CREATE UNIQUE INDEX product_price_references_single_successor
  ON product_price_references (supersedes_id) WHERE supersedes_id IS NOT NULL;

-- Producto y autor deben pertenecer a la empresa de la fila (products.company_id es nullable
-- y no tiene UNIQUE(company_id,id), por eso se valida por trigger, con lock de clave).
CREATE FUNCTION product_price_references_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_catalog AS $$
BEGIN
  PERFORM 1 FROM products WHERE id=NEW.product_id AND company_id=NEW.company_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Price reference product does not belong to the company' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM users WHERE id=NEW.created_by AND company_id=NEW.company_id AND enabled=true FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Price reference author must be an enabled user of the company' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER product_price_references_guard_trg
  BEFORE INSERT ON product_price_references
  FOR EACH ROW EXECUTE FUNCTION product_price_references_guard();

-- Append-only: las correcciones se hacen con una nueva fila que referencia supersedes_id.
CREATE FUNCTION product_price_references_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'product_price_references is append-only' USING ERRCODE='23514';
END $$;

CREATE TRIGGER product_price_references_no_change_trg
  BEFORE UPDATE OR DELETE ON product_price_references
  FOR EACH ROW EXECUTE FUNCTION product_price_references_immutable();
CREATE TRIGGER product_price_references_no_truncate_trg
  BEFORE TRUNCATE ON product_price_references
  FOR EACH STATEMENT EXECUTE FUNCTION product_price_references_immutable();

ALTER TABLE product_price_references ENABLE ROW LEVEL SECURITY;

-- El backend usa conexion directa como postgres (owner): no necesita grants para los roles de la API.
-- Se revoca tambien a service_role (Supabase le concede ALL por defecto).
REVOKE ALL ON product_price_references FROM PUBLIC;
REVOKE ALL ON FUNCTION product_price_references_guard(), product_price_references_immutable() FROM PUBLIC;
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE format('REVOKE ALL ON public.product_price_references FROM %I', role_name);
    EXECUTE format('REVOKE ALL ON FUNCTION public.product_price_references_guard(), public.product_price_references_immutable() FROM %I', role_name);
  END LOOP;
END $$;

COMMIT;
