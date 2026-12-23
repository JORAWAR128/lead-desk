import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('daily summary includes late-night IST leads when server runs in UTC', () => {
  // Run in TZ=UTC to reproduce AWS Lambda behavior (ap-south-1 uses UTC, not IST).
  const script = `
    import assert from 'node:assert/strict';
    import { startTestServer } from './test/helpers.js';

    // 9:00 AM IST on 2026-12-24 -> summary covers all of 2026-12-23 in IST.
    const t = await startTestServer({ clock: () => new Date('2026-12-24T03:30:00.000Z') });
    const insert = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('Before Window', 'before@mail.example', 'Hi', 'sales', '2026-12-22T18:29:59.999Z'); // 23:59:59.999 IST Dec 22
    insert.run('Midnight Start', 'start@mail.example', 'Hi', 'sales', '2026-12-22T18:30:00.000Z'); // 00:00:00.000 IST Dec 23
    insert.run('Late Night 1AM', 'late@mail.example', 'Hi', 'sales', '2026-12-22T19:30:00.000Z');  // 01:00:00.000 IST Dec 23
    insert.run('End Of Day', 'end@mail.example', 'Hi', 'sales', '2026-12-23T18:29:59.999Z');       // 23:59:59.999 IST Dec 23
    insert.run('After Window', 'after@mail.example', 'Hi', 'sales', '2026-12-23T18:30:00.000Z');   // 00:00:00.000 IST Dec 24

    const res = await t.request('/api/internal/digest', { method: 'POST' });
    const mail = t.db.prepare('SELECT subject, body FROM outbox ORDER BY id DESC LIMIT 1').get();
    await t.close();

    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-12-23');
    assert.deepEqual(
      res.body.leads.map((l) => l.name),
      ['Midnight Start', 'Late Night 1AM', 'End Of Day'],
    );
    assert.equal(res.body.count, 3);
    assert.equal(mail.subject, 'Lead summary for 2026-12-23');
    assert.match(mail.body, /Midnight Start/);
    assert.match(mail.body, /Late Night 1AM/);
    assert.match(mail.body, /End Of Day/);
    assert.doesNotMatch(mail.body, /Before Window/);
    assert.doesNotMatch(mail.body, /After Window/);
  `;

  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, TZ: 'UTC' },
      stdio: 'pipe',
      encoding: 'utf8',
    });
  } catch (err) {
    assert.fail(err.stderr || err.message);
  }
});
