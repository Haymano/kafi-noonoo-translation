-- Kafi Noonoo 90-day content-retention migration.
-- This migration preserves customer/order/payment audit records.
-- It removes only source text, completed translation text, and uploaded source files
-- after 90 days from the first successful paid delivery.

ALTER TABLE public.translation_requests
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS content_deleted_at timestamptz;

CREATE OR REPLACE FUNCTION public.track_translation_request(
    p_reference_number text,
    p_tracking_code text
)
RETURNS TABLE(
    request_status text,
    translated_text text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_request_id bigint;
    v_status text;
    v_translation text;
    v_quoted_amount numeric;
    v_net_paid numeric;
BEGIN
    SELECT
        tr.id,
        tr.status,
        tr.translated_text,
        tr.quoted_amount
    INTO
        v_request_id,
        v_status,
        v_translation,
        v_quoted_amount
    FROM public.translation_requests tr
    WHERE tr.reference_number = upper(trim(p_reference_number))
      AND tr.tracking_code = upper(trim(p_tracking_code))
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    request_status := v_status;
    translated_text := NULL;

    SELECT COALESCE(SUM(
        CASE
            WHEN tp.transaction_type = 'payment' THEN tp.amount
            WHEN tp.transaction_type = 'refund' THEN -tp.amount
            ELSE 0
        END
    ), 0)
    INTO v_net_paid
    FROM public.translation_payments tp
    WHERE tp.request_id = v_request_id;

    IF v_status = 'Completed'
       AND v_translation IS NOT NULL
       AND v_quoted_amount IS NOT NULL
       AND v_quoted_amount > 0
       AND v_net_paid >= v_quoted_amount
    THEN
        UPDATE public.translation_requests
        SET delivered_at = COALESCE(delivered_at, now())
        WHERE id = v_request_id;

        translated_text := v_translation;
    END IF;

    RETURN NEXT;
END;
$function$;
