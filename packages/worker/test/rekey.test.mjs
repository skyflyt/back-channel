// rekey (same-account access S3, ruling 3): re-running a worker's connect swaps in a worker key. The new key is enrolled
// with the same public keys and saved before the old key revokes itself through DELETE /api/agents/self.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { identity } from '../src/crypto.mjs';

const CLI = path.join(import.meta.dirname, '../bin/cli.mjs');
const OLD = 'bc_old_key_for_rekey_test', NEW = 'bc_new_key_for_rekey_test';

async function setup(t, { revokeStatus = 204, enrollStatus = 200 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-rekey-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const requests = [];
    const server = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
        const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
        if (req.method === 'POST' && req.url === '/api/dispatch/agents') {
            if (enrollStatus !== 200) return reply(enrollStatus, { error: 'nope' });
            return reply(200, { agent: { id: req.headers.authorization === `Bearer ${NEW}` ? 'agent-new' : 'agent-old' } });
        }
        if (req.method === 'DELETE' && req.url === '/api/agents/self') return reply(revokeStatus);
        reply(404, { error: 'not_found' });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const store = new Store(path.join(dir, 'state'));
    store.write('config', { broker: `http://127.0.0.1:${server.address().port}`, name: 'Office PC', token: OLD, agentId: 'agent-old', identity: identity(), peers: {}, profiles: {} });
    const exec = (env) => new Promise(resolve => {
        const child = spawn(process.execPath, [CLI, '--state', store.directory, 'rekey'], { windowsHide: true, env: { ...process.env, ...env } });
        let stdout = '', stderr = '';
        child.stdout.on('data', c => { stdout += c; });
        child.stderr.on('data', c => { stderr += c; });
        child.on('close', status => resolve({ status, stdout, stderr }));
    });
    return { store, requests, exec };
}

test('rekey enrols the new key with the same public keys, saves it, then revokes the old key with the old key', async t => {
    const s = await setup(t);
    const before = s.store.read('config');
    const r = await s.exec({ BC_AGENT_TOKEN: NEW });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(out), ['id', 'name', 'encryptionKey', 'signingKey', 'previousKeyRevoked']);
    assert.equal(out.id, 'agent-new');
    assert.equal(out.previousKeyRevoked, true);
    assert.equal(out.encryptionKey, before.identity.encryptionKey);
    assert.ok(!r.stdout.includes(NEW) && !r.stdout.includes(OLD) && !r.stderr.includes(NEW), 'no key is ever printed');
    const after = s.store.read('config');
    assert.equal(after.token, NEW); assert.equal(after.agentId, 'agent-new');
    assert.deepEqual(after.identity, before.identity, 'the identity keys are unchanged');
    assert.deepEqual(s.requests.map(q => [q.method, q.path, q.auth]), [['POST', '/api/dispatch/agents', `Bearer ${NEW}`], ['DELETE', '/api/agents/self', `Bearer ${OLD}`]],
        'the new key is proven before the old one is given up, and the old key revokes only itself');
    assert.deepEqual(s.requests[0].body, { name: 'Office PC', encryptionKey: before.identity.encryptionKey, signingKey: before.identity.signingKey });
});

test('rekey keeps the old key when the new one is refused, and says so when the old key cannot be revoked', async t => {
    const refused = await setup(t, { enrollStatus: 401 });
    let r = await refused.exec({ BC_AGENT_TOKEN: NEW });
    assert.equal(r.status, 1);
    assert.equal(refused.store.read('config').token, OLD, 'nothing saved');
    assert.equal(refused.requests.filter(q => q.method === 'DELETE').length, 0, 'the old key is never revoked for a key that did not work');

    const stuck = await setup(t, { revokeStatus: 503 });
    r = await stuck.exec({ BC_AGENT_TOKEN: NEW });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).previousKeyRevoked, false);
    assert.match(r.stderr, /old key could not be revoked/);
    assert.equal(stuck.store.read('config').token, NEW, 'the new key is kept either way');

    const missing = await setup(t);
    r = await missing.exec({ BC_AGENT_TOKEN: '' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /BC_AGENT_TOKEN/);
    r = await missing.exec({ BC_AGENT_TOKEN: OLD });
    assert.equal(r.status, 1);
    assert.equal(missing.requests.length, 0);
});
