-- Flex Time and Meal Period Policy: there's no more per-person fixed
-- schedule for the Weekly Time Review to compare punches against. Anyone
-- clocking in within the flex window (default 7:00-8:00 AM) is on time,
-- whatever time within it they actually picked; the expected clock-out for
-- that day is their own actual start plus a full paid day and the unpaid
-- half of lunch, not a fixed company-wide time (see TR_RULES.flexStart/
-- flexEnd and trDeriveDay in index.html). Same singleton-row shape as every
-- other Weekly Time Review tolerance already in this table.

alter table time_review_settings add column flex_start integer not null default 420; -- 7:00 AM, minutes since midnight
alter table time_review_settings add column flex_end integer not null default 480;   -- 8:00 AM, minutes since midnight

-- Lunch is 1 hour under the new policy, 30 minutes of it paid (was 15) —
-- only affects accounts that already had a settings row before this default
-- changed; a fresh seed row (0034) already picks up the new default.
update time_review_settings set lunch_paid = 30 where lunch_paid = 15;
