// Cliente REST para conectar el panel NOC con el backend Express + SQLite
(function (window) {
  const TOKEN_KEY = 'conectate_noc_jwt';
  const BACKEND_URL_KEY = 'conectate_noc_backend_url';

  function getBaseUrl() {
    return localStorage.getItem(BACKEND_URL_KEY) || window.NOC_BACKEND_URL || '';
  }

  function setBaseUrl(url) {
    if (url) localStorage.setItem(BACKEND_URL_KEY, url.replace(/\/+$/, ''));
    else localStorage.removeItem(BACKEND_URL_KEY);
  }

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || '';
  }

  function setToken(token) {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  }

  async function request(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;

    const baseUrl = getBaseUrl();
    const res = await fetch(`${baseUrl}/api${path}`, {
      ...options,
      headers
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Error HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  window.NocAPI = {
    getToken,
    setToken,
    getBaseUrl,
    setBaseUrl,
    async checkHealth() {
      try {
        if (window.location.protocol === 'file:') return null;
        return await request('/health', { method: 'GET' });
      } catch (_) {
        return null;
      }
    },
    login(username, password) {
      return request('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
    },
    bootstrap() {
      return request('/bootstrap');
    },
    getTelemetry() {
      return request('/telemetry');
    },
    saveIsp(payload) {
      return request('/isp', { method: 'PUT', body: JSON.stringify(payload) });
    },
    generateWgKeys() {
      return request('/wg/keygen', { method: 'POST' });
    },
    createNode(payload) {
      return request('/nodes', { method: 'POST', body: JSON.stringify(payload) });
    },
    updateNode(id, payload) {
      return request(`/nodes/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
    },
    deleteNode(id) {
      return request(`/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    testNode(id) {
      return request(`/nodes/${encodeURIComponent(id)}/test`, { method: 'POST' });
    },
    provisionNodePppoe(id, payload) {
      return request(`/nodes/${encodeURIComponent(id)}/provision-pppoe`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    },
    importPlansFromNode(id, payload) {
      return request(`/nodes/${encodeURIComponent(id)}/import-plans`, {
        method: 'POST',
        body: JSON.stringify(payload || {})
      });
    },
    importClientsFromNode(id, payload) {
      return request(`/nodes/${encodeURIComponent(id)}/import-clients`, {
        method: 'POST',
        body: JSON.stringify(payload || {})
      });
    },
    createPlan(payload) {
      return request('/plans', { method: 'POST', body: JSON.stringify(payload) });
    },
    updatePlan(id, payload) {
      return request(`/plans/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
    },
    deletePlan(id) {
      return request(`/plans/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    createClient(payload) {
      return request('/clients', { method: 'POST', body: JSON.stringify(payload) });
    },
    updateClient(id, payload) {
      return request(`/clients/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
    },
    deleteClient(id) {
      return request(`/clients/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    toggleClientCut(id) {
      return request(`/clients/${encodeURIComponent(id)}/toggle-cut`, { method: 'POST' });
    },
    pingClient(id) {
      return request(`/clients/${encodeURIComponent(id)}/ping`, { method: 'POST' });
    },
    createReceipt(payload) {
      return request('/receipts', { method: 'POST', body: JSON.stringify(payload) });
    },
    annulReceipt(id) {
      return request(`/receipts/${encodeURIComponent(id)}/anular`, { method: 'POST' });
    },
    syncAll() {
      return request('/sync', { method: 'POST' });
    },
    changePassword(currentPassword, newPassword) {
      return request('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword })
      });
    },
    syncRates() {
      return request('/rates/sync', { method: 'POST' });
    },
    getUsers() {
      return request('/users');
    },
    createUser(payload) {
      return request('/users', { method: 'POST', body: JSON.stringify(payload) });
    },
    updateUser(id, payload) {
      return request(`/users/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
    },
    deleteUser(id) {
      return request(`/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
  };
})(window);
