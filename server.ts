import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { generateMazeLevel, MAX_LEVELS } from './src/game/maze.ts';
import type {
  MazeLevel,
  PublicRoomSummary,
  RoomPlayerInfo,
  RoomStatePayload,
} from './src/game/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const MAX_PLAYERS_PER_ROOM = 8;
const RECONNECT_GRACE_MS = 15000;
const PLAYER_COLORS = [
  '#22D3EE', // Cyan
  '#F59E0B', // Amber
  '#A78BFA', // Violet
  '#FB7185', // Rose
  '#34D399', // Emerald
  '#38BDF8', // Sky
  '#F472B6', // Pink
  '#FACC15', // Yellow
];

interface ServerPlayer extends RoomPlayerInfo {
  ws: WebSocket | null;
  disconnectTimer: NodeJS.Timeout | null;
}

interface ServerRoom {
  code: string;
  hostId: string;
  level: number;
  fogOfWar: boolean;
  isPublic: boolean;
  status: 'WAITING' | 'IN_PROGRESS' | 'FINISHED';
  players: Map<string, ServerPlayer>;
  maze: MazeLevel | null;
  startedAtMs: number;
  matchTimer: NodeJS.Timeout | null;
  timeLimitMs: number;
  finishCount: number;
}

const rooms = new Map<string, ServerRoom>();
const clientMeta = new WeakMap<
  WebSocket,
  { playerId: string; roomCode: string | null; isAlive: boolean }
>();

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Runner';
  const cleaned = raw.replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, 16);
  return cleaned.length > 0 ? cleaned : 'Runner';
}

function sanitizeRoomCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = crypto.randomBytes(5);
    let code = '';
    for (let i = 0; i < 5; i++) {
      code += alphabet[bytes[i] % alphabet.length];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
}

function safeSend(ws: WebSocket | null, payload: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(room: ServerRoom, payload: unknown, excludeId?: string): void {
  const msg = JSON.stringify(payload);
  for (const player of room.players.values()) {
    if (excludeId && player.id === excludeId) continue;
    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(msg);
    }
  }
}

function toRoomPayload(room: ServerRoom): RoomStatePayload {
  return {
    code: room.code,
    hostId: room.hostId,
    level: room.level,
    fogOfWar: room.fogOfWar,
    isPublic: room.isPublic,
    status: room.status,
    players: Array.from(room.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      isHost: p.isHost,
      x: p.x,
      y: p.y,
      targetX: p.targetX,
      targetY: p.targetY,
      facingAngle: p.facingAngle,
      score: p.score,
      orbs: p.orbs,
      finishedRank: p.finishedRank,
      finishTimeMs: p.finishTimeMs,
    })),
  };
}

function getPublicRoomList(): PublicRoomSummary[] {
  const list: PublicRoomSummary[] = [];
  for (const room of rooms.values()) {
    if (!room.isPublic || room.status === 'FINISHED') continue;
    if (room.players.size >= MAX_PLAYERS_PER_ROOM) continue;
    const host = room.players.get(room.hostId);
    list.push({
      code: room.code,
      hostName: host?.name ?? 'Runner',
      playerCount: room.players.size,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      level: room.level,
      fogOfWar: room.fogOfWar,
      status: room.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'WAITING',
    });
  }
  return list;
}

function endMatch(room: ServerRoom): void {
  if (room.matchTimer) {
    clearTimeout(room.matchTimer);
    room.matchTimer = null;
  }
  if (room.status === 'FINISHED') return;
  room.status = 'FINISHED';
  broadcastToRoom(room, {
    type: 'match:ended',
    room: toRoomPayload(room),
  });
}

function startMatch(room: ServerRoom, targetLevel: number): void {
  if (room.matchTimer) {
    clearTimeout(room.matchTimer);
    room.matchTimer = null;
  }

  const level = Math.max(1, Math.min(MAX_LEVELS, Math.floor(targetLevel)));
  room.level = level;
  room.status = 'IN_PROGRESS';
  room.finishCount = 0;

  const maze = generateMazeLevel(level, room.fogOfWar);
  maze.initialTimeSeconds = Math.max(25, Math.round(maze.initialTimeSeconds * 1.35));
  room.maze = maze;
  room.startedAtMs = Date.now();
  room.timeLimitMs = maze.initialTimeSeconds * 1000;

  for (const player of room.players.values()) {
    player.x = maze.start.col + 0.5;
    player.y = maze.start.row + 0.5;
    player.targetX = player.x;
    player.targetY = player.y;
    player.facingAngle = 0;
    player.orbs = 0;
    player.finishedRank = null;
    player.finishTimeMs = null;
  }

  room.matchTimer = setTimeout(() => {
    endMatch(room);
  }, room.timeLimitMs + 1500);

  broadcastToRoom(room, {
    type: 'match:started',
    maze,
    room: toRoomPayload(room),
    startedAtMs: room.startedAtMs,
  });
}

function finalizeRemovePlayer(roomCode: string, playerId: string): void {
  const room = rooms.get(roomCode);
  if (!room) return;
  const player = room.players.get(playerId);
  if (!player) return;

  if (player.disconnectTimer) {
    clearTimeout(player.disconnectTimer);
    player.disconnectTimer = null;
  }

  room.players.delete(playerId);

  if (room.players.size === 0) {
    if (room.matchTimer) clearTimeout(room.matchTimer);
    rooms.delete(room.code);
    return;
  }

  if (room.hostId === playerId) {
    const nextHost = room.players.values().next().value;
    if (nextHost) {
      room.hostId = nextHost.id;
      nextHost.isHost = true;
    }
  }

  broadcastToRoom(room, {
    type: 'room:state',
    room: toRoomPayload(room),
  });

  if (room.status === 'IN_PROGRESS') {
    const allFinished = Array.from(room.players.values()).every(
      (p) => p.finishedRank !== null
    );
    if (allFinished) {
      endMatch(room);
    }
  }
}

function removePlayerImmediately(ws: WebSocket): void {
  const meta = clientMeta.get(ws);
  if (!meta || !meta.roomCode) return;
  const code = meta.roomCode;
  meta.roomCode = null;
  finalizeRemovePlayer(code, meta.playerId);
}

function schedulePlayerDisconnect(ws: WebSocket): void {
  const meta = clientMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const room = rooms.get(meta.roomCode);
  if (!room) {
    meta.roomCode = null;
    return;
  }

  const player = room.players.get(meta.playerId);
  if (!player || player.ws !== ws) return;

  player.ws = null;
  if (player.disconnectTimer) {
    clearTimeout(player.disconnectTimer);
  }
  const code = room.code;
  const pid = player.id;
  player.disconnectTimer = setTimeout(() => {
    finalizeRemovePlayer(code, pid);
  }, RECONNECT_GRACE_MS);
}

function pickPlayerColor(room: ServerRoom): string {
  const used = new Set(Array.from(room.players.values()).map((p) => p.color));
  for (const color of PLAYER_COLORS) {
    if (!used.has(color)) return color;
  }
  return PLAYER_COLORS[room.players.size % PLAYER_COLORS.length];
}

function createAndJoinRoom(
  ws: WebSocket,
  playerId: string,
  name: string,
  level: number,
  fogOfWar: boolean,
  isPublic: boolean
): void {
  removePlayerImmediately(ws);

  const code = generateRoomCode();
  const clampedLevel = Math.max(1, Math.min(MAX_LEVELS, Math.floor(level || 1)));

  const room: ServerRoom = {
    code,
    hostId: playerId,
    level: clampedLevel,
    fogOfWar: Boolean(fogOfWar),
    isPublic: Boolean(isPublic),
    status: 'WAITING',
    players: new Map(),
    maze: null,
    startedAtMs: 0,
    matchTimer: null,
    timeLimitMs: 0,
    finishCount: 0,
  };

  const player: ServerPlayer = {
    id: playerId,
    name,
    color: PLAYER_COLORS[0],
    isHost: true,
    x: 0.5,
    y: 0.5,
    targetX: 0.5,
    targetY: 0.5,
    facingAngle: 0,
    score: 0,
    orbs: 0,
    finishedRank: null,
    finishTimeMs: null,
    ws,
    disconnectTimer: null,
  };

  room.players.set(playerId, player);
  rooms.set(code, room);

  const meta = clientMeta.get(ws);
  if (meta) meta.roomCode = code;

  safeSend(ws, {
    type: 'room:joined',
    playerId,
    room: toRoomPayload(room),
  });
}

function joinExistingRoom(
  ws: WebSocket,
  playerId: string,
  name: string,
  rawCode: unknown
): void {
  const code = sanitizeRoomCode(rawCode);
  const room = rooms.get(code);
  if (!room) {
    safeSend(ws, {
      type: 'room:error',
      message: 'Room not found. Check the code and try again.',
    });
    return;
  }
  if (room.players.size >= MAX_PLAYERS_PER_ROOM) {
    safeSend(ws, { type: 'room:error', message: 'Room is full.' });
    return;
  }
  if (room.status === 'IN_PROGRESS') {
    safeSend(ws, {
      type: 'room:error',
      message: 'Match already in progress in this room.',
    });
    return;
  }

  removePlayerImmediately(ws);

  if (room.status === 'FINISHED') {
    room.status = 'WAITING';
  }

  const player: ServerPlayer = {
    id: playerId,
    name,
    color: pickPlayerColor(room),
    isHost: false,
    x: 0.5,
    y: 0.5,
    targetX: 0.5,
    targetY: 0.5,
    facingAngle: 0,
    score: 0,
    orbs: 0,
    finishedRank: null,
    finishTimeMs: null,
    ws,
    disconnectTimer: null,
  };

  room.players.set(playerId, player);
  const meta = clientMeta.get(ws);
  if (meta) meta.roomCode = code;

  safeSend(ws, {
    type: 'room:joined',
    playerId,
    room: toRoomPayload(room),
  });

  broadcastToRoom(
    room,
    {
      type: 'room:state',
      room: toRoomPayload(room),
    },
    playerId
  );
}

function handleRejoinRoom(
  ws: WebSocket,
  rawRoomCode: unknown,
  rawPreviousPlayerId: unknown
): void {
  const code = sanitizeRoomCode(rawRoomCode);
  if (!code || typeof rawPreviousPlayerId !== 'string') return;

  const room = rooms.get(code);
  if (!room) {
    safeSend(ws, {
      type: 'room:error',
      message: 'Previous room expired. Please join or create a new room.',
    });
    return;
  }

  const existing = room.players.get(rawPreviousPlayerId);
  if (!existing) return;

  if (existing.disconnectTimer) {
    clearTimeout(existing.disconnectTimer);
    existing.disconnectTimer = null;
  }

  existing.ws = ws;
  const meta = clientMeta.get(ws);
  if (meta) {
    meta.playerId = existing.id;
    meta.roomCode = room.code;
  }

  if (room.status === 'IN_PROGRESS' && room.maze) {
    safeSend(ws, {
      type: 'match:started',
      maze: room.maze,
      room: toRoomPayload(room),
      startedAtMs: room.startedAtMs,
    });
  } else {
    safeSend(ws, {
      type: 'room:joined',
      playerId: existing.id,
      room: toRoomPayload(room),
    });
  }
}

async function bootstrap(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({ ok: true, rooms: rooms.size });
  });

  app.get('/api/rooms', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({ rooms: getPublicRoomList() });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 16 * 1024,
    perMessageDeflate: false,
  });

  // 25s protocol ping/pong keepalive for Cloud Run & reverse proxies
  const heartbeatInterval = setInterval(() => {
    for (const ws of wss.clients) {
      const meta = clientMeta.get(ws);
      if (!meta) continue;
      if (!meta.isAlive) {
        ws.terminate();
        continue;
      }
      meta.isAlive = false;
      ws.ping();
    }
  }, 25000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  wss.on('connection', (ws) => {
    const playerId = crypto.randomUUID();
    clientMeta.set(ws, { playerId, roomCode: null, isAlive: true });

    ws.on('pong', () => {
      const meta = clientMeta.get(ws);
      if (meta) meta.isAlive = true;
    });

    safeSend(ws, { type: 'ws:welcome', playerId });

    ws.on('message', (data) => {
      const meta = clientMeta.get(ws);
      if (meta) meta.isAlive = true;

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      if (!msg || typeof msg.type !== 'string' || !meta) return;

      switch (msg.type) {
        case 'ws:ping': {
          safeSend(ws, { type: 'ws:pong' });
          break;
        }

        case 'room:rejoin': {
          handleRejoinRoom(ws, msg.code, msg.playerId);
          break;
        }

        case 'room:create': {
          const name = sanitizeName(msg.name);
          const level = typeof msg.level === 'number' ? msg.level : 1;
          const fogOfWar = Boolean(msg.fogOfWar);
          const isPublic = msg.isPublic !== false;
          createAndJoinRoom(ws, meta.playerId, name, level, fogOfWar, isPublic);
          break;
        }

        case 'room:join': {
          const name = sanitizeName(msg.name);
          joinExistingRoom(ws, meta.playerId, name, msg.code);
          break;
        }

        case 'room:quickmatch': {
          const name = sanitizeName(msg.name);
          const fogOfWar = Boolean(msg.fogOfWar);
          const openRoom = Array.from(rooms.values()).find(
            (r) =>
              r.isPublic &&
              r.status === 'WAITING' &&
              r.players.size < MAX_PLAYERS_PER_ROOM
          );
          if (openRoom) {
            joinExistingRoom(ws, meta.playerId, name, openRoom.code);
          } else {
            createAndJoinRoom(ws, meta.playerId, name, 1, fogOfWar, true);
          }
          break;
        }

        case 'room:leave': {
          removePlayerImmediately(ws);
          break;
        }

        case 'room:settings': {
          if (!meta.roomCode) return;
          const room = rooms.get(meta.roomCode);
          if (!room || room.hostId !== meta.playerId || room.status === 'IN_PROGRESS') return;
          if (typeof msg.level === 'number' && Number.isFinite(msg.level)) {
            room.level = Math.max(1, Math.min(MAX_LEVELS, Math.floor(msg.level)));
          }
          if (typeof msg.fogOfWar === 'boolean') {
            room.fogOfWar = msg.fogOfWar;
          }
          if (typeof msg.isPublic === 'boolean') {
            room.isPublic = msg.isPublic;
          }
          broadcastToRoom(room, { type: 'room:state', room: toRoomPayload(room) });
          break;
        }

        case 'match:start': {
          if (!meta.roomCode) return;
          const room = rooms.get(meta.roomCode);
          if (!room || room.hostId !== meta.playerId) return;
          const requestedLevel =
            typeof msg.level === 'number' && Number.isFinite(msg.level)
              ? msg.level
              : room.level;
          startMatch(room, requestedLevel);
          break;
        }

        case 'player:move': {
          if (!meta.roomCode) return;
          const room = rooms.get(meta.roomCode);
          if (!room || room.status !== 'IN_PROGRESS' || !room.maze) return;
          const player = room.players.get(meta.playerId);
          if (!player) return;

          const x = Number(msg.x);
          const y = Number(msg.y);
          const facingAngle = Number(msg.facingAngle);
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(facingAngle)) {
            return;
          }

          player.x = Math.max(0, Math.min(room.maze.cols, x));
          player.y = Math.max(0, Math.min(room.maze.rows, y));
          player.targetX = player.x;
          player.targetY = player.y;
          player.facingAngle = facingAngle;

          broadcastToRoom(
            room,
            {
              type: 'player:moved',
              playerId: player.id,
              x: player.x,
              y: player.y,
              facingAngle: player.facingAngle,
            },
            player.id
          );
          break;
        }

        case 'orb:claim': {
          if (!meta.roomCode) return;
          const room = rooms.get(meta.roomCode);
          if (!room || room.status !== 'IN_PROGRESS' || !room.maze) return;
          const player = room.players.get(meta.playerId);
          if (!player || typeof msg.orbId !== 'string') return;

          const orb = room.maze.orbs.find((o) => o.id === msg.orbId);
          if (!orb || orb.collected) return;

          const dist = Math.hypot(player.x - (orb.col + 0.5), player.y - (orb.row + 0.5));
          if (dist > 1.35) return;

          orb.collected = true;
          player.orbs += 1;
          player.score += Math.round(100 * (room.fogOfWar ? 1.5 : 1));

          if (room.matchTimer) {
            clearTimeout(room.matchTimer);
            const elapsed = Date.now() - room.startedAtMs;
            room.timeLimitMs += 3000;
            const remaining = Math.max(500, room.timeLimitMs - elapsed);
            room.matchTimer = setTimeout(() => endMatch(room), remaining + 1000);
          }

          broadcastToRoom(room, {
            type: 'orb:claimed',
            orbId: orb.id,
            byPlayerId: player.id,
            playerScore: player.score,
            playerOrbs: player.orbs,
          });
          break;
        }

        case 'player:finish': {
          if (!meta.roomCode) return;
          const room = rooms.get(meta.roomCode);
          if (!room || room.status !== 'IN_PROGRESS' || !room.maze) return;
          const player = room.players.get(meta.playerId);
          if (!player || player.finishedRank !== null) return;

          const dist = Math.hypot(
            player.x - (room.maze.exit.col + 0.5),
            player.y - (room.maze.exit.row + 0.5)
          );
          if (dist > 1.35) return;

          room.finishCount += 1;
          player.finishedRank = room.finishCount;
          player.finishTimeMs = Math.max(0, Date.now() - room.startedAtMs);
          const placementBonus = Math.max(100, 600 - (room.finishCount - 1) * 150);
          const mult = room.fogOfWar ? 1.5 : 1;
          player.score += Math.round((250 * room.level + placementBonus) * mult);

          broadcastToRoom(room, {
            type: 'player:finished',
            playerId: player.id,
            finishedRank: player.finishedRank,
            finishTimeMs: player.finishTimeMs,
            score: player.score,
          });

          const allDone = Array.from(room.players.values()).every(
            (p) => p.finishedRank !== null
          );
          if (allDone) {
            endMatch(room);
          }
          break;
        }
      }
    });

    ws.on('close', () => {
      schedulePlayerDisconnect(ws);
    });
  });

  const distDir = path.resolve(__dirname, 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const isProdRuntime =
    process.env.NODE_ENV === 'production' ||
    (process.env.npm_lifecycle_event === 'start' && fs.existsSync(distIndex));

  if (!isProdRuntime) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      if (fs.existsSync(distIndex)) {
        res.sendFile(distIndex);
      } else {
        res.status(404).send('Not found');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Labryrnth server listening on port ${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start Labryrnth server:', err);
  process.exit(1);
});
