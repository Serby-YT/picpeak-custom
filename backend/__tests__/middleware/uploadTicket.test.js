const jwt = require('jsonwebtoken');

let mockAdmin;
jest.mock('../../src/database/db', () => ({ db: () => ({ where: () => ({ select: () => ({ first: async () => mockAdmin }) }) }) }));
jest.mock('../../src/utils/dbCompat', () => ({ formatBoolean: (v) => v }));
jest.mock('../../src/middleware/auth', () => ({ adminAuth: jest.fn((req, res) => res.status(401).json({ error: 'admin login needed' })) }));

const { adminAuth } = require('../../src/middleware/auth');
const { createUploadTicket, uploadAuth } = require('../../src/middleware/uploadTicket');

const call = async (token, eventId = '41') => {
  const req = { params: { eventId }, headers: token ? { authorization: `Bearer ${token}` } : {} };
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  const next = jest.fn();
  await uploadAuth(req, res, next);
  return { req, res, next };
};

describe('upload ticket', () => {
  beforeEach(() => { mockAdmin = { id: 1, username: 'serban' }; adminAuth.mockClear(); });

  it('lets its owner upload to its own gallery only', async () => {
    const ticket = createUploadTicket(1, '41');
    const good = await call(ticket);
    expect(good.next).toHaveBeenCalledWith();
    expect(good.req.admin.id).toBe(1);
    const other = await call(ticket, '42');
    expect(other.next).not.toHaveBeenCalled();
    expect(other.res.code).toBe(403);
  });

  it('is no admin login: other issuer, and no id that would end the real session', () => {
    const ticket = createUploadTicket(1, 41);
    expect(jwt.decode(ticket).id).toBeUndefined();
    expect(jwt.decode(ticket).type).toBe('upload');
    expect(() => jwt.verify(ticket, process.env.JWT_SECRET, { issuer: 'picpeak-auth' })).toThrow();
  });

  it('stops working for a removed admin or after a password change', async () => {
    const ticket = createUploadTicket(1, 41);
    mockAdmin = undefined;
    expect((await call(ticket)).res.code).toBe(401);
    mockAdmin = { id: 1, password_changed_at: new Date(Date.now() + 60000) };
    expect((await call(ticket)).res.code).toBe(401);
  });

  it('hands everything else to the normal login check', async () => {
    await call(null);
    await call(jwt.sign({ type: 'upload', adminId: 1, eventId: 41 }, 'forged', { issuer: 'picpeak-upload' }));
    await call(jwt.sign({ type: 'admin', id: 1 }, process.env.JWT_SECRET, { issuer: 'picpeak-auth' }));
    expect(adminAuth).toHaveBeenCalledTimes(3);
  });
});
