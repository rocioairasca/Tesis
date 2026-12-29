-- PRECIOS-01A: campos economicos opcionales en planning_products.
-- Precio de REFERENCIA de planificacion; NO es el costo real ejecutado (eso sigue siendo
-- stock_batch_valuations -> economic_snapshots). No hay backfill: las filas existentes quedan
-- sin precio (unit_price NULL, price_status 'pending') y no se reescriben.
--
-- Requiere: 20261228_product_price_references.sql, 20261104_stock_batch_valuations.sql, planning,
-- planning_products, products. NO aplicada en ningun entorno.
--
-- Garantias:
--   * coherencia precio/moneda/origen/estado (CHECK);
--   * la referencia de precio debe ser de la misma empresa y del mismo producto, y coincidir en
--     precio y moneda (trigger);
--   * 'confirmed' solo con evidencia real: costo de partida confirmado o referencia
--     invoice/contract. Precio manual => 'estimated' siempre;
--   * anon/authenticated no pueden leer ni escribir las columnas economicas por REST
--     (grants a nivel columna + guarda en trigger), sin quitar permisos operativos.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path=public,pg_catalog;

DO $$ BEGIN
  IF to_regclass('public.planning_products') IS NULL OR to_regclass('public.planning') IS NULL
     OR to_regclass('public.product_price_references') IS NULL
     OR to_regclass('public.stock_batch_valuations') IS NULL OR to_regclass('public.stock_batches') IS NULL THEN
    RAISE EXCEPTION 'PRECIOS-01A planning price requires planning, planning_products, product_price_references and stock_batch_valuations';
  END IF;
END $$;

ALTER TABLE planning_products
  ADD COLUMN IF NOT EXISTS unit_price         numeric(20,6),
  ADD COLUMN IF NOT EXISTS price_currency     text,
  ADD COLUMN IF NOT EXISTS price_source       text,
  ADD COLUMN IF NOT EXISTS price_status       text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS price_reference_id uuid;

-- Constraints con nombre; se agregan solo si faltan (migracion re-ejecutable).
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('planning_products_price_reference_id_fkey',
     'FOREIGN KEY (price_reference_id) REFERENCES public.product_price_references(id) ON DELETE RESTRICT'),
    ('planning_products_unit_price_check',
     'CHECK (unit_price IS NULL OR (unit_price >= 0 AND unit_price <> ''NaN''::numeric))'),
    ('planning_products_price_currency_check',
     'CHECK (price_currency IS NULL OR price_currency IN (''USD'',''ARS''))'),
    ('planning_products_price_source_check',
     'CHECK (price_source IS NULL OR price_source IN (''reference'',''batch_cost'',''manual''))'),
    ('planning_products_price_status_check',
     'CHECK (price_status IN (''confirmed'',''estimated'',''pending''))'),
    -- Estado coherente: sin precio => todo vacio y 'pending'; con precio => moneda y origen
    -- obligatorios, estado confirmed/estimated, referencia solo con origen 'reference',
    -- manual siempre 'estimated', batch_cost siempre 'confirmed' (exige partida confirmada: trigger).
    ('planning_products_price_state',
     'CHECK ((unit_price IS NULL AND price_currency IS NULL AND price_source IS NULL
              AND price_reference_id IS NULL AND price_status = ''pending'')
          OR (unit_price IS NOT NULL AND price_currency IS NOT NULL AND price_source IS NOT NULL
              AND price_status IN (''confirmed'',''estimated'')
              AND ((price_source = ''reference'') = (price_reference_id IS NOT NULL))
              AND (price_source <> ''manual'' OR price_status = ''estimated'')
              AND (price_source <> ''batch_cost'' OR price_status = ''confirmed'')))')
  ) AS t(name, def)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid='public.planning_products'::regclass AND conname=c.name) THEN
      EXECUTE format('ALTER TABLE public.planning_products ADD CONSTRAINT %I %s', c.name, c.def);
    END IF;
  END LOOP;
END $$;

-- Validacion de evidencia y aislamiento. Solo se evalua al insertar o al cambiar campos
-- economicos / producto / planning: las filas historicas no se revalidan ni se reescriben.
CREATE OR REPLACE FUNCTION planning_products_price_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_catalog AS $$
DECLARE
  cid uuid;
  ref public.product_price_references%ROWTYPE;
  has_price boolean := NEW.unit_price IS NOT NULL;
  economic_changed boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    economic_changed :=
      (NEW.unit_price, NEW.price_currency, NEW.price_source, NEW.price_status, NEW.price_reference_id)
      IS DISTINCT FROM
      (OLD.unit_price, OLD.price_currency, OLD.price_source, OLD.price_status, OLD.price_reference_id);
    IF NOT economic_changed AND NEW.product_id IS NOT DISTINCT FROM OLD.product_id
       AND NEW.planning_id IS NOT DISTINCT FROM OLD.planning_id THEN
      RETURN NEW;
    END IF;
  ELSE
    economic_changed := has_price OR NEW.price_status <> 'pending'
      OR NEW.price_currency IS NOT NULL OR NEW.price_source IS NOT NULL OR NEW.price_reference_id IS NOT NULL;
  END IF;

  -- Acceso directo por la API de Supabase (REST): sin escritura economica.
  IF economic_changed AND current_user IN ('anon','authenticated') THEN
    RAISE EXCEPTION 'Economic price fields are not writable from the public API' USING ERRCODE='42501';
  END IF;

  IF NOT has_price THEN
    RETURN NEW;  -- la coherencia de "sin precio" la garantiza planning_products_price_state
  END IF;

  SELECT company_id INTO cid FROM planning WHERE id = NEW.planning_id;
  IF cid IS NULL THEN
    RAISE EXCEPTION 'Planning not found for price validation' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM products WHERE id = NEW.product_id AND company_id = cid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Planning product does not belong to the planning company' USING ERRCODE='23514';
  END IF;

  IF NEW.price_source = 'reference' THEN
    SELECT * INTO ref FROM product_price_references WHERE id = NEW.price_reference_id;
    IF NOT FOUND OR ref.company_id <> cid OR ref.product_id <> NEW.product_id THEN
      RAISE EXCEPTION 'Price reference must belong to the same company and product' USING ERRCODE='23514';
    END IF;
    IF ref.unit_price <> NEW.unit_price OR ref.currency <> NEW.price_currency THEN
      RAISE EXCEPTION 'Price must match the selected reference; otherwise it is a manual price' USING ERRCODE='23514';
    END IF;
    IF NEW.price_status = 'confirmed' AND ref.source NOT IN ('invoice','contract') THEN
      RAISE EXCEPTION 'Only invoice or contract references can be confirmed' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.price_source = 'batch_cost' THEN
    -- Evidencia real: valorizacion confirmada (append-only) de una partida del mismo producto/empresa.
    PERFORM 1 FROM stock_batch_valuations bv
      JOIN stock_batches sb ON sb.company_id = bv.company_id AND sb.id = bv.batch_id
      WHERE bv.company_id = cid AND sb.product_id = NEW.product_id AND bv.status = 'confirmed'
        AND bv.unit_cost_original = NEW.unit_price AND bv.currency = NEW.price_currency;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Confirmed batch cost evidence not found for this price' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS planning_products_price_guard_trg ON planning_products;
CREATE TRIGGER planning_products_price_guard_trg
  BEFORE INSERT OR UPDATE ON planning_products
  FOR EACH ROW EXECUTE FUNCTION planning_products_price_guard();

REVOKE ALL ON FUNCTION planning_products_price_guard() FROM PUBLIC;
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.planning_products_price_guard() FROM %I', role_name);
  END LOOP;
END $$;

-- Acceso directo por REST: los grants a nivel TABLA cubren tambien columnas nuevas, y un
-- REVOKE de columna no los anula. Para cada rol de la API que hoy tenga SELECT/INSERT/UPDATE a
-- nivel tabla, se reemplaza por el mismo privilegio sobre TODAS las columnas operativas
-- (todo menos las 5 economicas). DELETE/REFERENCES/TRIGGER, RLS y policies no se tocan.
-- Efecto: select=* por REST de esos roles falla con permission denied; deben pedir columnas.
-- Columnas futuras de planning_products no se otorgan automaticamente a estos roles.
DO $$
DECLARE
  r text; p text; col text; cols text;
  econ text[] := ARRAY['unit_price','price_currency','price_source','price_status','price_reference_id'];
BEGIN
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols
    FROM pg_attribute
   WHERE attrelid = 'public.planning_products'::regclass AND attnum > 0 AND NOT attisdropped
     AND NOT (attname = ANY(econ));
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE'] LOOP
      IF has_table_privilege(r, 'public.planning_products', p) THEN
        EXECUTE format('REVOKE %s ON public.planning_products FROM %I', p, r);
        EXECUTE format('GRANT %s (%s) ON public.planning_products TO %I', p, cols, r);
      END IF;
    END LOOP;
    -- Verificacion: si queda acceso heredado (PUBLIC o membresia de rol), abortar y revertir.
    FOREACH col IN ARRAY econ LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE'] LOOP
        IF has_column_privilege(r, 'public.planning_products', col, p) THEN
          RAISE EXCEPTION 'Role % still has % on planning_products.% (inherited grant); aborting', r, p, col;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;

COMMIT;
