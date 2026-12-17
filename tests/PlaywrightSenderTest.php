<?php

declare(strict_types=1);

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Psr7\Response as GuzzleResponse;
use Psr\Http\Message\RequestInterface;
use Rushing\SaloonPlaywright\Exceptions\GuardedNavigationFailed;
use Rushing\SaloonPlaywright\PlaywrightSender;
use Rushing\SaloonPlaywright\PlaywrightServiceConfig;
use Saloon\Data\FactoryCollection;
use Saloon\Enums\Method;
use Saloon\Http\Connector;
use Saloon\Http\PendingRequest;
use Saloon\Http\Request;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeGuzzleMock(int $status, array $body): Client
{
    $mock = new MockHandler([
        new GuzzleResponse(200, ['Content-Type' => 'application/json'], json_encode($body)),
    ]);

    return new Client(['handler' => HandlerStack::create($mock)]);
}

function makePendingRequest(string $baseUrl = 'https://example.com', string $endpoint = '/test'): PendingRequest
{
    $connector = new class ($baseUrl) extends Connector {
        public function __construct(private string $base)
        {
        }

        public function resolveBaseUrl(): string
        {
            return $this->base;
        }
    };

    $request = new class ($endpoint) extends Request {
        protected Method $method = Method::GET;

        public function __construct(private string $endpoint)
        {
        }

        public function resolveEndpoint(): string
        {
            return $this->endpoint;
        }
    };

    return new PendingRequest($connector, $request);
}

// ---------------------------------------------------------------------------
// PlaywrightServiceConfig
// ---------------------------------------------------------------------------

describe('PlaywrightServiceConfig', function () {
    it('uses sensible defaults', function () {
        $config = new PlaywrightServiceConfig();

        expect($config->serviceUrl)->toBe('http://localhost:3000')
            ->and($config->timeout)->toBe(30)
            ->and($config->responseMode)->toBe('html')
            ->and($config->autoStart)->toBeFalse();
    });

    it('accepts custom values', function () {
        $config = new PlaywrightServiceConfig(
            serviceUrl: 'http://playwright:4000',
            timeout: 60,
            responseMode: 'body',
        );

        expect($config->serviceUrl)->toBe('http://playwright:4000')
            ->and($config->timeout)->toBe(60)
            ->and($config->responseMode)->toBe('body');
    });
});

// ---------------------------------------------------------------------------
// PlaywrightSender
// ---------------------------------------------------------------------------

describe('PlaywrightSender', function () {
    it('returns a valid FactoryCollection', function () {
        $sender = new PlaywrightSender();

        expect($sender->getFactoryCollection())->toBeInstanceOf(FactoryCollection::class);
    });

    it('sends a request and returns a Saloon Response with html body', function () {
        $servicePayload = [
            'status' => 200,
            'headers' => ['content-type' => 'text/html'],
            'html' => '<html><body>Hello</body></html>',
            'body' => null,
        ];

        $sender = new PlaywrightSender(
            config: new PlaywrightServiceConfig(responseMode: 'html'),
            guzzle: makeGuzzleMock(200, $servicePayload),
        );

        $response = $sender->send(makePendingRequest());

        expect($response->status())->toBe(200)
            ->and($response->body())->toBe('<html><body>Hello</body></html>');
    });

    it('sends a request and returns a Saloon Response with raw body', function () {
        $servicePayload = [
            'status' => 200,
            'headers' => ['content-type' => 'application/json'],
            'html' => null,
            'body' => '{"id":1}',
        ];

        $sender = new PlaywrightSender(
            config: new PlaywrightServiceConfig(responseMode: 'body'),
            guzzle: makeGuzzleMock(200, $servicePayload),
        );

        $response = $sender->send(makePendingRequest());

        expect($response->status())->toBe(200)
            ->and($response->body())->toBe('{"id":1}');
    });

    it('passes non-200 status codes through from the service', function () {
        $servicePayload = [
            'status' => 404,
            'headers' => [],
            'html' => '<html>Not Found</html>',
            'body' => null,
        ];

        $sender = new PlaywrightSender(
            guzzle: makeGuzzleMock(200, $servicePayload),
        );

        $response = $sender->send(makePendingRequest());

        expect($response->status())->toBe(404)
            ->and($response->failed())->toBeTrue();
    });

    it('forwards the target URL to the Node service', function () {
        $capturedBody = null;

        $mock = new MockHandler([
            function (RequestInterface $request) use (&$capturedBody) {
                $capturedBody = json_decode((string) $request->getBody(), true);

                return new GuzzleResponse(200, [], json_encode([
                    'status' => 200,
                    'headers' => [],
                    'html' => '',
                    'body' => null,
                ]));
            },
        ]);

        $guzzle = new Client(['handler' => HandlerStack::create($mock)]);
        $sender = new PlaywrightSender(guzzle: $guzzle);

        $sender->send(makePendingRequest('https://imdb.com', '/title/tt0111161/locations/'));

        expect($capturedBody['url'])->toBe('https://imdb.com/title/tt0111161/locations/');
    });

    it('forwards the query string with the target URL', function () {
        $capturedBody = null;

        $mock = new MockHandler([
            function (\Psr\Http\Message\RequestInterface $request) use (&$capturedBody) {
                $capturedBody = json_decode((string) $request->getBody(), true);

                return new GuzzleResponse(200, [], json_encode(['status' => 200, 'headers' => [], 'html' => '']));
            },
        ]);

        $pendingRequest = makePendingRequest('https://shop.example', '/products.json');
        $pendingRequest->query()->merge(['page' => 3, 'limit' => 250]);

        (new PlaywrightSender(guzzle: new Client(['handler' => HandlerStack::create($mock)])))->send($pendingRequest);

        expect($capturedBody['url'])->toBe('https://shop.example/products.json?page=3&limit=250');
    });

    it('omits the script key when no playwright_script config is set', function () {
        $capturedBody = null;

        $mock = new MockHandler([
            function (RequestInterface $request) use (&$capturedBody) {
                $capturedBody = json_decode((string) $request->getBody(), true);

                return new GuzzleResponse(200, [], json_encode([
                    'status' => 200,
                    'headers' => [],
                    'html' => '',
                    'body' => null,
                ]));
            },
        ]);

        $sender = new PlaywrightSender(guzzle: new Client(['handler' => HandlerStack::create($mock)]));
        $sender->send(makePendingRequest());

        expect($capturedBody)->toHaveKey('url')
            ->and($capturedBody)->not->toHaveKey('script');
    });

    it('performs a health check before navigating when autoStart is enabled', function () {
        $requestLog = [];

        $mock = new MockHandler([
            function (RequestInterface $request) use (&$requestLog) {
                $requestLog[] = $request->getUri()->getPath();

                return new GuzzleResponse(200, [], json_encode(['ok' => true]));
            },
            function (RequestInterface $request) use (&$requestLog) {
                $requestLog[] = $request->getUri()->getPath();

                return new GuzzleResponse(200, [], json_encode([
                    'status' => 200,
                    'headers' => [],
                    'html' => '<html></html>',
                    'body' => null,
                ]));
            },
        ]);

        $sender = new PlaywrightSender(
            config: new PlaywrightServiceConfig(autoStart: true),
            guzzle: new Client(['handler' => HandlerStack::create($mock)]),
        );

        $sender->send(makePendingRequest());

        expect($requestLog)->toBe(['/health', '/navigate']);
    });

    it('forwards playwright_script from request config to the Node service', function () {
        $capturedBody = null;

        $mock = new MockHandler([
            function (RequestInterface $request) use (&$capturedBody) {
                $capturedBody = json_decode((string) $request->getBody(), true);

                return new GuzzleResponse(200, [], json_encode([
                    'status' => 200,
                    'headers' => [],
                    'html' => '',
                    'body' => null,
                ]));
            },
        ]);

        $guzzle = new Client(['handler' => HandlerStack::create($mock)]);
        $sender = new PlaywrightSender(guzzle: $guzzle);

        $connector = new class ('https://example.com') extends Connector {
            public function __construct(private string $base)
            {
            }

            public function resolveBaseUrl(): string
            {
                return $this->base;
            }
        };

        $request = new class () extends Request {
            protected Method $method = Method::GET;

            public function resolveEndpoint(): string
            {
                return '/test';
            }

            public function defaultConfig(): array
            {
                return ['playwright_script' => "await page.click('.load-more');"];
            }
        };

        $sender->send(new PendingRequest($connector, $request));

        expect($capturedBody['script'])->toBe("await page.click('.load-more');");
    });

    it('builds a response without throwing when headers contain newline-joined values', function () {
        $servicePayload = [
            'status' => 200,
            'headers' => [
                'content-type' => 'text/html',
                // Akamai joins multi-value headers with newlines; Guzzle/PSR-7 reject CR/LF in values.
                'server-timing' => "edge; dur=21\norigin; dur=1162\ncdn-cache; desc=MISS",
            ],
            'html' => '<html><body>ok</body></html>',
            'body' => null,
        ];

        $sender = new PlaywrightSender(
            guzzle: makeGuzzleMock(200, $servicePayload),
        );

        $response = $sender->send(makePendingRequest());

        expect($response->status())->toBe(200)
            ->and($response->body())->toBe('<html><body>ok</body></html>')
            ->and($response->header('server-timing'))->toContain('edge; dur=21');
    });

    it('returns a fulfilled promise from sendAsync', function () {
        $servicePayload = [
            'status' => 200,
            'headers' => [],
            'html' => '<html></html>',
            'body' => null,
        ];

        $sender = new PlaywrightSender(
            guzzle: makeGuzzleMock(200, $servicePayload),
        );

        $promise = $sender->sendAsync(makePendingRequest());
        $response = $promise->wait();

        expect($response->status())->toBe(200);
    });
});

// ---------------------------------------------------------------------------
// block_private_hosts
// ---------------------------------------------------------------------------

/**
 * A pending request whose config carries the given values.
 *
 * @param  array<string, mixed>  $config
 */
function makeConfiguredRequest(array $config): PendingRequest
{
    $connector = new class ('https://menus.example') extends Connector {
        public function __construct(private string $base)
        {
        }

        public function resolveBaseUrl(): string
        {
            return $this->base;
        }
    };

    $request = new class ($config) extends Request {
        protected Method $method = Method::GET;

        /** @param array<string, mixed> $config */
        public function __construct(private array $settings)
        {
        }

        public function resolveEndpoint(): string
        {
            return '/menu';
        }

        public function defaultConfig(): array
        {
            return $this->settings;
        }
    };

    return new PendingRequest($connector, $request);
}

/**
 * A Guzzle client that answers each call with the next response and records every request it was sent.
 *
 * @param  list<GuzzleResponse>  $responses
 * @param  list<RequestInterface>  $sent
 */
function makeRecordingGuzzle(array $responses, array &$sent): Client
{
    $stack = HandlerStack::create(new MockHandler($responses));
    // At the bottom of the stack, under Guzzle's redirect middleware, so a followed redirect is recorded too.
    $stack->unshift(function (callable $handler) use (&$sent) {
        return function (RequestInterface $request, array $options) use ($handler, &$sent) {
            $sent[] = $request;

            return $handler($request, $options);
        };
    });

    return new Client(['handler' => $stack]);
}

describe('block_private_hosts', function () {
    it('changes nothing with the option off: same endpoint, same payload, no added headers', function () {
        $sent = [];
        $answer = new GuzzleResponse(200, [], json_encode([
            'status' => 200,
            'headers' => ['content-type' => 'text/html'],
            'html' => '<html>menu</html>',
            'body' => null,
        ]));

        foreach ([[], ['block_private_hosts' => false]] as $config) {
            $sent = [];
            $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([$answer], $sent));
            $response = $sender->send(makeConfiguredRequest($config));

            expect($sent)->toHaveCount(1)
                ->and($sent[0]->getUri()->getPath())->toBe('/navigate')
                ->and(json_decode((string) $sent[0]->getBody(), true))->toBe([
                    'url' => 'https://menus.example/menu',
                    'method' => 'GET',
                    'headers' => [],
                    'mode' => 'html',
                ])
                ->and($response->body())->toBe('<html>menu</html>')
                ->and($response->header('X-Playwright-Final-Url'))->toBeNull()
                ->and($response->header('X-Playwright-Blocked'))->toBeNull();
        }
    });

    it('sends a guarded request to /navigate-guarded with the same fields', function () {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse(200, [], json_encode([
                'status' => 200,
                'headers' => [],
                'html' => '<html>menu</html>',
                'body' => null,
                'final_url' => 'https://menus.example/menu',
                'blocked' => 0,
            ])),
        ], $sent));

        $sender->send(makeConfiguredRequest(['block_private_hosts' => true, 'playwright_script' => 'await 1;']));

        expect($sent)->toHaveCount(1)
            ->and($sent[0]->getUri()->getPath())->toBe('/navigate-guarded')
            ->and(json_decode((string) $sent[0]->getBody(), true))->toBe([
                'url' => 'https://menus.example/menu',
                'method' => 'GET',
                'headers' => [],
                'mode' => 'html',
                'script' => 'await 1;',
            ]);
    });

    it('gives final_url and blocked to PHP as headers, over any the page server sent', function () {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse(200, [], json_encode([
                'status' => 200,
                'headers' => [
                    'content-type' => 'text/html',
                    'x-playwright-final-url' => 'https://forged.example/',
                    'X-PLAYWRIGHT-BLOCKED' => '0',
                ],
                'html' => '<html>menu</html>',
                'body' => null,
                'final_url' => 'https://menus.example/menu?from=redirect',
                'blocked' => 3,
            ])),
        ], $sent));

        $response = $sender->send(makeConfiguredRequest(['block_private_hosts' => true]));
        $headers = array_change_key_case($response->headers()->all());

        expect($response->header('X-Playwright-Final-Url'))->toBe('https://menus.example/menu?from=redirect')
            ->and($response->header('X-Playwright-Blocked'))->toBe('3')
            ->and($headers['x-playwright-final-url'])->toBe('https://menus.example/menu?from=redirect')
            ->and($headers['x-playwright-blocked'])->toBe('3')
            ->and($response->header('content-type'))->toBe('text/html');
    });

    it('reads the raw body under the guard in body mode', function () {
        $sent = [];
        $sender = new PlaywrightSender(
            config: new PlaywrightServiceConfig(responseMode: 'body'),
            guzzle: makeRecordingGuzzle([
                new GuzzleResponse(200, [], json_encode([
                    'status' => 200,
                    'headers' => [],
                    'html' => null,
                    'body' => '{"menu":[]}',
                    'final_url' => 'https://menus.example/menu',
                    'blocked' => 0,
                ])),
            ], $sent),
        );

        $response = $sender->send(makeConfiguredRequest(['block_private_hosts' => true]));

        expect($response->body())->toBe('{"menu":[]}')
            ->and($response->header('X-Playwright-Blocked'))->toBe('0');
    });

    it('throws, and does not fall back to /navigate, when the service has no guarded endpoint', function () {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse(404, ['content-type' => 'text/html'], 'Cannot POST /navigate-guarded'),
            new GuzzleResponse(200, [], json_encode(['status' => 200, 'headers' => [], 'html' => 'opened'])),
        ], $sent));

        expect(fn () => $sender->send(makeConfiguredRequest(['block_private_hosts' => true])))
            ->toThrow(GuardedNavigationFailed::class, 'has no /navigate-guarded endpoint');

        expect($sent)->toHaveCount(1)
            ->and($sent[0]->getUri()->getPath())->toBe('/navigate-guarded');
    });

    it('follows no redirect from the service, so the payload never reaches /navigate', function (int $status) {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse($status, ['Location' => '/navigate'], ''),
            new GuzzleResponse(200, [], json_encode(['status' => 200, 'headers' => [], 'html' => 'opened unguarded'])),
        ], $sent));

        expect(fn () => $sender->send(makeConfiguredRequest(['block_private_hosts' => true])))
            ->toThrow(GuardedNavigationFailed::class, "The guarded navigation failed ({$status})");

        expect($sent)->toHaveCount(1)
            ->and($sent[0]->getUri()->getPath())->toBe('/navigate-guarded');
    })->with([
        '307 Temporary Redirect' => [307],
        '308 Permanent Redirect' => [308],
    ]);

    it('throws on an answer with no blocked field', function () {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse(200, [], json_encode([
                'status' => 200,
                'headers' => [],
                'html' => '<html></html>',
                'final_url' => 'https://menus.example/menu',
            ])),
        ], $sent));

        expect(fn () => $sender->send(makeConfiguredRequest(['block_private_hosts' => true])))
            ->toThrow(GuardedNavigationFailed::class, 'without its blocked and final_url fields');
    });

    it('throws on an answer with no final_url field', function () {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse(200, [], json_encode([
                'status' => 200,
                'headers' => [],
                'html' => '<html></html>',
                'blocked' => 0,
            ])),
        ], $sent));

        expect(fn () => $sender->send(makeConfiguredRequest(['block_private_hosts' => true])))
            ->toThrow(GuardedNavigationFailed::class);
    });

    it('throws with the service error when the guarded request fails or is refused', function (int $code, string $error) {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse($code, [], json_encode(['error' => $error])),
        ], $sent));

        expect(fn () => $sender->send(makeConfiguredRequest(['block_private_hosts' => true])))
            ->toThrow(GuardedNavigationFailed::class, $error);

        expect($sent)->toHaveCount(1);
    })->with([
        'a refused URL' => [400, 'refused: file: is not http or https'],
        'a proxy that cannot start' => [500, 'listen EADDRINUSE: address already in use 127.0.0.1:1'],
    ]);
});

describe('block_private_hosts values', function () {
    it('throws on a value that is not true, false or null, before anything is sent', function (mixed $value) {
        $sent = [];
        $sender = new PlaywrightSender(guzzle: makeRecordingGuzzle([
            new GuzzleResponse(200, [], json_encode(['status' => 200, 'headers' => [], 'html' => 'opened'])),
        ], $sent));

        expect(fn () => $sender->send(makeConfiguredRequest(['block_private_hosts' => $value])))
            ->toThrow(GuardedNavigationFailed::class, 'block_private_hosts must be true or false');

        expect($sent)->toBe([]);
    })->with([
        'the integer 1' => [1],
        'the string true' => ['true'],
        'the string 1' => ['1'],
        'the string false' => ['false'],
        'the integer 0' => [0],
        'an empty string' => [''],
        'an array' => [[true]],
    ]);
});
