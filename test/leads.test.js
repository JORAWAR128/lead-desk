import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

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

test('leadsToday persists across createApp instances sharing a database', async () => {
  const db = openDb(':memory:');
  migrate(db);

  const appA = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) });
  const serverA = await new Promise((resolve) => {
    const s = appA.listen(0, () => resolve(s));
  });
  const baseA = `http://127.0.0.1:${serverA.address().port}`;
  const createRes = await fetch(`${baseA}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email: 'ada@mail.example', message: 'Hello' }),
  });
  assert.equal(createRes.status, 201);
  await new Promise((r) => serverA.close(r));

  const appB = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) });
  const serverB = await new Promise((resolve) => {
    const s = appB.listen(0, () => resolve(s));
  });
  const baseB = `http://127.0.0.1:${serverB.address().port}`;
  try {
    const statsRes = await fetch(`${baseB}/api/stats`);
    const stats = await statsRes.json();
    assert.equal(statsRes.status, 200);
    assert.deepEqual(stats, { leadsToday: 1 });
  } finally {
    await new Promise((r) => serverB.close(r));
  }
});

test('leadsToday counts only current IST day and resets at IST midnight without new leads', async () => {
  let now = new Date('2026-12-23T18:00:00.000Z'); // 23:30:00.000 IST on 2026-12-23
  const t = await startTestServer({ clock: () => now });
  try {
    const insert = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('Prev Day', 'prev@mail.example', 'Hi', 'sales', '2026-12-22T18:29:59.999Z');   // 23:59:59.999 IST Dec 22
    insert.run('Day Start', 'start@mail.example', 'Hi', 'sales', '2026-12-22T18:30:00.000Z'); // 00:00:00.000 IST Dec 23
    insert.run('Day End', 'end@mail.example', 'Hi', 'sales', '2026-12-23T18:29:59.999Z');     // 23:59:59.999 IST Dec 23
    insert.run('Next Day', 'next@mail.example', 'Hi', 'sales', '2026-12-23T18:30:00.000Z');   // 00:00:00.000 IST Dec 24

    let res = await t.request('/api/stats');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { leadsToday: 2 });

    // Roll over to 2026-12-24 00:00:00.000 IST with no new POST /api/leads.
    now = new Date('2026-12-23T18:30:00.000Z');
    res = await t.request('/api/stats');
    assert.deepEqual(res.body, { leadsToday: 1 });

    // Roll over to 2026-12-25 00:00:00.000 IST with no leads on that day.
    now = new Date('2026-12-24T18:30:00.000Z');
    res = await t.request('/api/stats');
    assert.deepEqual(res.body, { leadsToday: 0 });
  } finally {
    await t.close();
  }
});

test('leadsToday uses IST calendar day boundaries when server runs in UTC', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { startTestServer } from './test/helpers.js';

    // 2026-12-23T19:00:00.000Z is still Dec 23 in UTC, but already 00:30 IST on Dec 24.
    let now = new Date('2026-12-23T19:00:00.000Z');
    const t = await startTestServer({ clock: () => now });
    try {
      const insert = t.db.prepare(
        'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
      );
      insert.run('Dec 23 End', 'd23@mail.example', 'Hi', 'sales', '2026-12-23T18:29:59.999Z');   // 23:59:59.999 IST Dec 23
      insert.run('Dec 24 Start', 'd24s@mail.example', 'Hi', 'sales', '2026-12-23T18:30:00.000Z'); // 00:00:00.000 IST Dec 24
      insert.run('Dec 24 End', 'd24e@mail.example', 'Hi', 'sales', '2026-12-24T18:29:59.999Z');   // 23:59:59.999 IST Dec 24
      insert.run('Dec 25 Start', 'd25@mail.example', 'Hi', 'sales', '2026-12-24T18:30:00.000Z');  // 00:00:00.000 IST Dec 25

      let res = await t.request('/api/stats');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { leadsToday: 2 });

      now = new Date('2026-12-24T18:30:00.000Z'); // 00:00:00.000 IST Dec 25
      res = await t.request('/api/stats');
      assert.deepEqual(res.body, { leadsToday: 1 });
    } finally {
      await t.close();
    }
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
