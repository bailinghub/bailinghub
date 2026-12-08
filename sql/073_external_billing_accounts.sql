-- A billing account is an external reference within a stable issuer namespace.
-- Historical accounts can retain their classifier; accounts created through v2 have none.
ALTER TABLE bz_usage_accounts MODIFY kind VARCHAR(24) NULL;

CREATE TABLE IF NOT EXISTS bz_usage_external_accounts (
  issuer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_ref VARBINARY(128) NOT NULL,
  account_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (issuer_id,account_ref),
  UNIQUE KEY internal_account(account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
