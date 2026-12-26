// purgeTrash reads its batch results by position: each name must sit on the statement for its own table (a step added without a blank
// in the list once left every purged file in R2).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../worker/routes/trash.ts', import.meta.url), 'utf8');
const m = src.match(/const \[(kchunks,[^\]]*)\] = await env\.DB\.batch\(\[\n([\s\S]*?)\n\s*\]\);/);
assert.ok(m, 'purgeTrash batch not found');
const names = m[1].split(',').map((n) => n.trim());
const steps = m[2].split('\n').map((l) => l.trim()).filter((l) => l.startsWith('q(`'));
const TABLE: Record<string, string> = {
  kchunks: 'knowledge_chunks', kitems: 'knowledge_items', events: 'task_events', times: 'time_entries', checkins: 'goal_checkins', links: 'goal_links',
  krs: 'key_results', messages: 'ai_messages', threads: 'ai_threads', kcolls: 'knowledge_collections', docs: 'documents', raid: 'raid_items',
  changes: 'change_requests', clips: 'athena_clips',
};
names.forEach((n, i) => { if (n) assert.ok(steps[i]?.startsWith(`q(\`DELETE FROM ${TABLE[n] ?? n} `), `${n} reads step ${i}: ${steps[i]?.slice(0, 60)}`); });
// The ones whose rows name files in R2 or vectors must return them.
for (const n of ['kchunks', 'tasks', 'messages', 'docs', 'clips']) assert.match(steps[names.indexOf(n)], /RETURNING (id|r2_key)`/, `${n} must return its keys`);
console.log('purge-map: ok');
