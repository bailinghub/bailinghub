<?php
// Synthetic loopback integration fixture. Credentials enter on stdin and never appear in the JSON receipts.
if (PHP_SAPI !== 'cli') exit(2);
try {
    $f = json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR);
    if (!in_array($f['sdk'], ['php', 'php7'], true) || !in_array(parse_url($f['base_url'], PHP_URL_HOST), ['localhost','127.0.0.1','[::1]'], true)) {
        throw new InvalidArgumentException('Invalid fixture');
    }
    $src = dirname(__DIR__, 2) . '/' . $f['sdk'] . '/src/';
    foreach (['UsageClientException', 'UsageClient', 'UsageModelClient'] as $file) require_once $src . $file . '.php';
    $types = [];
    $data = null;
    $session = null;
    if (isset($f['model_key'])) {
        $model = new \Bailing\Connect\UsageModelClient($f['base_url'], $f['model_key']);
    } else {
        $issuer = new \Bailing\Connect\UsageClient($f['base_url'], $f['issuer_token']);
        $opened = $issuer->exchangeOrganizationSession($f['exchange']);
        $session = $opened['session'];
        $model = new \Bailing\Connect\UsageModelClient($f['base_url'], $opened['credential']);
    }
    switch ($f['action']) {
        case 'exchange': break;
        case 'models': $data = $model->listModels(); break;
        case 'request': $data = $model->requestModel($f['input']); break;
        case 'result': $data = $model->getModelRequest($f['operation_id']); break;
        case 'revoke':
            if (!isset($issuer)) throw new InvalidArgumentException('Issuer required');
            $data = $issuer->revokeOrganizationSession(['session_id' => $f['session_id'] ?? $session['sessionId'],
                'account_id' => $f['exchange']['account_id'], 'service_id' => $f['exchange']['service_id']]);
            break;
        case 'stream':
            $data = $model->streamModel($f['input'], function ($event) use (&$types) { $types[] = $event['type']; });
            break;
        default: throw new InvalidArgumentException('Unknown fixture action');
    }
    echo json_encode(['ok'=>true, 'session'=>$session, 'data'=>$data, 'event_types'=>$types], JSON_THROW_ON_ERROR);
} catch (\Bailing\Connect\UsageClientException $e) {
    echo json_encode(['ok'=>false, 'code'=>$e->usageCode, 'status'=>$e->status, 'outcome'=>$e->outcome, 'request_key'=>$e->requestKey]);
} catch (Throwable $e) {
    fwrite(STDERR, 'Invalid fixture or unexpected failure.' . PHP_EOL);
    exit(2);
}
