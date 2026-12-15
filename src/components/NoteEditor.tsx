import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Edit one note's frontmatter and body, saving as you go.
 *
 * It edits a FILE, and says which file at the top. That is not decoration: the audit counts
 * 137 uids claimed by more than one note, and the importer folds 165 files into an existing
 * node, so "edit this node" is ambiguous in a way "edit this file" is not.
 *
 * Changes are sent as typed operations -- add/remove/set/unset on a named field -- rather than
 * as a rewritten file. The server applies them with the pipeline's own YAML parser, so three
 * standing defect classes are unrepresentable from here: unquoted [[wikilinks]] in YAML,
 * `tags: a, b, c` collapsing to a single tag, and a list entry split on its own comma.
 *
 * There is no Save button. Keystrokes land in local state immediately and the diff against
 * what the server last confirmed is flushed every five seconds while it is non-empty. The
 * timer is a throttle, not a debounce: it is not reset by further typing, so a long edit
 * saves steadily instead of only when you stop. Each flush is a write and a commit; the
 * server groups a sitting's worth of them into one commit by amending.
 */

const SAVE_EVERY_MS = 5000;

interface Schema {
  relationFields: Record<string, string>;
  listFields: string[];
  judgementFields: string[];
  /** The `type:` values the importer recognizes; note_edit.py refuses any other. */
  types?: string[];
}

interface Note {
  frontmatter: Record<string, unknown>;
  body: string;
}

export interface CommitInfo {
  committed: boolean;
  sha?: string;
  subject?: string;
  reason?: string;
  amended?: boolean;
  files?: number;
  saves?: number;
}

export interface SessionInfo {
  active: boolean;
  sha?: string | null;
  files?: string[];
  saves?: number;
}

export interface SaveResult {
  ok: boolean;
  error?: string;
  changes?: string[];
  warnings?: string[];
  commit?: CommitInfo;
  session?: SessionInfo;
  /** Set by the deployed site's gate: the save went to its overlay, not to the vault. */
  source?: 'overlay' | 'vault';
  editedBy?: string | null;
  updatedAt?: string | null;
}

interface Props {
  filePath: string;
  /** Every note name in the graph, so a link can only be made to something that exists. */
  noteNames: string[];
  onClose: () => void;
  onSaved: (r: SaveResult) => void;
}

type Draft = { fm: Record<string, unknown>; body: string };

const toList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)];

/** The operations that turn `from` into `to`. Only what actually differs. */
function diffOps(from: Note, to: Draft, listFields: Set<string>) {
  const ops: Array<Record<string, unknown>> = [];
  const keys = new Set([...Object.keys(from.frontmatter), ...Object.keys(to.fm)]);

  for (const field of keys) {
    const before = from.frontmatter[field];
    const after = to.fm[field];
    if (!(field in to.fm)) {
      ops.push({ op: 'unset', field });
      continue;
    }
    const isList = listFields.has(field) || Array.isArray(before) || Array.isArray(after);
    if (isList) {
      const a = toList(before);
      const b = toList(after);
      for (const v of b) if (!a.includes(v)) ops.push({ op: 'add', field, value: v });
      for (const v of a) if (!b.includes(v)) ops.push({ op: 'remove', field, value: v });
    } else if (String(before ?? '') !== String(after ?? '')) {
      ops.push({ op: 'set', field, value: after });
    }
  }
  if (to.body !== from.body) ops.push({ op: 'body', value: to.body });
  return ops;
}

/** vault_import.type_key: `Competitive_dynamic` and `competitive-dynamic` are one type. */
function typeKey(v: unknown): string {
  return String(v ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/^-+|-+$/g, '');
}

function sinceLabel(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  return `${Math.round(s / 60)}m ago`;
}

export function NoteEditor({ filePath, noteNames, onClose, onSaved }: Props) {
  const [note, setNote] = useState<Note | null>(null);
  const [schema, setSchema] = useState<Schema | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Status is derived from these three plus the live diff, never stored as a fourth copy:
  // storing "unsaved" would mean writing state from the effect that watches the diff.
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [lastSave, setLastSave] = useState<{ at: number; commit?: CommitInfo; overlay?: boolean } | null>(null);
  // On the deployed site: the note already carries edits saved there and not yet in the vault.
  const [overlayEdits, setOverlayEdits] = useState<{ by: string | null; at: string | null } | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [adding, setAdding] = useState<Record<string, string>>({});
  // A field where the typed value matches no note. Holding it here rather than adding it is
  // what stops the link picker quietly minting stubs: a <datalist> only suggests, it does not
  // restrict, so typing a name that does not exist would otherwise create a node.
  const [unknown, setUnknown] = useState<Record<string, string>>({});
  // Re-render once a second only so "saved 12s ago" stays true.
  const [, tick] = useState(0);

  // No reset here: DetailPanel mounts this with `key={filePath}`, so a different file is a
  // different component instance and starts clean. Clearing state synchronously in the effect
  // instead would be a cascading render, and would briefly show the old note under the new path.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [n, s] = await Promise.all([
          fetch(`/api/note?path=${encodeURIComponent(filePath)}`).then((r) => r.json()),
          fetch('/api/schema').then((r) => r.json()),
        ]);
        if (!live) return;
        if (!n.ok) { setError(n.error || 'could not read the note'); return; }
        setNote({ frontmatter: n.frontmatter, body: n.body });
        if (n.source === 'overlay') setOverlayEdits({ by: n.editedBy ?? null, at: n.updatedAt ?? null });
        setDraft({ fm: { ...n.frontmatter }, body: n.body });
        setSchema(s.ok ? s : null);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { live = false; };
  }, [filePath]);

  const listFields = useMemo(
    () => new Set(schema?.listFields ?? ['tags', 'aliases', 'related_to']),
    [schema],
  );
  const relationFields = schema?.relationFields ?? {};
  const knownNames = useMemo(() => new Set(noteNames), [noteNames]);
  const judgement = useMemo(() => new Set(schema?.judgementFields ?? []), [schema]);

  const ops = useMemo(
    () => (note && draft ? diffOps(note, draft, listFields) : []),
    [note, draft, listFields],
  );

  // The flush reads through refs so it does not have to be rebuilt on every keystroke, which
  // would reschedule the timer and mean a fast typist never reaches a save.
  const noteRef = useRef<Note | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const listRef = useRef(listFields);
  useEffect(() => {
    noteRef.current = note;
    draftRef.current = draft;
    listRef.current = listFields;
  }, [note, draft, listFields]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef(false);

  const flush = useCallback(async () => {
    const n = noteRef.current;
    const d = draftRef.current;
    if (!n || !d) return;

    const pending = diffOps(n, d, listRef.current);
    if (pending.length === 0) return;
    // Never two writes to one note at once: the second would diff against a stale base and
    // re-send operations already applied. Anything typed during this request changes `ops`,
    // which schedules the next tick, so the skipped save happens five seconds later rather
    // than being lost.
    if (inFlight.current) return;

    inFlight.current = true;
    setSaving(true);
    // What is being sent. Anything typed during the request must stay dirty afterwards, so
    // the new base is this snapshot and not whatever the draft has become by the time the
    // response lands.
    const sent = d;
    try {
      const r: SaveResult & { frontmatter?: Record<string, unknown> } = await fetch('/api/note', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, ops: pending }),
      }).then((x) => x.json());

      if (!r.ok) {
        setFailure(r.error || 'the save was refused');
      } else {
        const saved = r.frontmatter ?? n.frontmatter;
        setNote({ frontmatter: saved, body: sent.body });
        // Adopt what the server changed on its own -- it bumps `updated`, and it repairs a
        // malformed list -- but only for fields the draft still shows exactly as sent, so an
        // edit made during the request is not overwritten by the response to the one before
        // it. Without this the next diff reads the server's own bump as a user edit and tries
        // to set `updated` back to the value loaded with the page.
        setDraft((d) => {
          if (!d) return d;
          const fm = { ...d.fm };
          for (const [k, v] of Object.entries(saved)) {
            if (JSON.stringify(fm[k]) === JSON.stringify(sent.fm[k])) fm[k] = v;
          }
          return { ...d, fm };
        });
        setFailure(null);
        setLastSave({ at: Date.now(), commit: r.commit, overlay: r.source === 'overlay' });
        if (r.session) setSession(r.session);
      }
      onSaved(r);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setFailure(message);
      onSaved({ ok: false, error: message });
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }, [filePath, onSaved]);

  // Throttle, not debounce: an already-scheduled save is left to fire. No setState here --
  // the status is derived from `ops`, so watching the diff does not also write state.
  useEffect(() => {
    if (ops.length === 0) return;
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      void flush();
    }, SAVE_EVERY_MS);
  }, [ops, flush]);

  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);

  /**
   * Last-ditch save for a closing tab or an unmounting panel.
   *
   * `keepalive` lets the request outlive the page, which a normal fetch does not. There is no
   * response to read and nothing to retry: the alternative is losing up to five seconds of
   * typing, so a best effort is the right trade.
   */
  const flushBeacon = useCallback(() => {
    const n = noteRef.current;
    const d = draftRef.current;
    if (!n || !d) return;
    const pending = diffOps(n, d, listRef.current);
    if (pending.length === 0) return;
    try {
      void fetch('/api/note', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, ops: pending }),
        keepalive: true,
      });
    } catch { /* the page is going away; nothing useful left to do */ }
  }, [filePath]);

  useEffect(() => {
    const onHide = () => flushBeacon();
    window.addEventListener('beforeunload', onHide);
    return () => {
      window.removeEventListener('beforeunload', onHide);
      if (timer.current !== null) clearTimeout(timer.current);
      flushBeacon();
    };
  }, [flushBeacon]);

  const endSession = useCallback(async () => {
    await flush();
    try {
      await fetch('/api/session', { method: 'DELETE' });
      setSession({ active: false });
    } catch { /* nothing to show; the next save just starts a new commit */ }
  }, [flush]);

  if (error) return <div style={s.err}>{error}</div>;
  if (!note || !draft) return <div style={s.muted}>Loading {filePath}…</div>;

  const setField = (field: string, value: unknown) =>
    setDraft((d) => (d ? { ...d, fm: { ...d.fm, [field]: value } } : d));

  const commitValue = (field: string, v: string) => {
    const cur = toList(draft.fm[field]);
    if (!cur.includes(v)) setField(field, [...cur, v]);
    setAdding((a) => ({ ...a, [field]: '' }));
    setUnknown((u) => { const n = { ...u }; delete n[field]; return n; });
  };

  const addValue = (field: string) => {
    const v = (adding[field] || '').trim();
    if (!v) return;
    // Only relation fields point at notes. tags and aliases are free text.
    if (relationFields[field] && !knownNames.has(v)) {
      setUnknown((u) => ({ ...u, [field]: v }));
      return;
    }
    commitValue(field, v);
  };

  const status = (() => {
    if (saving) return { text: 'Saving…', tone: s.statusBusy };
    if (failure) return { text: `Not saved: ${failure}`, tone: s.statusBad };
    if (ops.length) {
      return {
        text: `${ops.length} unsaved change${ops.length === 1 ? '' : 's'}`,
        tone: s.statusBusy,
      };
    }
    if (lastSave) {
      return {
        text: lastSave.overlay
          ? `Saved ${sinceLabel(lastSave.at)} · on the site, not yet in the vault`
          : lastSave.commit?.committed
            ? `Saved ${sinceLabel(lastSave.at)} · ${lastSave.commit.sha}`
            : `Saved to disk ${sinceLabel(lastSave.at)}${lastSave.commit?.reason ? ' · not committed' : ''}`,
        tone: s.statusGood,
      };
    }
    if (overlayEdits) {
      return {
        text: `Has site edits not yet in the vault${overlayEdits.at ? ` (last ${overlayEdits.at.slice(0, 10)})` : ''}`,
        tone: s.statusIdle,
      };
    }
    return { text: 'All changes saved', tone: s.statusIdle };
  })();

  return (
    <div style={s.wrap}>
      <div style={s.head}>
        <div>
          <div style={s.label}>EDITING FILE</div>
          <div style={s.path} title={filePath}>{filePath}</div>
        </div>
        <button style={s.close} onClick={() => { void flush(); onClose(); }} title="Stop editing">✕</button>
      </div>

      <div style={s.body}>
        {Object.keys(draft.fm).map((field) => {
          const isList = listFields.has(field) || Array.isArray(draft.fm[field]);
          const rel = relationFields[field];
          return (
            <div key={field} style={s.field}>
              <div style={s.fieldHead}>
                <span style={s.key}>{field}</span>
                {rel && <span style={s.edge} title={`becomes a ${rel} edge`}>{rel}</span>}
                {judgement.has(field) && <span style={s.withheld} title="withheld from everything published">withheld</span>}
              </div>

              {isList ? (
                <>
                  <div style={s.chips}>
                    {toList(draft.fm[field]).map((v) => (
                      <span key={v} style={s.chip}>
                        {v}
                        <button
                          style={s.chipX}
                          title={`Remove ${v}`}
                          onClick={() => setField(field, toList(draft.fm[field]).filter((x) => x !== v))}
                        >×</button>
                      </span>
                    ))}
                  </div>
                  <input
                    style={s.input}
                    list={rel ? 'vault-note-names' : undefined}
                    placeholder={rel ? 'link to a note…' : 'add a value…'}
                    value={adding[field] || ''}
                    onChange={(e) => setAdding((a) => ({ ...a, [field]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addValue(field); } }}
                    onBlur={() => addValue(field)}
                  />
                  {unknown[field] && (
                    <div style={s.unknown}>
                      No note called “{unknown[field]}”. Linking it creates a stub.
                      <button style={s.anyway} onClick={() => commitValue(field, unknown[field])}>
                        Add anyway
                      </button>
                      <button
                        style={s.cancel}
                        onClick={() => setUnknown((u) => { const n = { ...u }; delete n[field]; return n; })}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </>
              ) : field === 'type' && schema?.types?.length ? (
                // A picker, not free text: an unknown type imports as an invented node type
                // with no group. A note that already carries one keeps it as an option, marked,
                // so opening the editor does not change it.
                <select
                  style={s.input}
                  value={String(draft.fm[field] ?? '')}
                  onChange={(e) => setField(field, e.target.value)}
                >
                  {!schema.types.includes(typeKey(draft.fm[field])) && (
                    <option value={String(draft.fm[field] ?? '')}>{String(draft.fm[field] ?? '')} (not a known type)</option>
                  )}
                  {schema.types.includes(typeKey(draft.fm[field])) && !schema.types.includes(String(draft.fm[field])) && (
                    <option value={String(draft.fm[field])}>{String(draft.fm[field])}</option>
                  )}
                  {schema.types.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              ) : (
                <input
                  style={s.input}
                  value={String(draft.fm[field] ?? '')}
                  onChange={(e) => setField(field, e.target.value)}
                />
              )}
            </div>
          );
        })}

        {/* One list for every link picker: a link can only be made to a note that exists,
            which is what stops new unresolved links being created here. */}
        <datalist id="vault-note-names">
          {noteNames.map((n) => <option key={n} value={n} />)}
        </datalist>

        <div style={s.field}>
          <div style={s.fieldHead}><span style={s.key}>body</span></div>
          <textarea
            style={s.textarea}
            value={draft.body}
            onChange={(e) => setDraft((d) => (d ? { ...d, body: e.target.value } : d))}
            spellCheck={false}
          />
        </div>
      </div>

      <div style={s.foot}>
        <div style={s.footLeft}>
          <span style={{ ...s.status, ...status.tone }}>{status.text}</span>
          {session?.active && (
            <span style={s.session} title={(session.files || []).join('\n')}>
              this commit: {session.files?.length ?? 0} note{(session.files?.length ?? 0) === 1 ? '' : 's'}
              {session.saves ? `, ${session.saves} saves` : ''}
            </span>
          )}
        </div>
        <div style={s.footRight}>
          {(ops.length > 0 || failure) && !saving && (
            <button style={s.now} onClick={() => void flush()}>
              {failure ? 'Retry' : 'Save now'}
            </button>
          )}
          {session?.active && (
            <button style={s.newCommit} onClick={() => void endSession()} title="Later edits start a new commit">
              Start a new commit
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const s: Record<string, React.CSSProperties> = {
  wrap: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  head: {
    display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start',
    padding: '10px 12px', borderBottom: '1px solid #1e3a5f', flexShrink: 0,
  },
  label: { fontSize: 9, letterSpacing: 1, color: '#5b6d88', fontWeight: 700 },
  path: { fontSize: 11, color: '#cfe0f5', wordBreak: 'break-all', marginTop: 2 },
  close: { background: 'none', border: 'none', color: '#888', cursor: 'pointer', fontSize: 14 },
  body: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 12px' },
  field: { marginBottom: 12 },
  fieldHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 },
  key: { fontSize: 10, color: '#7d8ea8', textTransform: 'uppercase', letterSpacing: 0.5 },
  edge: { fontSize: 9, color: '#e67e22', border: '1px solid #4a3516', borderRadius: 3, padding: '0 3px' },
  withheld: { fontSize: 9, color: '#c0607a', border: '1px solid #4a2030', borderRadius: 3, padding: '0 3px' },
  chips: { display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 },
  chip: {
    display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11,
    background: 'rgba(15,52,96,0.6)', color: '#cfe0f5', borderRadius: 3, padding: '1px 3px 1px 6px',
  },
  chipX: { background: 'none', border: 'none', color: '#7d8ea8', cursor: 'pointer', fontSize: 12, padding: '0 2px' },
  input: {
    width: '100%', boxSizing: 'border-box', padding: '3px 6px', fontSize: 12,
    background: '#0d131f', border: '1px solid #223047', borderRadius: 3, color: '#e0e0e0',
    fontFamily: 'inherit',
  },
  textarea: {
    width: '100%', boxSizing: 'border-box', minHeight: 220, padding: '6px', fontSize: 12,
    background: '#0d131f', border: '1px solid #223047', borderRadius: 3, color: '#ccc',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', lineHeight: 1.5, resize: 'vertical',
  },
  foot: {
    display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
    padding: '8px 12px', borderTop: '1px solid #1e3a5f', flexShrink: 0,
  },
  footLeft: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
  footRight: { display: 'flex', gap: 6, flexShrink: 0 },
  status: { fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  statusIdle: { color: '#64758f' },
  statusBusy: { color: '#c9a227' },
  statusGood: { color: '#5a9e6f' },
  statusBad: { color: '#c0607a' },
  session: { fontSize: 9, color: '#5b6d88' },
  now: {
    padding: '4px 10px', fontSize: 11, fontWeight: 600, borderRadius: 4,
    background: '#1f4f85', border: '1px solid #3d6ea8', color: '#fff', cursor: 'pointer',
    fontFamily: 'inherit',
  },
  newCommit: {
    padding: '4px 8px', fontSize: 10, borderRadius: 4, background: 'none',
    border: '1px solid #2a3b55', color: '#7d8ea8', cursor: 'pointer', fontFamily: 'inherit',
  },
  unknown: {
    marginTop: 4, padding: '4px 6px', fontSize: 10, lineHeight: 1.5,
    color: '#c9a227', background: 'rgba(80,60,0,0.25)', border: '1px solid #4a3516', borderRadius: 3,
  },
  anyway: {
    marginLeft: 6, padding: '1px 6px', fontSize: 10, cursor: 'pointer', fontFamily: 'inherit',
    background: '#4a3516', border: '1px solid #6b4d20', color: '#f0d9a0', borderRadius: 3,
  },
  cancel: {
    marginLeft: 4, padding: '1px 6px', fontSize: 10, cursor: 'pointer', fontFamily: 'inherit',
    background: 'none', border: '1px solid #3a3a3a', color: '#8a8a8a', borderRadius: 3,
  },
  muted: { padding: 16, color: '#64758f', fontSize: 12 },
  err: { padding: 16, color: '#c0607a', fontSize: 12 },
};
