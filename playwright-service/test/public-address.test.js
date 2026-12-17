const test = require('node:test');
const assert = require('node:assert/strict');
const { isPublicAddress, sameAddress } = require('../lib/public-address');
const { parseAuthority } = require('../lib/guard-proxy');

test('globally routable unicast addresses are public', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.215.14', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e']) {
        assert.equal(isPublicAddress(address), true, address);
    }
});

test('every special-purpose address is refused', () => {
    for (const address of [
        '0.0.0.0', '0.1.2.3', '10.0.0.1', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.255.255.254',
        '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1',
        '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
        '::', '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:8.8.8.8', '::127.0.0.1', '64:ff9b::808:808',
        '100::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%en0', 'febf::1', 'ff02::1', 'ff0e::1',
        '2001:db8::1', '2001::1', '2002:7f00:1::1', '3fff::1', '4000::1',
        'localhost', 'example.com', '', 'not an address',
    ]) {
        assert.equal(isPublicAddress(address), false, address);
    }
});

test('sameAddress compares one family, in any spelling', () => {
    assert.equal(sameAddress('::1', '0:0:0:0:0:0:0:1'), true);
    assert.equal(sameAddress('[::1]', '::1'), true);
    assert.equal(sameAddress('127.0.0.1', '127.0.0.1'), true);
    assert.equal(sameAddress('::ffff:127.0.0.1', '127.0.0.1'), false);
    assert.equal(sameAddress('127.0.0.2', '127.0.0.1'), false);
    assert.equal(sameAddress('localhost', '127.0.0.1'), false);
});

test('a CONNECT authority is read as host and port', () => {
    assert.deepEqual(parseAuthority('example.com:443'), { hostname: 'example.com', port: 443 });
    assert.deepEqual(parseAuthority('[::1]:8443'), { hostname: '::1', port: 8443 });
    assert.deepEqual(parseAuthority('[::ffff:7f00:1]:80'), { hostname: '::ffff:7f00:1', port: 80 });
    assert.deepEqual(parseAuthority('example.com'), { hostname: null, port: 0 });
    assert.deepEqual(parseAuthority('example.com:0'), { hostname: 'example.com', port: 0 });
    assert.deepEqual(parseAuthority('example.com:70000'), { hostname: 'example.com', port: 0 });
});
