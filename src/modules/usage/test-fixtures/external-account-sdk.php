<?php
// Synthetic loopback acceptance for either shipped PHP package. Never print bearer credentials.
use Bailing\Connect\UsageClient;
use Bailing\Connect\UsageClientException;
use Bailing\Connect\UsageModelClient;

$package = $argv[1];
if (!in_array($package, array('php', 'php7'), true)) exit(2);
$src = dirname(__DIR__, 4) . '/sdk/' . $package . '/src/';
require $src . 'UsageClientException.php';
require $src . 'UsageClient.php';
require $src . 'UsageModelClient.php';

function verifyReceipt($expected, $message) {
    if (!$expected) throw new RuntimeException('Synthetic account acceptance: ' . $message);
}
function verifyDenied($model) {
    try { $model->listModels(); } catch (UsageClientException $error) {
        verifyReceipt($error->status === 401 && $error->outcome === 'rejected', 'old model credential should be rejected');
        return;
    }
    throw new RuntimeException('Old credential remained valid.');
}

$fixture = json_decode(stream_get_contents(STDIN), true);
$url = $fixture['baseUrl'];
$account = $fixture['accountId'];
$service = $fixture['serviceId'];
$issuer = new UsageClient($url, $fixture['issuerToken']);
$plans = $issuer->listAccountPlans();
verifyReceipt(array_column($plans['items'], 'id') === array($fixture['planId']), 'authorized plans');
$order = array('account_id' => $account, 'request_key' => $package . '-sdk-order', 'plan_id' => $fixture['planId']);
$grant = $issuer->grantAccountPlan($order);
verifyReceipt($grant['outcome'] === 'granted' && $grant['account_id'] === $account, 'initial grant');
verifyReceipt($grant == $issuer->grantAccountPlan($order), 'exact order replay');
$summary = $issuer->getAccountPlanSummary($account);
verifyReceipt($summary['accountId'] === $account && $summary['grant']['id'] === $grant['grant']['id'], 'summary by opaque account');

$scope = array('account_id' => $account, 'service_id' => $service);
$ticket = $issuer->issueAccountTicket($scope + array('actor_ref' => 'browser-actor', 'request_key' => $package . '-ticket'));
$keyOrder = $scope + array('request_key' => $package . '-direct');
$key = $issuer->issueAccountModelKey($keyOrder);
verifyReceipt($key === $issuer->issueAccountModelKey($keyOrder), 'credential issuance replay');
foreach (array($ticket, $key) as $access) {
    $metadata = $access['kind'] === 'ticket' ? $issuer->getAccountTicket($access['id']) : $issuer->getAccountModelKey($access['id']);
    verifyReceipt(!isset($metadata['credential']) && $metadata['state'] === 'active' && $metadata['account_id'] === $account, 'redacted active metadata');
    $model = new UsageModelClient($url, $access['credential']);
    $catalog = $model->listModels();
    verifyReceipt($catalog['account_id'] === $account && array_column($catalog['items'], 'service_id') === array($service), 'model catalog');
}
// Named tickets may recover a model operation across login while charging the same account.
$viewer = new UsageModelClient($url, $ticket['credential']);
$message = array('operation_id' => $package . '-message', 'service_id' => $service, 'messages' => array(array('role' => 'user', 'content' => 'Synthetic SDK request')));
$first = $viewer->requestModel($message);
verifyReceipt($first['account_id'] === $account && $first['actor_ref'] === 'browser-actor', 'payer and actor');
$renew = $issuer->issueAccountTicket($scope + array('actor_ref' => 'browser-actor', 'request_key' => $package . '-next-ticket'));
$nextViewer = new UsageModelClient($url, $renew['credential']);
verifyReceipt($nextViewer->requestModel($message)['response'] == $first['response'], 'same operation after renewal');
verifyReceipt($nextViewer->getModelRequest($message['operation_id'])['response'] == $first['response'], 'same result after renewal');
verifyReceipt($issuer->revokeAccountTicket($ticket['id'])['state'] === 'revoked', 'revoke ticket');
verifyDenied($viewer);

$device = new UsageModelClient($url, $key['credential']);
$message['operation_id'] = $package . '-device-message';
$deviceResult = $device->requestModel($message);
$rotation = array('expected_revision' => $key['revision'], 'request_key' => $package . '-rotation');
$rotated = $issuer->rotateAccountModelKey($key['id'], $rotation);
verifyReceipt($rotated['revision'] === $key['revision'] + 1 && $rotated['credential'] !== $key['credential'], 'rotate key');
verifyReceipt($rotated === $issuer->rotateAccountModelKey($key['id'], $rotation), 'exact rotation replay');
verifyDenied($device);
$nextDevice = new UsageModelClient($url, $rotated['credential']);
verifyReceipt($nextDevice->getModelRequest($message['operation_id'])['response'] == $deviceResult['response'], 'recover result after key rotation');
verifyReceipt($issuer->revokeAccountModelKey($key['id'])['state'] === 'revoked', 'revoke direct key');
verifyDenied($nextDevice);
echo json_encode(array('grantId' => $grant['grant']['id'], 'runtime' => PHP_VERSION));
