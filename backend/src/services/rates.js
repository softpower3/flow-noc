/**
 * Servicio de sincronización automática de Tasas:
 * - BCV Oficial (Banco Central de Venezuela)
 * - USDT / VES (Mercado Binance P2P con fallback a Paralelo)
 */

async function fetchBcvRate() {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch('https://ve.dolarapi.com/v1/dolares/oficial', {
      signal: controller.signal,
      headers: { 'Accept': 'application/json' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rate = Number(data.promedio || data.precio || data.venta || 0);
    if (!rate || isNaN(rate) || rate <= 0) throw new Error('Valor inválido de tasa BCV');
    return {
      rate: Number(rate.toFixed(2)),
      fuente: 'BCV Oficial (DolarApi)',
      updatedAt: data.fechaActualizacion || new Date().toISOString()
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchUsdtRate() {
  // Intento 1: Binance P2P oficial
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const body = JSON.stringify({
      asset: 'USDT',
      fiat: 'VES',
      merchantCheck: false,
      page: 1,
      rows: 5,
      tradeType: 'BUY',
      payTypes: ['PagoMovil']
    });

    const res = await fetch('https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      },
      body,
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (res.ok) {
      const json = await res.json();
      if (json && Array.isArray(json.data) && json.data.length > 0) {
        const prices = json.data
          .map(item => Number(item?.adv?.price || 0))
          .filter(p => p > 0);
        if (prices.length > 0) {
          const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
          return {
            rate: Number(avg.toFixed(2)),
            fuente: 'Binance P2P USDT/VES',
            updatedAt: new Date().toISOString()
          };
        }
      }
    }
  } catch (err) {
    // Si falla Binance P2P, pasamos al fallback
  }

  // Fallback: Paralelo / Cripto de DolarApi
  const controller2 = new AbortController();
  const timeoutId2 = setTimeout(() => controller2.abort(), 6000);
  try {
    const res = await fetch('https://ve.dolarapi.com/v1/dolares/paralelo', {
      signal: controller2.signal,
      headers: { 'Accept': 'application/json' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rate = Number(data.promedio || data.precio || 0);
    if (!rate || isNaN(rate) || rate <= 0) throw new Error('Valor inválido');
    return {
      rate: Number(rate.toFixed(2)),
      fuente: 'Mercado Paralelo / USDT (Fallback)',
      updatedAt: data.fechaActualizacion || new Date().toISOString()
    };
  } finally {
    clearTimeout(timeoutId2);
  }
}

/**
 * Sincroniza ambas tasas y las guarda en la base de datos
 */
async function syncAllRates(db, addEventLog) {
  const currentIsp = db.prepare('SELECT rate, rate_usdt, rate_auto_update FROM isp_settings WHERE id = 1').get() || {};
  let bcvResult = null;
  let usdtResult = null;
  const errors = [];

  try {
    bcvResult = await fetchBcvRate();
  } catch (err) {
    errors.push(`BCV: ${err.message}`);
  }

  try {
    usdtResult = await fetchUsdtRate();
  } catch (err) {
    errors.push(`USDT: ${err.message}`);
  }

  const newBcv = bcvResult ? bcvResult.rate : currentIsp.rate;
  const newUsdt = usdtResult ? usdtResult.rate : (currentIsp.rate_usdt || currentIsp.rate * 1.15);
  const nowIso = new Date().toISOString();

  db.prepare(`
    UPDATE isp_settings SET
      rate = ?,
      rate_usdt = ?,
      rate_last_sync = ?
    WHERE id = 1
  `).run(newBcv, newUsdt, nowIso);

  if (addEventLog) {
    if (bcvResult || usdtResult) {
      addEventLog('OK', `[TASAS] Actualizado automáticamente: BCV Bs. ${newBcv.toFixed(2)} | USDT Bs. ${newUsdt.toFixed(2)}`);
    } else {
      addEventLog('ALERT', `[TASAS] Error sincronizando tasas: ${errors.join('; ')}`);
    }
  }

  return {
    rateBcv: newBcv,
    rateUsdt: newUsdt,
    lastSync: nowIso,
    sources: {
      bcv: bcvResult ? bcvResult.fuente : 'Sin cambios',
      usdt: usdtResult ? usdtResult.fuente : 'Sin cambios'
    },
    errors
  };
}

module.exports = {
  fetchBcvRate,
  fetchUsdtRate,
  syncAllRates
};
