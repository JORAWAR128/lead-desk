import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('GET /api/leads returns full fields, owner_name, notes_count, ordering, and member scope', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });
    addUser(t.db, { id: 3, role: 'member', team: 'accounts' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, phone, message, source, team, owner_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

    const l1 = Number(
      insertLead.run('Lead Old', 'old@mail.example', '9990001111', 'Old msg', 'website', 'sales', 2, 'sub-1', '2026-12-20T10:00:00.000Z').lastInsertRowid,
    );
    const l2 = Number(
      insertLead.run('Lead New', 'new@mail.example', null, 'New msg', 'website', 'sales', null, null, '2026-12-22T10:00:00.000Z').lastInsertRowid,
    );
    const l3 = Number(
      insertLead.run('Lead Mid', 'mid@mail.example', '9990002222', 'Mid msg', 'referral', 'accounts', 3, 'sub-3', '2026-12-21T10:00:00.000Z').lastInsertRowid,
    );

    insertNote.run(l1, 2, 'Note 1', 'Note 1');
    insertNote.run(l1, 1, 'Note 2', 'Note 2');
    insertNote.run(l3, 3, 'Accounts note', 'Accounts note');

    const adminRes = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminRes.status, 200);
    assert.deepEqual(adminRes.body, [
      {
        id: l2,
        name: 'Lead New',
        email: 'new@mail.example',
        phone: null,
        message: 'New msg',
        source: 'website',
        team: 'sales',
        owner_id: null,
        submission_id: null,
        created_at: '2026-12-22T10:00:00.000Z',
        owner_name: null,
        notes_count: 0,
      },
      {
        id: l3,
        name: 'Lead Mid',
        email: 'mid@mail.example',
        phone: '9990002222',
        message: 'Mid msg',
        source: 'referral',
        team: 'accounts',
        owner_id: 3,
        submission_id: 'sub-3',
        created_at: '2026-12-21T10:00:00.000Z',
        owner_name: 'User 3',
        notes_count: 1,
      },
      {
        id: l1,
        name: 'Lead Old',
        email: 'old@mail.example',
        phone: '9990001111',
        message: 'Old msg',
        source: 'website',
        team: 'sales',
        owner_id: 2,
        submission_id: 'sub-1',
        created_at: '2026-12-20T10:00:00.000Z',
        owner_name: 'User 2',
        notes_count: 2,
      },
    ]);

    const memberRes = await t.request('/api/leads', { userId: 2 });
    assert.equal(memberRes.status, 200);
    assert.deepEqual(
      memberRes.body.map((l) => ({ id: l.id, owner_name: l.owner_name, notes_count: l.notes_count })),
      [
        { id: l2, owner_name: null, notes_count: 0 },
        { id: l1, owner_name: 'User 2', notes_count: 2 },
      ],
    );
  } finally {
    await t.close();
  }
});

test('GET /api/leads uses a constant number of prepare calls without N+1 queries', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

    for (let i = 0; i < 50; i++) {
      const leadId = insertLead.run(`Lead ${i}`, `lead${i}@mail.example`, 'Hello', 'sales', 1).lastInsertRowid;
      insertNote.run(leadId, 1, 'Note', 'Note');
    }

    const originalPrepare = t.db.prepare.bind(t.db);
    let prepareCalls = 0;
    t.db.prepare = (sql) => {
      prepareCalls += 1;
      return originalPrepare(sql);
    };

    let res;
    try {
      res = await t.request('/api/leads', { userId: 1 });
    } finally {
      t.db.prepare = originalPrepare;
    }

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 50);
    assert.equal(prepareCalls, 2);
  } finally {
    await t.close();
  }
});

test('GET /api/leads enforces team-level scope for managers, members, and admins', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 5, role: 'member', team: 'sales' });
    addUser(t.db, { id: 6, role: 'member', team: 'accounts' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
    );
    const salesOwn = Number(insertLead.run('Sales Own', 's1@mail.example', 'Hi', 'sales', 4).lastInsertRowid);
    const salesOther = Number(insertLead.run('Sales Other', 's2@mail.example', 'Hi', 'sales', 5).lastInsertRowid);
    const salesUnassigned = Number(insertLead.run('Sales Unassigned', 's3@mail.example', 'Hi', 'sales', null).lastInsertRowid);
    const accountsOwn = Number(insertLead.run('Accounts Own', 'a1@mail.example', 'Hi', 'accounts', 6).lastInsertRowid);
    const accountsUnassigned = Number(insertLead.run('Accounts Unassigned', 'a2@mail.example', 'Hi', 'accounts', null).lastInsertRowid);

    const idsFor = async (userId) => {
      const res = await t.request('/api/leads', { userId });
      assert.equal(res.status, 200);
      return res.body.map((l) => l.id).sort((a, b) => a - b);
    };

    assert.deepEqual(await idsFor(1), [salesOwn, salesOther, salesUnassigned, accountsOwn, accountsUnassigned]);
    assert.deepEqual(await idsFor(2), [salesOwn, salesOther, salesUnassigned]);
    assert.deepEqual(await idsFor(3), [accountsOwn, accountsUnassigned]);
    assert.deepEqual(await idsFor(4), [salesOwn, salesUnassigned]);
  } finally {
    await t.close();
  }
});

test('GET /api/leads/:id enforces leadScope and returns 404 out of scope', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 5, role: 'member', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
    );
    const salesOwn = Number(insertLead.run('Sales Own', 's1@mail.example', 'Hi', 'sales', 4).lastInsertRowid);
    const salesOther = Number(insertLead.run('Sales Other', 's2@mail.example', 'Hi', 'sales', 5).lastInsertRowid);
    const salesUnassigned = Number(insertLead.run('Sales Unassigned', 's3@mail.example', 'Hi', 'sales', null).lastInsertRowid);
    const accountsLead = Number(insertLead.run('Accounts Lead', 'a1@mail.example', 'Hi', 'accounts', null).lastInsertRowid);

    // Admin can access both teams.
    assert.equal((await t.request(`/api/leads/${salesOther}`, { userId: 1 })).status, 200);
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 1 })).status, 200);

    // Sales manager can access sales leads only.
    assert.equal((await t.request(`/api/leads/${salesOther}`, { userId: 2 })).status, 200);
    const smAccounts = await t.request(`/api/leads/${accountsLead}`, { userId: 2 });
    assert.equal(smAccounts.status, 404);
    assert.deepEqual(smAccounts.body, { error: 'Lead not found' });

    // Accounts manager can access accounts leads only.
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 3 })).status, 200);
    const amSales = await t.request(`/api/leads/${salesOwn}`, { userId: 3 });
    assert.equal(amSales.status, 404);
    assert.deepEqual(amSales.body, { error: 'Lead not found' });

    // Sales member can access own or unassigned sales leads only.
    assert.equal((await t.request(`/api/leads/${salesOwn}`, { userId: 4 })).status, 200);
    assert.equal((await t.request(`/api/leads/${salesUnassigned}`, { userId: 4 })).status, 200);
    const memOther = await t.request(`/api/leads/${salesOther}`, { userId: 4 });
    assert.equal(memOther.status, 404);
    assert.deepEqual(memOther.body, { error: 'Lead not found' });
    const memAccounts = await t.request(`/api/leads/${accountsLead}`, { userId: 4 });
    assert.equal(memAccounts.status, 404);
    assert.deepEqual(memAccounts.body, { error: 'Lead not found' });
  } finally {
    await t.close();
  }
});

test('POST /api/leads/:id/notes enforces leadScope and inserts no note when unauthorized', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 5, role: 'member', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
    );
    const salesOwn = Number(insertLead.run('Sales Own', 's1@mail.example', 'Hi', 'sales', 4).lastInsertRowid);
    const salesOther = Number(insertLead.run('Sales Other', 's2@mail.example', 'Hi', 'sales', 5).lastInsertRowid);
    const accountsLead = Number(insertLead.run('Accounts Lead', 'a1@mail.example', 'Hi', 'accounts', null).lastInsertRowid);

    const noteCount = (leadId) =>
      t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(leadId).n;

    // Unauthorized attempts return 404 and insert nothing.
    let res = await t.request(`/api/leads/${accountsLead}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Sales manager snooping' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
    assert.equal(noteCount(accountsLead), 0);

    res = await t.request(`/api/leads/${salesOwn}/notes`, {
      method: 'POST',
      userId: 3,
      body: { text: 'Accounts manager snooping' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
    assert.equal(noteCount(salesOwn), 0);

    res = await t.request(`/api/leads/${salesOther}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Member snooping peer lead' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
    assert.equal(noteCount(salesOther), 0);

    res = await t.request(`/api/leads/${accountsLead}/notes`, {
      method: 'POST',
      userId: 4,
      body: { text: 'Member snooping accounts' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
    assert.equal(noteCount(accountsLead), 0);

    // Authorized attempts succeed.
    assert.equal(
      (await t.request(`/api/leads/${accountsLead}/notes`, { method: 'POST', userId: 1, body: { text: 'Admin note' } })).status,
      201,
    );
    assert.equal(
      (await t.request(`/api/leads/${salesOther}/notes`, { method: 'POST', userId: 2, body: { text: 'Manager note' } })).status,
      201,
    );
    assert.equal(
      (await t.request(`/api/leads/${accountsLead}/notes`, { method: 'POST', userId: 3, body: { text: 'Accounts note' } })).status,
      201,
    );
    assert.equal(
      (await t.request(`/api/leads/${salesOwn}/notes`, { method: 'POST', userId: 4, body: { text: 'Member note' } })).status,
      201,
    );
    assert.equal(noteCount(accountsLead), 2);
    assert.equal(noteCount(salesOther), 1);
    assert.equal(noteCount(salesOwn), 1);
  } finally {
    await t.close();
  }
});

test('migration 004 backfills NULL notes.content without overwriting existing content and runs once', async () => {
  const projectRoot = fileURLToPath(new URL('..', import.meta.url));
  const migrationsDir = join(projectRoot, 'server', 'migrations');
  const preFixDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  const db = openDb(':memory:');
  try {
    // Simulate a production database where only migrations 001-003 have been applied.
    for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
      copyFileSync(join(migrationsDir, file), join(preFixDir, file));
    }
    const initialRan = migrate(db, preFixDir);
    assert.deepEqual(initialRan, ['001_init.sql', '002_notes.sql', '003_notes_content.sql']);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
        'Legacy Lead',
        'legacy@mail.example',
        'Hello',
        'sales',
      ).lastInsertRowid,
    );
    const legacyNoteId = Number(
      db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(
        leadId,
        1,
        'Legacy body text',
      ).lastInsertRowid,
    );
    const existingNoteId = Number(
      db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
        leadId,
        1,
        'Old body text',
        'Updated content text',
      ).lastInsertRowid,
    );

    // Apply pending migrations from the real migrations directory.
    const upgradeRan = migrate(db, migrationsDir);
    assert.deepEqual(upgradeRan, [
      '004_backfill_notes_content.sql',
      '005_unique_submission_id.sql',
    ]);

    const legacyRow = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(legacyNoteId);
    assert.equal(legacyRow.body, 'Legacy body text');
    assert.equal(legacyRow.content, 'Legacy body text');

    const existingRow = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(existingNoteId);
    assert.equal(existingRow.body, 'Old body text');
    assert.equal(existingRow.content, 'Updated content text');

    // Re-running migrate must be a no-op.
    assert.deepEqual(migrate(db, migrationsDir), []);

    // Verify GET /api/leads/:id returns both notes with the expected text.
    const app = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
        headers: { 'x-user-id': '1' },
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.deepEqual(
        body.notes.map((n) => ({ id: n.id, text: n.text })),
        [
          { id: legacyNoteId, text: 'Legacy body text' },
          { id: existingNoteId, text: 'Updated content text' },
        ],
      );
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    db.close();
    rmSync(preFixDir, { recursive: true, force: true });
  }
});

test('GET /api/leads/:id falls back to notes.body when content is NULL and new API notes save both', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
        'Note Lead',
        'note@mail.example',
        'Hello',
        'sales',
      ).lastInsertRowid,
    );
    const fallbackNoteId = Number(
      t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
        leadId,
        1,
        'Body-only note',
        null,
      ).lastInsertRowid,
    );

    const createRes = await t.request(`/api/leads/${leadId}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Fresh API note' },
    });
    assert.equal(createRes.status, 201);

    const saved = t.db.prepare('SELECT body, content FROM notes WHERE id = ?').get(createRes.body.id);
    assert.equal(saved.body, 'Fresh API note');
    assert.equal(saved.content, 'Fresh API note');

    const detail = await t.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(detail.status, 200);
    assert.deepEqual(
      detail.body.notes.map((n) => ({ id: n.id, text: n.text })),
      [
        { id: fallbackNoteId, text: 'Body-only note' },
        { id: createRes.body.id, text: 'Fresh API note' },
      ],
    );
  } finally {
    await t.close();
  }
});

test('seed.js populates both body and content for newly seeded notes', () => {
  const projectRoot = fileURLToPath(new URL('..', import.meta.url));
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-seed-'));
  const dbPath = join(tempDir, 'seed-test.db');
  let db;
  try {
    execFileSync(process.execPath, ['server/seed.js'], {
      cwd: projectRoot,
      env: { ...process.env, DB_PATH: dbPath },
      stdio: 'pipe',
      encoding: 'utf8',
    });

    db = openDb(dbPath);
    const counts = db
      .prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN content IS NULL OR content != body THEN 1 ELSE 0 END) AS bad FROM notes')
      .get();
    assert.ok(counts.total > 0);
    assert.equal(counts.bad, 0);
  } finally {
    if (db) db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('POST /api/leads deduplicates sequential requests with the same submission_id', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Maya Rao',
      email: 'maya@mail.example',
      message: 'Need a quote',
      submission_id: '  dup-seq-1  ',
    };

    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    const second = await t.request('/api/leads', {
      method: 'POST',
      body: { ...payload, submission_id: 'dup-seq-1' },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, { id: first.body.id, duplicate: true });
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    assert.equal(t.db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(first.body.id).submission_id, 'dup-seq-1');
  } finally {
    await t.close();
  }
});

test('POST /api/leads deduplicates concurrent requests with the same submission_id', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Rohan Das',
      email: 'rohan@mail.example',
      message: 'Concurrent enquiry',
      submission_id: 'dup-conc-1',
    };

    const responses = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const created = responses.filter((r) => r.status === 201);
    const duplicates = responses.filter((r) => r.status === 200);

    assert.equal(created.length, 1);
    assert.equal(duplicates.length, 3);
    for (const dup of duplicates) {
      assert.deepEqual(dup.body, { id: created[0].body.id, duplicate: true });
    }
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('POST /api/leads creates separate leads for distinct submission_ids and blank/missing values', async () => {
  const t = await startTestServer();
  try {
    const base = { name: 'Tester', email: 'tester@mail.example', message: 'Hello' };

    const r1 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: 'sub-a' } });
    const r2 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: 'sub-b' } });
    const r3 = await t.request('/api/leads', { method: 'POST', body: { ...base } });
    const r4 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: null } });
    const r5 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: '' } });
    const r6 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: '   ' } });

    for (const r of [r1, r2, r3, r4, r5, r6]) {
      assert.equal(r.status, 201);
    }

    assert.equal(new Set([r1, r2, r3, r4, r5, r6].map((r) => r.body.id)).size, 6);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 6);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 6);

    const nullCount = t.db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NULL').get().n;
    assert.equal(nullCount, 4);
  } finally {
    await t.close();
  }
});
