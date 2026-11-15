-- What Stripe kept from an online payment, in dollars. NULL until it is
-- looked up from Stripe (right after the payment, or by the nightly catch-up),
-- and NULL for every payment that did not go through Stripe. The amount
-- deposited is amount_paid (or amount) minus this.
ALTER TABLE memberships ADD COLUMN stripe_fee REAL;
ALTER TABLE donations   ADD COLUMN stripe_fee REAL;
