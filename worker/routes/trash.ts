import { Hono } from 'hono';
import type { Env, Variables } from '../types.ts';
import type { Task, Project, Milestone } from '../../shared/types.ts';
import { open, openAll } from '../lib/enc.ts';
import { now, audit } from '../lib/db.ts';
import { requireStepUp } from '../lib/step-up.ts';
import { remove } from '../lib/vectors.ts';
import { MAX_BASELINES } from '../../shared/baseline.ts';
import { MAX_STAKEHOLDERS } from '../../shared/stakeholders.ts';
import { MAX_PROGRAMS } from '../../shared/program.ts';
import { MAX_RUNNING } from '../../shared/time.ts';
import { MAX_KRS } from '../../shared/goals.ts';

const trash = new Hono<{ Bindings: Env; Variables: Variables }>();
const TABLES = { tasks: 'tasks', projects: 'projects', milestones: 'milestones', raid_items: 'raid_items', change_requests: 'change_requests', decisions: 'decisions', lessons: 'lessons', documents: 'documents', ai_threads: 'ai_threads', knowledge_collections: 'knowledge_collections', knowledge_items: 'knowledge_items', templates: 'templates', baselines: 'baselines', stakeholders: 'stakeholders', programs: 'programs', time_entries: 'time_entries', goals: 'goals', key_results: 'key_results' } as const;
// Phase 3 rows show "name · project": the list query joins the project (name, enc_v) and this opens it.
const PM_TABLES = ['raid_items', 'change_requests', 'decisions', 'lessons', 'documents', 'ai_threads'] as const;
const TRASH_DAYS = 30, AUDIT_DAYS = 90, SESSION_DAYS = 30;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

trash.get('/', async (c) => {
  const t = await c.env.DB.prepare('SELECT * FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all<Task>();
  const p = await c.env.DB.prepare('SELECT * FROM projects WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all<Project>();
  const m = await c.env.DB.prepare('SELECT * FROM milestones WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all<Milestone>();
  const pm: Record<string, unknown[]> = {};
  for (const table of PM_TABLES) {
    const rows = await c.env.DB.prepare(`SELECT x.*, p.name AS project_name, p.enc_v AS project_enc_v FROM ${table} x LEFT JOIN projects p ON p.id = x.project_id WHERE x.deleted_at IS NOT NULL ORDER BY x.deleted_at DESC`)
      .all<{ project_name: string | null; project_enc_v: number; enc_v: number }>();
    pm[table] = await Promise.all((await openAll(c.env, table, rows.results)).map(async (r) => {
      const { project_enc_v, ...row } = r;
      return { ...row, project_name: row.project_name === null ? null : (await open(c.env, 'projects', { name: row.project_name, enc_v: project_enc_v })).name };
    }));
  }
  // Knowledge: a collection by name, an item by title and its collection's name (both sealed for work).
  const kc = await c.env.DB.prepare('SELECT * FROM knowledge_collections WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all<{ enc_v: number }>();
  const ki = await c.env.DB.prepare('SELECT x.*, k.name AS collection_name, k.enc_v AS collection_enc_v FROM knowledge_items x JOIN knowledge_collections k ON k.id = x.collection_id WHERE x.deleted_at IS NOT NULL ORDER BY x.deleted_at DESC')
    .all<{ collection_name: string; collection_enc_v: number; enc_v: number }>();
  pm.knowledge_collections = await openAll(c.env, 'knowledge_collections', kc.results);
  pm.knowledge_items = await Promise.all((await openAll(c.env, 'knowledge_items', ki.results)).map(async ({ collection_enc_v, ...r }) => ({ ...r, collection_name: (await open(c.env, 'knowledge_collections', { name: r.collection_name, enc_v: collection_enc_v })).name })));
  // v2.1: a deleted template, by name only (the body never leaves the server).
  const tp = await c.env.DB.prepare('SELECT id, name, kind, scope, deleted_at, enc_v FROM templates WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all<{ enc_v: number }>();
  pm.templates = await openAll(c.env, 'templates', tp.results);
  // v2.2: a deleted baseline, by name and project (the snapshot never leaves the server).
  const bl = await c.env.DB.prepare('SELECT x.id, x.project_id, x.name, x.task_count, x.milestone_count, x.taken_at, x.deleted_at, x.enc_v, p.name AS project_name, p.enc_v AS project_enc_v FROM baselines x LEFT JOIN projects p ON p.id = x.project_id WHERE x.deleted_at IS NOT NULL ORDER BY x.deleted_at DESC')
    .all<{ project_name: string | null; project_enc_v: number; enc_v: number }>();
  pm.baselines = await Promise.all((await openAll(c.env, 'baselines', bl.results)).map(async ({ project_enc_v, ...r }) => ({ ...r, project_name: r.project_name === null ? null : (await open(c.env, 'projects', { name: r.project_name, enc_v: project_enc_v })).name })));
  // v2.2: a deleted stakeholder, by name and project (notes and the rest stay on the server).
  const sh = await c.env.DB.prepare('SELECT x.id, x.project_id, x.name, x.role, x.deleted_at, x.enc_v, p.name AS project_name, p.enc_v AS project_enc_v FROM stakeholders x LEFT JOIN projects p ON p.id = x.project_id WHERE x.deleted_at IS NOT NULL ORDER BY x.deleted_at DESC')
    .all<{ project_name: string | null; project_enc_v: number; enc_v: number }>();
  pm.stakeholders = await Promise.all((await openAll(c.env, 'stakeholders', sh.results)).map(async ({ project_enc_v, ...r }) => ({ ...r, project_name: r.project_name === null ? null : (await open(c.env, 'projects', { name: r.project_name, enc_v: project_enc_v })).name })));
  // v2.4: a deleted program, by name and kind (notes and the RAG reason stay on the server).
  const pg = await c.env.DB.prepare('SELECT id, kind, name, deleted_at, enc_v FROM programs WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all<{ enc_v: number }>();
  pm.programs = await openAll(c.env, 'programs', pg.results);
  // v2.5: a deleted time entry, by its times and its task's title or project's name (opened); never the note.
  const te = await c.env.DB.prepare(`SELECT x.id, x.task_id, x.project_id, x.started_at, x.ended_at, x.deleted_at, t.title AS task_title, t.enc_v AS task_enc_v, p.name AS project_name, p.enc_v AS project_enc_v
    FROM time_entries x LEFT JOIN tasks t ON t.id = x.task_id LEFT JOIN projects p ON p.id = x.project_id WHERE x.deleted_at IS NOT NULL ORDER BY x.deleted_at DESC`)
    .all<{ id: string; task_id: string | null; project_id: string | null; started_at: string; ended_at: string | null; deleted_at: string; task_title: string | null; task_enc_v: number; project_name: string | null; project_enc_v: number }>();
  pm.time_entries = await Promise.all(te.results.map(async ({ task_title, task_enc_v, project_name, project_enc_v, ...r }) => ({
    ...r, label: task_title !== null ? (await open(c.env, 'tasks', { title: task_title, enc_v: task_enc_v })).title : project_name === null ? null : (await open(c.env, 'projects', { name: project_name, enc_v: project_enc_v })).name,
  })));
  // v2.6 (G2): a deleted goal by title and period; a deleted key result by title and its goal's title. Links and check-ins are not listed: they follow their parent.
  const gl = await c.env.DB.prepare('SELECT id, kind, title, starts_on, ends_on, deleted_at, enc_v FROM goals WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all<{ enc_v: number }>();
  pm.goals = await openAll(c.env, 'goals', gl.results);
  const kr = await c.env.DB.prepare('SELECT x.id, x.goal_id, x.title, x.deleted_at, x.enc_v, g.title AS goal_title, g.enc_v AS goal_enc_v FROM key_results x JOIN goals g ON g.id = x.goal_id WHERE x.deleted_at IS NOT NULL ORDER BY x.deleted_at DESC')
    .all<{ goal_title: string; goal_enc_v: number; enc_v: number }>();
  pm.key_results = await Promise.all((await openAll(c.env, 'key_results', kr.results)).map(async ({ goal_enc_v, ...r }) => ({ ...r, goal_title: (await open(c.env, 'goals', { title: r.goal_title, enc_v: goal_enc_v })).title })));
  return c.json({ tasks: await openAll(c.env, 'tasks', t.results), projects: await openAll(c.env, 'projects', p.results), milestones: await openAll(c.env, 'milestones', m.results), ...pm, purge_after_days: TRASH_DAYS });
});

trash.post('/:table/:id/restore', async (c) => {
  const table = c.req.param('table');
  if (!Object.hasOwn(TABLES, table)) return c.json({ error: 'Not found' }, 404);
  const id = c.req.param('id');
  // A task's source_ref is unique among live tasks: if a newer task took it while this one was in Trash, the restored one lets go of it (restore never fails).
  // v2.2: a project keeps 20 live baselines; a restore past that is refused rather than quietly allowed.
  if (table === 'baselines') {
    const n = await c.env.DB.prepare('SELECT (SELECT COUNT(*) FROM baselines o WHERE o.project_id = b.project_id AND o.deleted_at IS NULL) AS n FROM baselines b WHERE b.id = ?1 AND b.deleted_at IS NOT NULL').bind(id).first<{ n: number }>();
    if (n && n.n >= MAX_BASELINES) return c.json({ error: 'baseline_limit', message: `A project keeps ${MAX_BASELINES} baselines at most` }, 409);
  }
  if (table === 'stakeholders') {
    const n = await c.env.DB.prepare('SELECT (SELECT COUNT(*) FROM stakeholders o WHERE o.project_id = b.project_id AND o.deleted_at IS NULL) AS n FROM stakeholders b WHERE b.id = ?1 AND b.deleted_at IS NOT NULL').bind(id).first<{ n: number }>();
    if (n && n.n >= MAX_STAKEHOLDERS) return c.json({ error: 'stakeholder_limit', message: `A project keeps ${MAX_STAKEHOLDERS} stakeholders at most` }, 409);
  }
  if (table === 'programs') {
    const n = await c.env.DB.prepare('SELECT (SELECT COUNT(*) FROM programs WHERE deleted_at IS NULL) AS n FROM programs b WHERE b.id = ?1 AND b.deleted_at IS NOT NULL').bind(id).first<{ n: number }>();
    if (n && n.n >= MAX_PROGRAMS) return c.json({ error: 'program_limit', message: `Compass keeps ${MAX_PROGRAMS} programs at most` }, 409);
  }
  // v2.5: a running entry comes back only if the timer caps still hold.
  if (table === 'time_entries') {
    const n = await c.env.DB.prepare(`SELECT (SELECT COUNT(*) FROM time_entries WHERE ended_at IS NULL AND deleted_at IS NULL) AS n,
      (SELECT COUNT(*) FROM time_entries o WHERE o.task_id = b.task_id AND o.ended_at IS NULL AND o.deleted_at IS NULL) AS onTask
      FROM time_entries b WHERE b.id = ?1 AND b.deleted_at IS NOT NULL AND b.ended_at IS NULL`).bind(id).first<{ n: number; onTask: number }>();
    if (n && n.onTask > 0) return c.json({ error: 'timer_running', message: 'A timer is already running on that task' }, 409);
    if (n && n.n >= MAX_RUNNING) return c.json({ error: 'timer_limit', message: `${MAX_RUNNING} timers can run at once` }, 409);
  }
  // v2.6 (G5): a key result comes back only under a live goal with room for it.
  if (table === 'key_results') {
    const n = await c.env.DB.prepare(`SELECT (SELECT COUNT(*) FROM key_results o WHERE o.goal_id = b.goal_id AND o.deleted_at IS NULL) AS n,
      (SELECT COUNT(*) FROM goals g WHERE g.id = b.goal_id AND g.deleted_at IS NULL) AS live FROM key_results b WHERE b.id = ?1 AND b.deleted_at IS NOT NULL`).bind(id).first<{ n: number; live: number }>();
    if (n && !n.live) return c.json({ error: 'goal_gone', message: 'Restore its goal first' }, 409);
    if (n && n.n >= MAX_KRS) return c.json({ error: 'kr_limit', message: `A goal keeps ${MAX_KRS} key results at most` }, 409);
  }
  let r;
  try {
    [, r] = await c.env.DB.batch([
      c.env.DB.prepare(table === 'tasks'
        ? `UPDATE tasks SET source_ref = NULL WHERE id = ?1 AND deleted_at IS NOT NULL AND source_ref IS NOT NULL AND EXISTS (SELECT 1 FROM tasks o WHERE o.source_ref = tasks.source_ref AND o.deleted_at IS NULL AND o.id != tasks.id)`
        : 'SELECT ?1').bind(id),
      c.env.DB.prepare(`UPDATE ${table} SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2 AND deleted_at IS NOT NULL`).bind(now(), id),
    ]);
  } catch (e) {
    // 0013: one live knowledge item per (collection, source, source_id); a newer save of the same source wins.
    if (table === 'knowledge_items' && /UNIQUE/i.test(String((e as Error).message))) return c.json({ error: 'conflict', message: 'This is already in the collection' }, 409);
    throw e;
  }
  if (!r.meta.changes) return c.json({ error: 'Not found' }, 404);
  await audit(c.env, 'you', `${table}.restore`, c.req.param('id'));
  return c.json({ ok: true });
});

// The one place rows leave D1 for good. Passkey first (CLAUDE.md rule 2).
trash.post('/empty', async (c) => {
  const refused = await requireStepUp(c);
  if (refused) return refused;
  const purged = await purgeTrash(c.env, true);
  await audit(c.env, 'you', 'trash.empty', null, purged);
  return c.json({ purged });
});

/**
 * Cron: rows in Trash for 30 days are deleted (all = everything in Trash, for Empty Trash).
 * Order respects the foreign keys: knowledge passages and items first (KN17), events, time entries (v2.5), goal check-ins, links, key results and goals (v2.6), task parents, tasks, copilot messages then threads, library imports then documents,
 * knowledge collections (before the documents their items came from),
 * project logs (RAID, changes, lessons, decisions), baselines and stakeholders (v2.2), milestones, project links (tasks, meeting reviews, programs), projects, then programs (v2.4, P8).
 */
export async function purgeTrash(env: Env, all = false): Promise<Record<string, number>> {
  const cutoff = all ? '9999' : daysAgo(TRASH_DAYS);
  const goneTasks = 'SELECT id FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < ?1';
  const goneProjects = 'SELECT id FROM projects WHERE deleted_at IS NOT NULL AND deleted_at < ?1';
  const goneThreads = `SELECT id FROM ai_threads WHERE (deleted_at IS NOT NULL AND deleted_at < ?1) OR project_id IN (${goneProjects})`;
  const goneDocs = `SELECT id FROM documents WHERE (deleted_at IS NOT NULL AND deleted_at < ?1) OR project_id IN (${goneProjects})`;
  // An item goes when it, its collection, or its document is gone; a passage goes with its item or collection.
  const goneColls = 'SELECT id FROM knowledge_collections WHERE deleted_at IS NOT NULL AND deleted_at < ?1';
  // KN17: a meeting or email item also goes with its source's project, before the purge unfiles the review and the task below (an Offline-only project's notes never come back as unfiled).
  const goneItems = `SELECT id FROM knowledge_items WHERE (deleted_at IS NOT NULL AND deleted_at < ?1) OR collection_id IN (${goneColls}) OR document_id IN (${goneDocs})
    OR (source = 'meeting' AND source_id IN (SELECT id FROM meeting_reviews WHERE project_id IN (${goneProjects})))
    OR (source = 'email' AND source_id IN (SELECT ib.id FROM inbox_items ib JOIN tasks t ON t.id = ib.task_id WHERE t.project_id IN (${goneProjects})))
    OR (source = 'email' AND source_id IN (SELECT ib.id FROM inbox_items ib JOIN tasks t ON t.id = ib.task_id JOIN projects p ON p.id = t.project_id WHERE t.id IN (${goneTasks}) AND p.data_boundary = 'offline'))`;
  // KN18: likewise an email item whose task goes while it sits in an Offline-only project; in any other project its content was already allowed where it is, so it stays.
  const goneRows = `(deleted_at IS NOT NULL AND deleted_at < ?1) OR project_id IN (${goneProjects})`;
  const gonePrograms = 'SELECT id FROM programs WHERE deleted_at IS NOT NULL AND deleted_at < ?1';
  // v2.6 (G8): a key result goes with its goal; a link or check-in with its key result, and a link also with its task or project.
  const goneGoals = 'SELECT id FROM goals WHERE deleted_at IS NOT NULL AND deleted_at < ?1';
  const goneKrs = `SELECT id FROM key_results WHERE (deleted_at IS NOT NULL AND deleted_at < ?1) OR goal_id IN (${goneGoals})`;
  const q = (sql: string) => env.DB.prepare(sql).bind(cutoff);
  // One transaction: a concurrent trash or restore can't slip between the steps.
  const [kchunks, kitems, events, times, checkins, links, krs, goals, , , , tasks, messages, threads, kcolls, , , docs, raid, changes, lessons, decisions, baselines, stakeholders, milestones, , , , , projects, clips, , programs] = await env.DB.batch([
    q(`DELETE FROM knowledge_chunks WHERE item_id IN (${goneItems}) OR collection_id IN (${goneColls}) RETURNING id`), // first, while tasks and reviews still name their project; their vectors go below
    q(`DELETE FROM knowledge_items WHERE id IN (${goneItems})`),
    q(`DELETE FROM task_events WHERE task_id IN (${goneTasks})`),
    q(`DELETE FROM time_entries WHERE (deleted_at IS NOT NULL AND deleted_at < ?1) OR task_id IN (${goneTasks}) OR project_id IN (${goneProjects})`), // v2.5 (T11): before the tasks and projects they point at (FK)
    q(`DELETE FROM goal_checkins WHERE (deleted_at IS NOT NULL AND deleted_at < ?1) OR kr_id IN (${goneKrs})`), // v2.6 (G8): children first, all before tasks and projects (FK)
    q(`DELETE FROM goal_links WHERE (deleted_at IS NOT NULL AND deleted_at < ?1) OR kr_id IN (${goneKrs}) OR task_id IN (${goneTasks}) OR project_id IN (${goneProjects})`),
    q(`DELETE FROM key_results WHERE id IN (${goneKrs})`),
    q(`DELETE FROM goals WHERE id IN (${goneGoals})`),
    q(`UPDATE tasks SET parent_id = NULL WHERE parent_id IN (${goneTasks})`),
    q(`UPDATE inbox_items SET task_id = NULL WHERE task_id IN (${goneTasks})`), // the row outlives its task (FK)
    q(`UPDATE documents SET task_id = NULL, deleted_at = COALESCE(deleted_at, '1970-01-01T00:00:00.000Z') WHERE task_id IN (${goneTasks})`), // v2.12: a clipped screenshot goes with its task (the doc delete below removes the file); FK
    q(`DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < ?1 RETURNING id`),
    q(`DELETE FROM ai_messages WHERE thread_id IN (${goneThreads}) RETURNING id`), // their read-aloud audio goes below
    q(`DELETE FROM ai_threads WHERE id IN (${goneThreads})`),
    q(`DELETE FROM knowledge_collections WHERE id IN (${goneColls})`),
    q(`DELETE FROM library_pages WHERE deleted_at IS NOT NULL AND deleted_at < ?1`),
    q(`DELETE FROM library_pages WHERE import_doc_id IN (${goneDocs})`), // an import goes with its document (FK)
    q(`DELETE FROM documents WHERE id IN (${goneDocs}) RETURNING r2_key`),
    q(`DELETE FROM raid_items WHERE ${goneRows}`),
    q(`DELETE FROM change_requests WHERE ${goneRows}`),
    q(`DELETE FROM lessons WHERE ${goneRows}`),
    q(`DELETE FROM decisions WHERE ${goneRows}`), // a project's decisions go with it (FK)
    q(`DELETE FROM baselines WHERE ${goneRows}`), // v2.2: baselines and stakeholders point at their project (FK), so they go first
    q(`DELETE FROM stakeholders WHERE ${goneRows}`),
    q(`DELETE FROM milestones WHERE ${goneRows}`),
    q(`UPDATE tasks SET project_id = NULL WHERE project_id IN (${goneProjects})`),
    q(`UPDATE meeting_reviews SET project_id = NULL, series_id = NULL WHERE project_id IN (${goneProjects})`), // the review stays, unfiled (FK); the next list puts it in an unfiled series
    q(`DELETE FROM meeting_series WHERE project_id IN (${goneProjects})`), // v2.1: a project's series go with it (FK)
    q(`UPDATE projects SET program_id = NULL WHERE program_id IN (${gonePrograms})`), // v2.4 (P8): any project, live or trashed, lets go of a purged program (FK)
    q(`DELETE FROM projects WHERE deleted_at IS NOT NULL AND deleted_at < ?1`),
    q(`DELETE FROM athena_clips WHERE deleted_at IS NOT NULL AND deleted_at < ?1 RETURNING r2_key`), // Athena's removed clips and portraits
    q(`DELETE FROM templates WHERE deleted_at IS NOT NULL AND deleted_at < ?1`), // v2.1: a deleted template (nothing refers to it)
    q(`DELETE FROM programs WHERE id IN (${gonePrograms})`), // v2.4: after the projects that pointed at it are gone or unlinked
    q(`DELETE FROM pdus WHERE deleted_at IS NOT NULL AND deleted_at < ?1`), // v2.12: PDUs before their cert
    q(`DELETE FROM certs WHERE deleted_at IS NOT NULL AND deleted_at < ?1 AND NOT EXISTS (SELECT 1 FROM pdus WHERE cert_id = certs.id)`),
    q(`DELETE FROM prompts WHERE deleted_at IS NOT NULL AND deleted_at < ?1`), // v2.11: a removed prompt (nothing refers to it)
  ]);
  // best effort, only after the rows are gone
  await Promise.all((tasks.results as { id: string }[]).map(({ id }) => env.FILES.delete(`email/${id}.eml`).catch(() => console.warn('[trash] could not delete a kept email'))));
  await Promise.all((docs.results as { r2_key: string }[]).map(({ r2_key }) => env.FILES.delete(r2_key).catch(() => console.warn('[trash] could not delete a document file'))));
  await Promise.all((clips.results as { r2_key: string }[]).map(({ r2_key }) => env.FILES.delete(r2_key).catch(() => console.warn('[trash] could not delete an Athena clip'))));
  await remove(env, (kchunks.results as { id: string }[]).map(({ id }) => id)).catch(() => console.warn('[trash] could not delete knowledge vectors'));
  const tts = (messages.results as { id: string }[]).map(({ id }) => `athena-tts/${id}`); // R2 deletes up to 1,000 keys a call; a missing key is fine
  for (let i = 0; i < tts.length; i += 1000) await env.FILES.delete(tts.slice(i, i + 1000)).catch(() => console.warn('[trash] could not delete an answer\'s audio'));
  return {
    task_events: events.meta.changes, time_entries: times.meta.changes, goal_checkins: checkins.meta.changes, goal_links: links.meta.changes, key_results: krs.meta.changes, goals: goals.meta.changes, tasks: tasks.results.length, ai_messages: messages.results.length, ai_threads: threads.meta.changes, documents: docs.results.length,
    raid_items: raid.meta.changes, change_requests: changes.meta.changes, lessons: lessons.meta.changes, decisions: decisions.meta.changes,
    baselines: baselines.meta.changes, stakeholders: stakeholders.meta.changes, milestones: milestones.meta.changes, projects: projects.meta.changes, programs: programs.meta.changes, athena_clips: clips.results.length,
    knowledge_chunks: kchunks.results.length, knowledge_items: kitems.meta.changes, knowledge_collections: kcolls.meta.changes,
  };
}
export async function purgeAudit(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM audit_log WHERE at < ?1').bind(daysAgo(AUDIT_DAYS)).run();
  await env.DB.prepare('DELETE FROM ai_usage WHERE at < ?1').bind(daysAgo(400)).run(); // usage counts only feed the monthly cap
  await env.DB.prepare('DELETE FROM push_log WHERE sent_at < ?1').bind(daysAgo(30)).run(); // push dedupe keys outlive nothing useful past 30 days
  await env.DB.prepare('DELETE FROM push_outbox WHERE at < ?1').bind(daysAgo(7)).run(); // the Mac app polls it every minute; a week covers a closed lid
}
/**
 * Inbox rows that were dealt with (dismissed, kept, added) over 30 days ago can still hold email text, so they go. New and snoozed rows stay,
 * and so does a row whose task is still open (not done, not trashed): it is that task's dedupe anchor.
 */
export async function purgeInbox(env: Env): Promise<void> {
  await env.DB.prepare(`DELETE FROM inbox_items WHERE state IN ('dismissed','kept','added') AND updated_at < ?1
    AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = inbox_items.task_id AND t.deleted_at IS NULL AND t.status != 'done')
    AND NOT EXISTS (SELECT 1 FROM knowledge_items k WHERE k.source = 'email' AND k.source_id = inbox_items.id)`).bind(daysAgo(30)).run();
  // A saved email (KN16) keeps its row while its knowledge item exists, in Trash too (so a restore still finds it); Empty Trash releases it.
}
/** Sessions that expired (or were revoked and last seen) over 30 days ago. */
export async function purgeSessions(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM auth_sessions WHERE (revoked = 1 AND last_seen_at < ?1) OR expires_at < ?1').bind(daysAgo(SESSION_DAYS)).run();
}
export default trash;
