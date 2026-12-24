# BailingHub Core v0.12.3 · Security update for chat attachments

[简体中文](RELEASE_NOTES_v0.12.3.md) · [Upgrade and SDK downloads](UPGRADE_v0.12.3.en.md) · [Previous release](RELEASE_NOTES_v0.12.2.en.md)

When an assistant receives a statement, the user can download the original file and the assistant can still extract text if configured. Browsers could previously open some documents as pages on the site. Local storage now delivers documents and unknown file types as attachments, disables type sniffing and prevents document caching. PNG, JPEG, WebP, GIF and supported audio retain their previews.

Existing local files use the new policy on the next request to the origin. New documents in COS and OSS receive download metadata. **Review existing cloud objects and stale caches separately.** Public links remain public. Keep sensitive data out of public storage.

Upgrading from v0.12.2 requires no new SQL migrations, business API changes or SDK updates. Applications that rely on inline document views should offer downloads.
