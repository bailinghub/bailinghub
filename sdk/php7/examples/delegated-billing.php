<?php
require_once __DIR__ . '/../src/UsageClientException.php';
require_once __DIR__ . '/../src/UsageClient.php';

use Bailing\Connect\UsageClient;

/**
 * Call after authenticating the operator and resolving the beneficiary in the business backend.
 * Persist the returned record with the order or operator action BEFORE sending it.
 */
function prepareManagedBillingOperation(UsageClient $client, $accountId, $operation, $requestKey, $targetPlanId = null)
{
    if (!in_array($operation, array('grant', 'replace', 'reset'), true)) {
        throw new InvalidArgumentException('Unknown billing operation');
    }
    $summary = $client->getBillingSummary($accountId);
    $action = $summary['management']['actions'][$operation] ?? null;
    if (!is_array($action) || ($action['allowed'] ?? false) !== true) {
        throw new RuntimeException($action['reason'] ?? 'Management actions unavailable');
    }
    $body = array('request_key' => $requestKey, 'expected_revision' => $summary['grant']['revision'] ?? 0);
    if ($operation !== 'reset') {
        if (!is_string($targetPlanId) || !in_array($targetPlanId, $action['plan_ids'], true)) {
            throw new InvalidArgumentException('Target plan is outside the permitted choices');
        }
        $body['plan_id'] = $targetPlanId;
    } elseif ($targetPlanId !== null) {
        throw new InvalidArgumentException('Reset uses the current grant');
    }
    return array('account_id' => $accountId, 'operation' => $operation, 'body' => $body);
}

/** On an unknown outcome, load the same stored operation and submit the original body. */
function sendSavedBillingOperation(UsageClient $client, array $saved)
{
    switch ($saved['operation']) {
        case 'grant':
        case 'replace':
            return $client->grantBillingPlan($saved['account_id'], $saved['body']);
        case 'reset':
            return $client->resetBillingAllowance($saved['account_id'], $saved['body']);
        default:
            throw new InvalidArgumentException('Unknown saved billing operation');
    }
}
