-- Existing entries keep their original behavior. Only configured entries have a billing policy.
ALTER TABLE `bz_chat_entries` ADD COLUMN `billing` JSON DEFAULT NULL COMMENT 'Usage-plan policy for this chat entry';
