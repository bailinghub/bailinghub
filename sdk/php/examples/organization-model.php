<?php
// CLI example. Only submit models selected from the organization's catalog.
// request/stream read a previously persisted JSON request (including operation_id) from stdin.
if (PHP_SAPI !== 'cli') exit(2);
require_once __DIR__ . '/../src/UsageClientException.php';
require_once __DIR__ . '/../src/UsageClient.php';
require_once __DIR__ . '/../src/UsageModelClient.php';

use Bailing\Connect\UsageClient;
use Bailing\Connect\UsageClientException;
use Bailing\Connect\UsageModelClient;

try {
    $action = $argv[1] ?? '';
    if (!in_array($action, ['models','request','stream','result'], true)) {
        throw new InvalidArgumentException('Usage: organization-model.php models|request|stream|result [original operation ID]');
    }
    $hub = getenv('BAILING_HUB_URL');
    $credential = getenv('BAILING_MODEL_KEY');
    if ($credential === false || $credential === '') {
        $issuer = new UsageClient($hub, getenv('BAILING_USAGE_ISSUER_TOKEN'));
        $opened = $issuer->exchangeOrganizationSession([
            'request_key' => getenv('BAILING_EXCHANGE_KEY'),
            'account_id' => getenv('BAILING_ACCOUNT_ID'),
            'service_id' => getenv('BAILING_EXCHANGE_SERVICE_ID'),
        ]);
        $credential = $opened['credential'];
    }
    $model = new UsageModelClient($hub, $credential);
    if ($action === 'models') {
        $result = $model->listModels();
    } elseif ($action === 'result') {
        $result = $model->getModelRequest($argv[2] ?? '');
    } else {
        $request = json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR);
        if (!is_array($request)) throw new InvalidArgumentException('Expected a JSON model request on stdin.');
        if ($action === 'request') {
            $result = $model->requestModel($request);
        } else {
            $result = $model->streamModel($request, function ($event) {
                if ($event['type'] === 'provider') {
                    echo json_encode($event['provider'], JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), PHP_EOL;
                    fflush(STDOUT);
                }
            });
        }
    }
    echo json_encode($result, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), PHP_EOL;
} catch (UsageClientException $e) {
    // An interrupted stream can already have incurred usage. Query the original operation before retrying.
    fwrite(STDERR, $e->usageCode . ' (' . $e->outcome . ')' . PHP_EOL);
    exit(1);
} catch (Throwable $e) {
    fwrite(STDERR, 'Check the example configuration, action and original request.' . PHP_EOL);
    exit(2);
}
