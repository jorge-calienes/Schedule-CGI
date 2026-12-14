-- Per-staff opt-in flag for the Flex Time schedule (see the Flex Time and
-- Meal Period Policy, 0064) — some staff still work a fixed shift on file
-- (shift_hours_label), others have chosen Flex Time instead. Same
-- boolean-attribute shape as needs_accommodations/counter_cert, so it
-- slots into the existing staff editor "Attributes" toggles unchanged.
alter table staff add column flex_time boolean not null default false;
