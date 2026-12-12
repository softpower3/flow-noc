require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const apiRouter = require('./routes/api');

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
});
