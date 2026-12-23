const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createApp, hashPassword, verifyPassword, parseAllowedOrigins } = require('./index');

const ioClient = require(path.resolve(__dirname, '../client/node_modules/socket.io-client'));

function httpRequest(port, method, reqPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {}
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

describe('CollabWrite server', () => {
  let server;
  let io;
  let port;
  const sockets = [];

  const connectSocket = () => {
    const s = ioClient(`http://127.0.0.1:${port}`, { reconnection: false });
    sockets.push(s);
    return s;
  };

  before(async () => {
    delete process.env.GROQ_API_KEY;
    const created = createApp({ clientUrl: 'http://localhost:3000' });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    sockets.forEach((s) => { try { s.disconnect(); } catch {} });
    await new Promise((resolve) => io.close(() => resolve()));
  });

  it('hashes and verifies room passwords and parses CORS origins', () => {
    const hashed = hashPassword('my-secret');
    assert.equal(verifyPassword('my-secret', hashed), true);
    assert.equal(verifyPassword('wrong', hashed), false);
    assert.deepEqual(
      parseAllowedOrigins('http://localhost:3000/, https://app.vercel.app/'),
      ['http://localhost:3000', 'https://app.vercel.app']
    );
  });

  it('serves /health and handles missing GROQ_API_KEY gracefully on /ai', async () => {
    const health = await httpRequest(port, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'ok');
    assert.equal(health.body.aiConfigured, false);

    const missingText = await httpRequest(port, 'POST', '/ai', { text: '' });
    assert.equal(missingText.status, 400);

    const missingKey = await httpRequest(port, 'POST', '/ai', { text: 'Hello', instruction: 'Summarize' });
    assert.equal(missingKey.status, 503);
  });

  it('enforces room passwords, deduplicates usernames, syncs updates, and protects public view', async () => {
    const s1 = connectSocket();
    const s1Init = new Promise((res) => s1.once('init-text', res));
    s1.emit('join-room', { roomId: 'private-doc', userName: 'Alice', password: 'secret' });
    const init1 = await s1Init;
    assert.equal(init1.content, '');

    // Wrong password rejected
    const sBad = connectSocket();
    const badErr = await new Promise((res) => {
      sBad.once('error-msg', res);
      sBad.emit('join-room', { roomId: 'private-doc', userName: 'Eve', password: 'wrong' });
    });
    assert.match(badErr, /Incorrect password/);
    sBad.disconnect();

    // Duplicate username deduplicated
    const sDup = connectSocket();
    const dupUsers = new Promise((res) => sDup.once('update-user-list', res));
    sDup.emit('join-room', { roomId: 'private-doc', userName: 'Alice', password: 'secret' });
    const listAfterDup = await dupUsers;
    assert.deepEqual(listAfterDup.map((u) => u.userName), ['Alice']);
    sDup.disconnect();

    // Second collaborator joins & receives manual save text update
    const s2 = connectSocket();
    await new Promise((res) => {
      s2.once('init-text', res);
      s2.emit('join-room', { roomId: 'private-doc', userName: 'Bob', password: 'secret' });
    });

    const s2Text = new Promise((res) => s2.once('text-update', res));
    const s1Saved = new Promise((res) => s1.once('save-success', res));
    s1.emit('text-update', { roomId: 'private-doc', newText: '<p>Saved content</p>', isManualSave: true });
    assert.equal(await s2Text, '<p>Saved content</p>');
    const saveMeta = await s1Saved;
    assert.equal(saveMeta.history.length, 1);

    // Public view blocked on private room without password
    const sViewer = connectSocket();
    const locked = await new Promise((res) => {
      sViewer.once('view-locked', res);
      sViewer.emit('join-view-only', 'private-doc');
    });
    assert.equal(locked.roomId, 'private-doc');

    // Public view succeeds with correct password
    const viewInit = await new Promise((res) => {
      sViewer.once('init-text', res);
      sViewer.emit('join-view-only', { roomId: 'private-doc', password: 'secret' });
    });
    assert.equal(viewInit.content, '<p>Saved content</p>');

    // ICE candidate keeps sender id (`from`)
    const iceReceived = new Promise((res) => s2.once('ice-candidate', res));
    s1.emit('ice-candidate', { candidate: { candidate: 'abc' }, to: s2.id });
    const ice = await iceReceived;
    assert.equal(ice.from, s1.id);

    s1.disconnect();
    s2.disconnect();
    sViewer.disconnect();
  });
});
