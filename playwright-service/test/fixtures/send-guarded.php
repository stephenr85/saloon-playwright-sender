<?php

// Sends one request through PlaywrightSender and prints the outcome as JSON. Used by test/old-service.test.js.
// Usage: php send-guarded.php <service url> <page url> <1|0 block_private_hosts>

declare(strict_types=1);

require __DIR__.'/../../../vendor/autoload.php';

use Rushing\SaloonPlaywright\PlaywrightSender;
use Rushing\SaloonPlaywright\PlaywrightServiceConfig;
use Saloon\Enums\Method;
use Saloon\Http\Connector;
use Saloon\Http\PendingRequest;
use Saloon\Http\Request;

[, $serviceUrl, $pageUrl, $guarded] = $argv;

$parts = parse_url($pageUrl);
$base = sprintf('%s://%s:%d', $parts['scheme'], $parts['host'], $parts['port']);

$connector = new class ($base) extends Connector {
    public function __construct(private string $base)
    {
    }

    public function resolveBaseUrl(): string
    {
        return $this->base;
    }
};

$request = new class ($parts['path'] ?? '/', $guarded === '1') extends Request {
    protected Method $method = Method::GET;

    public function __construct(private string $path, private bool $guarded)
    {
    }

    public function resolveEndpoint(): string
    {
        return $this->path;
    }

    public function defaultConfig(): array
    {
        return $this->guarded ? ['block_private_hosts' => true] : [];
    }
};

$sender = new PlaywrightSender(new PlaywrightServiceConfig(serviceUrl: $serviceUrl, timeout: 60));

try {
    $response = $sender->send(new PendingRequest($connector, $request));
    echo json_encode(['threw' => null, 'message' => null, 'status' => $response->status()]), "\n";
} catch (Throwable $e) {
    echo json_encode(['threw' => $e::class, 'message' => $e->getMessage(), 'status' => null]), "\n";
}
