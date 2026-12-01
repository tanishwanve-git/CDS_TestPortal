const jwt = require('jsonwebtoken');
require('dotenv').config();

const JWT_SECRET = process.env.JWT_SECRET || 'cds_super_secret_key_2026';

// How long a sign-in lasts. After this the student is sent back to the login
// page. Any value jsonwebtoken accepts works here ('7d', '12h', ...).
const SESSION_TTL = process.env.SESSION_TTL || '7d';

/**
 * The portal's own session token, issued after Google sign-in (or password
 * login). `id` is the Students id, or null for a console-only account (a HOD
 * or admin who is not a student).
 */
function signSession({ id, email }) {
    return jwt.sign({ id: id ?? null, email }, JWT_SECRET, { expiresIn: SESSION_TTL });
}

/**
 * A renewed token for the student making this request. Starting or reopening an
 * exam returns one, so a sign-in about to expire can never run out mid-paper.
 */
function renewSession(req) {
    return signSession({ id: req.user.id, email: req.user.email });
}

module.exports = { JWT_SECRET, SESSION_TTL, signSession, renewSession };
