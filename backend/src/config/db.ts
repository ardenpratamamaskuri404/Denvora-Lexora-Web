/**
 * @module config/db
 * @description Konfigurasi connection pool MySQL menggunakan mysql2/promise.
 */

import mysql, { type RowDataPacket } from 'mysql2/promise';
import { env } from './env';

export const pool = mysql.createPool({
  host: env.db.host,
  port: env.db.port,
  user: env.db.user,
  password: env.db.password,
  database: env.db.database,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  dateStrings: true,
});

const DEFAULT_BOOK_META: Array<[string, string, string]> = [
  ['BK-001', '/uploads/covers/bk-001.jpg', 'Buku ini merupakan penggabungan dari dua buah buku terdahulu: Algoritma dan Pemrograman dalam Bahasa Pascal dan C (Buku 1) dan Buku 2 agar materi algoritma dan struktur data tersusun utuh dalam satu jilid.'],
  ['BK-002', '/uploads/covers/bk-002.jpg', 'Laskar Pelangi adalah ramuan pengalaman dan imajinasi yang menarik, yang menjawab inti pertanyaan kita tentang hubungan-hubungan antara gagasan sederhana, kendala, dan kualitas pendidikan.'],
  ['BK-003', '/uploads/covers/bk-003.jpg', 'You are reading this book for two reasons. First, you are a programmer. Second, you want to be a better programmer. Good. We need better programmers.'],
  ['BK-004', '/uploads/covers/bk-004.jpg', 'Bumi Manusia adalah buku pertama dari Tetralogi Buru karya Pramoedya Ananta Toer yang pertama kali diterbitkan oleh Hasta Mitra pada tahun 1980.'],
  ['BK-005', '/uploads/covers/bk-005.jpg', 'Renowned for its interactive focus on conceptual understanding, its superlative problem-solving instruction, and emphasis on reasoning skills, Fundamentals of Physics is an industry-leading resource in physics teaching.'],
  ['BK-006', '/uploads/covers/bk-006.jpg', 'Recognized as the standard general account of Indonesia, M.C. Ricklefs traces Indonesia\'s political, social, and religious history from the emergence of Islamic states around 1200 through the Dutch colonial era, National Revolution, and Reformasi.'],
];

/**
 * Memastikan kolom tambahan buku (`description`, `cover_url`) tersedia pada skema DB aktif.
 */
export async function ensureBooksMetadataColumns(): Promise<void> {
  const [cols] = await pool.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'books'`,
    [env.db.database]
  );
  const names = new Set(cols.map((c) => String(c.COLUMN_NAME)));
  if (!names.has('description')) {
    await pool.query('ALTER TABLE books ADD COLUMN description TEXT NULL AFTER shelf_location');
  }
  if (!names.has('cover_url')) {
    await pool.query('ALTER TABLE books ADD COLUMN cover_url VARCHAR(255) NULL AFTER description');
  }
  for (const [code, cover, desc] of DEFAULT_BOOK_META) {
    await pool.execute(
      `UPDATE books
       SET cover_url = CASE
             WHEN cover_url IS NULL OR cover_url LIKE '/covers/bk-00%.svg' THEN ?
             ELSE cover_url
           END,
           description = COALESCE(description, ?)
       WHERE book_code = ?`,
      [cover, desc, code]
    );
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_notification_states (
      user_id INT UNSIGNED NOT NULL,
      notif_key VARCHAR(80) NOT NULL,
      is_read TINYINT(1) NOT NULL DEFAULT 0,
      is_deleted TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, notif_key),
      CONSTRAINT fk_notif_user
        FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

/**
 * Menguji koneksi ke database MySQL.
 * @returns True jika koneksi aktif.
 */
export async function checkConnection(): Promise<boolean> {
  const connection = await pool.getConnection();
  try {
    await connection.ping();
    return true;
  } finally {
    connection.release();
  }
}
