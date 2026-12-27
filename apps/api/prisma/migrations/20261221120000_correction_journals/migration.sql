-- Manual corrections (P-05, ADR-0015): a reversal undoes one payment and names it; an adjustment moves money between
-- accounts and names no payment and no movement. A payment journal always names its payment; the movement link is
-- already constrained by journals_movement_link.
ALTER TABLE "journals" ADD CONSTRAINT "journals_payment_link" CHECK (
  ("kind" IN ('payment', 'reversal') AND "payment_id" IS NOT NULL)
  OR ("kind" IN ('adjustment', 'movement') AND "payment_id" IS NULL)
);
