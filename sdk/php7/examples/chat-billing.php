<?php
use Bailing\Connect\Ticket;
use Bailing\Connect\UsageClient;

require_once __DIR__ . '/../src/Ticket.php';
require_once __DIR__ . '/../src/UsageClient.php';
require_once __DIR__ . '/../src/UsageClientException.php';

/**
 * Call only after resolving the current employee and organization in the host login.
 * The entry maps the opaque organization ID to an existing Hub usage account.
 * $exchange includes tenant, subject, generation, service_id and a server-generated request_key.
 */
function issueWidgetSession(UsageClient $usage, string $ticketKey, string $entryKey, string $visitorUid,
    string $organizationId, array $exchange): array
{
    $reply = $usage->exchangeSession(array(
        'request_key' => $exchange['request_key'],
        'tenant' => $exchange['tenant'], 'subject' => $exchange['subject'], 'generation' => $exchange['generation'],
        'service_id' => $exchange['service_id'], 'model_access' => 'token_gateway',
        'chat_entry' => $entryKey, 'organization_id' => $organizationId,
    ));
    $session = $reply['session'];
    return array(
        'ticket' => Ticket::signBilling($ticketKey, $visitorUid, $entryKey, $session, $organizationId),
        'contextKey' => hash_hmac('sha256', json_encode(array($entryKey, $visitorUid, $session['userId'], $session['accountId']), JSON_THROW_ON_ERROR), $ticketKey),
    );
}
