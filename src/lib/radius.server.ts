/**
 * Akses langsung ke database FreeRADIUS (MySQL/MariaDB) di server Ubuntu.
 * Semua data voucher/pelanggan tersimpan di sini, BUKAN di MikroTik.
 */
import mysql from "mysql2/promise";

import type { RadiusPlan, RadiusSession, RadiusUser } from "./radius-types";
import type { MtCreds } from "./mikrotik-types";
import { callRouterOs } from "./mikrotik.server";

let pool: mysql.Pool | null = null;

function db() {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env["RADIUS_DB_HOST"] ?? "127.0.0.1",
      port: Number(process.env["RADIUS_DB_PORT"] ?? 3306),
      user: process.env["RADIUS_DB_USER"] ?? "radius",
      password: process.env["RADIUS_DB_PASSWORD"] ?? "radpass",
      database: process.env["RADIUS_DB_NAME"] ?? "radius",
      connectionLimit: 5,
      dateStrings: true,
      waitForConnections: true,
      // Semua waktu disimpan & dibaca dalam UTC supaya tampilan di browser
      // (WIB/WITA/WIT) selalu sesuai jam setempat.
      timezone: "Z",
    });
    pool.on("connection", (conn) => {
      conn.query("SET time_zone = '+00:00'");
    });
  }
  return pool;
}

/** Kolom waktu MySQL -> string ISO UTC agar browser mengubah ke jam lokal. */
function utc(col: string) {
  return `DATE_FORMAT(${col}, '%Y-%m-%dT%H:%i:%sZ')`;
}

type Row = Record<string, unknown>;

let paidReady = false;
/** Menambahkan kolom paid pada billing_voucher bila belum ada. */
async function ensurePaidColumn() {
  if (paidReady) return;
  try {
    await query("ALTER TABLE billing_voucher ADD COLUMN paid TINYINT(1) NOT NULL DEFAULT 1");
  } catch {
    /* kolom sudah ada */
  }
  paidReady = true;
}

let nasColReady = false;
/** Menambahkan kolom nas pada billing_voucher bila belum ada. */
async function ensureNasColumn() {
  if (nasColReady) return;
  try {
    await query("ALTER TABLE billing_voucher ADD COLUMN nas VARCHAR(128) NOT NULL DEFAULT ''");
  } catch {
    /* kolom sudah ada */
  }
  nasColReady = true;
}

let disabledColReady = false;
/** Menambahkan kolom disabled pada billing_voucher bila belum ada. */
async function ensureDisabledColumn() {
  if (disabledColReady) return;
  try {
    await query("ALTER TABLE billing_voucher ADD COLUMN disabled TINYINT(1) NOT NULL DEFAULT 0");
  } catch {
    /* kolom sudah ada */
  }
  disabledColReady = true;
}

/**
 * Pastikan semua kolom tambahan billing_voucher tersedia.
 * Dipakai sebelum backup/restore agar database lama/baru tetap kompatibel.
 */
export async function ensureVoucherColumns() {
  await ensurePaidColumn();
  await ensureNasColumn();
  await ensureDisabledColumn();
  try {
    const { ensurePhoneColumn } = await import("./wa.server");
    await ensurePhoneColumn();
  } catch {
    /* abaikan */
  }
}

/**
 * Aktifkan / nonaktifkan user (voucher & pelanggan PPPoE).
 * Nonaktif: password RADIUS dicabut + sesi/user di router dibersihkan,
 * data voucher tetap tersimpan. Aktif kembali: password dipulihkan.
 */
export async function setUsersDisabled(usernames: string[], disabled: boolean) {
  await ensureDisabledColumn();
  if (!usernames.length) return { changed: 0 };
  const marks = usernames.map(() => "?").join(",");
  const rows = await query<{ username: string; password: string; plan: string }>(
    `SELECT username, password, plan FROM billing_voucher WHERE username IN (${marks})`,
    usernames,
  );
  for (const r of rows) {
    await query("UPDATE billing_voucher SET disabled = ? WHERE username = ?", [
      disabled ? 1 : 0,
      r.username,
    ]);
    if (disabled) {
      await query(
        "DELETE FROM radcheck WHERE username = ? AND attribute = 'Cleartext-Password'",
        [r.username],
      );
    } else {
      await query(
        "DELETE FROM radcheck WHERE username = ? AND attribute = 'Cleartext-Password'",
        [r.username],
      );
      await query(
        "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Cleartext-Password', ':=', ?)",
        [r.username, r.password],
      );
      await query("DELETE FROM radusergroup WHERE username = ?", [r.username]);
      await query("INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)", [
        r.username,
        r.plan,
      ]);
    }
  }
  if (disabled) {
    await cleanupExpiredOnRouters(rows.map((r) => r.username)).catch(() => undefined);
  }
  return { changed: rows.length };
}

export async function query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [rows] = await db().query(sql, params);
  return rows as T[];
}

/**
 * Format tanggal untuk atribut Expiration FreeRADIUS: "21 Aug 2026 10:00:00".
 * Nilai masuk berupa waktu UTC dari database dan dibaca sebagai UTC juga,
 * sama seperti jam server FreeRADIUS.
 */
function radiusDate(iso: string) {
  const d = new Date(iso.endsWith("Z") ? iso : `${iso}Z`);
  const bulan = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCDate())} ${bulan[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export async function pingDb() {
  const rows = await query<{ v: string }>("SELECT VERSION() AS v");
  const users = await query<{ n: number }>("SELECT COUNT(*) AS n FROM radcheck");
  return { version: rows[0]?.v ?? "?", users: Number(users[0]?.n ?? 0) };
}

/* ----------------------------- PAKET / PLAN ----------------------------- */

let costColReady = false;
/** Menambahkan kolom cost_price (harga modal) pada billing_plan bila belum ada. */
async function ensureCostColumn() {
  if (costColReady) return;
  try {
    await query("ALTER TABLE billing_plan ADD COLUMN cost_price INT NOT NULL DEFAULT 0");
  } catch {
    /* kolom sudah ada */
  }
  costColReady = true;
}

export async function listPlans(): Promise<RadiusPlan[]> {
  await ensureCostColumn();
  await ensurePortalColumn();
  return query<RadiusPlan>(
    "SELECT name, price, cost_price, rate_limit, validity_seconds, shared_users, service, portal FROM billing_plan ORDER BY service, name",
  );
}

let portalColReady = false;
/** Kolom penanda paket yang boleh dijual di portal pelanggan. */
export async function ensurePortalColumn() {
  if (portalColReady) return;
  try {
    await query("ALTER TABLE billing_plan ADD COLUMN portal TINYINT(1) NOT NULL DEFAULT 0");
  } catch {
    /* kolom sudah ada */
  }
  portalColReady = true;
}

export async function savePlan(p: RadiusPlan) {
  await ensureCostColumn();
  await ensurePortalColumn();
  await query(
    `INSERT INTO billing_plan (name, price, cost_price, rate_limit, validity_seconds, shared_users, service, portal)
     VALUES (?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE price=VALUES(price), cost_price=VALUES(cost_price), rate_limit=VALUES(rate_limit),
       validity_seconds=VALUES(validity_seconds), shared_users=VALUES(shared_users), service=VALUES(service),
       portal=VALUES(portal)`,
    [
      p.name,
      p.price,
      p.cost_price ?? 0,
      p.rate_limit,
      p.validity_seconds,
      p.shared_users,
      p.service,
      p.portal ? 1 : 0,
    ],
  );

  // atribut grup dipakai FreeRADIUS untuk membalas ke MikroTik
  await query("DELETE FROM radgroupreply WHERE groupname = ?", [p.name]);
  await query("DELETE FROM radgroupcheck WHERE groupname = ?", [p.name]);
  if (p.rate_limit.trim()) {
    await query(
      "INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Mikrotik-Rate-Limit', ':=', ?)",
      [p.name, p.rate_limit.trim()],
    );
  }
  await query(
    "INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Acct-Interim-Interval', ':=', '60')",
    [p.name],
  );
  if (p.validity_seconds > 0) {
    // batas durasi sesi -> MikroTik otomatis memutus saat masa aktif habis
    await query(
      "INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Session-Timeout', ':=', ?)",
      [p.name, String(p.validity_seconds)],
    );
  }

  // MikroTik membatasi jumlah device per user berdasarkan "shared-users" pada
  // profile lokalnya. Kirim Mikrotik-Group agar router memakai profile dengan
  // nama paket yang sama (profile ini dibuat lewat tombol "Sinkron ke Router"),
  // sehingga shared 5 benar-benar mengizinkan 5 device.
  await query(
    "INSERT INTO radgroupreply (groupname, attribute, op, value) VALUES (?, 'Mikrotik-Group', ':=', ?)",
    [p.name, p.name],
  );

  // Simultaneous-Use hanya dipasang bila memang dibatasi (>0). Nilai 0 = tanpa batas.
  if (p.shared_users > 0) {
    await query(
      "INSERT INTO radgroupcheck (groupname, attribute, op, value) VALUES (?, 'Simultaneous-Use', ':=', ?)",
      [p.name, String(Math.max(1, p.shared_users))],
    );
  }
  return { ok: true };
}


export async function deletePlan(name: string) {
  await query("DELETE FROM billing_plan WHERE name = ?", [name]);
  await query("DELETE FROM radgroupreply WHERE groupname = ?", [name]);
  await query("DELETE FROM radgroupcheck WHERE groupname = ?", [name]);
  return { ok: true };
}

/* --------------------------- USER / VOUCHER ----------------------------- */

export async function listUsers(): Promise<RadiusUser[]> {
  await ensurePaidColumn();
  await ensureNasColumn();
  await ensureDisabledColumn();
  return query<RadiusUser>(

    `SELECT v.username, v.password, v.plan, v.batch, v.price, v.service, v.paid, v.nas, v.disabled,
            ${utc("v.created_at")} AS created_at,
            ${utc("v.first_login")} AS first_login,
            ${utc("v.expires_at")} AS expires_at,
            COALESCE(acct.online, 0) AS online,
            acct.mac,
            COALESCE(acct.upload_bytes, 0) AS upload_bytes,
            COALESCE(acct.download_bytes, 0) AS download_bytes
       FROM billing_voucher v
       LEFT JOIN (
         SELECT a.username,
                SUM(CASE
                      WHEN a.acctstoptime IS NULL
                       AND COALESCE(a.acctupdatetime, a.acctstarttime) > NOW() - INTERVAL 10 MINUTE
                      THEN 1 ELSE 0
                    END) AS online,
                SUBSTRING_INDEX(
                  GROUP_CONCAT(
                    NULLIF(a.callingstationid, '')
                    ORDER BY a.acctstoptime IS NULL DESC,
                             COALESCE(a.acctupdatetime, a.acctstarttime) DESC
                    SEPARATOR ','
                  ),
                  ',', 1
                ) AS mac,
                COALESCE(SUM(a.acctinputoctets), 0) AS upload_bytes,
                COALESCE(SUM(a.acctoutputoctets), 0) AS download_bytes
           FROM billing_voucher known
           STRAIGHT_JOIN radacct a ON a.username = known.username
          GROUP BY a.username
       ) acct ON acct.username = v.username
      ORDER BY v.created_at DESC, v.username`,
  );
}

export type NewUser = {
  username: string;
  password: string;
  plan: string;
  batch: string;
  price: number;
  service: "hotspot" | "pppoe";
  /** true = sudah dibayar saat generate (pendapatan langsung dihitung) */
  paid?: boolean;
  /** IP NAS (router) pembatas login. Kosong = boleh dari semua NAS. */
  nas?: string;
  /** Nomor WhatsApp pelanggan (untuk kirim tagihan paket bulanan). */
  phone?: string;
};

export async function createUsers(users: NewUser[]) {
  await ensurePaidColumn();
  await ensureNasColumn();
  const { ensurePhoneColumn } = await import("./wa.server");
  const { normalizeWaNumber } = await import("./invoice-types");
  await ensurePhoneColumn();
  // Kode voucher wajib unik: tolak yang sama dengan voucher tersimpan
  // (termasuk yang sudah expired/terpakai) maupun duplikat di dalam batch.
  const dalamBatch = new Set<string>();
  const kembar: string[] = [];
  for (const u of users) {
    const nama = (u.username ?? "").trim();
    if (!nama) throw new Error("Username voucher tidak boleh kosong");
    if (dalamBatch.has(nama)) kembar.push(nama);
    dalamBatch.add(nama);
  }
  const daftar = [...dalamBatch];
  if (daftar.length) {
    const marks = daftar.map(() => "?").join(",");
    const ada = await query<{ username: string }>(
      `SELECT username FROM billing_voucher WHERE username IN (${marks})
       UNION SELECT username FROM radcheck WHERE username IN (${marks})`,
      [...daftar, ...daftar],
    );
    for (const r of ada) kembar.push(r.username);
  }
  if (kembar.length) {
    const unik = [...new Set(kembar)];
    throw new Error(
      `Kode voucher sudah ada di server (termasuk yang expired): ${unik.slice(0, 10).join(", ")}${
        unik.length > 10 ? ` dan ${unik.length - 10} lainnya` : ""
      }`,
    );
  }
  let created = 0;
  for (const u of users) {
    // Harga dan layanan harus mengikuti paket di database. Jangan bergantung
    // pada nilai dari browser karena daftar paket bisa belum tersinkron.
    const paket = await query<{ price: number; service: "hotspot" | "pppoe" }>(
      "SELECT price, service FROM billing_plan WHERE name = ? LIMIT 1",
      [u.plan],
    );
    const plan = paket[0];
    if (!plan) throw new Error(`Paket ${u.plan} tidak ditemukan`);
    const price = Number(plan.price) || 0;
    await query(
      `INSERT INTO billing_voucher (username, password, plan, batch, price, service, paid, nas, phone, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,NOW())
       ON DUPLICATE KEY UPDATE password=VALUES(password), plan=VALUES(plan),
         batch=VALUES(batch), price=VALUES(price), service=VALUES(service), paid=VALUES(paid),
         nas=VALUES(nas), phone=VALUES(phone)`,
      [
        u.username,
        u.password,
        u.plan,
        u.batch,
        price,
        plan.service,
        u.paid === false ? 0 : 1,
        (u.nas ?? "").trim(),
        normalizeWaNumber(u.phone ?? ""),
      ],
    );
    await query("DELETE FROM radcheck WHERE username = ?", [u.username]);
    await query(
      "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Cleartext-Password', ':=', ?)",
      [u.username, u.password],
    );
    if ((u.nas ?? "").trim()) {
      // voucher hanya bisa dipakai pada router (NAS) yang dipilih
      await query(
        "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'NAS-IP-Address', '==', ?)",
        [u.username, (u.nas ?? "").trim()],
      );
    }
    await query("DELETE FROM radusergroup WHERE username = ?", [u.username]);
    await query("INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)", [
      u.username,
      u.plan,
    ]);
    created += 1;
  }
  return { created };
}

export async function deleteUsers(usernames: string[]) {
  if (!usernames.length) return { deleted: 0 };
  const marks = usernames.map(() => "?").join(",");
  await query(`DELETE FROM billing_voucher WHERE username IN (${marks})`, usernames);
  await query(`DELETE FROM radcheck WHERE username IN (${marks})`, usernames);
  await query(`DELETE FROM radreply WHERE username IN (${marks})`, usernames);
  await query(`DELETE FROM radusergroup WHERE username IN (${marks})`, usernames);
  return { deleted: usernames.length };
}

/** Ubah voucher/user: username, password, dan paket (profile). */
export async function updateUser(input: {
  username: string;
  newUsername?: string;
  password?: string;
  plan?: string;
}) {
  const lama = (input.username ?? "").trim();
  if (!lama) throw new Error("Username lama tidak boleh kosong");
  const rows = await query<{
    username: string;
    password: string;
    plan: string;
    nas: string | null;
  }>("SELECT username, password, plan, nas FROM billing_voucher WHERE username = ? LIMIT 1", [
    lama,
  ]);
  const saatIni = rows[0];
  if (!saatIni) throw new Error(`Voucher ${lama} tidak ditemukan`);

  const baru = (input.newUsername ?? "").trim() || lama;
  const password = (input.password ?? "").trim() || saatIni.password;
  const plan = (input.plan ?? "").trim() || saatIni.plan;

  if (baru !== lama) {
    const ada = await query<{ username: string }>(
      `SELECT username FROM billing_voucher WHERE username = ?
       UNION SELECT username FROM radcheck WHERE username = ?`,
      [baru, baru],
    );
    if (ada.length) throw new Error(`Kode ${baru} sudah dipakai di server`);
  }

  const paket = await query<{ price: number; service: "hotspot" | "pppoe" }>(
    "SELECT price, service FROM billing_plan WHERE name = ? LIMIT 1",
    [plan],
  );
  const p = paket[0];
  if (!p) throw new Error(`Paket ${plan} tidak ditemukan`);

  await query(
    "UPDATE billing_voucher SET username = ?, password = ?, plan = ?, price = ?, service = ? WHERE username = ?",
    [baru, password, plan, Number(p.price) || 0, p.service, lama],
  );

  // Sinkronkan tabel RADIUS
  await query("UPDATE radcheck SET username = ? WHERE username = ?", [baru, lama]);
  await query("UPDATE radreply SET username = ? WHERE username = ?", [baru, lama]).catch(
    () => undefined,
  );
  await query(
    "UPDATE radcheck SET value = ? WHERE username = ? AND attribute = 'Cleartext-Password'",
    [password, baru],
  );
  await query("DELETE FROM radusergroup WHERE username IN (?, ?)", [lama, baru]);
  await query("INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)", [
    baru,
    plan,
  ]);

  return { ok: true as const, username: baru, password, plan, service: p.service };
}

/* ------------------------------- SESI ----------------------------------- */

/**
 * Tutup sesi "hantu" di radacct: baris yang masih terbuka (acctstoptime NULL)
 * tetapi sudah tidak ada update akunting > 15 menit. Ini terjadi saat HP
 * berpindah SSID / memakai MAC acak sehingga MikroTik tidak pernah mengirim
 * Accounting-Stop. Sesi hantu membuat Simultaneous-Use menolak login ulang.
 */
export async function closeStaleSessions(minutes = 15) {
  try {
    await query(
      `UPDATE radacct
          SET acctstoptime = COALESCE(acctupdatetime, acctstarttime),
              acctterminatecause = 'Stale-Session'
        WHERE acctstoptime IS NULL
          AND COALESCE(acctupdatetime, acctstarttime) < NOW() - INTERVAL ? MINUTE`,
      [minutes],
    );
  } catch {
    /* diamkan: bukan error fatal untuk tampilan panel */
  }
}

export async function listSessions(): Promise<RadiusSession[]> {
  await closeStaleSessions();
  return query<RadiusSession>(
    `SELECT radacctid, username, nasipaddress, framedipaddress, callingstationid,
            ${utc("acctstarttime")} AS acctstarttime,
            acctsessiontime, acctinputoctets, acctoutputoctets
       FROM radacct WHERE acctstoptime IS NULL ORDER BY acctstarttime DESC LIMIT 500`,
  );
}


export type RadiusReport = {
  daily: { date: string; total: number; count: number }[];
  monthly: { month: string; total: number; count: number }[];
  perPlan: { plan: string; service: string; total: number; count: number }[];
  /** Rincian paket yang terjual pada setiap tanggal */
  dailyPlans: { date: string; plan: string; service: string; total: number; count: number }[];
  todayRevenue: number;
  todayCount: number;
  monthRevenue: number;
  monthCount: number;
  totalRevenue: number;
  totalUsers: number;
  used: number;
  unsold: number;
  online: number;
  /** Pesan bila agregasi gagal dibaca dari database. */
  error?: string;
};

export async function report(): Promise<RadiusReport> {
  await ensurePaidColumn();
  await ensureCostColumn();
  // Agregasi dilakukan di JavaScript dari timestamp UTC. Ini menghindari
  // perbedaan perilaku DATE/INTERVAL antara versi MySQL dan MariaDB yang dapat
  // membuat seluruh laporan gagal lalu tampil sebagai angka nol.
  const offsetMenit = Number(process.env["RADIUS_TZ_OFFSET_MINUTES"] ?? 420);
  type ReportRow = {
    paid: number;
    cost_price: number;
    price: number;
    plan: string | null;
    service: string | null;
    created_at: string;
    first_login: string | null;
  };
  const sqlLengkap = `SELECT v.paid, COALESCE(p.cost_price, 0) AS cost_price, COALESCE(v.price, 0) AS price, v.plan AS plan, v.service AS service,
            ${utc("v.created_at")} AS created_at,
            ${utc("COALESCE(v.first_login, (SELECT MIN(a.acctstarttime) FROM radacct a WHERE a.username = v.username AND a.acctstarttime >= v.created_at))")} AS first_login
       FROM billing_voucher v
       LEFT JOIN billing_plan p ON p.name = v.plan`;
  // Versi sederhana dipakai bila subquery radacct gagal (mis. tabel radacct
  // besar/berbeda versi) agar laporan tetap terbaca, tidak nol semua.
  const sqlSederhana = `SELECT v.paid, COALESCE(p.cost_price, 0) AS cost_price, COALESCE(v.price, 0) AS price, v.plan AS plan, v.service AS service,
            ${utc("v.created_at")} AS created_at,
            ${utc("v.first_login")} AS first_login
       FROM billing_voucher v
       LEFT JOIN billing_plan p ON p.name = v.plan`;
  let pesanError = "";
  let rows: ReportRow[] = [];
  try {
    rows = await query<ReportRow>(sqlLengkap);
  } catch (e) {
    pesanError = e instanceof Error ? e.message : String(e);
    rows = await query<ReportRow>(sqlSederhana);
  }

  const localDateKey = (iso: string) => {
    const time = new Date(iso).getTime();
    if (Number.isNaN(time)) return "";
    return new Date(time + offsetMenit * 60_000).toISOString().slice(0, 10);
  };
  const nowKey = localDateKey(new Date().toISOString());
  const monthKey = nowKey.slice(0, 7);
  const dailyMap = new Map<string, { total: number; count: number }>();
  const monthlyMap = new Map<string, { total: number; count: number }>();
  const planMap = new Map<string, { total: number; count: number }>();
  const dailyPlanMap = new Map<string, { total: number; count: number }>();
  const serviceOfPlan = new Map<string, string>();
  let totalRevenue = 0;
  let used = 0;

  for (const row of rows) {
    if (row.first_login) used += 1;
    // Voucher yang sudah dipakai dicatat sebagai pendapatan pada tanggal login
    // pertama. Untuk voucher Paid yang belum pernah dipakai, tetap gunakan
    // tanggal pembuatannya agar penjualan langsung masih masuk laporan.
    const saleTime = row.first_login ?? (Number(row.paid) === 1 ? row.created_at : null);
    if (!saleTime) continue;
    const date = localDateKey(saleTime);
    if (!date) continue;
    // Harga modal paket dipakai bila diisi; bila 0 gunakan harga voucher agar
    // pendapatan tidak selalu tampil nol.
    const amount = Number(row.cost_price) || Number(row.price) || 0;
    const day = dailyMap.get(date) ?? { total: 0, count: 0 };
    dailyMap.set(date, { total: day.total + amount, count: day.count + 1 });
    const planKey = row.plan || "default";
    if (!serviceOfPlan.has(planKey)) serviceOfPlan.set(planKey, row.service || "hotspot");
    const planValue = planMap.get(planKey) ?? { total: 0, count: 0 };
    planMap.set(planKey, { total: planValue.total + amount, count: planValue.count + 1 });
    const dpKey = `${date}\u0000${planKey}`;
    const dpValue = dailyPlanMap.get(dpKey) ?? { total: 0, count: 0 };
    dailyPlanMap.set(dpKey, { total: dpValue.total + amount, count: dpValue.count + 1 });
    const month = date.slice(0, 7);
    const monthlyValue = monthlyMap.get(month) ?? { total: 0, count: 0 };
    monthlyMap.set(month, {
      total: monthlyValue.total + amount,
      count: monthlyValue.count + 1,
    });
    totalRevenue += amount;
  }

  const dailyRows = [...dailyMap.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 400)
    .map(([date, value]) => ({ date, ...value }));
  const monthlyRows = [...monthlyMap.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 12)
    .map(([month, value]) => ({ month, ...value }));
  const tanggalTampil = new Set(dailyRows.map((d) => d.date));
  const dailyPlanRows = [...dailyPlanMap.entries()]
    .map(([key, value]) => {
      const [date = "", plan = "default"] = key.split("\u0000");
      return { date, plan, service: serviceOfPlan.get(plan) ?? "hotspot", ...value };
    })
    .filter((r) => tanggalTampil.has(r.date))
    .sort((a, b) => b.date.localeCompare(a.date) || b.total - a.total);

  let online = 0;
  try {
    const on = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM radacct WHERE acctstoptime IS NULL
         AND COALESCE(acctupdatetime, acctstarttime) > NOW() - INTERVAL 10 MINUTE`,
    );
    online = Number(on[0]?.n ?? 0);
  } catch {
    online = 0;
  }
  const hariRow = dailyRows.find((d) => d.date === nowKey);
  const bulanRow = monthlyRows.find((m) => m.month === monthKey);

  return {
    daily: [...dailyRows].reverse(),
    monthly: [...monthlyRows].reverse(),
    perPlan: [...planMap.entries()]
      .map(([plan, value]) => ({ plan, service: serviceOfPlan.get(plan) ?? "hotspot", ...value }))
      .sort((a, b) => b.total - a.total),
    dailyPlans: dailyPlanRows,
    todayRevenue: hariRow?.total ?? 0,
    todayCount: hariRow?.count ?? 0,
    monthRevenue: bulanRow?.total ?? 0,
    monthCount: bulanRow?.count ?? 0,
    totalRevenue,
    totalUsers: rows.length,
    used,
    unsold: Math.max(0, rows.length - used),
    online,
    ...(pesanError ? { error: pesanError } : {}),
  };
}

/* ---------------------------- PEMELIHARAAN ------------------------------ */

type RouterCleanupResult = { routers: number; deleted: number; errors: string[] };

function parseRouterCreds(raw: string | undefined): MtCreds[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    const rows = Array.isArray(value) ? value : [value];
    return rows
      .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
      .map((row) => ({
        host: typeof row["host"] === "string" ? row["host"].trim() : "",
        username: typeof row["username"] === "string" ? row["username"] : "admin",
        password: typeof row["password"] === "string" ? row["password"] : "",
        ...(typeof row["port"] === "number" ? { port: row["port"] } : {}),
        ...(typeof row["useHttps"] === "boolean" ? { useHttps: row["useHttps"] } : {}),
      }))
      .filter((row) => row.host.length > 0);
  } catch {
    return [];
  }
}

/**
 * Hapus voucher expired langsung dari semua router tersimpan. Berjalan di
 * server sehingga tidak bergantung pada browser/panel yang sedang terbuka.
 */
async function cleanupExpiredOnRouters(usernames: string[]): Promise<RouterCleanupResult> {
  const result: RouterCleanupResult = { routers: 0, deleted: 0, errors: [] };
  if (!usernames.length) return result;

  const settings = await getSettings();
  const routers = [
    ...parseRouterCreds(settings["mikrotik.creds"]),
    ...parseRouterCreds(settings["mikrotik.routers"]),
  ];
  const unique = new Map<string, MtCreds>();
  for (const router of routers) {
    const key = `${router.useHttps ? "https" : "http"}://${router.host}:${router.port ?? ""}`;
    unique.set(key, router);
  }
  const wanted = new Set(usernames.map((name) => name.trim().toLowerCase()).filter(Boolean));

  for (const router of unique.values()) {
    result.routers += 1;
    const list = async (path: string) => {
      const response = await callRouterOs(router, path, "GET");
      if (!response.ok) throw new Error(response.error ?? `Gagal membaca ${path}`);
      return (Array.isArray(response.data) ? response.data : []) as Array<
        Record<string, string>
      >;
    };
    const removeMatches = async (
      path: string,
      rows: Array<Record<string, string>>,
      field: string,
    ) => {
      for (const row of rows) {
        const name = row[field]?.trim().toLowerCase();
        const id = row[".id"];
        if (!name || !id || !wanted.has(name)) continue;
        const response = await callRouterOs(router, `${path}/${id}`, "DELETE");
        if (!response.ok) throw new Error(response.error ?? `Gagal menghapus ${row[field]}`);
        result.deleted += 1;
      }
    };

    try {
      const [hotspotActive, pppActive, cookies] = await Promise.all([
        list("/ip/hotspot/active"),
        list("/ppp/active").catch(() => []),
        list("/ip/hotspot/cookie").catch(() => []),
      ]);
      await removeMatches("/ip/hotspot/active", hotspotActive, "user");
      await removeMatches("/ppp/active", pppActive, "name");
      await removeMatches("/ip/hotspot/cookie", cookies, "user");

      const [hotspotUsers, pppSecrets] = await Promise.all([
        list("/ip/hotspot/user"),
        list("/ppp/secret").catch(() => []),
      ]);
      await removeMatches("/ip/hotspot/user", hotspotUsers, "name");
      await removeMatches("/ppp/secret", pppSecrets, "name");
    } catch (error) {
      if (result.errors.length < 10) {
        const message = error instanceof Error ? error.message : "Kesalahan tidak diketahui";
        result.errors.push(`${router.host}: ${message}`);
      }
    }
  }
  return result;
}

/** Cari akun PPPoE di menu PPP → Secrets pada semua MikroTik tersimpan. */
export async function findPppSecret(username: string, password: string) {
  const settings = await getSettings();
  const routers = [
    ...parseRouterCreds(settings["mikrotik.creds"]),
    ...parseRouterCreds(settings["mikrotik.routers"]),
  ];
  const u = username.trim().toLowerCase();
  for (const router of routers) {
    try {
      const res = await callRouterOs(router, "/ppp/secret", "GET");
      if (!res.ok || !Array.isArray(res.data)) continue;
      const row = (res.data as Array<Record<string, string>>).find(
        (r) => (r["name"] ?? "").trim().toLowerCase() === u,
      );
      if (!row) continue;
      if (row["password"] !== password) return null;
      const dis = row["disabled"];
      return {
        username: row["name"] ?? username,
        plan: row["profile"] ?? null,
        disabled: dis === "true" || dis === "yes" ? 1 : 0,
      };
    } catch {
      /* router tidak terjangkau, coba router berikutnya */
    }
  }
  return null;
}

/**
 * Mencatat login pertama dari radacct, menghitung expired, dan menghapus
 * voucher yang sudah habis masa aktifnya.
 */
export async function maintenance(hapusExpired = true) {
  const result = { stamped: 0, expired: 0, purged: 0 };

  // 0) Pastikan tiap paket punya Session-Timeout (paket lama ikut diperbarui)
  await query(
    `INSERT IGNORE INTO radgroupreply (groupname, attribute, op, value)
       SELECT name, 'Session-Timeout', ':=', validity_seconds
         FROM billing_plan WHERE validity_seconds > 0
          AND name NOT IN (SELECT groupname FROM radgroupreply WHERE attribute = 'Session-Timeout')`,
  );

  // 0b) Tutup sesi "nyangkut" (router restart / stop hilang) supaya status
  //     online tidak salah tampil selamanya.
  await query(
    `UPDATE radacct
        SET acctstoptime = COALESCE(acctupdatetime, acctstarttime),
            acctterminatecause = COALESCE(NULLIF(acctterminatecause,''), 'Stale-Session')
      WHERE acctstoptime IS NULL
        AND COALESCE(acctupdatetime, acctstarttime) < NOW() - INTERVAL 15 MINUTE`,
  );

  // 1) Catat login pertama + hitung expired (perhitungan penuh di sisi MySQL
  //    supaya tidak ada selisih zona waktu antara panel dan FreeRADIUS).
  //    Termasuk backfill voucher lama yang sudah punya login pertama tapi
  //    expired-nya masih kosong.
  const belum = await query<{
    username: string;
    first: string | null;
    exp: string | null;
  }>(
    `SELECT v.username,
            COALESCE(v.first_login,
              (SELECT MIN(a.acctstarttime) FROM radacct a
                WHERE a.username = v.username AND a.acctstarttime >= v.created_at)) AS first,
            DATE_ADD(
              COALESCE(v.first_login,
                (SELECT MIN(a.acctstarttime) FROM radacct a
                  WHERE a.username = v.username AND a.acctstarttime >= v.created_at)),
              INTERVAL p.validity_seconds SECOND
            ) AS exp
       FROM billing_voucher v
       JOIN billing_plan p ON p.name = v.plan
      WHERE p.validity_seconds > 0
        AND (v.first_login IS NULL OR v.expires_at IS NULL)`,
  );

  for (const r of belum) {
    if (!r.first || !r.exp) continue;
    await query("UPDATE billing_voucher SET first_login = ?, expires_at = ? WHERE username = ?", [
      r.first,
      r.exp,
      r.username,
    ]);
    // Atribut Expiration ditolak FreeRADIUS setelah tanggal ini
    await query(
      "DELETE FROM radcheck WHERE username = ? AND attribute IN ('Expiration','Session-Timeout')",
      [r.username],
    );
    await query(
      "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Expiration', ':=', ?)",
      [r.username, radiusDate(r.exp.replace(" ", "T"))],
    );
    result.stamped += 1;
  }

  // 1b) Voucher tanpa masa aktif di paket: tetap catat login pertama saja.
  await query(
    `UPDATE billing_voucher v
        SET v.first_login = (SELECT MIN(a.acctstarttime) FROM radacct a
                              WHERE a.username = v.username AND a.acctstarttime >= v.created_at)
      WHERE v.first_login IS NULL
        AND EXISTS (SELECT 1 FROM radacct a
                     WHERE a.username = v.username AND a.acctstarttime >= v.created_at)`,
  );

  // 1c) Voucher UNPAID yang sudah login -> otomatis jadi PAID (sudah terjual)
  await ensurePaidColumn();
  await query(
    `UPDATE billing_voucher v
        SET v.paid = 1
      WHERE v.paid = 0
        AND (v.first_login IS NOT NULL
             OR EXISTS (SELECT 1 FROM radacct a
                         WHERE a.username = v.username AND a.acctstarttime >= v.created_at))`,
  );

  // 1d) Perbaiki stempel salah: login pertama tidak mungkin lebih awal dari
  //     voucher dibuat (biasanya sisa data radacct dari username lama).
  //     Dikosongkan agar dihitung ulang dari sesi yang benar.
  await query(
    `UPDATE billing_voucher
        SET first_login = NULL, expires_at = NULL
      WHERE first_login IS NOT NULL AND first_login < created_at`,
  );

  // 2) Perbarui sisa waktu sesi user aktif agar router memutus tepat waktu
  const aktif = await query<{ username: string; sisa: number }>(
    `SELECT username, GREATEST(TIMESTAMPDIFF(SECOND, NOW(), expires_at), 0) AS sisa
       FROM billing_voucher
      WHERE first_login IS NOT NULL AND expires_at IS NOT NULL AND expires_at > NOW()`,
  );
  for (const a of aktif) {
    await query("DELETE FROM radreply WHERE username = ? AND attribute = 'Session-Timeout'", [
      a.username,
    ]);
    await query(
      "INSERT INTO radreply (username, attribute, op, value) VALUES (?, 'Session-Timeout', ':=', ?)",
      [a.username, String(Math.max(60, Number(a.sisa)))],
    );
  }

  // 2b) PERBAIKAN OTOMATIS: user yang masa aktifnya masih ada tetapi datanya
  //     di FreeRADIUS hilang/kadaluarsa (mis. pernah kena blokir expired lalu
  //     masa aktifnya dihitung ulang) -> password, tanggal expired, dan grup
  //     paket dipulihkan supaya bisa login kembali.
  await ensureDisabledColumn();
  const pulih = await query<{
    username: string;
    password: string;
    plan: string;
    exp: string | null;
  }>(
    `SELECT v.username, v.password, v.plan, v.expires_at AS exp
       FROM billing_voucher v
      WHERE COALESCE(v.disabled, 0) = 0
        AND (v.expires_at IS NULL OR v.expires_at > NOW())
        AND (
          NOT EXISTS (SELECT 1 FROM radcheck c
                       WHERE c.username = v.username
                         AND c.attribute = 'Cleartext-Password'
                         AND c.value = v.password)
          OR NOT EXISTS (SELECT 1 FROM radusergroup g
                          WHERE g.username = v.username AND g.groupname = v.plan)
          OR EXISTS (SELECT 1 FROM radcheck e
                      WHERE e.username = v.username
                        AND e.attribute = 'Expiration'
                        AND (STR_TO_DATE(e.value, '%d %b %Y %H:%i:%s') IS NULL
                             OR STR_TO_DATE(e.value, '%d %b %Y %H:%i:%s')
                                < DATE_SUB(v.expires_at, INTERVAL 60 SECOND)))
        )`,

  );
  for (const r of pulih) {
    await query(
      "DELETE FROM radcheck WHERE username = ? AND attribute IN ('Cleartext-Password','Expiration')",
      [r.username],
    );
    await query(
      "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Cleartext-Password', ':=', ?)",
      [r.username, r.password],
    );
    if (r.exp) {
      await query(
        "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Expiration', ':=', ?)",
        [r.username, radiusDate(String(r.exp).replace(" ", "T"))],
      );
    }
    await query("DELETE FROM radusergroup WHERE username = ?", [r.username]);
    await query("INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)", [
      r.username,
      r.plan,
    ]);
    result.stamped += 1;
  }


  // 3) Voucher habis masa aktif -> diblokir (data tetap tersimpan)
  const habis = await query<{ username: string }>(
    "SELECT username FROM billing_voucher WHERE expires_at IS NOT NULL AND expires_at <= NOW()",
  );
  if (habis.length) {
    const marks = habis.map(() => "?").join(",");
    const names = habis.map((h) => h.username);
    await query(
      `DELETE FROM radcheck WHERE attribute = 'Cleartext-Password' AND username IN (${marks})`,
      names,
    );
  }
  result.expired = habis.length;

  // Jangan bergantung pada useEffect di browser: proses server membersihkan
  // sesi, cookie, hotspot user, dan PPP secret di semua router tersimpan.
  if (habis.length) {
    await cleanupExpiredOnRouters(habis.map((row) => row.username)).catch(() => undefined);
  }

  // 4) Bersihkan otomatis voucher yang sudah expired lebih dari 2 bulan
  if (hapusExpired) {
    const lama = await query<{ username: string }>(
      "SELECT username FROM billing_voucher WHERE expires_at IS NOT NULL AND expires_at <= NOW() - INTERVAL 2 MONTH",
    );
    if (lama.length) await deleteUsers(lama.map((l) => l.username));
    result.purged = lama.length;
  }

  // 5) Tagihan otomatis H-1 untuk paket masa aktif 30 hari (bila diaktifkan)
  try {
    const { generateInvoices } = await import("./invoice.server");
    await generateInvoices();
  } catch {
    /* tagihan otomatis nonaktif / tabel belum siap */
  }
  return result;
}

/** Hapus semua voucher yang sudah expired (manual dari menu). */
export async function deleteExpiredUsers() {
  const rows = await query<{ username: string }>(
    "SELECT username FROM billing_voucher WHERE expires_at IS NOT NULL AND expires_at <= NOW()",
  );
  if (!rows.length) return { deleted: 0, usernames: [] as string[] };
  const usernames = rows.map((r) => r.username);
  const res = await deleteUsers(usernames);
  // usernames dikembalikan supaya UI bisa menghapusnya juga di MikroTik.
  return { ...res, usernames };
}

/**
 * Aktifkan kembali voucher expired: masa aktif dihitung ulang dari login
 * berikutnya (first_login & expires_at dikosongkan, password dipulihkan).
 */
export async function reactivateUsers(usernames: string[]) {
  if (!usernames.length) return { reactivated: 0 };
  const marks = usernames.map(() => "?").join(",");
  const rows = await query<{ username: string; password: string; plan: string }>(
    `SELECT username, password, plan FROM billing_voucher WHERE username IN (${marks})`,
    usernames,
  );
  for (const r of rows) {
    await query(
      "UPDATE billing_voucher SET first_login = NULL, expires_at = NULL WHERE username = ?",
      [r.username],
    );
    await query(
      "DELETE FROM radcheck WHERE username = ? AND attribute IN ('Cleartext-Password','Expiration','Session-Timeout')",
      [r.username],
    );
    await query(
      "INSERT INTO radcheck (username, attribute, op, value) VALUES (?, 'Cleartext-Password', ':=', ?)",
      [r.username, r.password],
    );
    await query("DELETE FROM radreply WHERE username = ? AND attribute = 'Session-Timeout'", [
      r.username,
    ]);
    await query("DELETE FROM radusergroup WHERE username = ?", [r.username]);
    await query("INSERT INTO radusergroup (username, groupname, priority) VALUES (?, ?, 1)", [
      r.username,
      r.plan,
    ]);
  }
  return { reactivated: rows.length };
}

/**
 * Loop pemeliharaan di sisi server (tidak bergantung pada browser yang terbuka),
 * berjalan tiap 60 detik selama panel hidup.
 */
let timer: ReturnType<typeof setInterval> | null = null;
export function startAutoMaintenance(hapusExpired = true) {
  if (timer) return;
  timer = setInterval(() => {
    maintenance(hapusExpired).catch(() => {});
  }, 60_000);
  maintenance(hapusExpired).catch(() => {});
}

/** Daftar user yang sedang online + sudah expired (untuk diputus dari router). */
export async function expiredOnline(): Promise<string[]> {
  const rows = await query<{ username: string }>(
    `SELECT DISTINCT v.username FROM billing_voucher v
       JOIN radacct a ON a.username = v.username AND a.acctstoptime IS NULL
      WHERE v.expires_at IS NOT NULL AND v.expires_at <= NOW()`,
  );
  return rows.map((r) => r.username);
}

/**
 * Semua voucher yang sudah expired (data tetap tersimpan di billing).
 * Dipakai untuk menghapus user/secret-nya di MikroTik saja.
 */
export async function expiredUsernames(): Promise<string[]> {
  const rows = await query<{ username: string }>(
    "SELECT username FROM billing_voucher WHERE expires_at IS NOT NULL AND expires_at <= NOW() LIMIT 1000",
  );
  return rows.map((r) => r.username);
}

/**
 * MODE HYBRID: voucher yang login lewat user lokal MikroTik tidak pernah
 * tercatat di radacct, sehingga billing tidak tahu voucher sudah dipakai.
 * Fungsi ini mencatat login pertama (dari uptime di router) + menghitung
 * masa aktif & menandai voucher sebagai terjual.
 */
export async function stampRouterLogins(
  items: Array<{ username: string; uptimeSeconds?: number }>,
) {
  if (!items.length) return { stamped: 0 };
  await ensurePaidColumn();
  let stamped = 0;
  for (const it of items) {
    const rows = await query<{ username: string; validity: number }>(
      `SELECT v.username, COALESCE(p.validity_seconds, 0) AS validity
         FROM billing_voucher v LEFT JOIN billing_plan p ON p.name = v.plan
        WHERE v.username = ? AND v.first_login IS NULL LIMIT 1`,
      [it.username],
    );
    const row = rows[0];
    if (!row) continue;
    const lalu = Math.max(0, Math.floor(Number(it.uptimeSeconds ?? 0)));
    const validity = Number(row.validity ?? 0);
    if (validity > 0) {
      await query(
        `UPDATE billing_voucher
            SET first_login = GREATEST(created_at, DATE_SUB(NOW(), INTERVAL ? SECOND)),
                expires_at = DATE_ADD(GREATEST(created_at, DATE_SUB(NOW(), INTERVAL ? SECOND)), INTERVAL ? SECOND),
                paid = 1
          WHERE username = ?`,
        [lalu, lalu, validity, it.username],
      );
    } else {
      await query(
        `UPDATE billing_voucher
            SET first_login = GREATEST(created_at, DATE_SUB(NOW(), INTERVAL ? SECOND)), paid = 1
          WHERE username = ?`,
        [lalu, it.username],
      );
    }
    stamped += 1;
  }
  return { stamped };
}

/* --------------------------------- NAS ---------------------------------- */

let nasTzReady = false;
/** Menambahkan kolom timezone pada tabel nas bila belum ada. */
async function ensureNasTimezone() {
  if (nasTzReady) return;
  try {
    await query("ALTER TABLE nas ADD COLUMN timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Jakarta'");
  } catch {
    /* kolom sudah ada */
  }
  nasTzReady = true;
}

export async function listNas(): Promise<import("./radius-types").RadiusNas[]> {
  await ensureNasTimezone();
  return query(
    "SELECT id, nasname, shortname, type, ports, secret, description, timezone FROM nas ORDER BY nasname",
  );
}

/**
 * FreeRADIUS membaca daftar client (NAS) sekali saat start. Setelah NAS
 * ditambah / diubah / dihapus, daftar itu harus dimuat ulang supaya SEMUA NAS
 * (2, 3, dst) bisa aktif bersamaan dengan secret masing-masing.
 */
export async function reloadRadiusClients(): Promise<{ ok: boolean; error?: string }> {
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    await exec("sudo", ["-n", "systemctl", "reload-or-restart", "freeradius"], { timeout: 20000 });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "gagal reload freeradius" };
  }
}

export async function saveNas(n: {
  id?: number;
  nasname: string;
  shortname: string;
  secret: string;
  description: string;
  timezone?: string;
}) {
  await ensureNasTimezone();
  const tz = n.timezone?.trim() || "Asia/Jakarta";
  if (n.id) {
    await query(
      "UPDATE nas SET nasname=?, shortname=?, secret=?, description=?, timezone=? WHERE id=?",
      [n.nasname, n.shortname, n.secret, n.description, tz, n.id],
    );
  } else {
    await query(
      `INSERT INTO nas (nasname, shortname, type, ports, secret, description, timezone)
       VALUES (?,?,'mikrotik',1812,?,?,?)`,
      [n.nasname, n.shortname, n.secret, n.description, tz],
    );
  }
  const reload = await reloadRadiusClients();
  return { ok: true, reloaded: reload.ok, reloadError: reload.error ?? null };
}

export async function deleteNas(id: number) {
  await query("DELETE FROM nas WHERE id = ?", [id]);
  const reload = await reloadRadiusClients();
  return { ok: true, reloaded: reload.ok, reloadError: reload.error ?? null };
}

/* --------------------------- PENGATURAN GLOBAL --------------------------- */
/**
 * Pengaturan (kredensial router, dsb.) disimpan di database server, bukan di
 * browser, sehingga panel yang dibuka dari jaringan luar / perangkat lain
 * tetap memakai konfigurasi yang sama.
 */
let settingReady = false;
async function ensureSettingTable() {
  if (settingReady) return;
  await query(
    `CREATE TABLE IF NOT EXISTS billing_setting (
       skey VARCHAR(64) NOT NULL PRIMARY KEY,
       svalue LONGTEXT NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  );
  // Tabel lama memakai TEXT (maks 64 KB) sehingga template voucher panjang
  // gagal disimpan ("Data too long for column 'svalue'"). Naikkan ke LONGTEXT.
  try {
    await query("ALTER TABLE billing_setting MODIFY svalue LONGTEXT NOT NULL");
  } catch {
    /* kolom sudah LONGTEXT atau tidak ada izin ALTER */
  }
  settingReady = true;
}


export async function getSettings(): Promise<Record<string, string>> {
  await ensureSettingTable();
  const rows = await query<{ skey: string; svalue: string }>(
    "SELECT skey, svalue FROM billing_setting",
  );
  const out: Record<string, string> = {};
  for (const r of rows) out[r.skey] = r.svalue;
  return out;
}

export async function saveSettings(entries: Record<string, string>) {
  await ensureSettingTable();
  for (const [k, v] of Object.entries(entries)) {
    await query(
      "INSERT INTO billing_setting (skey, svalue) VALUES (?,?) ON DUPLICATE KEY UPDATE svalue = VALUES(svalue)",
      [k, v],
    );
  }
  return { ok: true as const };
}
