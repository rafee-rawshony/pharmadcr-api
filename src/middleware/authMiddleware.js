import jwt from 'jsonwebtoken';

// Verify JWT token from Authorization header
export function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const match = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
  const token = match ? match[1].trim() : null;

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Access token missing',
    });
  }

  if (!process.env.JWT_SECRET) {
    return res.status(500).json({
      success: false,
      message: 'Server authentication is not configured',
    });
  }

  jwt.verify(token, process.env.JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({
        success: false,
        message: 'Invalid or expired token',
      });
    }

    // Save decoded user info to request
    req.user = user;
    next();
  });
}