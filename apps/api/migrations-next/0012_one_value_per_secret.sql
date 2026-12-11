-- A secret now holds one value instead of named fields. Stored payloads and static
-- `auth.fields` use the old shape and cannot be read, so existing secrets are removed
-- and must be added again with `malm secrets add`.
DELETE FROM "malm"."secrets";
