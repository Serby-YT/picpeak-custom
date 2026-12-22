// Gallery logout used to clear the cookies only: a copied token kept opening the
// gallery until it expired. Also covers the like limit's event id and the logo
// upload's file name (GHSA-q7f7-gjx8-mf6h, GHSA-42p2-rxhw-9crm, GHSA-9q5j-vqfw-32hr).

process.env.JWT_SECRET = 'test-secret';

const mockRevoked = new Map();
const mockCounted = [];
let mockDbDown = false;

jest.mock('../../src/database/db', () => {
  const events = [
    { id: 1, slug: 'anna', is_active: true, is_archived: false, require_password: true },
    { id: 2, slug: 'bogdan', is_active: true, is_archived: false, require_password: true }
  ];
  const db = (table) => {
    const filter = {};
    const chain = {
      where: (a, b) => { if (typeof a === 'object') Object.assign(filter, a); else filter[a] = b; return chain; },
      select: () => chain,
      delete: async () => 0,
      sum: () => chain,
      insert: (row) => {
        if (table === 'feedback_rate_limits') mockCounted.push(row);
        return { onConflict: () => ({ ignore: async () => { mockRevoked.set(row.token_id, row); } }) };
      },
      first: async () => {
        if (table === 'revoked_tokens') {
          if (mockDbDown) throw new Error('db down');
          return mockRevoked.has(filter.token_id) ? { id: 1 } : undefined;
        }
        if (table === 'events') {
          return events.find((e) => (filter.slug ? e.slug === filter.slug : e.id === filter.id));
        }
        if (table === 'feedback_rate_limits') { mockCounted.push({ checked: filter.event_id }); return { total: 0 }; }
        return undefined;
      }
    };
    return chain;
  };
  return { db, withRetry: (fn) => fn() };
});

const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { verifyGalleryAccess } = require('../../src/middleware/gallery');
const photoAuth = require('../../src/middleware/photoAuth');
const { feedbackRateLimit } = require('../../src/middleware/feedbackRateLimit');

const app = express();
app.use(express.json(), cookieParser());
app.use('/api/auth', require('../../src/routes/auth'));
app.get('/api/gallery/:slug/photos', verifyGalleryAccess, (req, res) => res.json({ ok: true }));
app.use('/photos', photoAuth, (req, res) => res.json({ ok: true }));

let n = 0;
const galleryToken = (slug, eventId) => jwt.sign(
  { eventId, eventSlug: slug, type: 'gallery', loginTime: Date.now(), n: n++ },
  'test-secret', { expiresIn: '1h', issuer: 'picpeak-auth' }
);
const open = (slug, token) => request(app).get(`/api/gallery/${slug}/photos`).set('Authorization', `Bearer ${token}`);
const logout = (slug, cookies, header) => {
  const r = request(app).post('/api/auth/gallery/logout').set('Cookie', cookies);
  if (header) r.set('Authorization', `Bearer ${header}`);
  return r.send({ slug });
};

beforeEach(() => { mockRevoked.clear(); mockCounted.length = 0; mockDbDown = false; });

describe('gallery logout', () => {
  it('stops a copied token everywhere, and only that visitor', async () => {
    const mine = galleryToken('anna', 1);
    const other = galleryToken('anna', 1);
    expect((await open('anna', mine)).status).toBe(200);
    expect((await logout('anna', [`gallery_token=${mine}`, `gallery_token_anna=${mine}`])).status).toBe(200);
    expect((await open('anna', mine)).status).toBe(401);
    expect((await request(app).get('/photos/anna/a.jpg').set('Authorization', `Bearer ${mine}`)).status).toBe(401);
    const session = await request(app).get('/api/auth/session?slug=anna').set('Cookie', [`gallery_token_anna=${mine}`]);
    expect(session.body.valid).toBe(false);
    expect((await open('anna', other)).status).toBe(200);
  });

  it('leaves another gallery open in the same browser alone', async () => {
    const anna = galleryToken('anna', 1);
    const bogdan = galleryToken('bogdan', 2);
    await logout('anna', [`gallery_token=${bogdan}`, `gallery_token_anna=${anna}`, `gallery_token_bogdan=${bogdan}`], bogdan);
    expect((await open('anna', anna)).status).toBe(401);
    expect((await open('bogdan', bogdan)).status).toBe(200);
  });

  it('works while an admin token fills the header, and never revokes that one', async () => {
    const anna = galleryToken('anna', 1);
    const admin = jwt.sign({ id: 1, type: 'admin' }, 'test-secret', { expiresIn: '1h', issuer: 'picpeak-auth' });
    await logout('anna', [`gallery_token_anna=${anna}`], admin);
    expect((await open('anna', anna)).status).toBe(401);
    expect(mockRevoked.size).toBe(1);
  });

  it('ends this tab\'s session when another tab replaced the cookies', async () => {
    const thisTab = galleryToken('anna', 1);
    const newerTab = galleryToken('anna', 1);
    await logout('anna', [`gallery_token=${newerTab}`, `gallery_token_anna=${newerTab}`], thisTab);
    expect((await open('anna', thisTab)).status).toBe(401);
    expect((await open('anna', newerTab)).status).toBe(401);
  });

  it('ignores forged tokens and logging out twice', async () => {
    const forged = jwt.sign({ eventId: 1, eventSlug: 'anna', type: 'gallery' }, 'wrong', { expiresIn: '1h' });
    expect((await logout('anna', [`gallery_token_anna=${forged}`])).status).toBe(200);
    expect(mockRevoked.size).toBe(0);
    const anna = galleryToken('anna', 1);
    await logout('anna', [`gallery_token_anna=${anna}`]);
    expect((await logout('anna', [`gallery_token_anna=${anna}`])).status).toBe(200);
  });

  it('refuses access when the revocation list cannot be read', async () => {
    mockDbDown = true;
    expect((await open('anna', galleryToken('anna', 1))).status).toBe(401);
  });
});

describe('feedback limit', () => {
  it('counts against the gallery being viewed, not an id the visitor sends', async () => {
    const limited = express();
    limited.use(express.json());
    limited.post('/like', (req, res, next) => { req.event = { id: 1 }; next(); }, feedbackRateLimit('like'), (req, res) => res.json({ ok: true }));
    expect((await request(limited).post('/like').send({ event_id: 999 })).status).toBe(200);
    expect(mockCounted[0]).toEqual({ checked: 1 });
  });
});

describe('event logo upload', () => {
  it('checks the id before anything is written', () => {
    const src = require('fs').readFileSync(require.resolve('../../src/routes/adminEvents.js'), 'utf8');
    expect(src).toMatch(/requireNumericEventId, eventLogoUpload\.single\('logo'\)/);
    const re = new RegExp(src.match(/if \(!\/(.+?)\/\.test\(req\.params\.id\)\)/)[1]);
    for (const bad of ['../../x', '1/../../x', '1 ', '0', '', '1\n', '-1']) expect(re.test(bad)).toBe(false);
    for (const good of ['1', '37', '120']) expect(re.test(good)).toBe(true);
  });
});
