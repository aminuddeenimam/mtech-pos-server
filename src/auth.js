const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}

function signToken(user) {
  return jwt.sign(
    { userId: user.id, role: user.role, locationId: user.location_id, name: user.name },
    JWT_SECRET,
    { expiresIn: '90d' } // long-lived: shop staff shouldn't have to re-login constantly
  );
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Please sign in' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.role === 'staff') payload.role = 'cashier'; // tokens issued before v2
    req.user = payload; // { userId, role, locationId, name }
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Your sign-in has expired, please sign in again' });
  }
}

module.exports = { signToken, authMiddleware, JWT_SECRET };
