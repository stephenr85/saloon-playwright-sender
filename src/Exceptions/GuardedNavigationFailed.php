<?php

declare(strict_types=1);

namespace Rushing\SaloonPlaywright\Exceptions;

use RuntimeException;

/**
 * A request with `block_private_hosts` could not be answered under the guard: the service has no guarded endpoint
 * (it is older than the guard), refused the URL, failed, or gave an answer without the guard's fields. The sender
 * never falls back to the unguarded endpoint.
 */
class GuardedNavigationFailed extends RuntimeException
{
}
