'use strict';
const fs = require('node:fs');
const path = require('node:path');

const canonicalProjects = Object.freeze(
  require('../engine/dist/data/projects.json').map(project =>
    Object.freeze({ ...project, glossary: Object.freeze([...project.glossary]) })
  )
);
const canonicalProjectsCache = new WeakMap();

function isCanonicalProjects(list) {
  if (list === canonicalProjects) return true;
  if (!Array.isArray(list) || list.length !== canonicalProjects.length) return false;
  const cached = canonicalProjectsCache.get(list);
  if (cached !== undefined) return cached;
  let match = true;
  for (let i = 0; i < canonicalProjects.length; i++) {
    const a = list[i];
    const b = canonicalProjects[i];
    if (
      !a ||
      a.id !== b.id ||
      a.title !== b.title ||
      a.description !== b.description ||
      a.alignment !== b.alignment ||
      a.verdictLabel !== b.verdictLabel ||
      a.explanation !== b.explanation ||
      !Array.isArray(a.glossary) ||
      a.glossary.length !== b.glossary.length
    ) {
      match = false;
      break;
    }
    for (let j = 0; j < b.glossary.length; j++) {
      if (a.glossary[j] !== b.glossary[j]) {
        match = false;
        break;
      }
    }
    if (!match) break;
  }
  canonicalProjectsCache.set(list, match);
  return match;
}

// A single-process store. Put this file on a persistent volume in production.
class FileRoomStore {
  constructor(filename) {
    this.filename = path.resolve(filename);
    this.encodedRooms = new WeakMap();
    this.directoryReady = false;
  }

  load() {
    let source;
    try {
      source = fs.readFileSync(this.filename, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return validateSnapshot(JSON.parse(source));
  }

  save(rooms, changedRoom = null) {
    const changedSet = changedRoom instanceof Set ? changedRoom : null;
    const pending = [];
    const records = [];
    for (const room of rooms) {
      const dirty = changedSet ? changedSet.has(room) : (!changedRoom || room === changedRoom);
      let encoded = !dirty ? this.encodedRooms.get(room) : null;
      if (!encoded) {
        encoded = JSON.stringify(serializeRoom(room));
        pending.push([room, encoded]);
      }
      records.push(encoded);
    }
    const directory = path.dirname(this.filename);
    if (!this.directoryReady) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.directoryReady = true;
    }
    const temporary = this.filename + '.tmp';
    let fd;
    try {
      fd = fs.openSync(temporary, 'w', 0o600);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fd = fs.openSync(temporary, 'w', 0o600);
    }
    try {
      fs.writeFileSync(fd, '{"version":1,"rooms":[' + records.join(',') + ']}');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, this.filename);
    for (const [room, encoded] of pending) this.encodedRooms.set(room, encoded);
  }
}

function serializeState(state) {
  if (!state) return null;
  if (process.env.GAME_COMPACT_SNAPSHOTS !== '0' && isCanonicalProjects(state.projects)) {
    const { projects: _projects, ...compact } = state;
    return compact;
  }
  return state;
}

function serializeRoom(room) {
  const players = new Array(room.players.length);
  for (let i = 0; i < room.players.length; i++) {
    const { id, name, secret, admissionSource, removed, avatarId } = room.players[i];
    const entry = { id, name, secret, admissionSource };
    if (avatarId !== undefined) entry.avatarId = avatarId;
    if (removed) entry.removed = true;
    players[i] = entry;
  }
  return {
    code: room.code,
    hostId: room.hostId,
    admissionSource: room.admissionSource,
    ...(room.state ? {} : { social: room.social }),
    players,
    state: serializeState(room.state),
    lastActivity: room.lastActivity,
    deadline: room.deadline,
    revision: room.revision
  };
}

function validateSnapshot(snapshot) {
  if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.rooms)) {
    throw Error('Unsupported room snapshot');
  }
  const codes = new Set();
  const validSource = value =>
    value === undefined || value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
  for (const room of snapshot.rooms) {
    if (
      !room ||
      !/^[A-Z2-9]{6}$/.test(room.code) ||
      codes.has(room.code) ||
      !Array.isArray(room.players) ||
      room.players.length < 1 ||
      !Number.isFinite(room.lastActivity) ||
      !Number.isInteger(room.revision) ||
      !(room.deadline === null || Number.isFinite(room.deadline)) ||
      !validSource(room.admissionSource) ||
      !room.players.some(p => p.id === room.hostId) ||
      room.players.some(
        p =>
          typeof p.id !== 'string' ||
          typeof p.name !== 'string' ||
          !/^[a-f0-9]{64}$/.test(p.secret) ||
          !validSource(p.admissionSource) ||
          (p.removed !== undefined && typeof p.removed !== 'boolean')
      ) ||
      (room.state && room.state.version !== 1)
    ) {
      throw Error('Invalid room snapshot');
    }
    if (
      room.social &&
      (!Array.isArray(room.social.events) || room.social.events.length > 48 || !room.social.last || typeof room.social.last !== 'object')
    ) {
      throw Error('Invalid room social snapshot');
    }
    if (room.state && room.state.projects === undefined && Array.isArray(room.state.deckIds)) {
      room.state.projects = canonicalProjects;
    }
    codes.add(room.code);
  }
  return snapshot.rooms;
}

module.exports = { FileRoomStore, serializeRoom, validateSnapshot, canonicalProjects, isCanonicalProjects };
