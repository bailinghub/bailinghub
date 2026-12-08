-- Opt-in issuer billing policy. Existing issuers, grants, balances and credentials are untouched.
CREATE TABLE IF NOT EXISTS bz_usage_issuer_billing_policies (
  issuer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  revision BIGINT UNSIGNED NOT NULL,
  account_ids_json JSON NOT NULL,
  plan_ids_json JSON NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS bz_usage_billing_delegations (
  issuer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision BIGINT UNSIGNED NOT NULL,
  operations_json JSON NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(issuer_id, account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Each policy/delegation update has an immutable before/after receipt for the administrator.
CREATE TABLE IF NOT EXISTS bz_usage_billing_policy_changes (
  change_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issuer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  administrator VARCHAR(191) NOT NULL,
  request_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  previous_json JSON NOT NULL,
  result_json JSON NOT NULL,
  created_at BIGINT NOT NULL,
  KEY(issuer_id, account_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS bz_usage_billing_action_audit (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  actor_source VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_owner VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  operation VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  previous_grant_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  grant_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE KEY operation_receipt(actor_source, account_id, operation, request_key),
  KEY(account_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
