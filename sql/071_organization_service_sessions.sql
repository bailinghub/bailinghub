-- Organization model access is opt-in for an issuer, organization account and exchange service.
CREATE TABLE IF NOT EXISTS bz_usage_organization_service_grants (
  issuer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  service_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  enabled TINYINT(1) NOT NULL,
  revision BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (issuer_id, account_id, service_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS bz_usage_organization_sessions (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  issuer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  service_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  principal_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issuer_revision BIGINT UNSIGNED NOT NULL,
  account_revision BIGINT UNSIGNED NOT NULL,
  grant_revision BIGINT UNSIGNED NOT NULL,
  request_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  state VARCHAR(16) NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE KEY (issuer_id, request_key),
  KEY (account_id, state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE bz_usage_billing_requests
  ADD COLUMN actor_type VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'user',
  ADD COLUMN issuer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL DEFAULT NULL;
