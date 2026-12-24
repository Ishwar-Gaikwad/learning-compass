import assert from 'node:assert/strict';
import http from 'node:http';
import app from '../src/app.js';

const PROD_ORIGIN = 'https://learning-compass-1.onrender.com';
const LOCALHOST_ORIGIN = 'http://localhost:5173';
const LOOPBACK_ORIGIN = 'http://127.0.0.1:5173';
const STAGING_ORIGIN = 'https://staging.example.com';
const EVIL_ORIGIN = 'https://evil.example.com';

const request = (port, { method, path, headers = {}, body = null }) =>
  new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: reqHeaders
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, body: json, raw });
        });
      }
    );

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

const preflight = (port, path, origin) =>
  request(port, {
    method: 'OPTIONS',
    path,
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type, Authorization'
    }
  });

const run = async () => {
  const originalEnv = {
    NODE_ENV: process.env.NODE_ENV,
    FRONTEND_URL: process.env.FRONTEND_URL,
    CLIENT_URL: process.env.CLIENT_URL
  };

  process.env.NODE_ENV = 'production';
  // Intentionally include trailing slash & whitespace to verify normalization and dynamic env lookup
  process.env.FRONTEND_URL = `${PROD_ORIGIN}/`;
  process.env.CLIENT_URL = ` ${STAGING_ORIGIN}/ , https://preview.example.com `;

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    let passed = 0;
    const check = async (name, fn) => {
      await fn();
      passed += 1;
      console.log(`PASS: ${name}`);
    };

    await check('OPTIONS /api/v1/auth/register allows production origin', async () => {
      const res = await preflight(port, '/api/v1/auth/register', PROD_ORIGIN);
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
      assert.equal(res.headers['access-control-allow-credentials'], 'true');
      assert.match(res.headers['access-control-allow-methods'] || '', /POST/);
      assert.match(res.headers['access-control-allow-methods'] || '', /OPTIONS/);
      assert.match(res.headers['access-control-allow-headers'] || '', /Content-Type/i);
      assert.match(res.headers['access-control-allow-headers'] || '', /Authorization/i);
    });

    await check('OPTIONS /api/v1/auth/login allows production origin', async () => {
      const res = await preflight(port, '/api/v1/auth/login', PROD_ORIGIN);
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
      assert.equal(res.headers['access-control-allow-credentials'], 'true');
    });

    await check('OPTIONS /api/v1/auth/me allows localhost:5173 origin', async () => {
      const res = await preflight(port, '/api/v1/auth/me', LOCALHOST_ORIGIN);
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], LOCALHOST_ORIGIN);
      assert.equal(res.headers['access-control-allow-credentials'], 'true');
    });

    await check('OPTIONS /api/v1/auth/login allows 127.0.0.1:5173 origin', async () => {
      const res = await preflight(port, '/api/v1/auth/login', LOOPBACK_ORIGIN);
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], LOOPBACK_ORIGIN);
    });

    await check('OPTIONS /api/v1/auth/login dynamically allows normalized CLIENT_URL origin', async () => {
      const res = await preflight(port, '/api/v1/auth/login', STAGING_ORIGIN);
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], STAGING_ORIGIN);
    });

    await check('OPTIONS /api/v1/auth/login omits CORS header for unauthorized origin without 500 error', async () => {
      const res = await preflight(port, '/api/v1/auth/login', EVIL_ORIGIN);
      assert.equal(res.headers['access-control-allow-origin'], undefined);
      assert.notEqual(res.statusCode, 500);
    });

    await check('OPTIONS allows production origin even when FRONTEND_URL/CLIENT_URL are unset', async () => {
      delete process.env.FRONTEND_URL;
      delete process.env.CLIENT_URL;
      const res = await preflight(port, '/api/v1/auth/login', PROD_ORIGIN);
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
      process.env.FRONTEND_URL = `${PROD_ORIGIN}/`;
      process.env.CLIENT_URL = ` ${STAGING_ORIGIN}/ , https://preview.example.com `;
    });

    await check('POST /api/v1/auth/register exists and returns CORS headers on validation error', async () => {
      const res = await request(port, {
        method: 'POST',
        path: '/api/v1/auth/register',
        headers: { Origin: PROD_ORIGIN },
        body: { name: 'Test User', email: 'test@example.com', password: '123' }
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body?.errorCode, 'INVALID_PASSWORD');
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
      assert.equal(res.headers['access-control-allow-credentials'], 'true');
    });

    await check('POST /api/v1/auth/login exists and returns CORS headers on validation error', async () => {
      const res = await request(port, {
        method: 'POST',
        path: '/api/v1/auth/login',
        headers: { Origin: PROD_ORIGIN },
        body: { email: 'not-an-email', password: '' }
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body?.errorCode, 'INVALID_EMAIL');
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
      assert.equal(res.headers['access-control-allow-credentials'], 'true');
    });

    await check('GET /api/v1/auth/me requires Bearer token and returns CORS headers', async () => {
      const res = await request(port, {
        method: 'GET',
        path: '/api/v1/auth/me',
        headers: { Origin: PROD_ORIGIN }
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.body?.errorCode, 'UNAUTHORIZED');
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
      assert.equal(res.headers['access-control-allow-credentials'], 'true');
    });

    await check('POST /api/v1/auth/login from unauthorized origin omits CORS header and does not 500', async () => {
      const res = await request(port, {
        method: 'POST',
        path: '/api/v1/auth/login',
        headers: { Origin: EVIL_ORIGIN },
        body: { email: 'not-an-email', password: '' }
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.headers['access-control-allow-origin'], undefined);
    });

    await check('GET /api/health succeeds for non-browser request without Origin header', async () => {
      const res = await request(port, { method: 'GET', path: '/api/health' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body?.success, true);
    });

    console.log(`\nAll ${passed} CORS and auth endpoint tests passed.`);
  } finally {
    process.env.NODE_ENV = originalEnv.NODE_ENV;
    process.env.FRONTEND_URL = originalEnv.FRONTEND_URL;
    process.env.CLIENT_URL = originalEnv.CLIENT_URL;
    await new Promise((resolve) => server.close(resolve));
  }
};

run().catch((err) => {
  console.error('CORS/Auth test failed:', err);
  process.exit(1);
});
