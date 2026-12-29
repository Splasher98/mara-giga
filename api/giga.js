const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const AUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
const CHAT_URL = 'https://api.giga.chat/v1/chat/completions';

// Сертификат НУЦ Минцифры — файл russiantrustedca.pem в корне репозитория
const CA = (() => {
  try { return fs.readFileSync(path.join(__dirname, '..', 'russiantrustedca.pem')); }
  catch { return undefined; }
})();

const agent = new https.Agent({ ca: CA, keepAlive: true });

function post(url, headers, body, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', headers, agent }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Кэш OAuth-токена: он живёт 30 минут, обновляем заранее
let tokenCache = { token: null, expiresAt: 0 };

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60000) return tokenCache.token;
  const res = await post(AUTH_URL, {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    RqUID: crypto.randomUUID(),
    Authorization: `Basic ${process.env.GIGACHAT_AUTH_KEY}`,
  }, 'scope=' + (process.env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS'));
  if (res.status !== 200) throw new Error(`OAuth ${res.status}: ${res.body}`);
  const d = JSON.parse(res.body);
  const exp = d.expires_at > 1e12 ? d.expires_at : d.expires_at * 1000;
  tokenCache = { token: d.access_token, expiresAt: exp };
  return tokenCache.token;
}

module.exports = async (req, res) => {
  const origin = process.env.PROXY_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET') return res.status(200).json({ ok: true, service: 'mara-giga' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  try {
    const { messages, model = 'GigaChat-2', temperature, max_tokens } = req.body || {};
    if (!Array.isArray(messages) || !messages.length) {
      return res.status(400).json({ error: 'messages: массив ролей user/assistant/system обязателен' });
    }
    const token = await getToken();
    const payload = JSON.stringify({ model, messages, temperature, max_tokens });

    const up = await post(CHAT_URL, {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'mara-giga-proxy/1.0',
    }, payload);

    // Токен умер — обновим один раз и повторим
    if (up.status === 401) {
      tokenCache = { token: null, expiresAt: 0 };
      const t2 = await getToken();
      const retry = await post(CHAT_URL, {
        'Content-Type': 'application/json', Accept: 'application/json',
        Authorization: `Bearer ${t2}`, 'User-Agent': 'mara-giga-proxy/1.0',
      }, payload);
      return res.status(retry.status).type('application/json').send(retry.body);
    }
    return res.status(up.status).type('application/json').send(up.body);
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
};
