import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeIp,
  isPrivateOrLoopback,
  getWifiRoomKey,
  getLanAddresses,
  isLocalOrLanHost,
} from '../server/network.js';

test('normalizeIp handles IPv4-mapped IPv6, loopback, and comma-separated headers', () => {
  assert.equal(normalizeIp('::ffff:192.168.1.42'), '192.168.1.42');
  assert.equal(normalizeIp('::1'), '127.0.0.1');
  assert.equal(normalizeIp('203.0.113.5, 10.0.0.1'), '203.0.113.5');
  assert.equal(normalizeIp('fe80::1%eth0'), 'fe80::1');
});

test('isPrivateOrLoopback identifies RFC1918 and loopback addresses', () => {
  assert.equal(isPrivateOrLoopback('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopback('192.168.0.15'), true);
  assert.equal(isPrivateOrLoopback('10.24.5.1'), true);
  assert.equal(isPrivateOrLoopback('172.16.0.10'), true);
  assert.equal(isPrivateOrLoopback('172.32.0.10'), false);
  assert.equal(isPrivateOrLoopback('8.8.8.8'), false);
});

test('getWifiRoomKey groups localhost and same-LAN devices together', () => {
  const mockLan = [{ address: '192.168.1.50' }];
  const hostRoom = getWifiRoomKey('127.0.0.1', mockLan);
  const phoneRoom = getWifiRoomKey('::ffff:192.168.1.99', mockLan);
  const otherSubRoom = getWifiRoomKey('192.168.2.10', mockLan);

  assert.equal(hostRoom, 'wifi:lan:192.168.1');
  assert.equal(hostRoom, phoneRoom);
  assert.notEqual(hostRoom, otherSubRoom);
});

test('getWifiRoomKey groups public IPv4 exactly and IPv6 by /64 prefix', () => {
  assert.equal(getWifiRoomKey('198.51.100.22', []), 'wifi:wan4:198.51.100.22');
  assert.equal(
    getWifiRoomKey('2001:db8:abcd:0012:1111:2222:3333:4444', []),
    getWifiRoomKey('2001:db8:abcd:0012:aaaa:bbbb:cccc:dddd', [])
  );
});

test('getLanAddresses skips virtual/Docker/APIPA interfaces and prioritizes Wi-Fi', () => {
  const mocked = {
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    docker0: [{ family: 'IPv4', internal: false, address: '172.17.0.1' }],
    'br-abc123': [{ family: 'IPv4', internal: false, address: '172.18.0.1' }],
    eth0: [{ family: 'IPv4', internal: false, address: '169.254.10.2' }],
    enp3s0: [{ family: 'IPv4', internal: false, address: '10.0.0.15' }],
    wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.44' }],
  };

  const list = getLanAddresses(mocked);
  assert.deepEqual(
    list.map((e) => e.address),
    ['192.168.1.44', '10.0.0.15']
  );
});

test('isLocalOrLanHost distinguishes local/LAN hosts from public domains', () => {
  assert.equal(isLocalOrLanHost('localhost:3000'), true);
  assert.equal(isLocalOrLanHost('192.168.1.44:3000'), true);
  assert.equal(isLocalOrLanHost('my-mac.local:3000'), true);
  assert.equal(isLocalOrLanHost('beamdrop.onrender.com'), false);
});
