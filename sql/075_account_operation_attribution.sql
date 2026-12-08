-- Keep immutable external account and optional business attribution with each dispatched operation.
ALTER TABLE bz_usage_billing_requests
  MODIFY COLUMN user_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN result_owner_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN external_account_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  ADD COLUMN actor_ref VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;
