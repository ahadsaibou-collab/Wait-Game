require('dotenv').config();
const express = require('express');
const db = require('./db');
const { randomCode, isValidEmail } = require('./utils');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

app.set('view engine', 'ejs');
app.set('views', 'views');
app.use(express.urlencoded({ extended: false }));
app.use(express.static('public'));

async function initDb() {
  await db.query('CREATE EXTENSION IF NOT EXISTS pgcrypto;');

  await db.query(`
    CREATE TABLE IF NOT EXISTS projects (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      target_signup_count INTEGER NOT NULL CHECK (target_signup_count > 0),
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      referral_code TEXT UNIQUE NOT NULL,
      referred_by UUID REFERENCES users(id),
      referral_count INTEGER NOT NULL DEFAULT 0,
      email_verified BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE(project_id, email)
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS auth_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      token TEXT UNIQUE NOT NULL,
      token_type TEXT NOT NULL CHECK (token_type IN ('verify', 'magic')),
      expires_at TIMESTAMP NOT NULL,
      consumed BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_users_project_referrals
    ON users(project_id, referral_count DESC, created_at ASC);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_users_referral_code
    ON users(referral_code);
  `);
}

async function generateUniqueReferralCode() {
  for (let i = 0; i < 10; i += 1) {
    const code = randomCode(8);
    const existing = await db.query('SELECT id FROM users WHERE referral_code = $1', [code]);
    if (existing.rowCount === 0) return code;
  }
  throw new Error('Failed to generate unique referral code');
}

async function createToken({ userId, projectId, type, minutes }) {
  const token = randomCode(24);
  const expires = new Date(Date.now() + minutes * 60 * 1000);
  await db.query(
    `INSERT INTO auth_tokens (user_id, project_id, token, token_type, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, projectId, token, type, expires]
  );
  return token;
}

async function getProjectBySlug(slug) {
  const result = await db.query('SELECT * FROM projects WHERE slug = $1', [slug]);
  return result.rows[0] || null;
}

async function projectStats(projectId) {
  const result = await db.query(
    `SELECT COUNT(*)::int AS total_verified
     FROM users
     WHERE project_id = $1 AND email_verified = true`,
    [projectId]
  );
  return result.rows[0].total_verified;
}

app.get('/', async (req, res) => {
  const projects = await db.query('SELECT name, slug, created_at FROM projects ORDER BY created_at DESC LIMIT 20');
  res.render('home', { projects: projects.rows });
});

app.get('/project/create', (req, res) => {
  res.render('create-project', { error: null });
});

app.post('/project/create', async (req, res) => {
  const { name, description, slug, target_signup_count: rawTarget } = req.body;
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const target = Number(rawTarget);

  if (!name || !description || !cleanSlug || !/^[-a-z0-9]+$/.test(cleanSlug) || !Number.isInteger(target) || target <= 0) {
    return res.status(400).render('create-project', { error: 'Please provide valid fields.' });
  }

  try {
    await db.query(
      `INSERT INTO projects (name, description, slug, target_signup_count)
       VALUES ($1, $2, $3, $4)`,
      [name.trim(), description.trim(), cleanSlug, target]
    );
    return res.redirect(`/project/${cleanSlug}`);
  } catch (err) {
    if (String(err.message).includes('duplicate key')) {
      return res.status(400).render('create-project', { error: 'Slug already exists.' });
    }
    throw err;
  }
});

app.get('/project/:slug', async (req, res) => {
  const project = await getProjectBySlug(req.params.slug);
  if (!project) return res.status(404).send('Project not found');

  const totalVerified = await projectStats(project.id);
  const percent = Math.min((totalVerified / project.target_signup_count) * 100, 100);
  res.render('project', { project, totalVerified, percent, message: req.query.message || null, ref: req.query.ref || '' });
});

app.post('/project/:slug/signup', async (req, res) => {
  const project = await getProjectBySlug(req.params.slug);
  if (!project) return res.status(404).send('Project not found');

  const email = String(req.body.email || '').trim().toLowerCase();
  const referralInput = String(req.body.referral_code || '').trim().toUpperCase();

  if (!isValidEmail(email)) {
    return res.redirect(`/project/${project.slug}?message=${encodeURIComponent('Invalid email format.')}`);
  }

  const existing = await db.query('SELECT * FROM users WHERE project_id = $1 AND email = $2', [project.id, email]);
  if (existing.rowCount > 0) {
    const existingUser = existing.rows[0];
    if (existingUser.email_verified) {
      const magic = await createToken({ userId: existingUser.id, projectId: project.id, type: 'magic', minutes: 15 });
      return res.redirect(`/project/${project.slug}/dashboard?token=${magic}`);
    }
    return res.redirect(`/project/${project.slug}?message=${encodeURIComponent('You already signed up. Check your email for verification.')}`);
  }

  let referrerId = null;
  if (referralInput) {
    const referrer = await db.query(
      'SELECT id, email FROM users WHERE project_id = $1 AND referral_code = $2',
      [project.id, referralInput]
    );
    if (referrer.rowCount > 0 && referrer.rows[0].email !== email) {
      referrerId = referrer.rows[0].id;
    }
  }

  const referralCode = await generateUniqueReferralCode();
  const inserted = await db.query(
    `INSERT INTO users (project_id, email, referral_code, referred_by)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [project.id, email, referralCode, referrerId]
  );

  const verifyToken = await createToken({ userId: inserted.rows[0].id, projectId: project.id, type: 'verify', minutes: 60 * 24 });
  const verifyUrl = `${BASE_URL}/verify?token=${verifyToken}`;
  console.log(`Verification link for ${email}: ${verifyUrl}`);

  return res.redirect(`/project/${project.slug}?message=${encodeURIComponent('Check server logs for your verification link (MVP mode).')}`);
});

app.get('/verify', async (req, res) => {
  const token = String(req.query.token || '');
  if (!token) return res.status(400).send('Missing token');

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const tokenRow = await client.query(
      `SELECT * FROM auth_tokens
       WHERE token = $1 AND token_type = 'verify' AND consumed = false AND expires_at > NOW()
       FOR UPDATE`,
      [token]
    );

    if (tokenRow.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(400).send('Token invalid or expired');
    }

    const auth = tokenRow.rows[0];
    const userRow = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [auth.user_id]);
    const user = userRow.rows[0];

    if (!user.email_verified) {
      await client.query('UPDATE users SET email_verified = true WHERE id = $1', [user.id]);

      if (user.referred_by && user.referred_by !== user.id) {
        await client.query(
          'UPDATE users SET referral_count = referral_count + 1 WHERE id = $1',
          [user.referred_by]
        );
      }
    }

    await client.query('UPDATE auth_tokens SET consumed = true WHERE id = $1', [auth.id]);

    const magicToken = randomCode(24);
    const expires = new Date(Date.now() + 15 * 60 * 1000);
    await client.query(
      `INSERT INTO auth_tokens (user_id, project_id, token, token_type, expires_at)
       VALUES ($1, $2, $3, 'magic', $4)`,
      [user.id, auth.project_id, magicToken, expires]
    );

    const project = await client.query('SELECT slug FROM projects WHERE id = $1', [auth.project_id]);

    await client.query('COMMIT');
    return res.redirect(`/project/${project.rows[0].slug}/dashboard?token=${magicToken}`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

app.post('/project/:slug/login', async (req, res) => {
  const project = await getProjectBySlug(req.params.slug);
  if (!project) return res.status(404).send('Project not found');

  const email = String(req.body.email || '').trim().toLowerCase();
  const user = await db.query(
    `SELECT * FROM users WHERE project_id = $1 AND email = $2 AND email_verified = true`,
    [project.id, email]
  );

  if (user.rowCount === 0) {
    return res.redirect(`/project/${project.slug}?message=${encodeURIComponent('No verified user for that email.')}`);
  }

  const token = await createToken({ userId: user.rows[0].id, projectId: project.id, type: 'magic', minutes: 15 });
  const magicUrl = `${BASE_URL}/project/${project.slug}/dashboard?token=${token}`;
  console.log(`Magic link for ${email}: ${magicUrl}`);

  return res.redirect(`/project/${project.slug}?message=${encodeURIComponent('Magic link generated in server logs (MVP mode).')}`);
});

app.get('/project/:slug/dashboard', async (req, res) => {
  const project = await getProjectBySlug(req.params.slug);
  if (!project) return res.status(404).send('Project not found');

  const token = String(req.query.token || '');
  if (!token) return res.status(400).send('Missing token');

  const auth = await db.query(
    `SELECT * FROM auth_tokens
     WHERE token = $1 AND token_type = 'magic' AND consumed = false AND expires_at > NOW()`,
    [token]
  );
  if (auth.rowCount === 0) return res.status(400).send('Token invalid or expired');

  const tokenRow = auth.rows[0];
  if (tokenRow.project_id !== project.id) return res.status(403).send('Forbidden token scope');

  const userResult = await db.query('SELECT * FROM users WHERE id = $1 AND email_verified = true', [tokenRow.user_id]);
  if (userResult.rowCount === 0) return res.status(404).send('User not found or unverified');

  const user = userResult.rows[0];

  const rankResult = await db.query(
    `SELECT rank FROM (
      SELECT id,
             ROW_NUMBER() OVER (ORDER BY referral_count DESC, created_at ASC) AS rank
      FROM users
      WHERE project_id = $1 AND email_verified = true
    ) ranked
    WHERE id = $2`,
    [project.id, user.id]
  );

  const totalVerified = await projectStats(project.id);
  const percent = Math.min((totalVerified / project.target_signup_count) * 100, 100);
  const rank = rankResult.rowCount > 0 ? rankResult.rows[0].rank : null;
  const referralLink = `${BASE_URL}/project/${project.slug}?ref=${user.referral_code}`;

  res.render('dashboard', {
    project,
    user,
    rank,
    totalVerified,
    percent,
    referralLink
  });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send('Internal server error');
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Wait Game listening on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('DB init failed:', err);
    process.exit(1);
  });
