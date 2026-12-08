import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const JWT_EXPIRATION_MS = Number(process.env.JWT_EXPIRATION || 86400000);
const JWT_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length > 0
    ? process.env.JWT_SECRET.trim()
    : crypto.randomBytes(64).toString('base64');

const VALID_STATUSES = new Set([
  'APPLIED',
  'SHORTLISTED',
  'ONLINE_ASSESSMENT',
  'INTERVIEW',
  'OFFERED',
  'REJECTED',
]);

// Optional PostgreSQL pool (falls back to in-memory store if not configured or unreachable)
let pgPool = null;
const rawDbUrl = process.env.DATABASE_URL || (process.env.DB_URL?.startsWith('postgres') ? process.env.DB_URL : '');
if (rawDbUrl) {
  try {
    pgPool = new pg.Pool({
      connectionString: rawDbUrl,
      ssl: rawDbUrl.includes('supabase.co') ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 3000,
    });
    await pgPool.query('SELECT 1');
    console.log('[PlacementTracker] Connected to PostgreSQL');
  } catch (err) {
    console.warn('[PlacementTracker] PostgreSQL unavailable — using in-memory store:', err.message);
    pgPool = null;
  }
}

// In-memory store (primary runtime fallback in AI Studio sandbox)
let nextUserId = 1;
let nextPlacementId = 1;
let nextLoginActivityId = 1;

const users = [];
const placements = [];
const loginActivities = [];
// Revoked token JTIs -> expiration timestamp (ms)
const revokedTokens = new Map();

function cleanupRevokedTokens() {
  const now = Date.now();
  for (const [jti, exp] of revokedTokens.entries()) {
    if (exp <= now) revokedTokens.delete(jti);
  }
}

// Seed initial admin if ADMIN_EMAIL & ADMIN_PASSWORD are provided
async function seedAdmin() {
  const adminEmail = process.env.ADMIN_EMAIL?.trim();
  const adminPassword = process.env.ADMIN_PASSWORD?.trim();
  const adminName = process.env.ADMIN_NAME?.trim() || 'Admin';
  if (adminEmail && adminPassword) {
    const existing = users.find((u) => u.email.toLowerCase() === adminEmail.toLowerCase());
    if (!existing) {
      users.push({
        id: nextUserId++,
        name: adminName,
        email: adminEmail.toLowerCase(),
        password: await bcrypt.hash(adminPassword, 10),
        phone: '',
        college: '',
        role: 'ADMIN',
        lastLogin: null,
        createdAt: new Date().toISOString(),
      });
      console.log(`[PlacementTracker] Seeded admin account for ${adminEmail}`);
    }
  }
}
await seedAdmin();

function apiSuccess(data, message = 'Success') {
  return {
    success: true,
    message,
    data,
    timestamp: new Date().toISOString(),
  };
}

function apiError(message, data = null) {
  return {
    success: false,
    message,
    data,
    timestamp: new Date().toISOString(),
  };
}

function paginate(items, pageRaw, sizeRaw) {
  const page = Math.max(0, Number.parseInt(pageRaw ?? '0', 10) || 0);
  const size = Math.min(100, Math.max(1, Number.parseInt(sizeRaw ?? '10', 10) || 10));
  const totalElements = items.length;
  const totalPages = Math.ceil(totalElements / size);
  const start = page * size;
  const content = items.slice(start, start + size);
  return {
    content,
    page,
    size,
    totalElements,
    totalPages,
    last: page >= totalPages - 1 || totalPages === 0,
  };
}

function isUserOnline(userId) {
  return loginActivities.some((la) => la.userId === userId && la.status === 'ONLINE');
}

function toUserResponse(user, includeStats = true) {
  const res = {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone || null,
    college: user.college || null,
    role: user.role,
    lastLogin: user.lastLogin,
    createdAt: user.createdAt,
    online: isUserOnline(user.id),
  };

  if (includeStats) {
    const userApps = placements.filter((p) => p.userId === user.id);
    res.totalApplications = userApps.length;
    res.appliedCount = userApps.filter((p) => p.status === 'APPLIED').length;
    res.shortlistedCount = userApps.filter((p) => p.status === 'SHORTLISTED').length;
    res.interviewCount = userApps.filter((p) => p.status === 'INTERVIEW').length;
    res.offeredCount = userApps.filter((p) => p.status === 'OFFERED').length;
    res.rejectedCount = userApps.filter((p) => p.status === 'REJECTED').length;
  }

  return res;
}

function toPlacementResponse(p, includeUser = false) {
  const res = {
    id: p.id,
    companyName: p.companyName,
    jobRole: p.jobRole,
    location: p.location || null,
    packageAmount: p.packageAmount ?? null,
    applicationDate: p.applicationDate,
    status: p.status,
    interviewDate: p.interviewDate || null,
    notes: p.notes || null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
  if (includeUser) {
    const owner = users.find((u) => u.id === p.userId);
    if (owner) {
      res.userId = owner.id;
      res.userName = owner.name;
      res.userEmail = owner.email;
    }
  }
  return res;
}

function issueAuthResponse(user) {
  const now = new Date().toISOString();
  user.lastLogin = now;

  const activity = {
    id: nextLoginActivityId++,
    userId: user.id,
    userName: user.name,
    userEmail: user.email,
    loginTime: now,
    logoutTime: null,
    status: 'ONLINE',
  };
  loginActivities.push(activity);

  const jti = crypto.randomUUID();
  const token = jwt.sign(
    {
      sub: user.email,
      userId: user.id,
      role: user.role,
      loginActivityId: activity.id,
    },
    JWT_SECRET,
    {
      expiresIn: Math.floor(JWT_EXPIRATION_MS / 1000),
      jwtid: jti,
    }
  );

  return {
    token,
    tokenType: 'Bearer',
    userId: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    loginActivityId: activity.id,
  };
}

function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json(apiError('Authentication required. Please log in again.'));
  }

  const token = authHeader.slice(7);
  try {
    cleanupRevokedTokens();
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.jti && revokedTokens.has(payload.jti)) {
      return res.status(401).json(apiError('Session has been logged out. Please log in again.'));
    }

    const user = users.find((u) => u.id === payload.userId && u.email === payload.sub);
    if (!user) {
      return res.status(401).json(apiError('Authentication required. Please log in again.'));
    }

    req.user = user;
    req.jwtPayload = payload;
    next();
  } catch {
    return res.status(401).json(apiError('Authentication required. Please log in again.'));
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'ADMIN') {
    return res.status(403).json(apiError('Access denied'));
  }
  next();
}

const app = express();
app.use(express.json());

// Health
app.get('/api/health', (_req, res) => {
  res.json(
    apiSuccess({
      status: 'UP',
      service: 'placement-tracker-backend',
      storage: pgPool ? 'postgresql' : 'in-memory',
      timestamp: new Date().toISOString(),
    })
  );
});

// Auth routes
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password, confirmPassword, phone, college } = req.body || {};
  const fieldErrors = {};

  if (!name || !String(name).trim()) fieldErrors.name = 'Full name is required';
  else if (String(name).length > 100) fieldErrors.name = 'Name must be under 100 characters';

  const normalizedEmail = email ? String(email).trim().toLowerCase() : '';
  if (!normalizedEmail) fieldErrors.email = 'Email is required';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) fieldErrors.email = 'Invalid email format';

  if (!password || String(password).length < 6 || String(password).length > 100) {
    fieldErrors.password = 'Password must be between 6 and 100 characters';
  }
  if (!confirmPassword) fieldErrors.confirmPassword = 'Confirm password is required';

  if (Object.keys(fieldErrors).length > 0) {
    return res.status(400).json(apiError('Validation failed', fieldErrors));
  }

  if (password !== confirmPassword) {
    return res.status(400).json(apiError('Passwords do not match'));
  }

  if (users.some((u) => u.email === normalizedEmail)) {
    return res.status(409).json(apiError('Email is already registered'));
  }

  const passwordHash = await bcrypt.hash(String(password), 10);
  const newUser = {
    id: nextUserId++,
    name: String(name).trim(),
    email: normalizedEmail,
    password: passwordHash,
    phone: phone ? String(phone).trim() : '',
    college: college ? String(college).trim() : '',
    role: 'USER',
    lastLogin: null,
    createdAt: new Date().toISOString(),
  };
  users.push(newUser);

  const authResponse = issueAuthResponse(newUser);
  return res.status(201).json(apiSuccess(authResponse, 'Registration successful'));
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json(apiError('Email and password are required'));
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const user = users.find((u) => u.email === normalizedEmail);
  if (!user) {
    return res.status(401).json(apiError('Invalid email or password'));
  }

  const matches = await bcrypt.compare(String(password), user.password);
  if (!matches) {
    return res.status(401).json(apiError('Invalid email or password'));
  }

  const authResponse = issueAuthResponse(user);
  return res.json(apiSuccess(authResponse, 'Login successful'));
});

app.post('/api/auth/logout', (req, res) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.jti && payload.exp) {
        revokedTokens.set(payload.jti, payload.exp * 1000);
      }
      const user = users.find((u) => u.id === payload.userId);
      if (user) {
        let activity = null;
        if (payload.loginActivityId) {
          activity = loginActivities.find(
            (la) => la.id === payload.loginActivityId && la.userId === user.id
          );
        }
        if (!activity) {
          activity = [...loginActivities]
            .reverse()
            .find((la) => la.userId === user.id && la.status === 'ONLINE');
        }
        if (activity && activity.status === 'ONLINE') {
          activity.status = 'OFFLINE';
          activity.logoutTime = new Date().toISOString();
        }
      }
    } catch {
      // Ignore expired/invalid token on logout
    }
  }
  return res.json(apiSuccess(null, 'Logout successful'));
});

app.get('/api/auth/me', authenticate, (req, res) => {
  return res.json(apiSuccess(toUserResponse(req.user, false)));
});

// Student placement routes
app.get('/api/placements/stats', authenticate, (req, res) => {
  const userApps = placements.filter((p) => p.userId === req.user.id);
  return res.json(
    apiSuccess({
      totalApplications: userApps.length,
      applied: userApps.filter((p) => p.status === 'APPLIED').length,
      shortlisted: userApps.filter((p) => p.status === 'SHORTLISTED').length,
      onlineAssessment: userApps.filter((p) => p.status === 'ONLINE_ASSESSMENT').length,
      interviews: userApps.filter((p) => p.status === 'INTERVIEW').length,
      offers: userApps.filter((p) => p.status === 'OFFERED').length,
      rejected: userApps.filter((p) => p.status === 'REJECTED').length,
    })
  );
});

app.get('/api/placements', authenticate, (req, res) => {
  const { search, status, page, size } = req.query;
  const searchLower = search ? String(search).trim().toLowerCase() : '';
  const statusFilter = status ? String(status).trim() : '';

  if (statusFilter && !VALID_STATUSES.has(statusFilter)) {
    return res.status(400).json(apiError("Invalid value for parameter 'status'"));
  }

  const filtered = placements
    .filter((p) => p.userId === req.user.id)
    .filter((p) => {
      if (statusFilter && p.status !== statusFilter) return false;
      if (
        searchLower &&
        !p.companyName.toLowerCase().includes(searchLower) &&
        !p.jobRole.toLowerCase().includes(searchLower)
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (b.applicationDate || '').localeCompare(a.applicationDate || '') || b.id - a.id)
    .map((p) => toPlacementResponse(p, false));

  return res.json(apiSuccess(paginate(filtered, page, size)));
});

app.get('/api/placements/:id', authenticate, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(400).json(apiError("Invalid value for parameter 'id'"));
  }
  const appRecord = placements.find((p) => p.id === id && p.userId === req.user.id);
  if (!appRecord) {
    return res.status(404).json(apiError('Placement application not found'));
  }
  return res.json(apiSuccess(toPlacementResponse(appRecord, false)));
});

function validatePlacementPayload(body) {
  const errors = {};
  if (!body.companyName || !String(body.companyName).trim()) {
    errors.companyName = 'Company name is required';
  }
  if (!body.jobRole || !String(body.jobRole).trim()) {
    errors.jobRole = 'Job role is required';
  }
  if (!body.applicationDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(body.applicationDate))) {
    errors.applicationDate = 'Application date is required';
  }
  if (!body.status || !VALID_STATUSES.has(String(body.status))) {
    errors.status = 'Valid application status is required';
  }
  if (body.packageAmount !== null && body.packageAmount !== undefined && body.packageAmount !== '') {
    const pkg = Number(body.packageAmount);
    if (Number.isNaN(pkg) || pkg < 0) {
      errors.packageAmount = 'Package amount cannot be negative';
    }
  }
  return errors;
}

app.post('/api/placements', authenticate, (req, res) => {
  const body = req.body || {};
  const errors = validatePlacementPayload(body);
  if (Object.keys(errors).length > 0) {
    return res.status(400).json(apiError('Validation failed', errors));
  }

  const now = new Date().toISOString();
  const record = {
    id: nextPlacementId++,
    userId: req.user.id,
    companyName: String(body.companyName).trim(),
    jobRole: String(body.jobRole).trim(),
    location: body.location ? String(body.location).trim() : '',
    packageAmount:
      body.packageAmount !== null && body.packageAmount !== undefined && body.packageAmount !== ''
        ? Number(body.packageAmount)
        : null,
    applicationDate: String(body.applicationDate),
    status: String(body.status),
    interviewDate: body.interviewDate ? String(body.interviewDate) : null,
    notes: body.notes ? String(body.notes) : '',
    createdAt: now,
    updatedAt: now,
  };
  placements.push(record);
  return res.status(201).json(apiSuccess(toPlacementResponse(record, false), 'Application created'));
});

app.put('/api/placements/:id', authenticate, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(400).json(apiError("Invalid value for parameter 'id'"));
  }
  const record = placements.find((p) => p.id === id && p.userId === req.user.id);
  if (!record) {
    return res.status(404).json(apiError('Placement application not found'));
  }

  const body = req.body || {};
  const errors = validatePlacementPayload(body);
  if (Object.keys(errors).length > 0) {
    return res.status(400).json(apiError('Validation failed', errors));
  }

  record.companyName = String(body.companyName).trim();
  record.jobRole = String(body.jobRole).trim();
  record.location = body.location ? String(body.location).trim() : '';
  record.packageAmount =
    body.packageAmount !== null && body.packageAmount !== undefined && body.packageAmount !== ''
      ? Number(body.packageAmount)
      : null;
  record.applicationDate = String(body.applicationDate);
  record.status = String(body.status);
  record.interviewDate = body.interviewDate ? String(body.interviewDate) : null;
  record.notes = body.notes ? String(body.notes) : '';
  record.updatedAt = new Date().toISOString();

  return res.json(apiSuccess(toPlacementResponse(record, false)));
});

app.delete('/api/placements/:id', authenticate, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(400).json(apiError("Invalid value for parameter 'id'"));
  }
  const idx = placements.findIndex((p) => p.id === id && p.userId === req.user.id);
  if (idx === -1) {
    return res.status(404).json(apiError('Placement application not found'));
  }
  placements.splice(idx, 1);
  return res.json(apiSuccess(null, 'Application deleted'));
});

// User profile routes
app.get('/api/users/profile', authenticate, (req, res) => {
  return res.json(apiSuccess(toUserResponse(req.user, true)));
});

app.put('/api/users/profile', authenticate, (req, res) => {
  const { name, phone, college } = req.body || {};
  const errors = {};
  if (name !== undefined && String(name).length > 100) errors.name = 'Name must be under 100 characters';
  if (phone !== undefined && String(phone).length > 20) errors.phone = 'Phone number must be under 20 characters';
  if (college !== undefined && String(college).length > 255) errors.college = 'College name is too long';
  if (Object.keys(errors).length > 0) {
    return res.status(400).json(apiError('Validation failed', errors));
  }

  if (name && String(name).trim()) req.user.name = String(name).trim();
  if (phone !== undefined) req.user.phone = String(phone).trim();
  if (college !== undefined) req.user.college = String(college).trim();

  return res.json(apiSuccess(toUserResponse(req.user, true)));
});

// Admin routes
app.get('/api/admin/dashboard', authenticate, requireAdmin, (_req, res) => {
  const recentLogins = [...loginActivities]
    .sort((a, b) => b.loginTime.localeCompare(a.loginTime) || b.id - a.id)
    .slice(0, 10);

  const onlineUserIds = new Set(
    loginActivities.filter((la) => la.status === 'ONLINE').map((la) => la.userId)
  );

  return res.json(
    apiSuccess({
      totalUsers: users.length,
      totalPlacements: placements.length,
      onlineUsers: onlineUserIds.size,
      totalLoginActivities: loginActivities.length,
      recentLogins,
    })
  );
});

app.get('/api/admin/users', authenticate, requireAdmin, (req, res) => {
  const { search, page, size } = req.query;
  const searchLower = search ? String(search).trim().toLowerCase() : '';

  const filtered = [...users]
    .filter((u) => {
      if (!searchLower) return true;
      return (
        u.name.toLowerCase().includes(searchLower) || u.email.toLowerCase().includes(searchLower)
      );
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)
    .map((u) => toUserResponse(u, true));

  return res.json(apiSuccess(paginate(filtered, page, size)));
});

app.get('/api/admin/users/:id', authenticate, requireAdmin, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(400).json(apiError("Invalid value for parameter 'id'"));
  }
  const user = users.find((u) => u.id === id);
  if (!user) {
    return res.status(404).json(apiError('User not found'));
  }
  return res.json(apiSuccess(toUserResponse(user, true)));
});

app.delete('/api/admin/users/:id', authenticate, requireAdmin, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(400).json(apiError("Invalid value for parameter 'id'"));
  }
  const idx = users.findIndex((u) => u.id === id);
  if (idx === -1) {
    return res.status(404).json(apiError('User not found'));
  }
  const target = users[idx];
  if (target.id === req.user.id) {
    return res.status(400).json(apiError('Cannot delete your own account'));
  }
  if (target.role === 'ADMIN') {
    return res.status(403).json(apiError('Cannot delete admin accounts'));
  }

  users.splice(idx, 1);
  for (let i = placements.length - 1; i >= 0; i--) {
    if (placements[i].userId === id) placements.splice(i, 1);
  }
  for (let i = loginActivities.length - 1; i >= 0; i--) {
    if (loginActivities[i].userId === id) loginActivities.splice(i, 1);
  }

  return res.json(apiSuccess(null, 'User deleted'));
});

app.get('/api/admin/login-activities', authenticate, requireAdmin, (req, res) => {
  const { search, status, fromDate, toDate, page, size } = req.query;
  const searchLower = search ? String(search).trim().toLowerCase() : '';
  const statusFilter = status ? String(status).trim() : '';

  if (statusFilter && statusFilter !== 'ONLINE' && statusFilter !== 'OFFLINE') {
    return res.status(400).json(apiError("Invalid value for parameter 'status'"));
  }

  const fromIso = fromDate ? `${fromDate}T00:00:00.000Z` : null;
  const toIso = toDate ? `${toDate}T23:59:59.999Z` : null;

  const filtered = [...loginActivities]
    .filter((la) => {
      if (statusFilter && la.status !== statusFilter) return false;
      if (
        searchLower &&
        !la.userName.toLowerCase().includes(searchLower) &&
        !la.userEmail.toLowerCase().includes(searchLower)
      ) {
        return false;
      }
      if (fromIso && la.loginTime < fromIso) return false;
      if (toIso && la.loginTime > toIso) return false;
      return true;
    })
    .sort((a, b) => b.loginTime.localeCompare(a.loginTime) || b.id - a.id);

  return res.json(apiSuccess(paginate(filtered, page, size)));
});

app.get('/api/admin/placements', authenticate, requireAdmin, (req, res) => {
  const { search, status, company, page, size } = req.query;
  const searchLower = search ? String(search).trim().toLowerCase() : '';
  const companyLower = company ? String(company).trim().toLowerCase() : '';
  const statusFilter = status ? String(status).trim() : '';

  if (statusFilter && !VALID_STATUSES.has(statusFilter)) {
    return res.status(400).json(apiError("Invalid value for parameter 'status'"));
  }

  const filtered = [...placements]
    .filter((p) => {
      const owner = users.find((u) => u.id === p.userId);
      if (statusFilter && p.status !== statusFilter) return false;
      if (companyLower && !p.companyName.toLowerCase().includes(companyLower)) return false;
      if (searchLower) {
        const matchCompany = p.companyName.toLowerCase().includes(searchLower);
        const matchRole = p.jobRole.toLowerCase().includes(searchLower);
        const matchUser = owner ? owner.name.toLowerCase().includes(searchLower) : false;
        if (!matchCompany && !matchRole && !matchUser) return false;
      }
      return true;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)
    .map((p) => toPlacementResponse(p, true));

  return res.json(apiSuccess(paginate(filtered, page, size)));
});

// Unknown API routes return JSON 404
app.all('/api/*', (_req, res) => {
  res.status(404).json(apiError('Endpoint not found'));
});

// Serve built React frontend
const distDir = path.join(__dirname, 'frontend', 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  app.get('*', (_req, res) => {
    res.status(503).send('Frontend build not found. Run npm run build first.');
  });
}

app.listen(PORT, HOST, () => {
  console.log(`[PlacementTracker] Server listening on http://${HOST}:${PORT}`);
});
