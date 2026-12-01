// The admin "session expired" loop (2026-12-01): /api/auth/session reported an
// idle-expired admin token as valid while sessionTimeoutMiddleware rejected it
// on every /api/admin call. isSessionTimedOut must agree with the middleware.

jest.mock('../../src/database/db', () => {
  const chain = { where: () => chain, first: () => chain, timeout: () => Promise.resolve(null) };
  return { db: () => chain };
});

process.env.JWT_SECRET = 'test-secret';
const jwt = require('jsonwebtoken');
const { sessionTimeoutMiddleware, isSessionTimedOut } = require('../../src/middleware/sessionTimeout');

const HOUR = 3600;
const tokenIssuedSecondsAgo = (s) => {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign({ id: 1, type: 'admin', iat: now - s, exp: now + HOUR }, 'test-secret');
};

const runMiddleware = (token) => new Promise((resolve) => {
  const req = { cookies: { admin_token: token }, headers: {} };
  const res = { status: (code) => ({ json: (body) => resolve({ code, body }) }) };
  sessionTimeoutMiddleware(req, res, () => resolve({ code: 'next' }));
});

describe('isSessionTimedOut', () => {
  afterAll(() => jest.useRealTimers());

  it('agrees with the middleware for a token idle past the limit', async () => {
    const token = tokenIssuedSecondsAgo(2 * HOUR);
    expect(await isSessionTimedOut(token, jwt.decode(token))).toBe(true);
    const mw = await runMiddleware(token);
    expect(mw.code).toBe(401);
    expect(mw.body.code).toBe('SESSION_TIMEOUT');
  });

  it('agrees with the middleware for a fresh token', async () => {
    const token = tokenIssuedSecondsAgo(60);
    expect(await isSessionTimedOut(token, jwt.decode(token))).toBe(false);
    expect((await runMiddleware(token)).code).toBe('next');
  });

  it('keeps an old token alive while it is in use, and checking does not refresh it', async () => {
    const token = tokenIssuedSecondsAgo(30 * 60);
    expect((await runMiddleware(token)).code).toBe('next'); // admin is active now
    jest.useFakeTimers({ now: Date.now() + 45 * 60 * 1000, doNotFake: ['nextTick', 'setImmediate'] });
    expect(await isSessionTimedOut(token, jwt.decode(token))).toBe(false); // 45 min idle: fine
    jest.setSystemTime(Date.now() + 20 * 60 * 1000);
    expect(await isSessionTimedOut(token, jwt.decode(token))).toBe(true); // 65 min idle, checks didn't count
  });
});
