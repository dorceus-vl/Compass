import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { confirmAction, toast } from './dialogs.tsx';

type Doc = { id: string; name: string };

/** v2.14: puts an image (PNG or JPG, 3.75 MB at most) on a task; the server seals it when the task is work. */
export async function attachImage(taskId: string, file: Blob, name: string): Promise<void> {
  const form = new FormData();
  form.append('task_id', taskId);
  form.append('file', new File([file], name, { type: file.type }));
  await api('/documents', { method: 'POST', body: form });
}

/** v2.14: Athena's steps drawn as a numbered flow (a PNG), in the app's own colours. Drawn on the device from plain text; no model markup is ever rendered. */
export async function stepsPicture(title: string, steps: string[]): Promise<Blob> {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string, f: string) => css.getPropertyValue(n).trim() || f;
  const [bg, card, text, dim, accent, onAccent, border] = [v('--bg', '#111'), v('--card', '#1c1c1c'), v('--text', '#eee'), v('--text-dim', '#aaa'), v('--accent', '#6a8'), v('--on-accent', '#000'), v('--border-soft', '#333')];
  const font = v('--font', 'system-ui, sans-serif');
  const W = 900, pad = 32, boxX = pad + 56, boxW = W - boxX - pad, lineH = 30, gap = 34;
  const c = document.createElement('canvas'), g = c.getContext('2d')!;
  g.font = `22px ${font}`;
  const wrap = (s: string, max: number) => s.split(/\s+/).reduce<string[]>((out, w) => {
    const last = out[out.length - 1];
    if (last !== undefined && g.measureText(`${last} ${w}`).width <= max) out[out.length - 1] = `${last} ${w}`; else out.push(w);
    return out;
  }, []);
  const lines = steps.map((s) => wrap(s, boxW - 40));
  const heights = lines.map((l) => l.length * lineH + 28);
  const H = pad + 50 + heights.reduce((a, h) => a + h + gap, 0) - gap + pad;
  c.width = W; c.height = H;
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.fillStyle = text; g.font = `600 26px ${font}`; g.textBaseline = 'top';
  g.fillText(wrap(title, W - 2 * pad)[0] ?? '', pad, pad);
  let y = pad + 50;
  lines.forEach((ls, i) => {
    const h = heights[i];
    g.fillStyle = card; g.strokeStyle = border; g.lineWidth = 2;
    g.beginPath(); g.roundRect(boxX, y, boxW, h, 12); g.fill(); g.stroke();
    g.fillStyle = accent; g.beginPath(); g.arc(pad + 20, y + h / 2, 20, 0, Math.PI * 2); g.fill();
    g.fillStyle = onAccent; g.font = `700 20px ${font}`; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(String(i + 1), pad + 20, y + h / 2);
    g.textAlign = 'left'; g.textBaseline = 'top'; g.fillStyle = text; g.font = `22px ${font}`;
    ls.forEach((l, j) => g.fillText(l, boxX + 20, y + 14 + j * lineH));
    if (i < lines.length - 1) { // arrow down to the next step
      g.strokeStyle = dim; g.fillStyle = dim; g.lineWidth = 3;
      const ax = pad + 20, y0 = y + h / 2 + 22, y1 = y + h + gap + heights[i + 1] / 2 - 22;
      g.beginPath(); g.moveTo(ax, y0); g.lineTo(ax, y1 - 8); g.stroke();
      g.beginPath(); g.moveTo(ax - 7, y1 - 10); g.lineTo(ax + 7, y1 - 10); g.lineTo(ax, y1); g.fill();
    }
    y += h + gap;
  });
  return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('canvas'))), 'image/png'));
}

/** v2.14 (was v2.12 ClipShots): the task's images, shown inline, with add and remove. Online only. */
export function TaskImages({ id }: { id: string }) {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [busy, setBusy] = useState(false);
  const live = !id.startsWith('tmp-') && navigator.onLine;
  const load = () => api<{ documents: Doc[] }>(`/documents?task=${id}`).then((r) => setDocs(r.documents)).catch(() => setDocs([]));
  useEffect(() => { if (live) void load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!live) return null;
  const add = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    for (const f of [...files]) {
      try { await attachImage(id, f, f.name); } catch (e) { toast((e as Error).message || `Could not add ${f.name}`); }
    }
    setBusy(false);
    await load();
  };
  const remove = async (d: Doc) => {
    if (!await confirmAction(`Move ${d.name} to Trash?`, { danger: true })) return;
    try { await api(`/documents/${d.id}`, { method: 'DELETE' }); await load(); } catch { toast('Could not remove it'); }
  };
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div className="eyebrow">Images</div>
      {docs.length > 0 && <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))' }}>
        {docs.map((d) => (
          <figure key={d.id} style={{ margin: 0, display: 'grid', gap: 4 }}>
            <a href={`/api/documents/${d.id}/file`}><img src={`/api/documents/${d.id}/file`} alt={d.name} loading="lazy" style={{ width: '100%', borderRadius: 8, display: 'block' }} /></a>
            <button type="button" className="btn" onClick={() => void remove(d)}>Remove</button>
          </figure>))}
      </div>}
      <label className="btn" style={{ justifySelf: 'start' }} aria-disabled={busy}>
        {busy ? 'Adding…' : 'Add image'}
        <input type="file" accept="image/png,image/jpeg" multiple hidden disabled={busy} onChange={(e) => { void add(e.target.files); e.target.value = ''; }} />
      </label>
    </div>
  );
}
