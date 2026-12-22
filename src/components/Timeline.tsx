import { memo, useMemo } from 'react';
import type { DirectedGraph } from 'graphology';

/**
 * PAR-92 timeline view: every node that carries a normalized clock, grouped by what the clock
 * is about (subject / source / note), in chronological order.
 *
 * The importer (`app/time_model.py`) emits each clock as
 * `{kind, from, to, about, confidence, field?, raw?}` where kind is point | decade | range |
 * era | open. The static graph JSON carries `time` as a structured list, but other graph
 * sources (Neo4j round-trips, older exports) carry it as a JSON string, so both are accepted.
 * Anything malformed -- unparseable JSON, unknown kinds, clocks with no usable bounds -- is
 * shown in an Unplaced section with its raw text rather than dropped: PAR-92's whole point is
 * that decades, eras and failed parses still appear.
 */

type ClockKind = 'point' | 'decade' | 'range' | 'era' | 'open';
type About = 'subject' | 'source' | 'note';

interface Clock {
  kind: ClockKind;
  from: string | null;
  to: string | null;
  about: About;
  confidence?: string;
  field?: string;
  raw?: string;
}

interface PlacedRow {
  nodeId: string;
  label: string;
  display: string;
  field?: string;
  confidence?: string;
  sortKey: number;
}

interface UnplacedRow {
  nodeId: string;
  label: string;
  text: string;
  field?: string;
}

interface TimelineData {
  groups: { about: About; title: string; rows: PlacedRow[] }[];
  unplaced: UnplacedRow[];
  total: number;
}

const KINDS: ReadonlySet<string> = new Set(['point', 'decade', 'range', 'era', 'open']);
const ABOUTS: ReadonlySet<string> = new Set(['subject', 'source', 'note']);
const GROUP_TITLES: Record<About, string> = {
  subject: 'SUBJECT TIME',
  source: 'SOURCE TIME',
  note: 'NOTE TIME',
};

function asText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** Sort key from a bound like "1962", "1962-05" or "1962-05-03"; unparseable sorts last. */
function yearOf(bound: string | null): number {
  if (!bound) return Number.POSITIVE_INFINITY;
  const match = /^(-?\d{1,7})/.exec(bound);
  if (!match) return Number.POSITIVE_INFINITY;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

/**
 * Decode a node's `time` attribute into clocks plus junk text for entries that could not be
 * understood. Accepts a list, a single clock object, or the JSON-string form either wraps in.
 */
function decodeTime(value: unknown): { clocks: Clock[]; junk: string[] } {
  const clocks: Clock[] = [];
  const junk: string[] = [];
  let raw = value;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') return { clocks, junk };
    try {
      raw = JSON.parse(text);
    } catch {
      // Not JSON at all: keep the text visible instead of losing it.
      return { clocks, junk: [text] };
    }
  }
  if (raw === null || raw === undefined) return { clocks, junk };
  const list = Array.isArray(raw) ? raw : [raw];
  for (const item of list) {
    // A bare string in the list is still information worth showing.
    if (typeof item === 'string') {
      const text = asText(item);
      if (text) junk.push(text);
      continue;
    }
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      const text = JSON.stringify(item);
      if (text) junk.push(text);
      continue;
    }
    const entry = item as Record<string, unknown>;
    const kind = entry.kind;
    if (typeof kind !== 'string' || !KINDS.has(kind)) {
      const text = asText(entry.raw) ?? asText(kind) ?? asText(entry.field) ?? JSON.stringify(entry);
      if (text) junk.push(text);
      continue;
    }
    const about = typeof entry.about === 'string' && ABOUTS.has(entry.about)
      ? (entry.about as About)
      : null;
    if (!about) {
      // Never silently reclassify malformed clocks as note time.
      const text = asText(entry.raw) ?? asText(entry.field) ?? JSON.stringify(entry);
      if (text) junk.push(text);
      continue;
    }
    clocks.push({
      kind: kind as ClockKind,
      from: asText(entry.from),
      to: asText(entry.to),
      about,
      confidence: asText(entry.confidence) ?? undefined,
      field: asText(entry.field) ?? undefined,
      raw: asText(entry.raw) ?? undefined,
    });
  }
  return { clocks, junk };
}

/** The visible span text for a placed clock, or null when it has no usable bounds. */
function placedDisplay(clock: Clock): string | null {
  if (clock.confidence === 'unplaceable') return null;
  if (clock.kind === 'era') return null; // eras carry a label, never invented numeric bounds
  const { from, to } = clock;
  switch (clock.kind) {
    case 'point':
      if (from && to && from === to) return from;
      return from ?? to ?? null;
    case 'decade':
    case 'range':
      if (from && to) return from === to ? from : `${from} → ${to}`;
      return from ?? to ?? null;
    case 'open':
      if (from && to) return from === to ? from : `${from} → ${to}`;
      if (from) return `${from} → …`;
      if (to) return `… → ${to}`;
      return null;
  }
}

function unplacedText(clock: Clock): string {
  return clock.raw ?? clock.from ?? clock.to ?? clock.field ?? clock.kind;
}

function buildTimeline(graph: DirectedGraph | null): TimelineData {
  const empty: TimelineData = {
    groups: (['subject', 'source', 'note'] as About[]).map((about) => ({ about, title: GROUP_TITLES[about], rows: [] })),
    unplaced: [],
    total: 0,
  };
  if (!graph) return empty;

  const byAbout: Record<About, PlacedRow[]> = { subject: [], source: [], note: [] };
  const unplaced: UnplacedRow[] = [];
  let malformed = 0;

  graph.forEachNode((nodeId, attrs) => {
    const label = asText(attrs.label) ?? nodeId;
    const { clocks, junk } = decodeTime(attrs.time);
    for (const text of junk) {
      malformed += 1;
      unplaced.push({ nodeId, label, text });
    }
    for (const clock of clocks) {
      const display = placedDisplay(clock);
      if (display === null) {
        unplaced.push({ nodeId, label, text: unplacedText(clock), field: clock.field });
        continue;
      }
      byAbout[clock.about].push({
        nodeId,
        label,
        display,
        field: clock.field,
        confidence: clock.confidence,
        sortKey: yearOf(clock.from ?? clock.to),
      });
    }
  });

  const finish = (rows: PlacedRow[]): PlacedRow[] =>
    rows.sort((a, b) => a.sortKey - b.sortKey || a.label.localeCompare(b.label));
  const groups = (['subject', 'source', 'note'] as About[])
    .map((about) => ({ about, title: GROUP_TITLES[about], rows: finish(byAbout[about]) }))
    .filter((g) => g.rows.length > 0);
  unplaced.sort((a, b) => a.label.localeCompare(b.label));

  return { groups, unplaced, total: malformed + unplaced.length + groups.reduce((n, g) => n + g.rows.length, 0) };
}

interface TimelineProps {
  graph: DirectedGraph | null;
  selectedNode?: { id: string } | null;
  onNodeClick?: ({ node }: { node: string }) => void;
  /** Bumps when the graph is replaced; graphology mutates in place, so identity alone is not enough. */
  revision?: number;
}

function TimelineBase({ graph, selectedNode, onNodeClick, revision }: TimelineProps) {
  // `revision` stands in for the graph's contents, the same way DirectoryTree's does:
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const data = useMemo(() => buildTimeline(graph), [graph, revision]);
  const selectedId = selectedNode?.id;

  const renderRow = (row: PlacedRow, index: number) => {
    const selected = selectedId === row.nodeId;
    return (
      <div
        key={`${row.nodeId}-${index}`}
        title={row.confidence ? `confidence: ${row.confidence}` : undefined}
        onClick={() => onNodeClick?.({ node: row.nodeId })}
        style={{
          ...styles.row,
          background: selected ? '#1b2740' : 'transparent',
          color: selected ? '#fff' : '#cfe0f5',
        }}
      >
        <span style={styles.display}>{row.display}</span>
        <span style={styles.nodeLabel}>{row.label}</span>
        {row.field && <span style={styles.field}>{row.field}</span>}
      </div>
    );
  };

  return (
    <div style={styles.panel}>
      <div style={styles.header}>
        <div style={styles.title}>TIMELINE</div>
        <div style={styles.subtitle}>
          {data.total === 0
            ? 'No time data in the loaded graph.'
            : `${data.total} dated entr${data.total === 1 ? 'y' : 'ies'}`}
        </div>
      </div>
      <div style={styles.body}>
        {data.total === 0 ? null : (
          <>
            {data.groups.map((group) => (
              <div key={group.about}>
                <div style={styles.groupHeader}>
                  {group.title}
                  <span style={styles.count}>{group.rows.length}</span>
                </div>
                {group.rows.map(renderRow)}
              </div>
            ))}
            {data.unplaced.length > 0 && (
              <div>
                <div style={styles.groupHeader}>
                  UNPLACED
                  <span style={styles.count}>{data.unplaced.length}</span>
                </div>
                {data.unplaced.map((row, index) => {
                  const selected = selectedId === row.nodeId;
                  return (
                    <div
                      key={`${row.nodeId}-u-${index}`}
                      onClick={() => onNodeClick?.({ node: row.nodeId })}
                      style={{
                        ...styles.row,
                        background: selected ? '#1b2740' : 'transparent',
                        color: selected ? '#fff' : '#8b9bb4',
                      }}
                    >
                      <span style={styles.unplacedText}>{row.text}</span>
                      <span style={styles.nodeLabel}>{row.label}</span>
                      {row.field && <span style={styles.field}>{row.field}</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

const styles = {
  panel: {
    display: 'flex',
    flexDirection: 'column' as const,
    height: '100%',
    fontSize: 13,
  },
  header: {
    padding: '10px 12px',
    borderBottom: '1px solid #1e2a3d',
    flexShrink: 0,
  },
  title: { fontWeight: 600, color: '#fff', fontSize: 12, letterSpacing: 0.4 },
  subtitle: { marginTop: 4, color: '#64758f', fontSize: 11 },
  body: { padding: '6px 0', overflowY: 'auto' as const, flex: 1, minHeight: 0 },
  groupHeader: {
    position: 'sticky' as const,
    top: 0,
    display: 'flex',
    alignItems: 'center',
    padding: '6px 12px',
    background: '#0b0f18',
    borderBottom: '1px solid #1e2a3d',
    color: '#64758f',
    fontSize: 10,
    fontWeight: 600,
    letterSpacing: 0.5,
    userSelect: 'none' as const,
    zIndex: 1,
  },
  count: { marginLeft: 'auto', color: '#5b6d88', fontSize: 10 },
  row: {
    display: 'flex',
    alignItems: 'baseline',
    gap: 8,
    padding: '3px 12px',
    cursor: 'pointer',
    fontSize: 11,
  },
  display: {
    flexShrink: 0,
    minWidth: 84,
    fontVariantNumeric: 'tabular-nums' as const,
    color: '#9fc3ee',
    fontSize: 11,
    fontWeight: 600,
  },
  nodeLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
    flex: 1,
  },
  unplacedText: {
    flexShrink: 0,
    minWidth: 84,
    maxWidth: 110,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
    fontStyle: 'italic' as const,
    color: '#8b9bb4',
  },
  field: { flexShrink: 0, color: '#5b6d88', fontSize: 10 },
};

/** Memoised for the same reason DirectoryTree and NodeList are: a camera tick must not re-walk the graph. */
export const Timeline = memo(TimelineBase);