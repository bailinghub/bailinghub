-- Model-only credentials for opaque billing accounts. No business identity or membership rows.
CREATE TABLE IF NOT EXISTS bz_usage_account_credentials (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  issuer_id VARCHAR(64) NOT NULL,
  account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  external_account_id VARCHAR(128) NOT NULL,
  kind VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
  actor_ref VARCHAR(128) NULL,
  service_id VARCHAR(128) NULL,
  request_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issuer_revision BIGINT UNSIGNED NOT NULL,
  account_revision BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  state VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  expires_at BIGINT UNSIGNED NOT NULL,
  UNIQUE KEY usage_account_credential_issue (issuer_id,kind,request_key),
  UNIQUE KEY usage_account_credential_digest (token_hash),
  KEY usage_account_credential_account (account_id,issuer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
