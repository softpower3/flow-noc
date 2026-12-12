# CONECTATE C.A. · NOC — Despliegue en Nuevo VPS Ubuntu

Sistema de gestión WISP/ISP con panel NOC, control de cortes en MikroTik RouterOS v7 (vía API sobre WireGuard) y cobranza bimoneda (USD / Bs.).

## Arquitectura
- **`backend/`**: Node.js + Express + SQLite (`better-sqlite3`) + `node-routeros` + JWT + generación real de claves WireGuard X25519. Sirve también los archivos estáticos de `frontend/`.
- **`frontend/`**: Panel web NOC (`index.html` + `js/api.js`) conectado vía REST API (`/api/*`), con fallback automático a modo demo si se abre sin servidor.

---

## Guía rápida para desplegar en un VPS Ubuntu nuevo (sin afectar tu VPS activo)

### 1. Instalar Node.js 20 LTS, WireGuard y PM2 en el nuevo VPS
```bash
sudo apt update && sudo apt install -y curl git wireguard nginx ufw
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

### 2. Configurar WireGuard (`wg0`) en el nuevo VPS
*(Usa una subred o puerto distinto si vas a mantener ambos VPS en paralelo, o configura un segundo túnel `wg-vps2` en tus MikroTik).*
```bash
wg genkey | sudo tee /etc/wireguard/privatekey | wg pubkey | sudo tee /etc/wireguard/publickey
sudo chmod 600 /etc/wireguard/privatekey
```

Crea `/etc/wireguard/wg0.conf`:
```ini
[Interface]
Address = 10.10.0.1/24
ListenPort = 51820
PrivateKey = <CONTENIDO_DE_/etc/wireguard/privatekey>
```

Activa el túnel y el firewall:
```bash
sudo systemctl enable --now wg-quick@wg0
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw allow 51820/udp
sudo ufw enable
```

Guarda la clave pública del nuevo VPS (`cat /etc/wireguard/publickey`) para pegarla en **Datos del ISP → Servidor VPS NOC & Túnel WireGuard** dentro del panel.

### 3. Configurar y arrancar el Backend
```bash
cd /opt/flow/backend
npm install --omit=dev
cp .env.example .env
nano .env
```

En `.env` ajusta al menos:
- `JWT_SECRET`: una cadena aleatoria larga.
- `ADMIN_USER` y `ADMIN_PASS`: credenciales del operador NOC.
- `MIKROTIK_MOCK=false` cuando ya tengas los túneles WireGuard levantados hacia tus routers.

Arranca con PM2:
```bash
pm2 start src/server.js --name conectate-noc
pm2 save
pm2 startup
```

### 4. Proxy inverso Nginx + HTTPS (opcional recomendado)
Crea `/etc/nginx/sites-available/conectate-noc`:
```nginx
server {
    listen 80;
    server_name noc.tu-nuevo-vps.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```
```bash
sudo ln -s /etc/nginx/sites-available/conectate-noc /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
# Con Certbot para HTTPS:
# sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d noc.tu-nuevo-vps.com
```
