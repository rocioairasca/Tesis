-- HAR-F1: Allow lifecycle progression (end_date, harvest_closure_source) on adopted historical
-- crop_assignment cycles. Core immutable agronomic facts remain protected unconditionally.
--
-- Changes only section [2] of protect_inventory_impact_mode (the HISTORICAL_NO_STOCK block for
-- crop_assignments). The adoption path [1] and the general immutability check [3] are unchanged.
--
-- Security: set_config is a defense-in-depth signal for lifecycle fields. Immutable agronomic fields
-- (crop_id, lot_id, sub_lot_id, campaign_id, start_date, area_ha, etc.) are always blocked regardless
-- of the config, so a misconfigured or malicious caller can only change end_date and harvest_closure_source.
-- Those fields represent the inferred state of the harvest cycle, not the historical adoption provenance.
--
-- Apply after 20261006_adopt_historical_cycles_with_harvest.sql (which created the trigger).
-- CREATE OR REPLACE FUNCTION updates the body; existing triggers continue referencing the same function.

BEGIN;
-- Audited closure replay; application permission is checked before lookup.
CREATE TABLE public.harvest_closure_requests (
  company_id uuid NOT NULL REFERENCES public.companies(id),
  idempotency_key text NOT NULL CHECK(length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  closure_id uuid REFERENCES public.harvest_cycle_closures(id),
  response_status smallint NOT NULL DEFAULT 201 CHECK(response_status IN (201,400,404,409,422)),
  response_body jsonb NOT NULL CHECK(jsonb_typeof(response_body)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,idempotency_key),
  CHECK ((response_status=201)=(closure_id IS NOT NULL))
);
ALTER TABLE public.harvest_closure_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.harvest_closure_requests FROM PUBLIC;
-- DML runs only through the direct postgres.js connection (postgres owner).
-- service_role is revoked to prevent REST-layer access; no GRANT needed.
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE format('REVOKE ALL ON public.harvest_closure_requests FROM %I',role_name);
  END LOOP;
END $$;
-- Durable, tenant-scoped replay receipts. No existing harvests are rewritten.
-- Kept in this pending HAR-F1 migration; required for keyed creation only.
CREATE TABLE public.harvest_creation_requests (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  harvest_id uuid REFERENCES public.harvest_records(id) ON DELETE RESTRICT,
  response_status smallint NOT NULL DEFAULT 201 CHECK(response_status IN (201,400,404,409,422)),
  response_body jsonb NOT NULL CHECK (jsonb_typeof(response_body) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,idempotency_key),
  CHECK ((response_status=201)=(harvest_id IS NOT NULL))
);
ALTER TABLE public.harvest_creation_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.harvest_creation_requests FROM PUBLIC;
-- DML runs only through the direct postgres.js connection (postgres owner).
-- service_role is revoked to prevent REST-layer access; no GRANT needed.
DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE format('REVOKE ALL ON public.harvest_creation_requests FROM %I', role_name);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.protect_inventory_impact_mode() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  -- [1] Adoption path: NORMAL → HISTORICAL_NO_STOCK with explicit per-transaction permit. Unchanged.
  IF OLD.inventory_impact_mode='NORMAL' AND OLD.historical_import_id IS NULL
    AND NEW.inventory_impact_mode='HISTORICAL_NO_STOCK' AND NEW.historical_import_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM history_internal.adoption_permits a
      WHERE a.transaction_id=txid_current() AND a.backend_pid=pg_backend_pid()
        AND a.entity_table=TG_TABLE_NAME AND a.entity_id=OLD.id AND a.import_id=NEW.historical_import_id) THEN
    -- Preserve technical timestamps, including the existing cycle touch trigger side effect.
    IF TG_TABLE_NAME IN ('planning','crop_assignments','harvest_records') THEN NEW.updated_at=OLD.updated_at; END IF;
    -- Generated columns are computed after BEFORE triggers; comparison uses stored values.
    IF (to_jsonb(NEW)-(ARRAY['inventory_impact_mode','historical_import_id'] || CASE TG_TABLE_NAME WHEN 'planning' THEN ARRAY['date_range'] WHEN 'harvest_records' THEN ARRAY['yield_kg_ha'] ELSE ARRAY[]::text[] END)) IS DISTINCT FROM
       (to_jsonb(OLD)-(ARRAY['inventory_impact_mode','historical_import_id'] || CASE TG_TABLE_NAME WHEN 'planning' THEN ARRAY['date_range'] WHEN 'harvest_records' THEN ARRAY['yield_kg_ha'] ELSE ARRAY[]::text[] END)) THEN
      RAISE EXCEPTION 'Adoption cannot change productive data' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;

  -- [2] Existing historical crop_assignment: separate immutable agronomic facts from mutable lifecycle.
  -- Immutable facts (crop_id, lot_id, campaign_id, start_date, area_ha, etc.) are always blocked.
  -- Lifecycle fields (end_date, harvest_closure_source) can only be advanced by an authorized harvest operation.
  IF TG_TABLE_NAME='crop_assignments' AND OLD.inventory_impact_mode='HISTORICAL_NO_STOCK' THEN
    -- Any change to fields other than lifecycle fields and updated_at is unconditionally blocked.
    IF (to_jsonb(NEW) - ARRAY['end_date','harvest_closure_source','updated_at']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['end_date','harvest_closure_source','updated_at']) THEN
      RAISE EXCEPTION 'Historical productive cycles cannot be recalculated' USING ERRCODE='23514';
    END IF;
    -- Lifecycle fields may only change from an authorized harvest operation (recalculate or closure).
    -- set_config('growsync.harvest_cycle_write','on',true) is set transaction-locally by those code paths.
    IF NEW.end_date IS DISTINCT FROM OLD.end_date OR NEW.harvest_closure_source IS DISTINCT FROM OLD.harvest_closure_source THEN
      IF current_setting('growsync.harvest_cycle_write', true) IS NOT DISTINCT FROM 'on' THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Historical productive cycles cannot be recalculated' USING ERRCODE='23514';
    END IF;
    -- No agronomic change (only updated_at was touched by the touch trigger): allow.
    RETURN NEW;
  END IF;

  -- [3] No other table or mode allows changes to inventory_impact_mode or historical_import_id. Unchanged.
  IF NEW.inventory_impact_mode IS DISTINCT FROM OLD.inventory_impact_mode OR NEW.historical_import_id IS DISTINCT FROM OLD.historical_import_id THEN
    RAISE EXCEPTION 'Inventory impact mode and import provenance are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
COMMIT;
