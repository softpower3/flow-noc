const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { RouterOSAPI } = require('node-routeros');
const { Channel } = require('node-routeros/dist/Channel');

const execFileAsync = promisify(execFile);
const WG_VPS_IFACE = process.env.VPS_WG_IFACE || 'wg0';

// RouterOS v7 responde "!empty" seguido de "!done" cuando un /print no tiene filas; ignoramos "!empty" para que "!done" cierre el canal con [].
const origProcessPacket = Channel.prototype.processPacket;
Channel.prototype.processPacket = function (packet) {
  if (packet && packet[0] === '!empty') {
    return;
  }
  return origProcessPacket.call(this, packet);
};

function formatRouterError(err) {
  if (!err) return 'Error desconocido';
  if (err.message) return err.message;
  if (err.errno === -113 || err.code === 'EHOSTUNREACH') {
    return 'Nodo inalcanzable por WireGuard (EHOSTUNREACH). Verifica el peer en el VPS.';
  }
  if (err.errno === -111 || err.code === 'ECONNREFUSED') {
    return 'Conexión rechazada en el puerto API del MikroTik.';
  }
  if (err.errno === -110 || err.code === 'ETIMEDOUT') {
    return 'Tiempo de espera agotado conectando al MikroTik.';
  }
  return err.errno ? `Error RouterOS/Red (${err.errno})` : String(err);
}

const IS_MOCK = String(process.env.MIKROTIK_MOCK || 'false').toLowerCase() === 'true';
const API_TIMEOUT = Number(process.env.MIKROTIK_TIMEOUT_MS || 4000);

/**
 * Genera un par de claves criptográficas WireGuard válidas (Curve25519 / X25519 en Base64 de 32 bytes).
 */
function generateWireGuardKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' }
  });
  // Los últimos 32 bytes en DER SPKI/PKCS8 corresponden a la clave raw X25519
  const rawPub = publicKey.subarray(publicKey.length - 32);
  const rawPriv = privateKey.subarray(privateKey.length - 32);
  return {
    publicKey: rawPub.toString('base64'),
    privateKey: rawPriv.toString('base64')
  };
}

async function withRouter(node, fn) {
  const conn = new RouterOSAPI({
    host: node.wg_ip,
    user: node.api_user,
    password: node.api_pass,
    port: Number(node.api_port || 8728),
    timeout: Math.ceil(API_TIMEOUT / 1000)
  });

  await conn.connect();
  try {
    return await fn(conn);
  } finally {
    try {
      await conn.close();
    } catch (_) {
      // ignore close errors
    }
  }
}

async function testNodeConnection(node) {
  if (IS_MOCK) {
    const ms = Math.floor(Math.random() * 12) + 7;
    return {
      ok: true,
      mode: 'mock',
      latencyMs: ms,
      cpuLoad: node.cpu || '15%',
      uptime: node.uptime || '14d 02h',
      boardName: node.model
    };
  }

  const start = Date.now();
  return withRouter(node, async (conn) => {
    const res = await conn.write('/system/resource/print');
    const r = res && res[0] ? res[0] : {};
    return {
      ok: true,
      mode: 'live',
      latencyMs: Date.now() - start,
      cpuLoad: `${r['cpu-load'] || 0}%`,
      uptime: r.uptime || '0s',
      boardName: r['board-name'] || node.model
    };
  });
}

async function getNodeTelemetry(node) {
  if (IS_MOCK) {
    const baseCpu = parseInt(node.cpu, 10) || 16;
    const cpu = Math.min(92, Math.max(6, baseCpu + Math.floor(Math.random() * 9) - 4));
    const ram = Math.min(88, Math.max(22, cpu + 18));
    return {
      online: node.status !== 'offline',
      mode: 'mock',
      cpu,
      ram,
      rxMbps: Number((Math.random() * 140 + 65).toFixed(1)),
      txMbps: Number((Math.random() * 45 + 18).toFixed(1)),
      pingMs: Math.floor(Math.random() * 10) + 8,
      uptime: node.uptime || '14d 02h'
    };
  }

  try {
    const start = Date.now();
    return await withRouter(node, async (conn) => {
      const [resource] = await conn.write('/system/resource/print');
      const totalMem = Number(resource['total-memory'] || 1);
      const freeMem = Number(resource['free-memory'] || 0);
      const ramPct = Math.round(((totalMem - freeMem) / totalMem) * 100);

      let rxMbps = 0;
      let txMbps = 0;
      try {
        const traffic = await conn.write('/interface/monitor-traffic', [
          `=interface=${node.wan_iface || 'ether1'}`,
          '=once='
        ]);
        if (traffic && traffic[0]) {
          rxMbps = Number((Number(traffic[0]['rx-bits-per-second'] || 0) / 1_000_000).toFixed(1));
          txMbps = Number((Number(traffic[0]['tx-bits-per-second'] || 0) / 1_000_000).toFixed(1));
        }
      } catch (_) {
        // Si la interfaz WAN tiene otro nombre, devolvemos 0 sin romper telemetría
      }

      return {
        online: true,
        mode: 'live',
        cpu: Number(resource['cpu-load'] || 0),
        ram: ramPct,
        rxMbps,
        txMbps,
        pingMs: Date.now() - start,
        uptime: resource.uptime || '0s'
      };
    });
  } catch (err) {
    return {
      online: false,
      mode: 'live',
      cpu: 0,
      ram: 0,
      rxMbps: 0,
      txMbps: 0,
      pingMs: null,
      error: err.message
    };
  }
}

async function setClientCutStatus(node, client, cut) {
  if (IS_MOCK || !node) {
    return { ok: true, mode: 'mock', action: cut ? 'cut' : 'restore' };
  }

  const clientIp = client.ip ? String(client.ip).trim() : '';

  return withRouter(node, async (conn) => {
    if (clientIp) {
      const existing = await conn.write('/ip/firewall/address-list/print', [
        '?list=morosos',
        `?address=${clientIp}`
      ]);

      if (cut) {
        if (!existing || existing.length === 0) {
          await conn.write('/ip/firewall/address-list/add', [
            '=list=morosos',
            `=address=${clientIp}`,
            `=comment=${client.name} - Corte NOC`
          ]);
        }
      } else if (existing && existing.length > 0) {
        for (const item of existing) {
          await conn.write('/ip/firewall/address-list/remove', [`=.id=${item['.id']}`]);
        }
      }
    } else if (client.service_type === 'PPPoE' && client.ppp_user) {
      const secrets = await conn.write('/ppp/secret/print', [`?name=${client.ppp_user}`]);
      if (secrets && secrets.length > 0) {
        await conn.write('/ppp/secret/set', [
          `=.id=${secrets[0]['.id']}`,
          `=disabled=${cut ? 'yes' : 'no'}`
        ]);
      }
      if (cut) {
        const actives = await conn.write('/ppp/active/print', [`?name=${client.ppp_user}`]);
        for (const act of (actives || [])) {
          await conn.write('/ppp/active/remove', [`=.id=${act['.id']}`]);
        }
      }
    }

    return { ok: true, mode: 'live', action: cut ? 'cut' : 'restore' };
  });
}

async function pingClientFromNode(node, ip) {
  const targetIp = ip ? String(ip).trim() : '';
  if (!targetIp) {
    return { ok: false, error: 'El cliente no tiene una IP fija asignada (usa PPPoE/DHCP dinámico).' };
  }
  if (IS_MOCK || !node) {
    return {
      ok: true,
      mode: 'mock',
      output: `[admin@${node ? node.name : 'MikroTik'}] > /ping ${targetIp} count=5\n  SEQ HOST                                     SIZE TTL TIME       STATUS\n    0 ${targetIp.padEnd(40)} 56  64 4ms210us\n    1 ${targetIp.padEnd(40)} 56  64 3ms890us\n    2 ${targetIp.padEnd(40)} 56  64 5ms102us\n    3 ${targetIp.padEnd(40)} 56  64 4ms015us\n    4 ${targetIp.padEnd(40)} 56  64 3ms940us\n    sent=5 received=5 packet-loss=0% min-rtt=3ms890us avg-rtt=4ms231us max-rtt=5ms102us`
    };
  }

  return withRouter(node, async (conn) => {
    const rows = await conn.write('/ping', [`=address=${targetIp}`, '=count=5']);
    const lines = rows.map((r, idx) =>
      `    ${idx} ${(r.host || targetIp).padEnd(40)} ${r.size || 56}  ${r.ttl || 64} ${r.time || 'timeout'}  ${r.status || ''}`
    );
    return {
      ok: true,
      mode: 'live',
      output: `[admin@${node.name}] > /ping ${targetIp} count=5\n  SEQ HOST                                     SIZE TTL TIME       STATUS\n${lines.join('\n')}`
    };
  });
}

async function provisionClientOnNode(node, client, plan) {
  if (IS_MOCK || !node) {
    return { ok: true, mode: 'mock' };
  }

  const clientIp = client.ip ? String(client.ip).trim() : '';

  return withRouter(node, async (conn) => {
    if (client.service_type === 'PPPoE') {
      const secrets = await conn.write('/ppp/secret/print', [`?name=${client.ppp_user}`]);
      if (!secrets || secrets.length === 0) {
        const params = [
          `=name=${client.ppp_user}`,
          '=password=123456',
          '=service=pppoe',
          `=profile=${plan ? plan.profile : 'default'}`,
          `=comment=${client.name} (${client.doc})`
        ];
        if (clientIp) {
          params.push(`=remote-address=${clientIp}`);
        }
        await conn.write('/ppp/secret/add', params);
      }
    } else if (client.service_type === 'IP Estática' && plan && clientIp) {
      const queues = await conn.write('/queue/simple/print', [`?name=${client.ppp_user}`]);
      if (!queues || queues.length === 0) {
        await conn.write('/queue/simple/add', [
          `=name=${client.ppp_user}`,
          `=target=${clientIp}/32`,
          `=max-limit=${plan.up}M/${plan.down}M`,
          `=comment=${client.name}`
        ]);
      }
    }
    return { ok: true, mode: 'live' };
  });
}

async function deprovisionClientOnNode(node, client) {
  if (IS_MOCK || !node || !client) {
    return { ok: true, mode: 'mock' };
  }

  const clientIp = client.ip ? String(client.ip).trim() : '';

  return withRouter(node, async (conn) => {
    if (client.service_type === 'PPPoE' && client.ppp_user) {
      const actives = await conn.write('/ppp/active/print', [`?name=${client.ppp_user}`]);
      for (const act of (actives || [])) {
        await conn.write('/ppp/active/remove', [`=.id=${act['.id']}`]);
      }
      const secrets = await conn.write('/ppp/secret/print', [`?name=${client.ppp_user}`]);
      for (const sec of (secrets || [])) {
        await conn.write('/ppp/secret/remove', [`=.id=${sec['.id']}`]);
      }
    } else if (client.service_type === 'IP Estática' && client.ppp_user) {
      const queues = await conn.write('/queue/simple/print', [`?name=${client.ppp_user}`]);
      for (const q of (queues || [])) {
        await conn.write('/queue/simple/remove', [`=.id=${q['.id']}`]);
      }
    }

    if (clientIp) {
      const morosos = await conn.write('/ip/firewall/address-list/print', [
        '?list=morosos',
        `?address=${clientIp}`
      ]);
      for (const item of (morosos || [])) {
        await conn.write('/ip/firewall/address-list/remove', [`=.id=${item['.id']}`]);
      }
    }

    return { ok: true, mode: 'live' };
  });
}

function isValidWgKey(key) {
  return typeof key === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(key.trim());
}

function isValidIpv4(ip) {
  return typeof ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip.trim());
}

function isValidCidr(cidr) {
  return typeof cidr === 'string' && /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(cidr.trim());
}

async function syncWireGuardPeerOnVps({ pubKey, wgIp, lanSubnet }) {
  if (IS_MOCK || process.platform !== 'linux') {
    return { ok: false, skipped: true, reason: 'No aplica en modo mock o entorno no-Linux' };
  }
  const key = String(pubKey || '').trim();
  const ip = String(wgIp || '').trim();
  const subnet = String(lanSubnet || '').trim();
  if (!isValidWgKey(key) || !isValidIpv4(ip)) {
    return { ok: false, skipped: true, reason: 'Clave pública o IP WireGuard inválida' };
  }
  const allowedIps = isValidCidr(subnet) ? `${ip}/32,${subnet}` : `${ip}/32`;
  await execFileAsync('sudo', ['-n', 'wg', 'set', WG_VPS_IFACE, 'peer', key, 'allowed-ips', allowedIps]);
  await execFileAsync('sudo', ['-n', 'wg-quick', 'save', WG_VPS_IFACE]);
  return { ok: true, iface: WG_VPS_IFACE, allowedIps };
}

async function removeWireGuardPeerOnVps(pubKey) {
  if (IS_MOCK || process.platform !== 'linux') {
    return { ok: false, skipped: true };
  }
  const key = String(pubKey || '').trim();
  if (!isValidWgKey(key)) {
    return { ok: false, skipped: true };
  }
  await execFileAsync('sudo', ['-n', 'wg', 'set', WG_VPS_IFACE, 'peer', key, 'remove']);
  await execFileAsync('sudo', ['-n', 'wg-quick', 'save', WG_VPS_IFACE]);
  return { ok: true, iface: WG_VPS_IFACE };
}

function deriveSubnetDefaults(lanSubnet) {
  const clean = String(lanSubnet || '10.20.0.0/24').split('/')[0].trim();
  const parts = clean.split('.');
  if (parts.length === 4) {
    const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
    return {
      localAddress: `${prefix}.1`,
      poolRange: `${prefix}.10-${prefix}.254`
    };
  }
  return {
    localAddress: '10.20.0.1',
    poolRange: '10.20.0.10-10.20.0.254'
  };
}

async function provisionPppoeServerOnNode(node, config = {}, plans = []) {
  const defaults = deriveSubnetDefaults(node ? node.lan_subnet : '10.20.0.0/24');
  const iface = String(config.iface || 'bridge-lan').trim() || 'bridge-lan';
  const serviceName = String(config.serviceName || 'pppoe-conectate').trim() || 'pppoe-conectate';
  const poolRange = String(config.poolRange || defaults.poolRange).trim() || defaults.poolRange;
  const localAddress = String(config.localAddress || defaults.localAddress).trim() || defaults.localAddress;
  const poolName = `pool-${serviceName}`.replace(/[^a-zA-Z0-9-_]/g, '-');

  if (IS_MOCK || !node) {
    return {
      ok: true,
      mode: 'mock',
      iface,
      serviceName,
      poolName,
      poolRange,
      localAddress,
      profilesSynced: plans.length
    };
  }

  return withRouter(node, async (conn) => {
    const pools = await conn.write('/ip/pool/print', [`?name=${poolName}`]);
    if (!pools || pools.length === 0) {
      await conn.write('/ip/pool/add', [
        `=name=${poolName}`,
        `=ranges=${poolRange}`
      ]);
    }

    let profilesSynced = 0;
    for (const p of plans) {
      if (!p.profile) continue;
      const existingProf = await conn.write('/ppp/profile/print', [`?name=${p.profile}`]);
      const rateLimit = `${p.up}M/${p.down}M`;
      if (!existingProf || existingProf.length === 0) {
        await conn.write('/ppp/profile/add', [
          `=name=${p.profile}`,
          `=local-address=${localAddress}`,
          `=remote-address=${poolName}`,
          `=rate-limit=${rateLimit}`,
          '=only-one=yes',
          `=comment=Plan ${p.name} (NOC)`
        ]);
      } else {
        await conn.write('/ppp/profile/set', [
          `=.id=${existingProf[0]['.id']}`,
          `=local-address=${localAddress}`,
          `=remote-address=${poolName}`,
          `=rate-limit=${rateLimit}`
        ]);
      }
      profilesSynced++;
    }

    const servers = await conn.write('/interface/pppoe-server/server/print', [`?service-name=${serviceName}`]);
    if (!servers || servers.length === 0) {
      const defaultProfile = plans[0] && plans[0].profile ? plans[0].profile : 'default';
      await conn.write('/interface/pppoe-server/server/add', [
        `=service-name=${serviceName}`,
        `=interface=${iface}`,
        `=default-profile=${defaultProfile}`,
        '=one-session-per-host=yes',
        '=disabled=no'
      ]);
    }

    return {
      ok: true,
      mode: 'live',
      iface,
      serviceName,
      poolName,
      poolRange,
      localAddress,
      profilesSynced
    };
  });
}

function parseSpeedTokenMbps(token, fallback = 10) {
  if (!token) return fallback;
  const s = String(token).trim();
  const num = parseFloat(s);
  if (Number.isNaN(num) || num <= 0) return fallback;
  if (/[gG]$/.test(s)) return Math.round(num * 1000);
  if (/[mM]$/.test(s)) return Math.round(num);
  if (/[kK]$/.test(s)) return Math.max(1, Math.round(num / 1000));
  return Math.max(1, Math.round(num / 1_000_000));
}

function parseMikrotikRateLimit(rateLimit) {
  if (!rateLimit) return { up: 10, down: 20 };
  const mainPart = String(rateLimit).trim().split(/\s+/)[0] || '';
  const [rx, tx] = mainPart.split('/');
  const up = parseSpeedTokenMbps(rx, 10);
  const down = parseSpeedTokenMbps(tx || rx, up * 2);
  return { up, down };
}

async function fetchNodePppProfiles(node) {
  if (IS_MOCK || !node) {
    return [
      { name: 'PPP-HOGAR-20M', rateLimit: '10M/20M', up: 10, down: 20 },
      { name: 'PPP-HOGAR-50M', rateLimit: '25M/50M', up: 25, down: 50 }
    ];
  }
  return withRouter(node, async (conn) => {
    const rows = await conn.write('/ppp/profile/print');
    const excluded = new Set(['default', 'default-encryption']);
    return (rows || [])
      .filter(r => r.name && !excluded.has(String(r.name).trim().toLowerCase()))
      .map(r => {
        const { up, down } = parseMikrotikRateLimit(r['rate-limit']);
        return {
          name: String(r.name).trim(),
          rateLimit: r['rate-limit'] || '',
          up,
          down
        };
      });
  });
}

async function fetchNodePppSecrets(node) {
  if (IS_MOCK || !node) {
    return [
      { pppUser: 'cliente.demo1', profile: 'PPP-HOGAR-20M', ip: '', comment: 'Cliente Demo 1', disabled: false }
    ];
  }
  return withRouter(node, async (conn) => {
    const rows = await conn.write('/ppp/secret/print');
    return (rows || [])
      .filter(r => r.name)
      .map(r => ({
        pppUser: String(r.name).trim(),
        profile: String(r.profile || 'default').trim(),
        ip: String(r['remote-address'] || '').trim(),
        comment: String(r.comment || '').trim(),
        disabled: String(r.disabled || 'false').toLowerCase() === 'true',
        service: String(r.service || 'pppoe').trim()
      }));
  });
}

async function syncPlanProfileOnNode(node, plan) {
  if (IS_MOCK || !node || !plan || !plan.profile) {
    return { ok: true, mode: 'mock' };
  }
  const { localAddress } = deriveSubnetDefaults(node.lan_subnet);
  const rateLimit = `${plan.up}M/${plan.down}M`;

  return withRouter(node, async (conn) => {
    const pools = await conn.write('/ip/pool/print');
    const pppPool = (pools || []).find(p => String(p.name || '').startsWith('pool-')) || (pools && pools[0]);

    const existing = await conn.write('/ppp/profile/print', [`?name=${plan.profile}`]);
    if (!existing || existing.length === 0) {
      const params = [
        `=name=${plan.profile}`,
        `=local-address=${localAddress}`,
        `=rate-limit=${rateLimit}`,
        '=only-one=yes',
        `=comment=Plan ${plan.name} (NOC)`
      ];
      if (pppPool && pppPool.name) {
        params.push(`=remote-address=${pppPool.name}`);
      }
      await conn.write('/ppp/profile/add', params);
    } else {
      await conn.write('/ppp/profile/set', [
        `=.id=${existing[0]['.id']}`,
        `=rate-limit=${rateLimit}`,
        `=comment=Plan ${plan.name} (NOC)`
      ]);
    }

    return { ok: true, mode: 'live', profile: plan.profile };
  });
}

async function removePlanProfileOnNode(node, profileName) {
  if (IS_MOCK || !node || !profileName) {
    return { ok: true, mode: 'mock' };
  }
  return withRouter(node, async (conn) => {
    const existing = await conn.write('/ppp/profile/print', [`?name=${profileName}`]);
    for (const row of (existing || [])) {
      await conn.write('/ppp/profile/remove', [`=.id=${row['.id']}`]);
    }
    return { ok: true, mode: 'live' };
  });
}

module.exports = {
  IS_MOCK,
  formatRouterError,
  generateWireGuardKeyPair,
  testNodeConnection,
  getNodeTelemetry,
  setClientCutStatus,
  pingClientFromNode,
  provisionClientOnNode,
  deprovisionClientOnNode,
  provisionPppoeServerOnNode,
  syncPlanProfileOnNode,
  removePlanProfileOnNode,
  fetchNodePppProfiles,
  fetchNodePppSecrets,
  syncWireGuardPeerOnVps,
  removeWireGuardPeerOnVps,
  syncNodeAddressList
};

async function syncNodeAddressList(node, cutClients) {
  if (IS_MOCK || !node) {
    return { ok: true, mode: 'mock', synced: cutClients.length };
  }
  const clientsWithIp = cutClients.filter(c => Boolean(c.ip && String(c.ip).trim()));
  return withRouter(node, async (conn) => {
    const existing = await conn.write('/ip/firewall/address-list/print', ['?list=morosos']);
    const existingIps = new Set((existing || []).map(r => r.address));
    const targetIps = new Set(clientsWithIp.map(c => c.ip.trim()));
    let added = 0;
    let removed = 0;

    for (const c of clientsWithIp) {
      const ip = c.ip.trim();
      if (!existingIps.has(ip)) {
        await conn.write('/ip/firewall/address-list/add', [
          '=list=morosos',
          `=address=${ip}`,
          `=comment=${c.name} - Sync NOC`
        ]);
        added++;
      }
    }

    for (const row of (existing || [])) {
      if (!targetIps.has(row.address)) {
        await conn.write('/ip/firewall/address-list/remove', [`=.id=${row['.id']}`]);
        removed++;
      }
    }

    return { ok: true, mode: 'live', added, removed };
  });
}
