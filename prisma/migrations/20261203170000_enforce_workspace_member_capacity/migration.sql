-- Enforce workspace member capacity at the database boundary.
-- Locking the parent organization serializes both pending invitations and accepted
-- memberships, preventing concurrent requests from oversubscribing a plan.

CREATE OR REPLACE FUNCTION public.enforce_workspace_member_capacity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  member_limit integer := 1;
  current_members integer := 0;
  pending_invitations integer := 0;
  subscription_plan text;
  subscription_status text;
  subscription_period_end timestamp without time zone;
BEGIN
  IF TG_TABLE_NAME = 'Invitation' AND NEW."status" <> 'pending' THEN
    RETURN NEW;
  END IF;

  -- Every capacity-changing insert for a workspace serializes on this row.
  PERFORM 1
  FROM public."Organization"
  WHERE "id" = NEW."organizationId"
  FOR UPDATE;

  SELECT "plan", "status", "currentPeriodEnd"
  INTO subscription_plan, subscription_status, subscription_period_end
  FROM public."BillingSubscription"
  WHERE "organizationId" = NEW."organizationId";

  IF FOUND
    AND subscription_status IN ('active', 'trialing', 'past_due')
    AND (subscription_period_end IS NULL OR subscription_period_end > (now() AT TIME ZONE 'UTC'))
  THEN
    member_limit := CASE subscription_plan
      WHEN 'pro' THEN 1
      WHEN 'team' THEN 5
      WHEN 'business' THEN 15
      ELSE 1
    END;
  END IF;

  SELECT count(*)::integer
  INTO current_members
  FROM public."Member"
  WHERE "organizationId" = NEW."organizationId";

  IF TG_TABLE_NAME = 'Invitation' THEN
    SELECT count(*)::integer
    INTO pending_invitations
    FROM public."Invitation"
    WHERE "organizationId" = NEW."organizationId"
      AND "status" = 'pending'
      AND "expiresAt" > (now() AT TIME ZONE 'UTC');

    IF current_members + pending_invitations >= member_limit THEN
      RAISE EXCEPTION 'workspace member capacity reached'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_member_capacity';
    END IF;
  ELSIF current_members >= member_limit THEN
    RAISE EXCEPTION 'workspace member capacity reached'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_member_capacity';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "Invitation_workspace_capacity" ON public."Invitation";
CREATE TRIGGER "Invitation_workspace_capacity"
BEFORE INSERT ON public."Invitation"
FOR EACH ROW
EXECUTE FUNCTION public.enforce_workspace_member_capacity();

DROP TRIGGER IF EXISTS "Member_workspace_capacity" ON public."Member";
CREATE TRIGGER "Member_workspace_capacity"
BEFORE INSERT ON public."Member"
FOR EACH ROW
EXECUTE FUNCTION public.enforce_workspace_member_capacity();

REVOKE ALL ON FUNCTION public.enforce_workspace_member_capacity() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.enforce_workspace_member_capacity() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.enforce_workspace_member_capacity() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON FUNCTION public.enforce_workspace_member_capacity() FROM service_role;
  END IF;
END
$$;
