import fs from 'node:fs';
import path from 'node:path';
import { CAPABILITIES_DIR } from './paths.mjs';
import { resolveWithin } from './safe-paths.mjs';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function canReadCapability(person, manifest) {
  const visibility = manifest.visibility ?? 'company';
  if (visibility === 'company') return true;
  if (visibility === 'team') return manifest.team === person.team;
  if (visibility === 'person') return manifest.owner === person.id;
  return false;
}

function safeJoin(base, rel) {
  return resolveWithin(base, rel, '能力包内部路径');
}

export function listCapabilities(person) {
  const packs = [];
  for (const entry of fs.readdirSync(CAPABILITIES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestFile = path.join(CAPABILITIES_DIR, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestFile)) continue;
    const manifest = readJson(manifestFile);
    if (!canReadCapability(person, manifest)) continue;
    packs.push({
      name: manifest.name ?? entry.name,
      version: manifest.version ?? '0.0.0',
      description: manifest.description ?? '',
      visibility: manifest.visibility ?? 'company',
      skills: (manifest.skills ?? []).map((skill) => ({
        name: skill.name,
        title: skill.title,
        description: skill.description,
      })),
    });
  }
  return packs;
}

const CAPABILITY_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i;

function assertCapabilityName(name) {
  if (typeof name !== 'string' || !CAPABILITY_NAME_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
    throw new Error(`invalid capability name: ${String(name)}`);
  }
}

export function getCapability(person, name, skillName = '') {
  assertCapabilityName(name);
  const packDir = path.join(CAPABILITIES_DIR, name);
  const manifestFile = path.join(packDir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw new Error(`capability pack not found: ${name}`);
  const manifest = readJson(manifestFile);
  if (!canReadCapability(person, manifest)) {
    throw new Error(`permission denied: capability pack ${name}`);
  }

  const result = {
    name: manifest.name ?? name,
    version: manifest.version ?? '0.0.0',
    description: manifest.description ?? '',
    visibility: manifest.visibility ?? 'company',
    instructions: '',
    checklist: '',
    skill: null,
    available_skills: manifest.skills ?? [],
  };

  const instructionsFile = path.join(packDir, 'instructions.md');
  if (fs.existsSync(instructionsFile)) result.instructions = fs.readFileSync(instructionsFile, 'utf8');

  if (manifest.checklist) {
    const checklistFile = safeJoin(packDir, manifest.checklist);
    if (fs.existsSync(checklistFile)) result.checklist = fs.readFileSync(checklistFile, 'utf8');
  }

  if (skillName) {
    const skill = (manifest.skills ?? []).find((item) => item.name === skillName);
    if (!skill) throw new Error(`skill not found in pack ${name}: ${skillName}`);
    const skillFile = safeJoin(packDir, skill.path);
    result.skill = {
      name: skill.name,
      title: skill.title,
      path: skill.path,
      content: fs.readFileSync(skillFile, 'utf8'),
    };
  }

  return result;
}
