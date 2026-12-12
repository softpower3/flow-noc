const express = require('express');
const bcrypt = require('bcryptjs');
const { db, addEventLog } = require('../db');
const { signToken, requireAuth } = require('../middleware/auth');
const mikrotik = require('../mikrotik');

const router = express.Router();

function mapIspRow(row) {
  return {
    name: row.name,
    rif: row.rif,
    phone: row.phone,
    city: row.city,
    rate: row.rate,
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
  const isp = mapIspRow(db.prepare('SELECT * FROM isp_settings WHERE id = 1').get());
  const nodes = db.prepare('SELECT * FROM nodes ORDER BY id').all().map(r => mapNodeRow(r, false));
  const plans = db.prepare('SELECT * FROM plans ORDER BY price ASC').all();
  const clients = db.prepare('SELECT * FROM clients ORDER BY rowid DESC').all().map(mapClientRow);
  const receipts = db.prepare('SELECT * FROM receipts ORDER BY rowid DESC').all().map(mapReceiptRow);
  const logs = db.prepare('SELECT time, level, text FROM event_logs ORDER BY id DESC LIMIT 20').all();

  res.json({
    user: { id: req.user.id, username: req.user.username, role: req.user.role },
    isp,
    nodes,
    plans,
    clients,
    receipts,
    logs,
    mockMikrotik: mikrotik.IS_MOCK
  });
});

// ==================== ISP SETTINGS & VPS ====================
router.put('/isp', (req, res) => {
  const b = req.body || {};
  const t = b.templates || {};
  const v = b.vps || {};

  db.prepare(`
    UPDATE isp_settings SET
      name = ?, rif = ?, phone = ?, city = ?, rate = ?, grace_days = ?, bank_details = ?,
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
    Number(b.rate || 54.80),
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
router.post('/nodes', (req, res) => {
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
  res.status(201).json(mapNodeRow(row, false));
});

router.put('/nodes/:id', (req, res) => {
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
  res.json(mapNodeRow(updated, false));
});

router.delete('/nodes/:id', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
  if (count <= 1) return res.status(400).json({ error: 'Debe existir al menos un nodo' });
  db.prepare('DELETE FROM nodes WHERE id = ?').run(req.params.id);
  addEventLog('WARN', `[NODO] Nodo ${req.params.id} eliminado de la topología`);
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
    addEventLog('ALERT', `[API ${node.name}] Error de conexión: ${err.message}`);
    res.status(502).json({ ok: false, error: err.message });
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
router.post('/plans', (req, res) => {
  const b = req.body || {};
  const id = 'p' + Date.now();
  db.prepare('INSERT INTO plans (id, name, down, up, price, profile) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, b.name, Number(b.down), Number(b.up), Number(b.price), b.profile);
  res.status(201).json(db.prepare('SELECT * FROM plans WHERE id = ?').get(id));
});

router.put('/plans/:id', (req, res) => {
  const b = req.body || {};
  const info = db.prepare('UPDATE plans SET name = ?, down = ?, up = ?, price = ?, profile = ? WHERE id = ?')
    .run(b.name, Number(b.down), Number(b.up), Number(b.price), b.profile, req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Plan no encontrado' });
  res.json(db.prepare('SELECT * FROM plans WHERE id = ?').get(req.params.id));
});

// ==================== CLIENTES ====================
router.post('/clients', async (req, res) => {
  const b = req.body || {};
  const id = 'c' + Date.now();
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(b.planId);
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(b.nodeId);
  const cutDay = Number(b.cutDay || 15);
  const now = new Date();
  const nextCutDate = b.nextCut || new Date(now.getFullYear(), now.getMonth(), cutDay).toISOString().slice(0, 10);
  const status = b.status || 'activo';
  const balance = status === 'activo' ? 0 : (plan ? plan.price : 0);

  db.prepare(`
    INSERT INTO clients (id, name, doc, phone, address, node_id, plan_id, service_type, ppp_user, ip, cut_day, next_cut, balance, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, b.name, b.doc, b.phone, b.address || '', b.nodeId, b.planId,
    b.serviceType || 'PPPoE', b.pppUser, b.ip, cutDay, nextCutDate, balance, status
  );

  const clientRow = db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
  try {
    await mikrotik.provisionClientOnNode(node, clientRow, plan);
    if (status === 'cortado') {
      await mikrotik.setClientCutStatus(node, clientRow, true);
    }
  } catch (err) {
    addEventLog('ALERT', `[PROVISION] Error en ${node ? node.name : 'MikroTik'} para ${b.name}: ${err.message}`);
  }

  addEventLog('OK', `[ALTA] Abonado ${b.name} (${b.ip}) aprovisionado en ${node ? node.name : 'red'}`);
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

router.delete('/clients/:id', (req, res) => {
  db.prepare('DELETE FROM clients WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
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
  if (shouldCut) {
    addEventLog('ALERT', `[API ${nodeName}] Agregado ${client.ip} (${client.name}) a address-list "morosos"`);
  } else {
    addEventLog('OK', `[API ${nodeName}] Removido ${client.ip} (${client.name}) de address-list "morosos"`);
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

router.post('/receipts/:id/anular', (req, res) => {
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
