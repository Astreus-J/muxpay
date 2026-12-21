-- A payment moves between statuses only along the edges of ADR-0015 (P-03), whatever writes to the table:
--
--   unattributed -> confirmed   a manual assignment (P-07); the only change that may give the payment a customer
--   unattributed -> reversed    a correction (P-05)
--   confirmed    -> reversed    a correction (P-05)
--
-- `reversed` is final, a confirmed payment never becomes unattributed again, and a payment keeps the destination and
-- the customer it has unless it is being assigned. Customer presence follows the status already
-- (payments_confirmed_has_customer, payments_unattributed_has_no_customer).
CREATE FUNCTION enforce_payment_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" = NEW."status" THEN
    IF (OLD."customer_id", OLD."destination_id") IS DISTINCT FROM (NEW."customer_id", NEW."destination_id") THEN
      RAISE EXCEPTION 'payments: the customer and the destination change only when an unattributed payment is confirmed'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF OLD."status" = 'unattributed' AND NEW."status" = 'confirmed' THEN
    NULL;
  ELSIF NEW."status" = 'reversed' AND OLD."status" IN ('unattributed', 'confirmed') THEN
    IF (OLD."customer_id", OLD."destination_id") IS DISTINCT FROM (NEW."customer_id", NEW."destination_id") THEN
      RAISE EXCEPTION 'payments: a reversed payment keeps its customer and destination'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'payments: a % payment cannot become %', OLD."status", NEW."status"
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "payments_status_transitions" BEFORE UPDATE ON "payments"
  FOR EACH ROW EXECUTE FUNCTION enforce_payment_status_transition();
