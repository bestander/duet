import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseChannel, parseWifiJson, formatWifi } from '../src/nettest/wifi.js';
import { KODI_DISCOVERY_PORTS, SIGNATURE_PORTS } from '../src/discover.js';

describe('nettest wifi', () => {
  it('parseChannel detects 5 GHz', () => {
    const p = parseChannel('153 (5GHz, 80MHz)');
    assert.equal(p.band, '5GHz');
    assert.equal(p.widthMHz, 80);
  });

  it('parseChannel detects 2.4 GHz', () => {
    const p = parseChannel('6 (2GHz, 20MHz)');
    assert.equal(p.band, '2.4GHz');
  });

  it('parseWifiJson reads connected network', () => {
    const w = parseWifiJson({
      SPAirPortDataType: [{
        spairport_airport_interfaces: [{
          _name: 'en0',
          spairport_current_network_information: {
            _name: 'Home',
            spairport_network_channel: '36 (5GHz, 80MHz)',
            spairport_network_phymode: '802.11ac',
            spairport_network_rate: 234,
            spairport_signal_noise: '-50 dBm / -90 dBm',
          },
        }],
      }],
    });
    assert.ok(w);
    assert.equal(w!.ssid, 'Home');
    assert.equal(w!.is5GHz, true);
    assert.equal(w!.txRateMbps, 234);
  });

  it('formatWifi fails on 2.4 GHz', () => {
    const f = formatWifi({
      interface: 'en0',
      ssid: 'Home',
      channel: '6 (2GHz, 20MHz)',
      band: '2.4GHz',
      is5GHz: false,
    });
    assert.equal(f.ok, false);
    assert.match(f.line, /✗/);
  });
});

describe('kodi discovery ports', () => {
  it('does not probe AirPlay ports that reset Screen Mirroring', () => {
    assert.equal(KODI_DISCOVERY_PORTS.includes(SIGNATURE_PORTS.airplayHttp), false);
    assert.equal(KODI_DISCOVERY_PORTS.includes(SIGNATURE_PORTS.airplayVideo), false);
    assert.deepEqual(KODI_DISCOVERY_PORTS, [SIGNATURE_PORTS.kodiHttp]);
  });
});
