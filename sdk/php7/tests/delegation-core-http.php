<?php
// Called by the synthetic MySQL acceptance test. No production configuration is read.
require_once __DIR__ . '/../examples/delegated-billing.php';

use Bailing\Connect\UsageClient;
use Bailing\Connect\UsageClientException;

$fixture = json_decode(stream_get_contents(STDIN), true);
if (!is_array($fixture) || !preg_match('~^http://127\.0\.0\.1:[0-9]+$~D', $fixture['base_url'])) {
    throw new InvalidArgumentException('Expected the synthetic loopback Core.');
}
$client = new UsageClient($fixture['base_url'], $fixture['issuer_token']);
try {
    switch ($fixture['action']) {
        case 'summary':
            $result = $client->getBillingSummary($fixture['account_id']);
            break;
        case 'grant':
            $result = $client->grantBillingPlan($fixture['account_id'], $fixture['body']);
            break;
        case 'reset':
            $result = $client->resetBillingAllowance($fixture['account_id'], $fixture['body']);
            break;
        case 'prepare-example-reset':
            $result = prepareManagedBillingOperation($client, $fixture['account_id'], 'reset', $fixture['body']['request_key']);
            break;
        case 'send-example':
            $result = sendSavedBillingOperation($client, $fixture['body']);
            break;
        default:
            throw new InvalidArgumentException('Unexpected acceptance action.');
    }
    echo json_encode(array('result' => $result, 'php_version' => PHP_VERSION));
} catch (UsageClientException $error) {
    echo json_encode(array('status' => $error->status, 'error' => $error->usageCode, 'outcome' => $error->outcome));
}
