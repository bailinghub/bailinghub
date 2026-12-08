<?php

namespace Bailing\Connect;

use InvalidArgumentException;

/**
 * 签名访客票据（CONTRACT.md §1.1，聊天入口带登录身份）。PHP 7.3 兼容版（逻辑同 8.x 版）。
 *
 * 用法：用户已登录你的系统后，页面渲染时签一张短票塞给聊天组件：
 *   $ticket = Ticket::sign($接入方token, (string) $user->id);
 *   <script src="https://中枢/widget.js" data-entry="pub_x" data-ticket="<?= $ticket ?>"></script>
 *
 * 铁律：接入方 token 只存在你的服务器上，永远不进前端——进前端的只有签好的短票。
 */
final class Ticket
{
    /**
     * @param string $clientToken 你在中枢「接入方」的 token（服务端密钥，勿外泄）
     * @param string $uid         你系统里该用户的唯一标识（1~64 字符）
     * @param int      $ttlSeconds 有效期（默认 2 小时）；过期后组件会收到 401，页面重刷即再签
     * @param int|null $expiresAt  固定过期时间（unix 秒）。传入后优先于 ttl，便于测试或业务统一会话过期时间。
     */
    public static function sign($clientToken, $uid, $ttlSeconds = 7200, $expiresAt = null)
    {
        if ($uid === '' || strlen($uid) > 64) {
            throw new InvalidArgumentException('uid 长度需 1~64 字节');
        }
        $json = json_encode(array('uid' => $uid, 'exp' => $expiresAt !== null ? (int) $expiresAt : time() + $ttlSeconds), JSON_UNESCAPED_UNICODE);
        $payload = rtrim(strtr(base64_encode($json !== false ? $json : ''), '+/', '-_'), '=');
        return 'v1.' . $payload . '.' . hash_hmac('sha256', $payload, $clientToken);
    }

    /**
     * Bind the current business login to a server-side Usage exchange.
     * Pass the response's session object only. expiresAt is a Unix timestamp in milliseconds.
     * Supply organizationId only when this entry has an external organization mapping.
     */
    public static function signBilling(string $clientToken, string $uid, string $entryKey, array $session, ?string $organizationId = null): string
    {
        if ($clientToken === '' || trim($uid) === '' || strlen($uid) > 64 || !preg_match('/^pub_[A-Za-z0-9_-]{8,64}$/D', $entryKey)) {
            throw new InvalidArgumentException('Invalid signing key, business user or chat entry.');
        }
        foreach (array('issuerId', 'userId', 'sessionId', 'accountId') as $key) {
            if (!isset($session[$key]) || !is_string($session[$key]) || $session[$key] === '') {
                throw new InvalidArgumentException('A complete Usage session is required.');
            }
        }
        $now = time();
        if (!isset($session['expiresAt']) || !is_int($session['expiresAt']) || intdiv($session['expiresAt'], 1000) <= $now) {
            throw new InvalidArgumentException('An unexpired Usage session is required.');
        }
        $binding = array('issuer_id' => $session['issuerId'], 'user_id' => $session['userId'], 'session_id' => $session['sessionId']);
        if ($organizationId !== null) {
            if (preg_match('/^[^\x00-\x1f\x7f]{1,128}$/uD', $organizationId) !== 1) {
                throw new InvalidArgumentException('Invalid external organization identifier.');
            }
            $binding['organization_id'] = $organizationId;
        } else {
            $binding['account_id'] = $session['accountId'];
        }
        $json = json_encode(array('uid' => $uid, 'exp' => min($now + 300, intdiv($session['expiresAt'], 1000)),
            'entry_key' => $entryKey, 'billing' => $binding), JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        $signed = 'v2.' . rtrim(strtr(base64_encode($json), '+/', '-_'), '=');
        return $signed . '.' . hash_hmac('sha256', $signed, $clientToken);
    }

    /** Sign a widget-only ticket from the server-side account ticket receipt; omit its model bearer. */
    public static function signAccountTicket(string $clientToken, string $entryKey, array $ticket): string
    {
        $uid = $ticket['actor_ref'] ?? null;
        if (trim($clientToken) === '' || !preg_match('/^pub_[A-Za-z0-9_-]{8,64}$/D', $entryKey)
            || !is_string($uid) || trim($uid) === '' || strlen($uid) > 64
            || ($ticket['kind'] ?? null) !== 'ticket' || ($ticket['state'] ?? null) !== 'active') {
            throw new InvalidArgumentException('An active account ticket with a visitor reference is required.');
        }
        foreach (['id', 'issuer_id', 'account_id'] as $name) {
            if (!isset($ticket[$name]) || !is_string($ticket[$name]) || $ticket[$name] === '') {
                throw new InvalidArgumentException('Missing account ticket field: ' . $name);
            }
        }
        $now = time();
        if (!isset($ticket['expires_at']) || !is_int($ticket['expires_at']) || intdiv($ticket['expires_at'], 1000) <= $now) {
            throw new InvalidArgumentException('The account ticket has expired.');
        }
        $payload = ['uid' => $uid, 'entry_key' => $entryKey, 'exp' => min($now + 300, intdiv($ticket['expires_at'], 1000)),
            'billing' => ['issuer_id' => $ticket['issuer_id'], 'account_id' => $ticket['account_id'], 'ticket_id' => $ticket['id']]];
        $json = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        $signed = 'v3.' . rtrim(strtr(base64_encode($json), '+/', '-_'), '=');
        return $signed . '.' . hash_hmac('sha256', $signed, $clientToken);
    }
}
