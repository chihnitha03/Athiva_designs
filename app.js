const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const pool = require('./db');

const app = express();
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));


const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-this';
const FALLBACK_ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'Athiva_designs';
const FALLBACK_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Athiva_17042003';

const passwordResetTableReady = pool.query(`
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    used_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )
`).catch(error => {
  console.error('Password reset table setup failed:', error.message);
  throw error;
});

const mailTransport = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
    })
  : null;

if (!mailTransport) console.warn('Email notifications are disabled: configure SMTP_HOST, SMTP_USER, and SMTP_PASSWORD in .env.');
if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) console.warn('UPI payments are disabled: configure RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env.');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
}

function emailLayout(title, content) {
  return `<!doctype html><html><body style="margin:0;background:#f7efe6;font-family:Arial,sans-serif;color:#241515;padding:24px;"><div style="max-width:620px;margin:0 auto;background:#fff;border:1px solid #ead9b5;border-radius:14px;overflow:hidden;"><div style="background:#1a0a0a;color:#d4af37;padding:24px;text-align:center;"><h1 style="margin:0;font-size:24px;">Athiva Designs</h1></div><div style="padding:28px;"><h2 style="color:#8b0000;margin-top:0;">${title}</h2>${content}</div><div style="background:#faf7f1;color:#6b5a55;padding:16px 28px;font-size:12px;text-align:center;">Thank you for choosing Athiva Designs.</div></div></body></html>`;
}

async function sendEmail({ to, subject, text, html }) {
  if (!mailTransport || !to) return;
  try {
    await mailTransport.sendMail({
      from: process.env.EMAIL_FROM || 'athivadesigns@gmail.com',
      to,
      subject,
      text,
      html
    });
  } catch (err) {
    console.error('Email notification failed:', err.message);
  }
}

function calculateOrderTotal(items, rows) {
  const productMap = Object.fromEntries(rows.map(row => [row.id, row]));
  if (rows.length !== new Set(items.map(item => Number(item.productId))).size) {
    throw new Error('One or more products are unavailable');
  }
  for (const item of items) {
    const quantity = Number(item.qty);
    const product = productMap[Number(item.productId)];
    if (!Number.isInteger(quantity) || quantity < 1) throw new Error('Invalid item quantity');
    if (quantity > product.quantity) throw new Error(`${product.name} is out of stock or has insufficient stock`);
  }
  return items.reduce((total, item) => total + productMap[Number(item.productId)].price * Number(item.qty), 0);
}

function generateToken(user) {
  return jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
}

function hashResetToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function getUserByUsername(username) {
  const res = await pool.query('SELECT id, username, email, password_hash FROM users WHERE username=$1', [username]);
  return res.rows[0];
}

function generateAdminToken(username) {
  return jwt.sign({ username, role: 'admin', source: 'env' }, JWT_SECRET, { expiresIn: '7d' });
}

function adminMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'Missing token' });
  const parts = header.split(' ');
  if (parts.length !== 2) return res.status(401).json({ error: 'Invalid token' });
  const token = parts[1];
  try {
    const data = jwt.verify(token, JWT_SECRET);
    if (data.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    req.admin = data;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'Missing token' });
  const parts = header.split(' ');
  if (parts.length !== 2) return res.status(401).json({ error: 'Invalid token' });
  const token = parts[1];
  try {
    const data = jwt.verify(token, JWT_SECRET);
    req.user = data;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

app.get('/', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/:page(index.html|auth.html|admin-login.html|admin-dashboard.html|wishlist.html|profile.html)', (req, res) => {
  res.sendFile(path.join(publicDir, req.params.page));
});

app.get('/api/health', async (req, res) => {
  res.json({
    ok: true,
    emailConfigured: Boolean(mailTransport),
    upiConfigured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)
  });
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, email, password } = req.body;
    if (!username || !email || !password) return res.status(400).json({ error: 'Username, email and password are required' });
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    const existing = await getUserByUsername(username);
    if (existing) return res.status(400).json({ error: 'Username taken' });
    const emailExists = await pool.query('SELECT 1 FROM users WHERE lower(email)=lower($1)', [email]);
    if (emailExists.rowCount) return res.status(400).json({ error: 'Email already registered' });
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      'INSERT INTO users(username,email,password_hash) VALUES($1,$2,$3) RETURNING id,username,email',
      [username, email.toLowerCase(), hash]
    );
    const user = result.rows[0];
    const token = generateToken(user);
    await sendEmail({
      to: user.email,
      subject: 'Welcome to Athiva Designs',
      text: `Hello ${user.username},\n\nYour Athiva Designs account has been created successfully.`,
      html: emailLayout('Welcome to Athiva Designs', `<p>Hello ${escapeHtml(user.username)},</p><p>Your account has been created successfully.</p>`)
    });
    res.json({ token, user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Missing fields' });
    const user = await getUserByUsername(username);
    if (!user) return res.status(400).json({ error: 'Invalid credentials' });
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(400).json({ error: 'Invalid credentials' });
    const token = generateToken(user);
    res.json({ token, user: { id: user.id, username: user.username } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    await passwordResetTableReady;
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address' });
    }
    const userResult = await pool.query(
      'SELECT id,username,email FROM users WHERE lower(email)=lower($1)',
      [email]
    );
    const genericMessage = 'If an account uses that email, an OTP has been sent.';
    if (!userResult.rows.length) return res.json({ message: genericMessage });

    const user = userResult.rows[0];
    const otp = String(crypto.randomInt(100000, 1000000));
    await pool.query(
      'UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=$1 AND used_at IS NULL',
      [user.id]
    );
    await pool.query(
      `INSERT INTO password_reset_tokens(user_id,token_hash,expires_at)
       VALUES($1,$2,CURRENT_TIMESTAMP + INTERVAL '10 minutes')`,
      [user.id, hashResetToken(otp)]
    );
    await sendEmail({
      to: user.email,
      subject: 'Your Athiva Designs password reset OTP',
      text: `Hello ${user.username},\n\nYour password reset OTP is ${otp}. It expires in 10 minutes. If you did not request this, ignore this email.`,
      html: emailLayout('Reset your password', `<p>Hello ${escapeHtml(user.username)},</p><p>Use this one-time password to reset your password:</p><div style="font-size:30px;letter-spacing:8px;font-weight:700;text-align:center;color:#8b0000;padding:18px;background:#faf7f1;border-radius:10px;">${otp}</div><p>This OTP expires in 10 minutes.</p>`)
    });
    res.json({ message: genericMessage });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to start password reset' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    await passwordResetTableReady;
    const email = String(req.body.email || '').trim().toLowerCase();
    const otp = String(req.body.otp || '').trim();
    const newPassword = String(req.body.newPassword || '');
    if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ error: 'Enter the email and 6-digit OTP' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must contain at least 6 characters' });
    }
    const userResult = await pool.query(
      'SELECT id FROM users WHERE lower(email)=lower($1)',
      [email]
    );
    const user = userResult.rows[0];
    if (!user) return res.status(400).json({ error: 'Invalid or expired OTP' });
    const resetResult = await pool.query(
      `SELECT id,token_hash,attempts FROM password_reset_tokens
       WHERE user_id=$1 AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP
       ORDER BY created_at DESC LIMIT 1`,
      [user.id]
    );
    const reset = resetResult.rows[0];
    if (!reset || reset.attempts >= 5) return res.status(400).json({ error: 'Invalid or expired OTP' });
    if (hashResetToken(otp) !== reset.token_hash) {
      await pool.query('UPDATE password_reset_tokens SET attempts=attempts+1 WHERE id=$1', [reset.id]);
      return res.status(400).json({ error: 'Invalid or expired OTP' });
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [passwordHash, user.id]);
    await pool.query('UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=$1', [reset.id]);
    res.json({ message: 'Password changed successfully. You can now log in.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to reset password' });
  }
});

app.get('/api/auth/google-config', (req, res) => {
  res.json({ clientId: process.env.GOOGLE_CLIENT_ID || null });
});

app.get('/api/payments/config', (req, res) => {
  res.json({ keyId: process.env.RAZORPAY_KEY_ID || null });
});

app.post('/api/payments/create-order', authMiddleware, async (req, res) => {
  try {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(503).json({ error: 'UPI payments are not configured yet' });
    }
    const { items } = req.body;
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'No items' });
    const productIds = items.map(item => Number(item.productId));
    const productsRes = await pool.query('SELECT id,name,price,quantity FROM products WHERE id = ANY($1)', [productIds]);
    const total = calculateOrderTotal(items, productsRes.rows);
    const razorpayRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64')}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ amount: total * 100, currency: 'INR', receipt: `athiva_${Date.now()}` })
    });
    const razorpayData = await razorpayRes.json();
    if (!razorpayRes.ok) return res.status(502).json({ error: razorpayData.error?.description || 'Unable to start UPI payment' });
    res.json({ order: razorpayData, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Unable to start UPI payment' });
  }
});

app.post('/api/auth/google', async (req, res) => {
  try {
    if (!process.env.GOOGLE_CLIENT_ID) return res.status(503).json({ error: 'Google sign-in is not configured yet' });
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ error: 'Missing Google credential' });
    const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    const profile = await verifyRes.json();
    if (!verifyRes.ok || profile.aud !== process.env.GOOGLE_CLIENT_ID || profile.email_verified !== 'true') {
      return res.status(401).json({ error: 'Google sign-in could not be verified' });
    }
    const email = profile.email.toLowerCase();
    let result = await pool.query('SELECT id,username,email FROM users WHERE google_id=$1 OR lower(email)=lower($2)', [profile.sub, email]);
    let user = result.rows[0];
    if (!user) {
      const usernameBase = (profile.email.split('@')[0] || 'google-user').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 30) || 'google-user';
      let username = usernameBase;
      let suffix = 1;
      while ((await pool.query('SELECT 1 FROM users WHERE username=$1', [username])).rowCount) username = `${usernameBase}${suffix++}`;
      const hash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      result = await pool.query('INSERT INTO users(username,email,google_id,password_hash) VALUES($1,$2,$3,$4) RETURNING id,username,email', [username, email, profile.sub, hash]);
      user = result.rows[0];
      await sendEmail({ to: email, subject: 'Welcome to Athiva Designs', text: `Hello ${user.username},\n\nYour account was created using Google sign-in.` });
    } else if (!user.email || !user.google_id) {
      result = await pool.query('UPDATE users SET email=COALESCE(email,$1), google_id=COALESCE(google_id,$2) WHERE id=$3 RETURNING id,username,email', [email, profile.sub, user.id]);
      user = result.rows[0];
    }
    res.json({ token: generateToken(user), user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Google sign-in failed' });
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const result = await pool.query('SELECT id,name,price,image,category,quantity FROM products ORDER BY id');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/products', adminMiddleware, async (req, res) => {
  try {
    const { name, price, category, image, quantity } = req.body;
    if (!name || !price || !category) return res.status(400).json({ error: 'Missing required fields' });
    const result = await pool.query(
      'INSERT INTO products(name,price,image,category,quantity) VALUES($1,$2,$3,$4,$5) RETURNING *',
      [name, price, image || '/images/default.jpg', category, quantity || 0]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/products/:id', adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, price, category, image, quantity } = req.body;
    const result = await pool.query(
      'UPDATE products SET name=$1, price=$2, category=$3, image=$4, quantity=$5 WHERE id=$6 RETURNING *',
      [name, price, category, image, quantity, id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Product not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/products/:id', adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query('DELETE FROM products WHERE id=$1 RETURNING id', [id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Product not found' });
    res.json({ success: true, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/admin/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Missing fields' });
    if (username === FALLBACK_ADMIN_USERNAME && password === FALLBACK_ADMIN_PASSWORD) {
      const token = generateAdminToken(username);
      return res.json({ token, admin: { username } });
    }

    return res.status(400).json({ error: 'Invalid credentials' });
  } catch (err) {
    console.error(err);
    if (req.body?.username === FALLBACK_ADMIN_USERNAME && req.body?.password === FALLBACK_ADMIN_PASSWORD) {
      const token = generateAdminToken(FALLBACK_ADMIN_USERNAME);
      return res.json({ token, admin: { username: FALLBACK_ADMIN_USERNAME } });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/wishlist', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const { productId } = req.body;
    if (!productId) return res.status(400).json({ error: 'Missing productId' });
    await pool.query(
      'INSERT INTO wishlist(user_id,product_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [userId, productId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/wishlist/:productId', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const productId = Number(req.params.productId);
    if (!productId) return res.status(400).json({ error: 'Missing productId' });
    await pool.query('DELETE FROM wishlist WHERE user_id=$1 AND product_id=$2', [userId, productId]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/wishlist', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const wishlistRes = await pool.query(
      'SELECT p.* FROM products p JOIN wishlist w ON p.id=w.product_id WHERE w.user_id=$1 ORDER BY p.id',
      [userId]
    );
    res.json(wishlistRes.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/profile', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const userRes = await pool.query('SELECT id,username,email,created_at FROM users WHERE id=$1', [userId]);
    const wishlistRes = await pool.query(
      'SELECT p.* FROM products p JOIN wishlist w ON p.id=w.product_id WHERE w.user_id=$1',
      [userId]
    );
    const ordersRes = await pool.query(
      "WITH user_orders AS (SELECT o.*, ROW_NUMBER() OVER (PARTITION BY o.user_id ORDER BY o.created_at, o.id) AS user_order_number FROM orders o WHERE o.user_id=$1) SELECT uo.id,uo.user_order_number,uo.total,uo.address,uo.phone,uo.created_at, COALESCE(json_agg(json_build_object('product_id',oi.product_id,'name',p.name,'image',p.image,'category',p.category,'qty',oi.quantity,'price',oi.price)) FILTER (WHERE oi.id IS NOT NULL), '[]') items FROM user_orders uo LEFT JOIN order_items oi ON oi.order_id=uo.id LEFT JOIN products p ON p.id=oi.product_id GROUP BY uo.id,uo.user_order_number,uo.total,uo.address,uo.phone,uo.created_at ORDER BY uo.created_at DESC",
      [userId]
    );
    const orderCountRes = await pool.query('SELECT COUNT(*)::int AS count FROM orders WHERE user_id=$1', [userId]);
    res.json({
      user: userRes.rows[0],
      wishlist: wishlistRes.rows,
      orders: ordersRes.rows,
      orderCount: orderCountRes.rows[0].count
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/profile/email', authMiddleware, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    const existing = await pool.query('SELECT id FROM users WHERE lower(email)=lower($1) AND id<>$2', [email, req.user.id]);
    if (existing.rowCount) return res.status(400).json({ error: 'That email is already linked to another account' });
    const result = await pool.query('UPDATE users SET email=$1 WHERE id=$2 RETURNING username,email', [email, req.user.id]);
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
    const user = result.rows[0];
    await sendEmail({
      to: user.email,
      subject: 'Athiva Designs email saved',
      text: `Hello ${user.username},\n\nYour email has been saved to your Athiva Designs account. Future order confirmations will be sent here.`,
      html: emailLayout('Email saved', `<p>Hello ${escapeHtml(user.username)},</p><p>Your email has been saved to your Athiva Designs account.</p><p>Future order confirmations will be sent to this address.</p>`)
    });
    res.json({ user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to save email' });
  }
});

app.post('/api/orders', authMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.id;
    const { items, address, phone, paymentMethod = 'cod', razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
    if (!items || !items.length) return res.status(400).json({ error: 'No items' });
    const orderUserRes = await pool.query('SELECT username,email FROM users WHERE id=$1', [userId]);
    const orderUser = orderUserRes.rows[0];
    if (!orderUser?.email) return res.status(400).json({ error: 'Please add your email in Profile before placing an order' });
    if (!phone || !/^[6-9]\d{9}$/.test(String(phone).trim())) {
      return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number starting with 6, 7, 8 or 9' });
    }
    if (!address || String(address).trim().length < 10) {
      return res.status(400).json({ error: 'Please enter a complete shipping address' });
    }
    if (paymentMethod === 'upi') {
      if (!process.env.RAZORPAY_KEY_SECRET || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
        return res.status(400).json({ error: 'UPI payment was not completed' });
      }
      const expectedSignature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(`${razorpayOrderId}|${razorpayPaymentId}`)
        .digest('hex');
      const signaturesMatch = expectedSignature.length === razorpaySignature.length && crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(razorpaySignature));
      if (!signaturesMatch) return res.status(400).json({ error: 'UPI payment verification failed' });
    }
    const productIds = items.map(i => Number(i.productId));
    if (items.some(i => !Number.isInteger(Number(i.qty)) || Number(i.qty) < 1)) return res.status(400).json({ error: 'Invalid item quantity' });
    await client.query('BEGIN');
    const q = await client.query('SELECT id,name,price,quantity FROM products WHERE id = ANY($1) FOR UPDATE', [productIds]);
    if (q.rows.length !== new Set(productIds).size) return res.status(400).json({ error: 'One or more products are unavailable' });
    const productMap = Object.fromEntries(q.rows.map(r => [r.id, r]));
    const total = calculateOrderTotal(items, q.rows);
    const emailItems = items.map(item => {
      const product = productMap[Number(item.productId)];
      return `${product.name} - Qty: ${Number(item.qty)} - ₹${product.price * Number(item.qty)}`;
    }).join('\n');
    const orderRes = await client.query(
      'INSERT INTO orders(user_id,total,address,phone) VALUES($1,$2,$3,$4) RETURNING id,created_at',
      [userId, total, address, phone]
    );
    const orderId = orderRes.rows[0].id;
    for (const it of items) {
      const product = productMap[Number(it.productId)];
      await client.query('UPDATE products SET quantity=quantity-$1 WHERE id=$2', [Number(it.qty), product.id]);
      await client.query(
        'INSERT INTO order_items(order_id,product_id,quantity,price) VALUES($1,$2,$3,$4)',
        [orderId, product.id, Number(it.qty), product.price]
      );
    }
    const orderNumberRes = await client.query('SELECT COUNT(*)::int AS number FROM orders WHERE user_id=$1 AND id <= $2', [userId, orderId]);
    const orderNumber = orderNumberRes.rows[0].number;
    await client.query('COMMIT');
    const user = orderUser;
    const paymentLabel = paymentMethod === 'upi' ? 'UPI (Razorpay)' : 'Cash on Delivery';
    const emailItemsHtml = items.map(item => {
      const product = productMap[Number(item.productId)];
      return `<tr><td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(product.name)}</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:center;">${Number(item.qty)}</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">₹${product.price * Number(item.qty)}</td></tr>`;
    }).join('');
    await sendEmail({
      to: user?.email,
      subject: `Athiva Designs order confirmation #${orderNumber}`,
      text: `Hello ${user?.username || ''},

Your order #${orderNumber} has been placed successfully.

Saree details:
${emailItems}

Payment method: ${paymentLabel}
Total: ₹${total}
Phone: ${phone}
Shipping address: ${address}

Thank you for shopping with Athiva Designs.`,
      html: emailLayout(`Order confirmation #${orderNumber}`, `<p>Hello ${escapeHtml(user?.username)},</p><p>Your order has been placed successfully.</p><h3 style="color:#8b0000;">Saree details</h3><table style="width:100%;border-collapse:collapse;"><thead><tr><th style="text-align:left;padding:8px;background:#faf7f1;">Saree</th><th style="padding:8px;background:#faf7f1;">Qty</th><th style="text-align:right;padding:8px;background:#faf7f1;">Amount</th></tr></thead><tbody>${emailItemsHtml}</tbody></table><p><strong>Payment method:</strong> ${escapeHtml(paymentLabel)}<br><strong>Total:</strong> ₹${total}<br><strong>Phone:</strong> ${escapeHtml(phone)}</p><p><strong>Shipping address:</strong><br>${escapeHtml(address).replace(/\n/g, '<br>')}</p>`)
    });
    res.json({ success: true, orderId, orderNumber });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
});

module.exports = app;
