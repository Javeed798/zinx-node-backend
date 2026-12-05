export const BOARD_KINDS = ['diagram', 'mindmap', 'concept', 'flowchart', 'brainstorm', 'workshop', 'floor'] as const;

export type BoardKind = (typeof BOARD_KINDS)[number];

export function isBoardKind(value: string): value is BoardKind {
  return (BOARD_KINDS as readonly string[]).includes(value);
}

const ENGINE: Record<BoardKind, string> = {
  diagram: 'canvas-v1',
  mindmap: 'mindmap-v1',
  concept: 'concept-v1',
  flowchart: 'flowchart-v1',
  brainstorm: 'brainstorm-v1',
  workshop: 'workshop-v1',
  floor: 'floor-v1',
};

export function engineForKind(kind: BoardKind): string {
  return ENGINE[kind];
}

export function defaultDocument(kind: BoardKind, title: string): { engine: string; document: unknown } {
  if (kind === 'diagram') {
    return {
      engine: 'canvas-v1',
      document: {
        version: 1,
        viewport: { x: 0, y: 0, scale: 1 },
        nodes: [],
        meta: {},
        nodeMeta: {},
        layers: [{ id: 'layer-default', name: 'Layer 1', visible: true, order: 0 }],
      },
    };
  }
  if (kind === 'mindmap') {
    return {
      engine: 'mindmap-v1',
      document: {
        version: 1,
        layout: 'right',
        nodes: [{ id: 'root', parentId: null, text: title, color: '#fef3c7', collapsed: false }],
      },
    };
  }
  if (kind === 'concept') {
    return {
      engine: 'concept-v1',
      document: {
        version: 1,
        nodes: [{ id: 'idea', text: title, x: 360, y: 220, color: '#dbeafe' }],
        links: [],
      },
    };
  }
  if (kind === 'flowchart') {
    return {
      engine: 'flowchart-v1',
      document: {
        version: 1,
        nodes: [{ id: 'start', type: 'start', text: 'Start', x: 360, y: 72 }],
        edges: [],
      },
    };
  }
  if (kind === 'brainstorm') {
    return {
      engine: 'brainstorm-v1',
      document: {
        version: 1,
        stickies: [{ id: 'seed', text: title, x: 280, y: 180, color: '#fef3c7', votes: 0, clusterId: 'ideas' }],
        clusters: [{ id: 'ideas', title: 'Ideas', color: '#fef3c7' }],
      },
    };
  }
  if (kind === 'workshop') {
    return {
      engine: 'workshop-v1',
      document: {
        version: 1,
        columns: [
          { id: 'well', title: 'What went well' },
          { id: 'change', title: 'What to change' },
          { id: 'actions', title: 'Actions' },
        ],
        cards: [],
        timer: { durationSec: 300, running: false, endsAt: null },
      },
    };
  }
  return {
    engine: 'floor-v1',
    document: {
      version: 1,
      pxPerMeter: 48,
      rooms: [{ id: 'room-1', name: 'Room', x: 80, y: 80, width: 240, height: 160, kind: 'room' }],
    },
  };
}

export function documentMatchesKind(kind: BoardKind, document: unknown): boolean {
  if (!document || typeof document !== 'object') return false;
  return (document as { engine?: unknown }).engine === ENGINE[kind];
}
