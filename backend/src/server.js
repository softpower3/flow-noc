require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const apiRouter = require('./routes/api');
const { db, addEventLog } = require('./db');
const { syncAllRates } = require('./services/rates');

const app = express();
const PORT = Number(process.env.PORT || 3000);

// Helmet con CSP permisiva para Tailwind CDN y fuentes Google en el frontend actual
app.use(helmet({
  contentSecurityPolicy: false
}));
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// API REST
app.use('/api', apiRouter);

// Servir el frontend estático desde ../frontend
const frontendDir = path.resolve(__dirname, '../../frontend');
app.use(express.static(frontendDir));

app.get('*', (req, res) => {
  res.sendFile(path.join(frontendDir, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[NOC Backend] Escuchando en http://0.0.0.0:${PORT}`);
  console.log(`[NOC Backend] Modo MikroTik: ${String(process.env.MIKROTIK_MOCK || 'true').toLowerCase() === 'true' ? 'SIMULADO (MIKROTIK_MOCK=true)' : 'REAL (API RouterOS)'}`);

  // Sincronización automática de tasas BCV y USDT periódica (cada 30 min)
  async function autoSyncRates() {
    try {
      const isp = db.prepare('SELECT rate_auto_update FROM isp_settings WHERE id = 1').get();
      if (isp && Boolean(isp.rate_auto_update ?? 1)) {
        console.log('[Tasas] Ejecutando sincronización automática BCV y USDT...');
        await syncAllRates(db, addEventLog);
      }
    } catch (err) {
      console.error('[Tasas] Error en sincronización periódica:', err.message);
    }
  }

  // Primera comprobación a los 4 segundos del arranque
  setTimeout(autoSyncRates, 4000);
  // Y luego cada 30 minutos
  setInterval(autoSyncRates, 30 * 60 * 1000);
});
