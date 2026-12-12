const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const dbPath = path.resolve(process.cwd(), process.env.DB_PATH || './data/noc.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      full_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS isp_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      name TEXT NOT NULL,
      rif TEXT NOT NULL,
      phone TEXT NOT NULL,
      city TEXT NOT NULL,
      rate REAL NOT NULL DEFAULT 54.80,
      rate_usdt REAL NOT NULL DEFAULT 60.00,
      rate_auto_update INTEGER NOT NULL DEFAULT 1,
      rate_last_sync TEXT DEFAULT '',
      grace_days INTEGER NOT NULL DEFAULT 3,
      bank_details TEXT NOT NULL DEFAULT '',
      tpl_preventivo TEXT NOT NULL DEFAULT '',
      tpl_corte TEXT NOT NULL DEFAULT '',
      tpl_pago TEXT NOT NULL DEFAULT '',
      vps_endpoint TEXT NOT NULL DEFAULT 'noc.mi-nuevo-vps.com',
      vps_wg_port INTEGER NOT NULL DEFAULT 51820,
      vps_wg_ip TEXT NOT NULL DEFAULT '10.10.0.1',
      vps_wg_pub_key TEXT NOT NULL DEFAULT '<PEGA_AQUI_LA_PUBLIC_KEY_DE_TU_NUEVO_VPS>'
    );

    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT 'MikroTik RouterOS',
      location TEXT NOT NULL,
      wg_iface TEXT NOT NULL DEFAULT 'wg-vps',
      wg_ip TEXT NOT NULL,
      wg_pub_key TEXT NOT NULL DEFAULT '',
      wg_priv_key TEXT NOT NULL DEFAULT '',
      lan_subnet TEXT NOT NULL,
      wan_iface TEXT NOT NULL DEFAULT 'ether1',
      api_user TEXT NOT NULL DEFAULT 'conectate-api',
      api_pass TEXT NOT NULL DEFAULT '',
      api_port INTEGER NOT NULL DEFAULT 8728,
      status TEXT NOT NULL DEFAULT 'online',
      cpu TEXT NOT NULL DEFAULT '0%',
      uptime TEXT NOT NULL DEFAULT '0d 00h'
    );

    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      down INTEGER NOT NULL,
      up INTEGER NOT NULL,
      price REAL NOT NULL,
      profile TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clients (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      doc TEXT NOT NULL,
      phone TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
      plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
      service_type TEXT NOT NULL DEFAULT 'PPPoE',
      ppp_user TEXT NOT NULL,
      ip TEXT NOT NULL,
      cut_day INTEGER NOT NULL DEFAULT 15,
      next_cut TEXT NOT NULL,
      balance REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'activo'
    );

    CREATE TABLE IF NOT EXISTS receipts (
      id TEXT PRIMARY KEY,
      number TEXT NOT NULL,
      date TEXT NOT NULL,
      client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
      client_name TEXT NOT NULL,
      client_doc TEXT NOT NULL,
      concept TEXT NOT NULL,
      months INTEGER NOT NULL DEFAULT 1,
      amount_usd REAL NOT NULL,
      amount_bs REAL NOT NULL,
      method TEXT NOT NULL,
      ref TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pagado'
    );

    CREATE TABLE IF NOT EXISTS event_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'INFO',
      text TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function seedIfEmpty() {
  const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (userCount === 0) {
    const adminUser = process.env.ADMIN_USER || 'admin';
    const adminPass = process.env.ADMIN_PASS || '1234';
    const hash = bcrypt.hashSync(adminPass, 10);
    db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(adminUser, hash, 'admin');
  }

  const ispCount = db.prepare('SELECT COUNT(*) AS c FROM isp_settings').get().c;
  if (ispCount === 0) {
    db.prepare(`
      INSERT INTO isp_settings (
        id, name, rif, phone, city, rate, rate_usdt, rate_auto_update, rate_last_sync,
        grace_days, bank_details, tpl_preventivo, tpl_corte, tpl_pago,
        vps_endpoint, vps_wg_port, vps_wg_ip, vps_wg_pub_key
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'CONECTATE C.A.',
      'J-50284910-4',
      '0414-3589210',
      'Valle de la Pascua, Guárico',
      54.80,
      60.00,
      1,
      3,
      'Pago Móvil Banesco (0134) · J-50284910-4 · 0414-3589210\nZelle: pagos@conectate-vdlp.com (Titular: Conectate C.A.)',
      'Hola *{cliente}*, te saludamos de *{empresa}*. Te recordamos que tu mensualidad de internet por *{monto}* vence el *{fecha_corte}*. Evita la suspensión automática reportando tu pago a tiempo.',
      'Estimado/a *{cliente}*, tu servicio de internet con *{empresa}* ha sido *SUSPENDIDO* por presentar saldo vencido (*{monto}* desde el *{fecha_corte}*). Envía tu comprobante para reactivación inmediata.',
      '¡Gracias *{cliente}*! Hemos recibido tu pago por *{monto}* en *{empresa}*. Tu servicio se encuentra activo hasta el *{fecha_corte}*.',
      process.env.VPS_ENDPOINT || 'noc.tu-nuevo-vps.com',
      Number(process.env.VPS_WG_PORT || 51820),
      process.env.VPS_WG_IP || '10.10.0.1',
      process.env.VPS_WG_PUB_KEY || '<PUBLIC_KEY_DE_TU_NUEVO_VPS>'
    );
  }

  const seedDemo = String(process.env.SEED_DEMO_DATA || 'false').toLowerCase() === 'true';
  if (!seedDemo) {
    return;
  }

  const nodeCount = db.prepare('SELECT COUNT(*) AS c FROM nodes').get().c;
  if (nodeCount === 0) {
    const insertNode = db.prepare(`
      INSERT INTO nodes (id, name, model, location, wg_iface, wg_ip, wg_pub_key, wg_priv_key, lan_subnet, wan_iface, api_user, api_pass, api_port, status, cpu, uptime)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertNode.run('n1', 'RB5009 Principal', 'MikroTik RB5009UG+S+IN', 'Cabecera Central Av. Libertador', 'wg-vps', '10.10.0.2', 'x8K9mP2vL4nQ7rT1wY6zB3cF5hJ8kM0pS2uV4xZ7aD0=', '', '10.20.14.0/24', 'ether1', 'conectate-api', 'C0n3ct4t3#NOC26', 8728, 'online', '14%', '48d 12h');
    insertNode.run('n2', 'Nodo La Esperanza', 'MikroTik hEX S (e50ug)', 'Torre Sector La Esperanza', 'wg-vps', '10.10.0.3', 'm4N7pQ9sV2yB5eH8kL1nP4rT7wZ0cF3hJ6mQ9tW2zB5=', '', '10.20.15.0/24', 'ether1', 'conectate-api', 'C0n3ct4t3#NOC26', 8728, 'online', '22%', '31d 06h');
    insertNode.run('n3', 'Subnodo Centro', 'MikroTik hAP ax2', 'Casco Central / Plaza Bolívar', 'wg-vps', '10.10.0.4', 'q2T5wZ8cF1hK4nQ7tW0zC3fJ6mP9sV2yB5eH8kN1qT4=', '', '172.16.40.0/24', 'ether1', 'conectate-api', 'C0n3ct4t3#NOC26', 8728, 'online', '18%', '19d 21h');
  }

  const planCount = db.prepare('SELECT COUNT(*) AS c FROM plans').get().c;
  if (planCount === 0) {
    const insertPlan = db.prepare('INSERT INTO plans (id, name, down, up, price, profile) VALUES (?, ?, ?, ?, ?, ?)');
    insertPlan.run('p1', 'Hogar 20 Mbps', 20, 10, 20, 'PPP-HOGAR-20M');
    insertPlan.run('p2', 'Hogar 50 Mbps', 50, 25, 30, 'PPP-HOGAR-50M');
    insertPlan.run('p3', 'PyME 100 Mbps', 100, 50, 50, 'PPP-PYME-100M');
    insertPlan.run('p4', 'Dedicado Fibra VLAN 153', 200, 200, 90, 'VLAN153-DEDICADO');
  }

  const clientCount = db.prepare('SELECT COUNT(*) AS c FROM clients').get().c;
  if (clientCount === 0) {
    const insertClient = db.prepare(`
      INSERT INTO clients (id, name, doc, phone, address, node_id, plan_id, service_type, ppp_user, ip, cut_day, next_cut, balance, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertClient.run('c1', 'Carlos Eduardo Mendoza', 'V-16.842.310', '0414-3521190', 'Urb. La Esperanza, Calle 4', 'n2', 'p2', 'PPPoE', 'carlos.mendoza', '10.20.15.18', 5, '2026-12-05', 30, 'cortado');
    insertClient.run('c2', 'María Fernanda Ledezma', 'V-19.304.882', '0424-3198845', 'Av. Rómulo Gallegos, Res. El Parque', 'n1', 'p1', 'PPPoE', 'maria.ledezma', '10.20.14.42', 15, '2026-12-15', 0, 'activo');
    insertClient.run('c3', 'Inversiones El Llano C.A.', 'J-40918273-1', '0412-8840012', 'Calle Real, Local 14, Centro', 'n3', 'p3', 'IP Estática', 'queue-el-llano', '172.16.40.22', 5, '2026-12-05', 50, 'cortado');
    insertClient.run('c4', 'José Gregorio Bolívar', 'V-14.229.501', '0414-4672310', 'Sector Las Garcitas, Casa 19', 'n1', 'p1', 'PPPoE', 'jose.bolivar', '10.20.14.65', 15, '2026-12-11', 20, 'por_vencer');
    insertClient.run('c5', 'Dra. Yelitza Coromoto Zerpa', 'V-15.771.904', '0424-3881209', 'Urb. Tricentenaria, Vereda 8', 'n2', 'p2', 'PPPoE', 'yelitza.zerpa', '10.20.15.33', 15, '2026-12-12', 30, 'por_vencer');
    insertClient.run('c6', 'Agropecuaria La Pascua S.R.L.', 'J-30847120-9', '0414-3509988', 'Vía El Socorro, Galpón 2', 'n1', 'p4', 'IP Estática', 'vlan153-agropascua', '10.20.14.10', 25, '2026-12-25', 0, 'activo');
    insertClient.run('c7', 'Luis Alberto Chirel', 'V-20.415.670', '0412-4901123', 'Sector VIPEDI, Calle Principal', 'n3', 'p1', 'DHCP', 'dhcp-chirel', '172.16.40.54', 15, '2026-12-15', 0, 'activo');
    insertClient.run('c8', 'Panadería Trigo Dorado', 'J-41209384-0', '0424-3014477', 'Esquina Calle González Padrón', 'n3', 'p3', 'IP Estática', 'queue-trigodorado', '172.16.40.15', 25, '2026-12-25', 0, 'activo');
  }

  const recCount = db.prepare('SELECT COUNT(*) AS c FROM receipts').get().c;
  if (recCount === 0) {
    const insertRec = db.prepare(`
      INSERT INTO receipts (id, number, date, client_id, client_name, client_doc, concept, months, amount_usd, amount_bs, method, ref, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertRec.run('r1', '000104', '2026-12-08', 'c6', 'Agropecuaria La Pascua S.R.L.', 'J-30847120-9', 'Mensualidad Dedicado Fibra VLAN 153 (1 mes)', 1, 90, 4932.00, 'Zelle', 'ZL-994821', 'Pagado');
    insertRec.run('r2', '000103', '2026-12-06', 'c2', 'María Fernanda Ledezma', 'V-19.304.882', 'Mensualidad Hogar 20 Mbps (1 mes)', 1, 20, 1096.00, 'Pago Móvil Bs.', 'PM-441902', 'Pagado');
    insertRec.run('r3', '000102', '2026-12-04', 'c8', 'Panadería Trigo Dorado', 'J-41209384-0', 'Mensualidad PyME 100 Mbps (1 mes)', 1, 50, 2740.00, 'Efectivo USD $', 'TAQUILLA-01', 'Pagado');
    insertRec.run('r4', '000101', '2026-12-02', 'c7', 'Luis Alberto Chirel', 'V-20.415.670', 'Mensualidad Hogar 20 Mbps (1 mes)', 1, 20, 1096.00, 'Pago Móvil Bs.', 'PM-330198', 'Pagado');
  }

  const logCount = db.prepare('SELECT COUNT(*) AS c FROM event_logs').get().c;
  if (logCount === 0) {
    const insertLog = db.prepare('INSERT INTO event_logs (time, level, text) VALUES (?, ?, ?)');
    insertLog.run('10:07:54', 'OK', '[wg0] Handshake completado con RB5009 Principal (10.10.0.2) · RTT 11ms');
    insertLog.run('10:07:56', 'OK', '[API] Sincronización address-list "morosos" verificada en 3 nodos (0 errores)');
    insertLog.run('10:07:58', 'INFO', '[PPPoE] Sesión activa verificada: maria.ledezma (10.20.14.42) · 24.3 Mbps');
  }
}

function migrateSchema() {
  const ispColumns = db.pragma('table_info(isp_settings)').map(c => c.name);
  if (!ispColumns.includes('rate_usdt')) {
    db.exec('ALTER TABLE isp_settings ADD COLUMN rate_usdt REAL NOT NULL DEFAULT 60.00;');
  }
  if (!ispColumns.includes('rate_auto_update')) {
    db.exec('ALTER TABLE isp_settings ADD COLUMN rate_auto_update INTEGER NOT NULL DEFAULT 1;');
  }
  if (!ispColumns.includes('rate_last_sync')) {
    db.exec("ALTER TABLE isp_settings ADD COLUMN rate_last_sync TEXT DEFAULT '';");
  }

  const userColumns = db.pragma('table_info(users)').map(c => c.name);
  if (!userColumns.includes('full_name')) {
    db.exec("ALTER TABLE users ADD COLUMN full_name TEXT NOT NULL DEFAULT '';");
  }
}

initSchema();
migrateSchema();
seedIfEmpty();

function addEventLog(level, text) {
  const time = new Date().toTimeString().slice(0, 8);
  db.prepare('INSERT INTO event_logs (time, level, text) VALUES (?, ?, ?)').run(time, level, text);
  db.prepare('DELETE FROM event_logs WHERE id NOT IN (SELECT id FROM event_logs ORDER BY id DESC LIMIT 50)').run();
}

module.exports = { db, addEventLog };
