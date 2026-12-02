
const express = require('express');
const path = require('path');
const { Pool } = require('pg');
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 1
});

// nama API -> nama tabel di Supabase
const T = {
  customers: 'pelanggan',
  employees: 'karyawan',
  menu: 'menu',
  tables: 'meja',
  orders: 'pesanan'
};
// kolom yang dikirim website
const K = {
  customers: ['nama', 'telepon', 'alamat'],
  employees: ['nama', 'jabatan', 'shift', 'telepon'],
  menu: ['nama', 'kategori', 'harga', 'stok'],
  tables: ['nomor', 'kapasitas', 'status'],
  orders: ['customerId', 'tableId', 'menuId', 'jumlah', 'metode', 'status', 'total']
};
const NUM = ['harga', 'stok', 'kapasitas', 'customerId', 'tableId', 'menuId', 'jumlah', 'total'];
const SYN = {
  customerId: ['id_pelanggan', 'pelanggan_id', 'idpelanggan'],
  tableId: ['id_meja', 'meja_id', 'idmeja'],
  menuId: ['id_menu', 'menu_id', 'idmenu']
};

const colCache = {};
function getCols(table) {
  if (!colCache[table]) {
    colCache[table] = pool
      .query(
        "select column_name from information_schema.columns where table_schema='public' and table_name=$1",
        [table]
      )
      .then(r => r.rows.map(x => x.column_name))
      .catch(e => {
        delete colCache[table];
        throw e;
      });
  }
  return colCache[table];
}

function match(key, cols) {
  const snake = key.replace(/[A-Z]/g, m => '_' + m.toLowerCase());
  const cands = [key, key.toLowerCase(), snake, ...(SYN[key] || [])].map(x => x.toLowerCase());
  for (const c of cands) {
    const f = cols.find(x => x.toLowerCase() === c);
    if (f) return f;
  }
  const k = key.toLowerCase();
  return cols.find(x => x.toLowerCase() !== 'id' && x.toLowerCase().startsWith(k)) || null;
}

// ubah baris DB ke nama kolom yang dipakai website
function outRow(row, name, cols) {
  const o = { ...row };
  for (const key of K[name]) {
    const c = match(key, cols);
    if (c && c !== key) o[key] = row[c];
  }
  return o;
}

async function buildData(name, body, cols) {
  const data = {};
  for (const key of K[name]) {
    const c = match(key, cols);
    if (!c || c.toLowerCase() === 'id') continue;
    let v = body[key];
    if (v === undefined || v === null || String(v).trim() === '') {
      if (key === 'total') continue;
      return { error: `Kolom "${key}" wajib diisi` };
    }
    if (NUM.includes(key)) {
      v = Number(v);
      if (!Number.isFinite(v) || v < 0) return { error: `Kolom "${key}" harus berupa angka` };
    } else v = String(v).trim();
    data[c] = v;
  }
  if (name === 'orders') {
    const mCols = await getCols(T.menu);
    const hargaCol = match('harga', mCols);
    const menuId = Number(body.menuId);
    const jumlah = Number(body.jumlah);
    const m = await pool.query(`select * from "${T.menu}" where id=$1`, [menuId]);
    if (!m.rows.length) return { error: 'Menu tidak ditemukan' };
    const totalCol = match('total', cols);
    if (totalCol && hargaCol) data[totalCol] = Number(m.rows[0][hargaCol]) * jumlah;
  }
  if (!Object.keys(data).length) return { error: 'Tidak ada kolom yang cocok dengan tabel' };
  return { data };
}

const wrap = fn => (req, res) =>
  fn(req, res).catch(e => {
    console.error(e);
    res.status(500).json({ error: 'Kesalahan server: ' + e.message });
  });

const exists = (req, res, next) =>
  Object.prototype.hasOwnProperty.call(T, req.params.res)
    ? next()
    : res.status(404).json({ error: 'Data tidak ditemukan' });

app.get('/api/:res', exists, wrap(async (req, res) => {
  const name = req.params.res;
  const cols = await getCols(T[name]);
  const r = await pool.query(`select * from "${T[name]}" order by id`);
  res.json(r.rows.map(row => outRow(row, name, cols)));
}));

app.post('/api/:res', exists, wrap(async (req, res) => {
  const name = req.params.res;
  const cols = await getCols(T[name]);
  const r = await buildData(name, req.body, cols);
  if (r.error) return res.status(400).json({ error: r.error });
  const keys = Object.keys(r.data);
  const sql = `insert into "${T[name]}" (${keys.map(c => `"${c}"`).join(',')}) values (${keys
    .map((_, i) => '$' + (i + 1))
    .join(',')}) returning *`;
  const q = await pool.query(sql, keys.map(c => r.data[c]));
  res.status(201).json(outRow(q.rows[0], name, cols));
}));

app.put('/api/:res/:id', exists, wrap(async (req, res) => {
  const name = req.params.res;
  const cols = await getCols(T[name]);
  const r = await buildData(name, req.body, cols);
  if (r.error) return res.status(400).json({ error: r.error });
  const keys = Object.keys(r.data);
  const sql = `update "${T[name]}" set ${keys
    .map((c, i) => `"${c}"=$${i + 1}`)
    .join(',')} where id=$${keys.length + 1} returning *`;
  const q = await pool.query(sql, [...keys.map(c => r.data[c]), Number(req.params.id)]);
  if (!q.rows.length) return res.status(404).json({ error: 'Data tidak ditemukan' });
  res.json(outRow(q.rows[0], name, cols));
}));

app.delete('/api/:res/:id', exists, wrap(async (req, res) => {
  try {
    const q = await pool.query(`delete from "${T[req.params.res]}" where id=$1`, [
      Number(req.params.id)
    ]);
    if (!q.rowCount) return res.status(404).json({ error: 'Data tidak ditemukan' });
    res.status(204).end();
  } catch (e) {
    if (e.code === '23503')
      return res.status(409).json({ error: 'Data masih dipakai pada pesanan, hapus pesanannya dulu' });
    throw e;
  }
}));

// Lokal: node index.js. Vercel: memakai app yang diekspor.
if (require.main === module) {
  app.listen(PORT, () => console.log(`Server berjalan di http://localhost:${PORT}`));
}
module.exports = app;
