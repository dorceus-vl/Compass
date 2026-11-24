// Kelly's door into this app (Kelly-App K5). The same file lives in every Knocturn app that Kelly writes to.
// Kelly-Cloud calls it over a Cloudflare service binding with `Authorization: Bearer <KELLY_SERVICE_KEY>`.
// Every write is logged in `kelly_log` with the inverse request, so `POST <mount>/undo/:id` puts it back.
// ponytail: one shared bearer key per app instead of a Knocturn ID service account; move to ID tokens if more than Kelly needs this door.
import { Hono, type Context, type MiddlewareHandler } from 'hono';

export type KellyBindings = { DB: D1Database; KELLY_SERVICE_KEY?: string };
type Undo = { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown };

async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
}

/** Refuses every request without the app's Kelly key. No key set = the door is closed. */
export function kellyAuth(keyName = 'KELLY_SERVICE_KEY'): MiddlewareHandler {
  return async (c, next) => {
    const key = (c.env as Record<string, unknown>)[keyName];
    const got = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (typeof key !== 'string' || key.length < 32 || !got || !(await sameSecret(got, key))) return c.json({ error: 'unauthorized' }, 401);
    await next();
  };
}

/** Records one Kelly write and how to reverse it. Call after the write succeeded. Returns the log id. */
export async function logWrite(c: Context, action: string, target: string, undo: Undo | null): Promise<string> {
  const id = crypto.randomUUID();
  await (c.env as KellyBindings).DB.prepare('INSERT INTO kelly_log (id, at, action, target, undo) VALUES (?, ?, ?, ?, ?)')
    .bind(id, new Date().toISOString(), action, target, undo ? JSON.stringify(undo) : null).run();
  return id;
}

/** Adds GET /log and POST /undo/:id to a router. `router` must already sit behind kellyAuth. */
export function kellyLogRoutes(router: Hono<any>): void {
  router.get('/log', async (c) => {
    const { results } = await (c.env as KellyBindings).DB.prepare(
      'SELECT id, at, action, target, undo IS NOT NULL AS undoable, undone_at FROM kelly_log ORDER BY at DESC LIMIT 50').all();
    return c.json({ log: results });
  });
  router.post('/undo/:id', async (c) => {
    const db = (c.env as KellyBindings).DB;
    const row = await db.prepare('SELECT undo, undone_at FROM kelly_log WHERE id = ?').bind(c.req.param('id')).first<{ undo: string | null; undone_at: string | null }>();
    if (!row) return c.json({ error: 'not_found' }, 404);
    if (!row.undo) return c.json({ error: 'not_undoable' }, 409);
    // Claim the row first so two undo calls cannot both replay it.
    const claim = await db.prepare('UPDATE kelly_log SET undone_at = ? WHERE id = ? AND undone_at IS NULL').bind(new Date().toISOString(), c.req.param('id')).run();
    if (!claim.meta.changes) return c.json({ error: 'already_undone' }, 409);
    const u = JSON.parse(row.undo) as Undo;
    const res = await router.request(u.path, {
      method: u.method,
      headers: { authorization: c.req.header('authorization') ?? '', 'content-type': 'application/json' },
      body: u.body === undefined ? undefined : JSON.stringify(u.body),
    }, c.env);
    if (!res.ok) {
      await db.prepare('UPDATE kelly_log SET undone_at = NULL WHERE id = ?').bind(c.req.param('id')).run();
      return c.json({ error: 'undo_failed', status: res.status }, 502);
    }
    return c.json({ ok: true, undone: c.req.param('id') });
  });
}

// Migration every app adds (next free number):
// CREATE TABLE kelly_log (id TEXT PRIMARY KEY, at TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, undo TEXT, undone_at TEXT);
// CREATE INDEX kelly_log_at ON kelly_log (at DESC);
