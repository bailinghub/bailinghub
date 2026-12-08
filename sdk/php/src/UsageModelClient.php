<?php
namespace Bailing\Connect;

/** Server-side model access with a Usage session credential or an organization model key. All model requests use a caller-supplied operation ID. */
final class UsageModelClient
{
    // The provider's 4 MiB response can be escaped again in the stored JSON envelope.
    private const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
    private $baseUrl;
    private $credential;
    private $timeout;

    public function __construct($baseUrl, $credential, $timeoutSeconds = 60)
    {
        $url = is_string($baseUrl) ? parse_url($baseUrl) : false;
        if (!$url || !isset($url['scheme'], $url['host']) || !in_array($url['scheme'], array('http', 'https'), true)
            || isset($url['user']) || isset($url['pass']) || isset($url['query']) || isset($url['fragment'])
            || ($url['scheme'] === 'http' && !in_array($url['host'], array('127.0.0.1', 'localhost', '[::1]'), true))) {
            throw new \InvalidArgumentException('Use HTTPS, or loopback HTTP for development.');
        }
        if (!is_string($credential) || !preg_match('/^bhu_[oskta]_[A-Za-z0-9_-]{43}$/D', $credential)) {
            throw new \InvalidArgumentException('A model usage credential is required.');
        }
        if (!is_int($timeoutSeconds) || $timeoutSeconds < 1 || $timeoutSeconds > 600) {
            throw new \InvalidArgumentException('Invalid request timeout.');
        }
        $this->baseUrl = rtrim($baseUrl, '/') . (preg_match('/^bhu_[ta]_/', $credential) ? '/usage/v2/model' : '/usage/v1/model');
        $this->credential = $credential;
        $this->timeout = $timeoutSeconds;
    }

    public function __debugInfo() { return array('credential' => '[redacted]', 'timeoutSeconds' => $this->timeout); }
    public function listModels() { return $this->call('/models', null, null, null); }
    public function requestModel(array $input)
    {
        return $this->call('/requests', $input, $this->operationId($input['operation_id'] ?? null), null);
    }
    /** Calls onEvent for each model-stream event as received. Returns the final operation receipt, including pending states. */
    public function streamModel(array $input, callable $onEvent)
    {
        return $this->call('/requests/stream', $input, $this->operationId($input['operation_id'] ?? null), $onEvent);
    }
    public function getModelRequest($operationId)
    {
        $id = $this->operationId($operationId);
        return $this->call('/requests/' . rawurlencode($id), null, $id, null);
    }
    private function operationId($id)
    {
        if (!is_string($id) || $id !== trim($id) || $id === '.' || $id === '..'
            || !preg_match('/^[^\x00-\x1f\x7f]{1,191}$/uD', $id)) {
            throw new \InvalidArgumentException('A durable operation_id is required.');
        }
        return $id;
    }
    private function call($path, $input, $id, $onEvent)
    {
        $method = $input === null ? 'GET' : 'POST';
        $outcome = $method === 'GET' ? 'rejected' : 'unknown';
        $headers = array('Authorization: Bearer ' . $this->credential, $onEvent === null ? 'Accept: application/json' : 'Accept: text/event-stream, application/json');
        $options = array('method' => $method, 'timeout' => $this->timeout, 'ignore_errors' => true, 'follow_location' => 0, 'max_redirects' => 0);
        // PHP's HTTP chunk decoder can hold small SSE frames until EOF. A
        // close-delimited stream lets the caller receive each frame promptly.
        if ($onEvent !== null) $options['protocol_version'] = 1.0;
        if ($input !== null) {
            $options['content'] = json_encode($input, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
            $headers[] = 'Content-Type: application/json';
        }
        $options['header'] = implode("\r\n", $headers);
        $http = @fopen($this->baseUrl . $path, 'rb', false, stream_context_create(array('http' => $options)));
        if (!$http) throw new UsageClientException('USAGE_TRANSPORT_UNAVAILABLE', null, $outcome, $id);
        try {
            $status = 0;
            $contentType = '';
            foreach (stream_get_meta_data($http)['wrapper_data'] as $header) {
                if (preg_match('~^HTTP/\S+\s+(\d{3})~i', $header, $match)) {
                    $status = (int)$match[1];
                    $contentType = '';
                } elseif (stripos($header, 'Content-Type:') === 0) {
                    $contentType = strtolower(trim(explode(';', substr($header, 13))[0]));
                }
            }
            if ($status >= 200 && $status < 300 && $onEvent !== null) {
                if ($contentType !== 'text/event-stream') throw new UsageClientException('USAGE_RESPONSE_INVALID', $status, 'unknown', $id);
                return $this->readEvents($http, $id, $onEvent);
            }
            $success = $status >= 200 && $status < 300;
            $limit = $success ? self::MAX_RESPONSE_BYTES : 1048576;
            $body = @stream_get_contents($http, $limit + 1);
            $data = is_string($body) && strlen($body) <= $limit ? json_decode($body, true) : null;
            if (!$success) {
                $code = is_array($data) ? ($data['code'] ?? $data['error'] ?? '') : '';
                if (!is_string($code) || !preg_match('/^[A-Z][A-Z0-9_]{1,90}$/D', $code)) $code = 'USAGE_REQUEST_REJECTED';
                $feedback = array();
                foreach (array('dispatch','retryable','next_action','reset_at','resetAt') as $key) {
                    if (isset($data['feedback'][$key]) && is_scalar($data['feedback'][$key])) $feedback[$key] = $data['feedback'][$key];
                }
                $errorOutcome = $status >= 500 ? $outcome : 'rejected';
                if (($feedback['dispatch'] ?? '') === 'not_dispatched') $errorOutcome = 'rejected';
                if (($feedback['dispatch'] ?? '') === 'unknown' && $method === 'POST') $errorOutcome = 'unknown';
                throw new UsageClientException($code, $status, $errorOutcome, $id, $feedback);
            }
            if (!is_array($data) || ($id !== null && ($data['operation_id'] ?? '') !== $id)) {
                throw new UsageClientException('USAGE_RESPONSE_INVALID', $status, $outcome, $id);
            }
            return $data;
        } finally { fclose($http); }
    }
    private function readEvents($http, $id, callable $onEvent)
    {
        // Hub emits one JSON data line per event. Comments are keepalives. An EOF without the final receipt is ambiguous.
        $event = null;
        $lastSeq = 0;
        while (($line = @fgets($http, self::MAX_RESPONSE_BYTES + 1)) !== false) {
            if (substr($line, -1) !== "\n") break;
            $line = rtrim($line, "\r\n");
            if ($line === '') {
                if ($event === null) continue;
                $onEvent($event);
                if ($event['type'] === 'operation') return $event['operation'];
                $event = null;
                continue;
            }
            if ($line[0] === ':') continue;
            if (strpos($line, 'data:') !== 0 || $event !== null) break;
            $event = json_decode(substr($line, 5), true);
            if (!is_array($event) || ($event['schema'] ?? '') !== 'bailing.model-stream.v1' || ($event['operation_id'] ?? '') !== $id
                || !isset($event['seq']) || !is_int($event['seq']) || $event['seq'] <= $lastSeq
                || !in_array($event['type'] ?? '', array('started', 'provider', 'operation'), true)) break;
            if ($event['type'] === 'operation' && ($event['operation']['operation_id'] ?? '') !== $id) break;
            $lastSeq = $event['seq'];
        }
        throw new UsageClientException('USAGE_STREAM_INTERRUPTED', 200, 'unknown', $id);
    }
}
