<?php

declare(strict_types=1);

namespace Rushing\SaloonPlaywright;

use GuzzleHttp\Client;
use GuzzleHttp\Promise\Create;
use GuzzleHttp\Promise\PromiseInterface;
use GuzzleHttp\Psr7\HttpFactory;
use GuzzleHttp\Psr7\Response as GuzzleResponse;
use Psr\Http\Message\ResponseInterface;
use Rushing\SaloonPlaywright\Exceptions\GuardedNavigationFailed;
use Saloon\Contracts\Sender;
use Saloon\Data\FactoryCollection;
use Saloon\Http\PendingRequest;
use Saloon\Http\Response;
use Saloon\Http\Senders\Factories\GuzzleMultipartBodyFactory;

class PlaywrightSender implements Sender
{
    private Client $guzzle;

    public function __construct(
        private readonly PlaywrightServiceConfig $config = new PlaywrightServiceConfig(),
        ?Client $guzzle = null,
    ) {
        $this->guzzle = $guzzle ?? new Client(['timeout' => $this->config->timeout]);
    }

    public function getFactoryCollection(): FactoryCollection
    {
        $factory = new HttpFactory();

        return new FactoryCollection(
            requestFactory: $factory,
            uriFactory: $factory,
            streamFactory: $factory,
            responseFactory: $factory,
            multipartBodyFactory: new GuzzleMultipartBodyFactory(),
        );
    }

    public function send(PendingRequest $pendingRequest): Response
    {
        if ($this->config->autoStart) {
            $this->ensureServiceRunning();
        }

        $psrRequest = $pendingRequest->createPsrRequest();

        /** @var string|null $script */
        $script = $pendingRequest->config()->get('playwright_script');

        /** @var string|null $challengeScript */
        $challengeScript = $pendingRequest->config()->get('challenge_script');

        // A guarded request goes to an endpoint of its own: an older service has no such route and answers 404
        // without opening the page, where it would ignore an unknown field on /navigate and open it.
        $guarded = $this->wantsGuard($pendingRequest->config()->get('block_private_hosts'));

        $options = [
            'json' => array_filter([
                // The PSR request's URI carries the query string; PendingRequest::getUrl() does not.
                'url' => (string) $psrRequest->getUri(),
                'method' => $pendingRequest->getMethod()->value,
                'headers' => $this->flattenHeaders($pendingRequest->headers()->all()),
                'mode' => $this->config->responseMode,
                'script' => $script,
                'challenge_script' => $challengeScript,
            ], fn (mixed $v) => $v !== null),
        ];

        if ($guarded) {
            $options['http_errors'] = false;
            // A redirect from the service (307/308 keep the method and body) would replay the payload onto any
            // address it names, /navigate included, before the answer is read. The guarded call follows none.
            $options['allow_redirects'] = false;
        }

        $serviceResponse = $this->guzzle->post(
            $this->config->serviceUrl.($guarded ? '/navigate-guarded' : '/navigate'),
            $options,
        );

        $data = $guarded
            ? $this->readGuardedAnswer($serviceResponse)
            : json_decode((string) $serviceResponse->getBody(), true);

        $status = is_array($data) ? (int) ($data['status'] ?? 200) : 200;
        $headers = is_array($data) && is_array($data['headers'] ?? null)
            ? $this->normalizeResponseHeaders($data['headers'])
            : [];

        if ($guarded) {
            // Read in Node, after the page was done: the page's server cannot set these.
            $headers = $this->withoutHeaders($headers, ['X-Playwright-Final-Url', 'X-Playwright-Blocked']);
            $headers['X-Playwright-Final-Url'] = (string) $data['final_url'];
            $headers['X-Playwright-Blocked'] = (string) $data['blocked'];
        }
        $body = is_array($data)
            ? match ($this->config->responseMode) {
                'body' => (string) ($data['body'] ?? ''),
                default => (string) ($data['html'] ?? ''),
            }
        : '';

        $psrResponse = new GuzzleResponse(
            status: $status,
            headers: $headers,
            body: $body,
        );

        /** @var class-string<Response> $responseClass */
        $responseClass = $pendingRequest->getResponseClass();

        return $responseClass::fromPsrResponse($psrResponse, $pendingRequest, $psrRequest);
    }

    public function sendAsync(PendingRequest $pendingRequest): PromiseInterface
    {
        return Create::promiseFor($this->send($pendingRequest));
    }

    /**
     * Whether the request asked for the guard. Only `true` and `false` (or no value) are read; anything else (`1`,
     * `'true'`, `'false'`, from an env file or a database) throws, so a value meant to turn the guard on can never
     * quietly send the request to the unguarded endpoint.
     */
    private function wantsGuard(mixed $value): bool
    {
        if ($value === null || is_bool($value)) {
            return $value === true;
        }

        throw new GuardedNavigationFailed(sprintf(
            'block_private_hosts must be true or false, got %s; the request was not sent.',
            get_debug_type($value),
        ));
    }

    /**
     * The guarded endpoint's answer, or an exception. It fails closed: a 404 (a service older than the guard), any
     * other error, and an answer without `blocked` and `final_url` all throw, and nothing falls back to /navigate.
     *
     * @return array<string, mixed> with `final_url` a string and `blocked` an int
     */
    private function readGuardedAnswer(ResponseInterface $serviceResponse): array
    {
        $statusCode = $serviceResponse->getStatusCode();
        $data = json_decode((string) $serviceResponse->getBody(), true);

        if ($statusCode === 404) {
            throw new GuardedNavigationFailed(
                "The Playwright service at {$this->config->serviceUrl} has no /navigate-guarded endpoint; ".
                'update it before sending requests with block_private_hosts.',
            );
        }

        if ($statusCode !== 200) {
            $error = is_array($data) && is_string($data['error'] ?? null) ? $data['error'] : 'no error given';

            throw new GuardedNavigationFailed("The guarded navigation failed ({$statusCode}): {$error}");
        }

        if (! is_array($data) || ! is_int($data['blocked'] ?? null) || ! is_string($data['final_url'] ?? null)) {
            throw new GuardedNavigationFailed(
                'The Playwright service answered a guarded request without its blocked and final_url fields.',
            );
        }

        /** @var array<string, mixed> $data */
        return $data;
    }

    /**
     * @param  array<string, string|string[]>  $headers
     * @param  list<string>  $names
     * @return array<string, string|string[]>
     */
    private function withoutHeaders(array $headers, array $names): array
    {
        $drop = array_map('strtolower', $names);

        return array_filter(
            $headers,
            fn (string $name) => ! in_array(strtolower($name), $drop, true),
            ARRAY_FILTER_USE_KEY,
        );
    }

    private function ensureServiceRunning(): void
    {
        try {
            $this->guzzle->get($this->config->serviceUrl.'/health', ['timeout' => 2]);

            return;
        } catch (\Throwable) {
            // Service not responding; attempt to start it
        }

        $lockPath = sys_get_temp_dir().'/playwright-sender-'.md5($this->config->serviceUrl).'.lock';
        $lock = fopen($lockPath, 'c');

        if ($lock === false) {
            return;
        }

        flock($lock, LOCK_EX);

        try {
            // Another worker may have started the service while we waited for the lock
            try {
                $this->guzzle->get($this->config->serviceUrl.'/health', ['timeout' => 2]);

                return;
            } catch (\Throwable) {
                // Still down; we start it
            }

            $serviceDir = dirname(__DIR__).'/playwright-service';
            $port = (int) (parse_url($this->config->serviceUrl, PHP_URL_PORT) ?? 3000);

            exec(sprintf(
                'PORT=%d nohup node %s/index.js > /dev/null 2>&1 &',
                $port,
                escapeshellarg($serviceDir),
            ));

            $ready = false;

            for ($i = 0; $i < 20; $i++) {
                usleep(500_000);

                try {
                    $this->guzzle->get($this->config->serviceUrl.'/health', ['timeout' => 1]);
                    $ready = true;
                    break;
                } catch (\Throwable) {
                    // Still starting up
                }
            }

            if (! $ready) {
                throw new \RuntimeException(
                    "Playwright service at {$this->config->serviceUrl} could not be started. ".
                    "Run manually: cd {$serviceDir} && npm install && node index.js",
                );
            }
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    /**
     * Flatten PSR-7 multi-value headers into single string values.
     *
     * @param  array<string, mixed>  $headers
     * @return array<string, string>
     */
    private function flattenHeaders(array $headers): array
    {
        return array_map(
            fn (mixed $value) => is_array($value) ? implode(', ', $value) : (string) $value,
            $headers,
        );
    }

    /**
     * Normalize response headers from the Playwright service into PSR-7-safe values.
     *
     * Playwright joins multi-value headers (e.g. Akamai's `server-timing`) with newlines, but Guzzle/PSR-7
     * reject header values containing CR/LF. Split such values back into an array of individual values so
     * the data is preserved and the response can be constructed without throwing.
     *
     * @param  array<string, mixed>  $headers
     * @return array<string, string|string[]>
     */
    private function normalizeResponseHeaders(array $headers): array
    {
        $normalized = [];

        foreach ($headers as $name => $value) {
            $values = is_array($value) ? $value : [(string) $value];

            $split = [];

            foreach ($values as $single) {
                // preg_split returns false only on a regex failure, which this pattern does not have; were it to,
                // the value is kept whole as one part.
                $parts = preg_split('/\r\n|\r|\n/', (string) $single);

                foreach ($parts === false ? [(string) $single] : $parts as $part) {
                    $part = trim($part);

                    if ($part !== '') {
                        $split[] = $part;
                    }
                }
            }

            if ($split === []) {
                continue;
            }

            $normalized[$name] = count($split) === 1 ? $split[0] : $split;
        }

        return $normalized;
    }
}
