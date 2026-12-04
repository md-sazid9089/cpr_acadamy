import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from '../test-support/fixture.js';

test('student profile ownership, support thread lifecycle, approval transitions, and reporting', async () => {
  const context = await fixture();
  try {
    const admin = await context.user('admin', '01799999999');
    const student = await context.user();
    const other = await context.user('student', '01812345678');
    const pending = await context.user('student', '01912345678', 'awaiting_approval');
    assert.equal((await pending.request('GET', '/me/profile')).statusCode, 403);
    assert.equal((await admin.request('PATCH', `/admin/students/${pending.id}/status`, { status: 'active' })).statusCode, 200);
    assert.equal((await pending.request('GET', '/me/profile')).statusCode, 200);
    assert.equal((await student.request('PATCH', '/me/profile', { section: 'basic', values: { role: 'admin' } })).statusCode, 400);
    assert.equal((await student.request('PATCH', '/me/profile', { section: 'contact', values: { mobile: '01612345678' } })).statusCode, 400);
    const facebookProfile = await student.request('PATCH', '/me/profile', { section: 'contact', values: { facebookId: 'https://www.facebook.com/example' } });
    assert.equal(facebookProfile.statusCode, 200, facebookProfile.body);
    assert.equal(facebookProfile.json().contact.facebookId, 'https://www.facebook.com/example');
    for (const facebookId of ['not-a-url', 'https://example.com/profile', 'http://www.facebook.com/example']) {
      assert.equal((await student.request('PATCH', '/me/profile', { section: 'contact', values: { facebookId } })).statusCode, 400);
    }
    assert.equal((await student.request('PATCH', '/me/profile', { section: 'contact', values: { facebookId: '' } })).statusCode, 200);
    const profile = await student.request('PATCH', '/me/profile', { section: 'basic', values: { name: 'Updated Student' } });
    assert.equal(profile.statusCode, 200, profile.body);
    assert.equal(profile.json().basic.name, 'Updated Student');
    let response = await student.request('POST', '/me/complaints', { relatedTo: 'Other', body: 'Please check my account.' });
    assert.equal(response.statusCode, 200, response.body);
    const complaint = response.json();
    assert.equal((await other.request('GET', `/me/complaints/${complaint.id}`)).statusCode, 404);
    assert.equal((await other.request('POST', `/me/complaints/${complaint.id}/replies`, { body: 'Forged reply' })).statusCode, 404);
    response = await admin.request('POST', `/admin/complaints/${complaint.id}/replies`, { body: 'We are reviewing your account.' });
    assert.equal(response.json().status, 'answered');
    assert.equal((await admin.request('PATCH', `/admin/complaints/${complaint.id}/status`, { status: 'solved' })).statusCode, 200);
    assert.equal((await student.request('POST', `/me/complaints/${complaint.id}/replies`, { body: 'Another reply' })).statusCode, 409);
    for (const path of ['/me/enrollments', '/me/devices', '/me/subscriptions/batches']) {
      response = await student.request('GET', path);
      assert.equal(response.statusCode, 200, `${path}: ${response.body}`);
    }
    response = await admin.request('GET', '/admin/stats');
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().totalStudents, 3);
    assert.equal((await admin.request('GET', '/admin/reports')).statusCode, 200);
    assert.equal((await admin.request('PATCH', `/admin/students/${student.id}/status`, { status: 'suspended' })).statusCode, 200);
    assert.equal((await student.request('GET', '/me/profile')).statusCode, 401);
  } finally { await context.close(); }
});
test('a rejected registration can still be approved later, but only by an admin', async () => {
  const context = await fixture();
  try {
    const admin = await context.user('admin', '01799999999');
    const student = await context.user('student', '01712345678', 'awaiting_approval');
    const status = value => admin.request('PATCH', `/admin/students/${student.id}/status`, { status: value });
    assert.equal((await status('rejected')).statusCode, 200);
    const stuck = await student.request('GET', '/auth/me');
    assert.equal(stuck.statusCode, 401, 'rejecting ends the student\'s session');
    const reapproved = await status('active');
    assert.equal(reapproved.statusCode, 200, reapproved.body);
    assert.equal(reapproved.json().status, 'active');
    assert.equal((await status('suspended')).statusCode, 200);
    assert.equal((await status('rejected')).json().code, 'INVALID_STATUS_TRANSITION', 'other transitions are unchanged');
  } finally { await context.close(); }
});
test('an admin finds a student by the registration number shown on their course', async () => {
  const context = await fixture();
  try {
    const admin = await context.user('admin', '01799999999');
    const student = await context.user();
    await context.user('student', '01812345678');
    const course = (await context.database.query("INSERT INTO courses(slug,title,category,price_minor) VALUES ('reg-course','Reg','FCPS',100) RETURNING id")).rows[0];
    await context.database.query("INSERT INTO enrollments(user_id,course_id,status,starts_at,expires_at) VALUES ($1,$2,'active',now(),now()+interval '30 days')", [student.id, course.id]);
    const { regNo } = (await admin.request('GET', `/admin/students/${student.id}`)).json().enrollments[0];
    assert.match(regNo, /^\d{2}[0-9A-F]{6}$/);
    for (const query of [regNo, regNo.toLowerCase(), ` ${regNo} `]) {
      const response = await admin.request('GET', `/admin/students?status=ALL&search=${encodeURIComponent(query)}`);
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json().map(row => row.id), [student.id], `search ${JSON.stringify(query)}`);
    }
    const wrongYear = `${String((Number(regNo.slice(0, 2)) + 1) % 100).padStart(2, '0')}${regNo.slice(2)}`;
    assert.deepEqual((await admin.request('GET', `/admin/students?status=ALL&search=${wrongYear}`)).json(), []);
  } finally { await context.close(); }
});
