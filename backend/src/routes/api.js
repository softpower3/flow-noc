const express = require('express');
const bcrypt = require('bcryptjs');
const { db, addEventLog } = require('../db');
const { signToken, requireAuth, requireRole } = require('../middleware/auth');
const mikrotik = require('../mikrotik');
const { syncAllRates, fetchBcvRate, fetchUsdtRate } = require('../services/rates');

const router = express.Router();

function mapIspRow(row) {
  return {
    name: row.name,
    rif: row.rif,
    phone: row.phone,
    city: row.city,
    rate: row.rate,
    rateBcv: row.rate,
    rateUsdt: row.rate_usdt || 60.00,
    rateAutoUpdate: Boolean(row.rate_auto_update ?? 1),
    rateLastSync: row.rate_last_sync || '',
    graceDays: row.grace_days,
    bankDetails: row.bank_details,
    templates: {
      preventivo: row.tpl_preventivo,
      corte: row.tpl_corte,
      pago: row.tpl_pago
    },
    vps: {
      endpoint: row.vps_endpoint,
      wgPort: row.vps_wg_port,
      wgIp: row.vps_wg_ip,
      wgPubKey: row.vps_wg_pub_key
    }
  };
}

function mapNodeRow(r, includeSecret = false) {
  const obj = {
    id: r.id,
    name: r.name,
    model: r.model,
    location: r.location,
    wgIface: r.wg_iface,
    wgIp: r.wg_ip,
    wgPubKey: r.wg_pub_key,
    wgPrivKey: includeSecret ? r.wg_priv_key : '',
    lanSubnet: r.lan_subnet,
    wanIface: r.wan_iface,
    apiUser: r.api_user,
    apiPass: includeSecret ? r.api_pass : '••••••••',
    apiPort: r.api_port,
    status: r.status,
    cpu: r.cpu,
    uptime: r.uptime
  };
  return obj;
}

function mapPlanRow(r) {
  return {
    id: r.id,
    name: r.name,
    down: r.down,
    up: r.up,
    price: r.price,
    profile: r.profile
  };
}

function mapClientRow(r) {
  return {
    id: r.id,
    name: r.name,
    doc: r.doc,
    phone: r.phone,
    address: r.address,
    nodeId: r.node_id,
    planId: r.plan_id,
    serviceType: r.service_type,
    pppUser: r.ppp_user,
    ip: r.ip,
    cutDay: r.cut_day,
    nextCut: r.next_cut,
    balance: r.balance,
    status: r.status
  };
}

function mapReceiptRow(r) {
  return {
    id: r.id,
    number: r.number,
    date: r.date,
    clientId: r.client_id,
    clientName: r.client_name,
    clientDoc: r.client_doc,
    concept: r.concept,
    months: r.months,
    amountUsd: r.amount_usd,
    amountBs: r.amount_bs,
    method: r.method,
    ref: r.ref,
    status: r.status
  };
}

// ==================== HEALTH & AUTH ====================
router.get('/health', (req, res) => {
  res.json({ ok: true, mockMikrotik: mikrotik.IS_MOCK, timestamp: new Date().toISOString() });
});

router.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim());
  if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Credenciales incorrectas' });
  }
  const token = signToken(user);
  res.json({ token, user: { id: user.id, username: user.username, role: user.role } });
});

// Todas las rutas siguientes requieren JWT
router.use(requireAuth);

router.post('/auth/change-password', (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 6 caracteres' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user || !bcrypt.compareSync(String(currentPassword), user.password_hash)) {
    return res.status(401).json({ error: 'La contraseña actual es incorrecta' });
  }
  const hash = bcrypt.hashSync(String(newPassword), 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
  addEventLog('INFO', `[AUTH] Contraseña actualizada por el operador ${user.username}`);
  res.json({ ok: true });
});

// ==================== ESTADO COMPLETO ====================
router.get('/bootstrap', (req, res) => {
  const dbUser = db.prepare('SELECT id, username, full_name, role FROM users WHERE id = ?').get(req.user.id) || req.user;
  const isp = mapIspRow(db.prepare('SELECT * FROM isp_settings WHERE id = 1').get());
  const nodes = db.prepare('SELECT * FROM nodes ORDER BY id').all().map(r => mapNodeRow(r, false));
  const plans = db.prepare('SELECT * FROM plans ORDER BY price ASC').all();
  const clients = db.prepare('SELECT * FROM clients ORDER BY rowid DESC').all().map(mapClientRow);
  const receipts = db.prepare('SELECT * FROM receipts ORDER BY rowid DESC').all().map(mapReceiptRow);
  const logs = db.prepare('SELECT time, level, text FROM event_logs ORDER BY id DESC LIMIT 20').all();

  res.json({
    user: { id: dbUser.id, username: dbUser.username, fullName: dbUser.full_name || '', role: dbUser.role },
    isp,
    nodes,
    plans,
    clients,
    receipts,
    logs,
    mockMikrotik: mikrotik.IS_MOCK
  });
});

// ==================== GESTIÓN DE TASAS BCV Y USDT ====================
router.post('/rates/sync', async (req, res) => {
  try {
    const result = await syncAllRates(db, addEventLog);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: `Error sincronizando tasas: ${err.message}` });
  }
});

router.get('/rates', (req, res) => {
  const row = db.prepare('SELECT rate, rate_usdt, rate_auto_update, rate_last_sync FROM isp_settings WHERE id = 1').get() || {};
  res.json({
    rateBcv: row.rate,
    rateUsdt: row.rate_usdt || 60.00,
    rateAutoUpdate: Boolean(row.rate_auto_update ?? 1),
    rateLastSync: row.rate_last_sync || ''
  });
});

// ==================== GESTIÓN DE USUARIOS Y ROLES ====================
router.get('/users', requireRole('admin'), (req, res) => {
  const users = db.prepare('SELECT id, username, full_name, role, created_at FROM users ORDER BY id ASC').all();
  res.json(users);
});

router.post('/users', requireRole('admin'), (req, res) => {
  const { username, password, fullName, role } = req.body || {};
  if (!username || !password || String(password).length < 4) {
    return res.status(400).json({ error: 'Usuario y contraseña (mínimo 4 caracteres) son requeridos' });
  }
  const cleanRole = ['admin', 'cobrador', 'soporte'].includes(role) ? role : 'cobrador';
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(String(username).trim());
  if (existing) {
    return res.status(400).json({ error: 'El nombre de usuario ya está registrado' });
  }
  const hash = bcrypt.hashSync(String(password), 10);
  const info = db.prepare('INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)').run(
    String(username).trim(),
    hash,
    String(fullName || '').trim(),
    cleanRole
  );
  addEventLog('INFO', `[USUARIOS] Usuario "${username}" creado con rol "${cleanRole}" por ${req.user.username}`);
  const created = db.prepare('SELECT id, username, full_name, role, created_at FROM users WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json(created);
});

router.put('/users/:id', requireRole('admin'), (req, res) => {
  const { id } = req.params;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

  const { fullName, role, password } = req.body || {};
  const cleanRole = role && ['admin', 'cobrador', 'soporte'].includes(role) ? role : user.role;

  if (user.role === 'admin' && cleanRole !== 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;
    if (adminCount <= 1) {
      return res.status(400).json({ error: 'No puedes degradar al único administrador del sistema' });
    }
  }

  let newHash = user.password_hash;
  if (password && String(password).length >= 4) {
    newHash = bcrypt.hashSync(String(password), 10);
  }

  db.prepare('UPDATE users SET full_name = ?, role = ?, password_hash = ? WHERE id = ?').run(
    fullName !== undefined ? String(fullName).trim() : user.full_name,
    cleanRole,
    newHash,
    id
  );

  addEventLog('INFO', `[USUARIOS] Usuario "${user.username}" actualizado por ${req.user.username}`);
  const updated = db.prepare('SELECT id, username, full_name, role, created_at FROM users WHERE id = ?').get(id);
  res.json(updated);
});

router.delete('/users/:id', requireRole('admin'), (req, res) => {
  const { id } = req.params;
  if (Number(id) === Number(req.user.id)) {
    return res.status(400).json({ error: 'No puedes eliminar tu propio usuario activo' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

  if (user.role === 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;
    if (adminCount <= 1) {
      return res.status(400).json({ error: 'No puedes eliminar el único administrador del sistema' });
    }
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  addEventLog('WARN', `[USUARIOS] Usuario "${user.username}" eliminado por ${req.user.username}`);
  res.json({ ok: true });
});

// ==================== ISP SETTINGS & VPS ====================
router.put('/isp', requireRole('admin'), (req, res) => {
  const b = req.body || {};
  const t = b.templates || {};
  const v = b.vps || {};

  db.prepare(`
    UPDATE isp_settings SET
      name = ?, rif = ?, phone = ?, city = ?, rate = ?, rate_usdt = ?, rate_auto_update = ?, grace_days = ?, bank_details = ?,
      tpl_preventivo = ?, tpl_corte = ?, tpl_pago = ?,
      vps_endpoint = COALESCE(?, vps_endpoint),
      vps_wg_port = COALESCE(?, vps_wg_port),
      vps_wg_ip = COALESCE(?, vps_wg_ip),
      vps_wg_pub_key = COALESCE(?, vps_wg_pub_key)
    WHERE id = 1
  `).run(
    b.name || 'CONECTATE C.A.',
    b.rif || '',
    b.phone || '',
    b.city || '',
    Number(b.rate || b.rateBcv || 54.80),
    Number(b.rateUsdt || 60.00),
    b.rateAutoUpdate !== undefined ? (b.rateAutoUpdate ? 1 : 0) : 1,
    Number(b.graceDays ?? 3),
    b.bankDetails || '',
    t.preventivo || '',
    t.corte || '',
    t.pago || '',
    v.endpoint ?? null,
    v.wgPort !== undefined ? Number(v.wgPort) : null,
    v.wgIp ?? null,
    v.wgPubKey ?? null
  );

  const updated = mapIspRow(db.prepare('SELECT * FROM isp_settings WHERE id = 1').get());
  addEventLog('INFO', `[CONFIG] Parámetros del ISP / VPS actualizados por ${req.user.username}`);
  res.json(updated);
});

// ==================== WIREGUARD KEYGEN REAL (X25519) ====================
router.post('/wg/keygen', (req, res) => {
  const pair = mikrotik.generateWireGuardKeyPair();
  res.json(pair);
});

// ==================== NODOS MIKROTIK ====================
router.post('/nodes', requireRole('admin'), async (req, res) => {
  const b = req.body || {};
  const id = 'n' + Date.now();
  db.prepare(`
    INSERT INTO nodes (id, name, model, location, wg_iface, wg_ip, wg_pub_key, wg_priv_key, lan_subnet, wan_iface, api_user, api_pass, api_port, status, cpu, uptime)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', '12%', '0d 01h')
  `).run(
    id,
    b.name,
    b.model || 'MikroTik RouterOS',
    b.location || '',
    b.wgIface || 'wg-vps',
    b.wgIp,
    b.wgPubKey || '',
    b.wgPrivKey || '',
    b.lanSubnet || '10.20.0.0/24',
    b.wanIface || 'ether1',
    b.apiUser || 'conectate-api',
    b.apiPass || '',
    Number(b.apiPort || 8728)
  );
  addEventLog('OK', `[NUEVO NODO] ${b.name} registrado en WireGuard (${b.wgIp})`);
  const row = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
  const responseNode = mapNodeRow(row, false);

  try {
    const wgRes = await mikrotik.syncWireGuardPeerOnVps({
      pubKey: row.wg_pub_key,
      wgIp: row.wg_ip,
      lanSubnet: row.lan_subnet
    });
    if (wgRes.ok) {
      responseNode.wgPeerSynced = true;
      addEventLog('OK', `[WG VPS] Peer de ${row.name} registrado automáticamente en ${wgRes.iface} (${wgRes.allowedIps})`);
    }
  } catch (err) {
    responseNode.wgPeerError = mikrotik.formatRouterError(err);
    addEventLog('WARN', `[WG VPS] No se pudo registrar peer de ${row.name}: ${responseNode.wgPeerError}`);
  }

  if (b.createPppoeServer) {
    const plans = db.prepare('SELECT * FROM plans ORDER BY price ASC').all();
    try {
      const pppoeResult = await mikrotik.provisionPppoeServerOnNode(row, {
        iface: b.pppoeIface,
        serviceName: b.pppoeServiceName,
        poolRange: b.pppoePoolRange,
        localAddress: b.pppoeLocalIp
      }, plans);
      responseNode.pppoeResult = pppoeResult;
      addEventLog('OK', `[PPPoE ${row.name}] Servidor "${pppoeResult.serviceName}" en ${pppoeResult.iface} + ${pppoeResult.profilesSynced} perfiles creados`);
    } catch (err) {
      const msg = mikrotik.formatRouterError(err);
      responseNode.pppoeError = msg;
      addEventLog('WARN', `[PPPoE ${row.name}] Nodo creado, pero PPPoE pendiente: ${msg}`);
    }
  }

  res.status(201).json(responseNode);
});

router.put('/nodes/:id', requireRole('admin'), async (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Nodo no encontrado' });

  const b = req.body || {};
  const nextPass = (b.apiPass && b.apiPass !== '••••••••') ? b.apiPass : existing.api_pass;
  const nextPriv = b.wgPrivKey || existing.wg_priv_key;

  db.prepare(`
    UPDATE nodes SET
      name = ?, model = ?, location = ?, wg_iface = ?, wg_ip = ?, wg_pub_key = ?, wg_priv_key = ?,
      lan_subnet = ?, wan_iface = ?, api_user = ?, api_pass = ?, api_port = ?
    WHERE id = ?
  `).run(
    b.name ?? existing.name,
    b.model ?? existing.model,
    b.location ?? existing.location,
    b.wgIface ?? existing.wg_iface,
    b.wgIp ?? existing.wg_ip,
    b.wgPubKey ?? existing.wg_pub_key,
    nextPriv,
    b.lanSubnet ?? existing.lan_subnet,
    b.wanIface ?? existing.wan_iface,
    b.apiUser ?? existing.api_user,
    nextPass,
    Number(b.apiPort || existing.api_port),
    id
  );
  const updated = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
  const responseNode = mapNodeRow(updated, false);

  try {
    if (existing.wg_pub_key && existing.wg_pub_key !== updated.wg_pub_key) {
      await mikrotik.removeWireGuardPeerOnVps(existing.wg_pub_key);
    }
    const wgRes = await mikrotik.syncWireGuardPeerOnVps({
      pubKey: updated.wg_pub_key,
      wgIp: updated.wg_ip,
      lanSubnet: updated.lan_subnet
    });
    if (wgRes.ok) {
      responseNode.wgPeerSynced = true;
      addEventLog('OK', `[WG VPS] Peer de ${updated.name} actualizado en ${wgRes.iface}`);
    }
  } catch (err) {
    addEventLog('WARN', `[WG VPS] Error actualizando peer de ${updated.name}: ${mikrotik.formatRouterError(err)}`);
  }

  res.json(responseNode);
});

router.delete('/nodes/:id', requireRole('admin'), async (req, res) => {
  const existing = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Nodo no encontrado' });
  const count = db.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
  if (count <= 1) return res.status(400).json({ error: 'Debe existir al menos un nodo' });

  db.prepare('DELETE FROM nodes WHERE id = ?').run(req.params.id);
  try {
    if (existing.wg_pub_key) {
      await mikrotik.removeWireGuardPeerOnVps(existing.wg_pub_key);
    }
  } catch (err) {
    addEventLog('WARN', `[WG VPS] Error eliminando peer de ${existing.name}: ${mikrotik.formatRouterError(err)}`);
  }
  addEventLog('WARN', `[NODO] Nodo ${existing.name} eliminado de la topología`);
  res.json({ ok: true });
});

router.post('/nodes/:id/test', async (req, res) => {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
  if (!node) return res.status(404).json({ error: 'Nodo no encontrado' });
  try {
    const result = await mikrotik.testNodeConnection(node);
    db.prepare('UPDATE nodes SET status = ?, cpu = ?, uptime = ? WHERE id = ?')
      .run('online', result.cpuLoad, result.uptime, node.id);
    addEventLog('OK', `[API ${node.name}] Conexión RouterOS verificada (${result.latencyMs}ms · ${result.mode})`);
    res.json(result);
  } catch (err) {
    db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run('offline', node.id);
    const msg = mikrotik.formatRouterError(err);
    addEventLog('ALERT', `[API ${node.name}] Error de conexión: ${msg}`);
    res.status(502).json({ ok: false, error: msg });
  }
});

router.post('/nodes/:id/provision-pppoe', requireRole('admin'), async (req, res) => {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
  if (!node) return res.status(404).json({ error: 'Nodo no encontrado' });
  const plans = db.prepare('SELECT * FROM plans ORDER BY price ASC').all();
  try {
    const result = await mikrotik.provisionPppoeServerOnNode(node, req.body || {}, plans);
    addEventLog('OK', `[PPPoE ${node.name}] Servidor "${result.serviceName}" en ${result.iface} + ${result.profilesSynced} perfiles sincronizados (${result.mode})`);
    res.json(result);
  } catch (err) {
    const msg = mikrotik.formatRouterError(err);
    addEventLog('ALERT', `[PPPoE ${node.name}] Error desplegando PPPoE: ${msg}`);
    res.status(502).json({ ok: false, error: msg });
  }
});

router.post('/nodes/:id/import-plans', requireRole('admin'), async (req, res) => {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
  if (!node) return res.status(404).json({ error: 'Nodo no encontrado' });
  const defaultPrice = Number((req.body && req.body.defaultPrice) || 20);
  try {
    const profiles = await mikrotik.fetchNodePppProfiles(node);
    const existingProfiles = new Set(
      db.prepare('SELECT profile FROM plans').all().map(p => String(p.profile || '').trim().toLowerCase())
    );
    const insert = db.prepare('INSERT INTO plans (id, name, down, up, price, profile) VALUES (?, ?, ?, ?, ?, ?)');
    const importedPlans = [];
    let skipped = 0;

    profiles.forEach((prof, idx) => {
      const key = prof.name.toLowerCase();
      if (existingProfiles.has(key)) {
        skipped++;
        return;
      }
      existingProfiles.add(key);
      const id = `p${Date.now()}${idx}`;
      insert.run(id, prof.name, prof.down, prof.up, defaultPrice, prof.name);
      importedPlans.push(mapPlanRow(db.prepare('SELECT * FROM plans WHERE id = ?').get(id)));
    });

    addEventLog('OK', `[IMPORTAR PLANES ${node.name}] ${importedPlans.length} importados, ${skipped} omitidos (default o existentes)`);
    res.json({ ok: true, imported: importedPlans.length, skipped, totalFound: profiles.length, plans: importedPlans });
  } catch (err) {
    const msg = mikrotik.formatRouterError(err);
    addEventLog('ALERT', `[IMPORTAR PLANES ${node.name}] Error: ${msg}`);
    res.status(502).json({ ok: false, error: msg });
  }
});

router.post('/nodes/:id/import-clients', requireRole('admin'), async (req, res) => {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
  if (!node) return res.status(404).json({ error: 'Nodo no encontrado' });
  const b = req.body || {};
  const plans = db.prepare('SELECT * FROM plans ORDER BY price ASC').all();
  const fallbackPlan = plans.find(p => p.id === b.defaultPlanId) || plans[0];
  if (!fallbackPlan) {
    return res.status(400).json({ error: 'Debes crear o importar al menos un plan antes de importar clientes.' });
  }

  try {
    const secrets = await mikrotik.fetchNodePppSecrets(node);
    const existingUsers = new Set(
      db.prepare('SELECT ppp_user FROM clients WHERE node_id = ?').all(node.id)
        .map(c => String(c.ppp_user || '').trim().toLowerCase())
    );
    const cutDay = Number(b.cutDay || 15);
    const now = new Date();
    const nextCutDate = new Date(now.getFullYear(), now.getMonth(), cutDay).toISOString().slice(0, 10);

    const insert = db.prepare(`
      INSERT INTO clients (id, name, doc, phone, address, node_id, plan_id, service_type, ppp_user, ip, cut_day, next_cut, balance, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const importedClients = [];
    let skipped = 0;

    secrets.forEach((sec, idx) => {
      const userKey = sec.pppUser.toLowerCase();
      if (existingUsers.has(userKey)) {
        skipped++;
        return;
      }
      existingUsers.add(userKey);
      const matchedPlan = plans.find(p => String(p.profile || '').trim().toLowerCase() === sec.profile.toLowerCase()) || fallbackPlan;
      const status = sec.disabled ? 'cortado' : 'activo';
      const balance = status === 'cortado' ? matchedPlan.price : 0;
      const id = `c${Date.now()}${idx}`;
      const displayName = sec.comment || sec.pppUser;

      insert.run(
        id, displayName, 'S/N', '', node.location || '', node.id, matchedPlan.id,
        'PPPoE', sec.pppUser, sec.ip || '', cutDay, nextCutDate, balance, status
      );
      importedClients.push(mapClientRow(db.prepare('SELECT * FROM clients WHERE id = ?').get(id)));
    });

    addEventLog('OK', `[IMPORTAR CLIENTES ${node.name}] ${importedClients.length} secrets importados, ${skipped} ya existentes`);
    res.json({ ok: true, imported: importedClients.length, skipped, totalFound: secrets.length, clients: importedClients });
  } catch (err) {
    const msg = mikrotik.formatRouterError(err);
    addEventLog('ALERT', `[IMPORTAR CLIENTES ${node.name}] Error: ${msg}`);
    res.status(502).json({ ok: false, error: msg });
  }
});

// ==================== TELEMETRÍA EN VIVO ====================
router.get('/telemetry', async (req, res) => {
  const nodes = db.prepare('SELECT * FROM nodes ORDER BY id').all();
  const data = {};
  await Promise.all(nodes.map(async (n) => {
    data[n.id] = await mikrotik.getNodeTelemetry(n);
  }));
  const logs = db.prepare('SELECT time, level, text FROM event_logs ORDER BY id DESC LIMIT 15').all();
  res.json({ nodes: data, logs });
});

// ==================== PLANES ====================
router.post('/plans', requireRole('admin'), async (req, res) => {
  const b = req.body || {};
  const id = 'p' + Date.now();
  db.prepare('INSERT INTO plans (id, name, down, up, price, profile) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, b.name, Number(b.down), Number(b.up), Number(b.price), b.profile);
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(id);

  const nodes = db.prepare('SELECT * FROM nodes').all();
  let synced = 0;
  for (const node of nodes) {
    try {
      await mikrotik.syncPlanProfileOnNode(node, plan);
      synced++;
    } catch (err) {
      addEventLog('WARN', `[PLAN ${node.name}] No se pudo crear perfil "${plan.profile}": ${mikrotik.formatRouterError(err)}`);
    }
  }
  addEventLog('OK', `[PLAN] "${plan.name}" (${plan.profile}) creado y sincronizado en ${synced}/${nodes.length} nodos`);
  res.status(201).json({ ...plan, syncSummary: { synced, total: nodes.length } });
});

router.put('/plans/:id', requireRole('admin'), async (req, res) => {
  const b = req.body || {};
  const info = db.prepare('UPDATE plans SET name = ?, down = ?, up = ?, price = ?, profile = ? WHERE id = ?')
    .run(b.name, Number(b.down), Number(b.up), Number(b.price), b.profile, req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Plan no encontrado' });
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(req.params.id);

  const nodes = db.prepare('SELECT * FROM nodes').all();
  let synced = 0;
  for (const node of nodes) {
    try {
      await mikrotik.syncPlanProfileOnNode(node, plan);
      synced++;
    } catch (err) {
      addEventLog('WARN', `[PLAN ${node.name}] No se pudo actualizar perfil "${plan.profile}": ${mikrotik.formatRouterError(err)}`);
    }
  }
  res.json({ ...plan, syncSummary: { synced, total: nodes.length } });
});

router.delete('/plans/:id', requireRole('admin'), async (req, res) => {
  const existing = db.prepare('SELECT * FROM plans WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Plan no encontrado' });
  const assigned = db.prepare('SELECT COUNT(*) AS c FROM clients WHERE plan_id = ?').get(req.params.id).c;
  if (assigned > 0) {
    return res.status(400).json({ error: `No se puede eliminar este plan porque tiene ${assigned} cliente(s) asignado(s).` });
  }
  db.prepare('DELETE FROM plans WHERE id = ?').run(req.params.id);
  const nodes = db.prepare('SELECT * FROM nodes').all();
  for (const node of nodes) {
    try {
      await mikrotik.removePlanProfileOnNode(node, existing.profile);
    } catch (_) {
      // Si el nodo está offline o el perfil está en uso en el router, no bloquea el borrado en BD
    }
  }
  addEventLog('WARN', `[PLAN] Plan "${existing.name}" (${existing.profile}) eliminado`);
  res.json({ ok: true });
});

// ==================== CLIENTES ====================
router.post('/clients', async (req, res) => {
  const b = req.body || {};
  const id = 'c' + Date.now();
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(b.planId);
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(b.nodeId);
  if (!node) return res.status(400).json({ error: 'Selecciona un nodo MikroTik válido' });
  if (!plan) return res.status(400).json({ error: 'Selecciona un plan de servicio válido' });
  const cutDay = Number(b.cutDay || 15);
  const now = new Date();
  const nextCutDate = b.nextCut || new Date(now.getFullYear(), now.getMonth(), cutDay).toISOString().slice(0, 10);
  const status = b.status || 'activo';
  const balance = status === 'activo' ? 0 : (plan ? plan.price : 0);

  const clientIp = b.ip ? String(b.ip).trim() : '';

  db.prepare(`
    INSERT INTO clients (id, name, doc, phone, address, node_id, plan_id, service_type, ppp_user, ip, cut_day, next_cut, balance, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, b.name, b.doc, b.phone, b.address || '', b.nodeId, b.planId,
    b.serviceType || 'PPPoE', b.pppUser, clientIp, cutDay, nextCutDate, balance, status
  );

  const clientRow = db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
  try {
    await mikrotik.provisionClientOnNode(node, clientRow, plan);
    if (status === 'cortado') {
      await mikrotik.setClientCutStatus(node, clientRow, true);
    }
  } catch (err) {
    addEventLog('ALERT', `[PROVISION] Error en ${node ? node.name : 'MikroTik'} para ${b.name}: ${mikrotik.formatRouterError(err)}`);
  }

  addEventLog('OK', `[ALTA] Abonado ${b.name} (${clientIp || b.pppUser || 'DHCP'}) aprovisionado en ${node ? node.name : 'red'}`);
  res.status(201).json(mapClientRow(clientRow));
});

router.put('/clients/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Cliente no encontrado' });

  const b = req.body || {};
  db.prepare(`
    UPDATE clients SET
      name = ?, doc = ?, phone = ?, address = ?, plan_id = ?, next_cut = ?, balance = ?
    WHERE id = ?
  `).run(
    b.name ?? existing.name,
    b.doc ?? existing.doc,
    b.phone ?? existing.phone,
    b.address ?? existing.address,
    b.planId ?? existing.plan_id,
    b.nextCut ?? existing.next_cut,
    b.balance !== undefined ? Number(b.balance) : existing.balance,
    req.params.id
  );
  res.json(mapClientRow(db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id)));
});

router.delete('/clients/:id', requireRole('admin'), async (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Cliente no encontrado' });
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(client.node_id);

  let mikrotikRemoved = false;
  try {
    await mikrotik.deprovisionClientOnNode(node, client);
    mikrotikRemoved = true;
    addEventLog('WARN', `[BAJA] Abonado ${client.name} (${client.ppp_user || client.ip}) eliminado de ${node ? node.name : 'red'} y del panel`);
  } catch (err) {
    addEventLog('WARN', `[BAJA] Abonado ${client.name} eliminado del panel, pero no se pudo borrar en ${node ? node.name : 'MikroTik'}: ${mikrotik.formatRouterError(err)}`);
  }

  db.prepare('DELETE FROM clients WHERE id = ?').run(req.params.id);
  res.json({ ok: true, mikrotikRemoved });
});

router.post('/clients/:id/toggle-cut', async (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Cliente no encontrado' });
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(client.node_id);
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(client.plan_id);

  const shouldCut = client.status !== 'cortado';
  try {
    await mikrotik.setClientCutStatus(node, client, shouldCut);
  } catch (err) {
    return res.status(502).json({ error: `Error comunicando con RouterOS: ${err.message}` });
  }

  const nextStatus = shouldCut ? 'cortado' : 'activo';
  const nextBalance = shouldCut ? (client.balance > 0 ? client.balance : (plan ? plan.price : 20)) : 0;

  db.prepare('UPDATE clients SET status = ?, balance = ? WHERE id = ?').run(nextStatus, nextBalance, client.id);

  const nodeName = node ? node.name : 'MikroTik';
  const targetLabel = client.ip || client.ppp_user || client.name;
  if (shouldCut) {
    addEventLog('ALERT', `[API ${nodeName}] Suspendido ${targetLabel} (${client.name})`);
  } else {
    addEventLog('OK', `[API ${nodeName}] Reactivado ${targetLabel} (${client.name})`);
  }

  res.json(mapClientRow(db.prepare('SELECT * FROM clients WHERE id = ?').get(client.id)));
});

router.post('/clients/:id/ping', async (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!client) return res.status(404).json({ error: 'Cliente no encontrado' });
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(client.node_id);
  try {
    const result = await mikrotik.pingClientFromNode(node, client.ip);
    res.json(result);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// ==================== RECIBOS Y PAGOS ====================
router.post('/receipts', async (req, res) => {
  const b = req.body || {};
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(b.clientId);
  if (!client) return res.status(404).json({ error: 'Cliente no encontrado' });

  const isp = db.prepare('SELECT * FROM isp_settings WHERE id = 1').get();
  const totalReceipts = db.prepare('SELECT COUNT(*) AS c FROM receipts').get().c;
  const nextNum = String(101 + totalReceipts).padStart(6, '0');
  const today = new Date().toISOString().slice(0, 10);
  const months = Number(b.months || 1);
  const amountUsd = Number(b.amountUsd || 0);
  const amountBs = Number((amountUsd * isp.rate).toFixed(2));
  const id = 'r' + Date.now();

  db.prepare(`
    INSERT INTO receipts (id, number, date, client_id, client_name, client_doc, concept, months, amount_usd, amount_bs, method, ref, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pagado')
  `).run(id, nextNum, today, client.id, client.name, client.doc, b.concept, months, amountUsd, amountBs, b.method, b.ref);

  if (b.autoReconnect !== false) {
    const baseDate = new Date((client.next_cut || today) + 'T00:00:00');
    baseDate.setMonth(baseDate.getMonth() + months);
    const nextCut = baseDate.toISOString().slice(0, 10);

    if (client.status === 'cortado') {
      const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(client.node_id);
      try {
        await mikrotik.setClientCutStatus(node, client, false);
      } catch (err) {
        addEventLog('ALERT', `[RECONEXION] Pago registrado, pero falló RouterOS para ${client.ip}: ${err.message}`);
      }
    }

    db.prepare('UPDATE clients SET status = ?, balance = 0, next_cut = ? WHERE id = ?')
      .run('activo', nextCut, client.id);
  }

  addEventLog('OK', `[COBRO] Recibo #${nextNum} (${amountUsd.toFixed(2)} USD) emitido a ${client.name}`);
  res.status(201).json(mapReceiptRow(db.prepare('SELECT * FROM receipts WHERE id = ?').get(id)));
});

router.post('/receipts/:id/anular', requireRole('admin'), (req, res) => {
  const rec = db.prepare('SELECT * FROM receipts WHERE id = ?').get(req.params.id);
  if (!rec) return res.status(404).json({ error: 'Recibo no encontrado' });
  db.prepare('UPDATE receipts SET status = ? WHERE id = ?').run('Anulado', rec.id);
  addEventLog('WARN', `[COBRO] Recibo #${rec.number} (${rec.client_name}) anulado por ${req.user.username}`);
  res.json(mapReceiptRow(db.prepare('SELECT * FROM receipts WHERE id = ?').get(rec.id)));
});

// ==================== SINCRONIZACIÓN REAL CON NODOS ====================
router.post('/sync', async (req, res) => {
  const nodes = db.prepare('SELECT * FROM nodes ORDER BY id').all();
  const results = [];
  for (const node of nodes) {
    const cutClients = db.prepare('SELECT * FROM clients WHERE node_id = ? AND status = ?').all(node.id, 'cortado');
    try {
      const r = await mikrotik.syncNodeAddressList(node, cutClients);
      db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run('online', node.id);
      results.push({ nodeId: node.id, name: node.name, ok: true, ...r });
    } catch (err) {
      db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run('offline', node.id);
      results.push({ nodeId: node.id, name: node.name, ok: false, error: err.message });
    }
  }
  const okCount = results.filter(r => r.ok).length;
  addEventLog(okCount === results.length ? 'OK' : 'ALERT', `[SYNC] Sincronización address-list "morosos": ${okCount}/${results.length} nodos OK`);
  res.json({ ok: okCount === results.length, total: results.length, online: okCount, results });
});

module.exports = router;
