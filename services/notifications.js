export async function notify(conn, userId, title, message, link = null) {
  if (!userId) return;
  await conn.query('INSERT INTO notifications (user_id, title, message, link) VALUES (?,?,?,?)', [
    userId, title.slice(0, 120), message.slice(0, 500), link,
  ]);
}

export async function notifyRole(conn, role, title, message, link = null) {
  const [users] = await conn.query('SELECT id FROM users WHERE role = ? AND is_active = 1', [role]);
  for (const u of users) await notify(conn, u.id, title, message, link);
}
