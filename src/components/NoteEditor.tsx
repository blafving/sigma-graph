import { useCallback, useEffect, useMemo, useState } from 'react';

/**
 * Edit one note's frontmatter and body.
 *
 * It edits a FILE, and says which file at the top. That is not decoration: the audit counts
 * 137 uids claimed by more than one note, and the importer folds 165 files into an existing
 * node, so "edit this node" is ambiguous in a way "edit this file" is not.
 *
 * Changes are sent as typed operations -- add/remove/set/unset on a named field -- rather than
 * as a rewritten file. The server applies them with the pipeline's own YAML parser, so three
 * standing defect classes are unrepresentable from here: unquoted [[wikilinks]] in YAML,
 * `tags: a, b, c` collapsing to a single tag, and a list entry split on its own comma.
 */

interface Schema {
  relationFields: Record<string, string>;
  listFields: string[];
  judgementFields: string[];
}

interface Note {
  frontmatter: Record<string, unknown>;
  body: string;
}

export interface SaveResult {
  ok: boolean;
  error?: string;
  changes?: string[];
  warnings?: string[];
  commit?: { committed: boolean; sha?: string; subject?: string; reason?: string };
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

export function NoteEditor({ filePath, noteNames, onClose, onSaved }: Props) {
  const [note, setNote] = useState<Note | null>(null);
  const [schema, setSchema] = useState<Schema | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState<Record<string, string>>({});
  // A field where the typed value matches no note. Holding it here rather than adding it is
  // what stops the link picker quietly minting stubs: a <datalist> only suggests, it does not
  // restrict, so typing a name that does not exist would otherwise create a node.
  const [unknown, setUnknown] = useState<Record<string, string>>({});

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

  const save = useCallback(async () => {
    if (!draft || ops.length === 0) return;
    setSaving(true);
    try {
      const r = await fetch('/api/note', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, ops }),
      }).then((x) => x.json());
      if (r.ok) setNote({ frontmatter: r.frontmatter, body: draft.body });
      onSaved(r);
    } catch (e) {
      onSaved({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  }, [draft, ops, filePath, onSaved]);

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

  return (
    <div style={s.wrap}>
      <div style={s.head}>
        <div>
          <div style={s.label}>EDITING FILE</div>
          <div style={s.path} title={filePath}>{filePath}</div>
        </div>
        <button style={s.close} onClick={onClose} title="Stop editing">✕</button>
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
        <span style={s.opCount}>
          {ops.length === 0 ? 'no changes' : `${ops.length} change${ops.length === 1 ? '' : 's'}`}
        </span>
        <button
          style={{ ...s.save, opacity: ops.length === 0 || saving ? 0.4 : 1 }}
          disabled={ops.length === 0 || saving}
          onClick={save}
        >
          {saving ? 'Saving…' : 'Save & commit'}
        </button>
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
    display: 'flex', justifyContent: 'space-between', alignItems: 'center',
    padding: '8px 12px', borderTop: '1px solid #1e3a5f', flexShrink: 0,
  },
  opCount: { fontSize: 11, color: '#64758f' },
  save: {
    padding: '5px 12px', fontSize: 12, fontWeight: 600, borderRadius: 4,
    background: '#1f4f85', border: '1px solid #3d6ea8', color: '#fff', cursor: 'pointer',
    fontFamily: 'inherit',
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
