-- One independently revocable model key per explicit organization service binding.
-- Only its digest is stored. Rotation replaces the version id as well as the digest.
CREATE TABLE IF NOT EXISTS bz_usage_organization_model_keys (
  issuer_id VARCHAR(64) NOT NULL,
  account_id VARCHAR(64) NOT NULL,
  service_id VARCHAR(128) NOT NULL,
  key_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NULL,
  revision BIGINT UNSIGNED NOT NULL,
  issuer_revision BIGINT UNSIGNED NOT NULL,
  account_revision BIGINT UNSIGNED NOT NULL,
  grant_revision BIGINT UNSIGNED NOT NULL,
  expires_at BIGINT UNSIGNED NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (issuer_id, account_id, service_id),
  UNIQUE KEY uq_org_model_key_id (key_id),
  UNIQUE KEY uq_org_model_key_hash (token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
