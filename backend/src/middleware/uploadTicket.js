const jwt = require('jsonwebtoken');
const { db } = require('../database/db');
const { formatBoolean } = require('../utils/dbCompat');
const { adminAuth } = require('./auth');

/**
 * A pass for sending photos to one gallery over the server's private address.
 *
 * That address is another site to the browser, so the admin cookie does not go
 * along, and it is HttpOnly, so the page cannot hand it over either. The page
 * asks for a ticket instead. A ticket opens one door only: uploading to the
 * gallery it was made for.
 *
 * It names its owner `adminId`, not `id`: sessionTimeout takes any token with an
 * `id` for a newer login of that admin and would end the real session.
 */
const ISSUER = 'picpeak-upload';
const LIFETIME = '6h';

const createUploadTicket = (adminId, eventId) =>
  jwt.sign({ type: 'upload', adminId, eventId: Number(eventId) }, process.env.JWT_SECRET, { expiresIn: LIFETIME, issuer: ISSUER });

const readTicket = (req) => {
  const header = req.headers?.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  try {
    return jwt.verify(header.slice(7), process.env.JWT_SECRET, { algorithms: ['HS256'], issuer: ISSUER });
  } catch (_) {
    return null; // an ordinary admin token, or nothing of ours: adminAuth decides
  }
};

async function uploadAuth(req, res, next) {
  const ticket = readTicket(req);
  if (!ticket) return adminAuth(req, res, next);
  try {
    if (ticket.type !== 'upload' || ticket.eventId !== Number(req.params.eventId)) {
      return res.status(403).json({ error: 'This upload ticket is for another gallery' });
    }
    const admin = await db('admin_users')
      .where({ id: ticket.adminId, is_active: formatBoolean(true) })
      .select('id', 'username', 'email', 'password_changed_at')
      .first();
    const changed = admin?.password_changed_at ? new Date(admin.password_changed_at).getTime() / 1000 : 0;
    if (!admin || ticket.iat < changed) {
      return res.status(401).json({ error: 'Upload ticket no longer valid' });
    }
    req.admin = { id: admin.id, username: admin.username, email: admin.email };
    return next(); // requirePermission still checks what this admin may do
  } catch (error) {
    return next(error);
  }
}

module.exports = { createUploadTicket, uploadAuth };
