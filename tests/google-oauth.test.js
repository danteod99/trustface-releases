// Pruebas del login con Google (servidor local de callback). Ejecutar: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startGoogleOAuth } = require('../src/auth/googleOAuth');

function listen(host, port) {
  return new Promise((resolve, reject) => {
    const s = http.createServer((_, res) => res.end('otro programa'));
    s.once('error', reject);
    s.listen(port, host, () => resolve(s));
  });
}

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function ipv6Available() {
  try { const s = await listen('::1', 0); await new Promise((r) => s.close(r)); return true; } catch { return false; }
}

test('si otro programa ocupa ::1 en el puerto, avisa y no abre el navegador', async (t) => {
  if (!(await ipv6Available())) { t.skip('sin IPv6 en este equipo'); return; }
  const port = await freePort();
  const intruder = await listen('::1', port);
  let opened = false;
  try {
    const result = await startGoogleOAuth({
      supabaseUrl: 'https://example.supabase.co',
      supabase: {},
      openExternal: () => { opened = true; },
      port,
      timeoutMs: 2000,
    });
    assert.match(result.error || '', /ocupado/);
    assert.equal(opened, false);
    // El puerto IPv4 debe quedar libre tras el fallo
    const probe = await listen('127.0.0.1', port);
    await new Promise((r) => probe.close(r));
  } finally {
    await new Promise((r) => intruder.close(r));
  }
});

test('con el puerto libre abre el navegador con redirect a localhost', async () => {
  const port = await freePort();
  let openedUrl = null;
  const p = startGoogleOAuth({
    supabaseUrl: 'https://example.supabase.co',
    supabase: {},
    openExternal: (url) => { openedUrl = url; },
    port,
    timeoutMs: 300,
  });
  const result = await p; // termina por tiempo de espera
  assert.ok(openedUrl.includes(encodeURIComponent(`http://localhost:${port}/auth/callback`)));
  assert.match(result.error, /Tiempo de espera/);
});
