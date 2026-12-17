const net = require('node:net');

/**
 * Which addresses the guard lets a browser connect to: globally routable unicast only.
 *
 * It is an allow rule. IPv4 is allowed unless it falls in a special-purpose range (IANA's IPv4 Special-Purpose
 * Address Registry, plus multicast and the reserved 240/4). IPv6 is allowed only inside 2000::/3, the global
 * unicast block, and then not in the special ranges inside it. So loopback, the unspecified address, IPv4-mapped
 * and IPv4-translated addresses, unique local, link-local, multicast and every unassigned IPv6 block are refused
 * without being listed.
 */

const REFUSED_IPV4 = new net.BlockList();
for (const [network, prefix] of [
    ['0.0.0.0', 8], // "this network"
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // shared address space (carrier-grade NAT)
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, cloud metadata
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // documentation (TEST-NET-1)
    ['192.31.196.0', 24], // AS112-v4
    ['192.52.193.0', 24], // AMT
    ['192.88.99.0', 24], // deprecated 6to4 relay anycast
    ['192.168.0.0', 16], // private
    ['192.175.48.0', 24], // direct delegation AS112
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // documentation (TEST-NET-2)
    ['203.0.113.0', 24], // documentation (TEST-NET-3)
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, and the limited broadcast address
]) {
    REFUSED_IPV4.addSubnet(network, prefix, 'ipv4');
}

const GLOBAL_IPV6 = new net.BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

const REFUSED_IPV6 = new net.BlockList();
for (const [network, prefix] of [
    ['2001::', 23], // IETF protocol assignments, Teredo (which carries an IPv4 address), benchmarking, ORCHID
    ['2001:db8::', 32], // documentation
    ['2002::', 16], // 6to4, which carries an IPv4 address
    ['3fff::', 20], // documentation
]) {
    REFUSED_IPV6.addSubnet(network, prefix, 'ipv6');
}

/** An address as a host may be written in a URL: `[::1]` becomes `::1`. */
function unbracket(host) {
    return typeof host === 'string' && host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/**
 * Whether a resolved address is globally routable unicast. Anything that is not an IP address, or carries an
 * IPv6 zone (`fe80::1%en0`), is not.
 *
 * @param {string} address
 * @returns {boolean}
 */
function isPublicAddress(address) {
    const literal = unbracket(address);

    switch (net.isIP(literal)) {
        case 4:
            return !REFUSED_IPV4.check(literal, 'ipv4');
        case 6:
            // A zone id is link-local by definition; net.isIP accepts it, BlockList would not.
            if (literal.includes('%')) {
                return false;
            }

            return GLOBAL_IPV6.check(literal, 'ipv6') && !REFUSED_IPV6.check(literal, 'ipv6');
        default:
            return false;
    }
}

/**
 * Whether two literals are the same address of the same family (`::1` and `0:0:0:0:0:0:0:1` are; `127.0.0.1` and
 * `::ffff:127.0.0.1` are not).
 */
function sameAddress(a, b) {
    const left = unbracket(a);
    const right = unbracket(b);
    const family = net.isIP(left);

    if (family === 0 || family !== net.isIP(right)) {
        return false;
    }

    const type = family === 4 ? 'ipv4' : 'ipv6';
    const list = new net.BlockList();
    list.addAddress(right, type);

    return list.check(left, type);
}

module.exports = { isPublicAddress, sameAddress, unbracket };
