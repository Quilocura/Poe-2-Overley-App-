import { WebSocketServer } from 'ws'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exec, execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'

const run = promisify(exec)

// Configuração: account, character, token OAuth e intervalo de polling.
// Procura config.json na pasta atual, ao lado do executável e em %APPDATA%.
const CONFIG_FILES = [
  process.env.POE2_CONFIG,
  path.resolve('config.json'),
  path.join(path.dirname(process.execPath), 'config.json'),
  path.join(process.env.APPDATA || '', 'PoE2 Companion', 'config.json')
].filter(Boolean)
let config = { account: '', character: '', token: '', pollMs: 30000, port: 8766, league: 'Standard' }
const SCAN_PORT = Number(process.env.POE2_SCAN_PORT) || 8767
try {
  const configFile = CONFIG_FILES.find((file) => fs.existsSync(file))
  if (configFile) {
    config = { ...config, ...JSON.parse(fs.readFileSync(configFile, 'utf8')) }
    console.log('Configuração carregada de', configFile)
  }
} catch (e) {
  console.error('Erro no config.json:', e.message)
}

// Liga usada nas cotações. Pode ser trocada automaticamente quando o mercado
// oficial anuncia uma nova liga (ver "Sincronização automática da liga").
let activeLeague = String(config.league || 'Standard').slice(0, 60) || 'Standard'
let activeLeagueSource = 'config'

// Fallback: dados extraídos da API do poe.ninja (para testar sem token).
global.window = {}
await import('./items-data.js')
const baseCharacter = {
  name: 'ResurrectForbidden',
  level: 100,
  ascendancy: 'Gemling Legionnaire',
  items: [
    ...window.ITEMS_DATA.items,
    ...window.ITEMS_DATA.jewels,
    ...window.ITEMS_DATA.flasks
  ],
  resistances: { fogo: 75, frio: 75, raios: 75, caos: 22 },
  source: 'snapshot'
}

const SLOT_PT = {
  Weapon: 'Arma 1', Weapon2: 'Arma 2', Offhand: 'Mão secundária',
  Offhand2: 'Mão secundária', Ring: 'Anel 1', Ring2: 'Anel 2',
  Amulet: 'Amuleto', Helm: 'Capacete', BodyArmour: 'Corpo',
  Gloves: 'Luvas', Boots: 'Botas', Belt: 'Cinto', Jewel: 'Joia'
}
function cleanMod(s) {
  return String(s || '')
    .replace(/\[[^\]|]+\|([^\]]+)\]/g, '$1')
    .replace(/\[([^\]]+)\]/g, '$1')
}
function resistanceContributions(items = []) {
  const keys = ['fogo', 'frio', 'raios', 'caos']
  const map = { fire: 'fogo', cold: 'frio', lightning: 'raios', chaos: 'caos' }
  const result = {}
  keys.forEach(k => (result[k] = []))
  for (const item of items) {
    const slot = SLOT_PT[item.slot] || item.slot || 'Item'
    const name = item.name || item.base || item.type || 'Sem nome'
    const mods = [...(item.implicit || []), ...(item.mods || [])].map(cleanMod)
    for (const mod of mods) {
      const all = mod.match(/([+-]?\d+)%\s*(?:to\s*)?all\s+elemental\s+resistances?/i)
      if (all) {
        const v = Number(all[1])
        ;['fogo', 'frio', 'raios'].forEach(k => result[k].push({ slot, name, value: v }))
        continue
      }
      const m = mod.match(/([+-]?\d+)%.*?(fire|cold|lightning|chaos)\s+resistance/i)
      if (m) {
        const v = Number(m[1])
        result[map[m[2].toLowerCase()]].push({ slot, name, value: v })
      }
    }
  }
  return result
}
baseCharacter.resistanceItems = resistanceContributions(baseCharacter.items)

// Mapa de exemplo. Substitua pelo resultado do OCR quando o F8 capturar o tooltip.
const sampleMap = {
  name: 'Tangled Thicket', tier: 16,
  mods: [
    'Monsters deal 45% extra Physical Damage',
    'Players have 30% less Energy Shield Recharge',
    'Monsters cannot be Stunned',
    'Players have 20% less Recovery Rate of Life and Energy Shield',
    'Monsters have 25% increased Attack Speed',
    'Area has 18% increased Monster density'
  ]
}

async function poe2Running() {
  try {
    const { stdout } = await run('tasklist')
    // Steam usa PathOfExileSteam.exe; standalone usa PathOfExile2.exe.
    return /PathOfExile(?:2|Steam)?\.exe/i.test(stdout)
  } catch {
    return false
  }
}

function parseResistances(stats = []) {
  const out = {}
  const map = { fire: 'fogo', cold: 'frio', lightning: 'raios', chaos: 'caos' }
  for (const s of stats) {
    const text = String(s || '')
    for (const [en, pt] of Object.entries(map)) {
      const m = text.match(new RegExp('(-?\\d+)%.*' + en, 'i'))
      if (m) out[pt] = Number(m[1])
    }
  }
  return out
}

const BUILD_RES_KEYS = ['fogo', 'frio', 'raios', 'caos']
const BUILD_DAMAGE_TYPES = ['physical', 'fire', 'cold', 'lightning', 'chaos']

function itemModLines(item) {
  return [...(item?.implicit || []), ...(item?.mods || [])].map(cleanMod)
}

function itemPropertyLines(item) {
  return (item?.properties || []).map((p) => (
    typeof p === 'string'
      ? p
      : `${p.name || ''}: ${(p.values || []).map((v) => (Array.isArray(v) ? v[0] : v)).join(' ')}`
  ))
}

function propertyNumber(property, label) {
  let m = property.match(new RegExp(`${label}\\s*:\\s*([\\d.]+)`, 'i'))
  if (m) return Number(m[1])
  m = property.match(new RegExp(`([\\d.]+)\\s*${label}`, 'i'))
  return m ? Number(m[1]) : 0
}

// Lê os itens equipados e resume a build: resistências, defesas, dano e mecânicas.
// É uma estimativa por regras (não é o Path of Building): não soma passivas nem buffs.
function analyzeBuild(items = [], apiStats = []) {
  const resistances = Object.fromEntries(BUILD_RES_KEYS.map((k) => [k, 0]))
  const totals = { life: 0, es: 0, armour: 0, evasion: 0, deflection: 0, weaponDps: 0 }
  const damage = Object.fromEntries(BUILD_DAMAGE_TYPES.map((t) => [t, 0]))
  const flags = {
    armour: false, evasion: false, energyShield: false, life: false,
    regen: false, leech: false, stun: false, stunThreshold: false,
    block: false, deflect: false,
    projectile: false, melee: false, spell: false, attack: false,
    minion: false, ailment: false, flasks: false
  }

  for (const item of items) {
    const slot = String(item?.slot || '')
    const mods = itemModLines(item)
    const properties = itemPropertyLines(item)
    const text = [...mods, ...properties].join('\n')
    let flatEvasion = 0
    let flatEs = 0
    let flatArmour = 0
    let incEvasion = 0
    let incEs = 0
    let incArmour = 0

    for (const mod of mods) {
      let m
      if ((m = mod.match(/([+-]?\d+)%\s*(?:to\s*)?all\s+elemental\s+resistances?/i))) {
        for (const k of ['fogo', 'frio', 'raios']) resistances[k] += Number(m[1])
      }
      if ((m = mod.match(/([+-]?\d+)%[^\n]*?(fire|cold|lightning|chaos)\s+resistance/i))) {
        const key = { fire: 'fogo', cold: 'frio', lightning: 'raios', chaos: 'caos' }[m[2].toLowerCase()]
        if (key) resistances[key] += Number(m[1])
      }
      if ((m = mod.match(/([+-]?\d+) to maximum Life/i))) totals.life += Number(m[1])
      if ((m = mod.match(/([+-]?\d+) to maximum Energy Shield/i))) flatEs += Number(m[1])
      if ((m = mod.match(/([+-]?\d+) to (?:Armour|Armour Rating)/i))) flatArmour += Number(m[1])
      if ((m = mod.match(/([+-]?\d+) to (?:Evasion|Evasion Rating)/i))) flatEvasion += Number(m[1])

      if ((m = mod.match(/(\d+)% increased Armour and Evasion/i))) {
        incArmour += Number(m[1])
        incEvasion += Number(m[1])
      } else if ((m = mod.match(/(\d+)% increased Evasion and Energy Shield/i))) {
        incEvasion += Number(m[1])
        incEs += Number(m[1])
      } else {
        if ((m = mod.match(/(\d+)% increased (?:Armour|Armour Rating)(?! and )/i))) incArmour += Number(m[1])
        if ((m = mod.match(/(\d+)% increased (?:Evasion|Evasion Rating)(?! and )/i))) incEvasion += Number(m[1])
        if ((m = mod.match(/(\d+)% increased (?:Energy Shield|maximum Energy Shield)/i))) incEs += Number(m[1])
      }

      if ((m = mod.match(/Adds? (\d+) to (\d+) (Physical|Fire|Cold|Lightning|Chaos) Damage/i))) {
        damage[m[3].toLowerCase()] += (Number(m[1]) + Number(m[2])) / 2
      }
      if ((m = mod.match(/Gain (\d+)% of .*? as Extra (Physical|Fire|Cold|Lightning|Chaos) Damage/i))) {
        damage[m[2].toLowerCase()] += Number(m[1]) * 2
      }
      if ((m = mod.match(/(\d+)% increased (Physical|Fire|Cold|Lightning|Chaos|Elemental) Damage/i))) {
        const value = Number(m[1]) / 10
        const type = m[2].toLowerCase()
        if (type === 'elemental') {
          damage.fire += value
          damage.cold += value
          damage.lightning += value
        } else {
          damage[type] += value
        }
      }
    }

    for (const property of properties) {
      flatArmour += propertyNumber(property, 'Armour(?: Rating)?')
      flatEvasion += propertyNumber(property, 'Evasion(?: Rating)?')
      flatEs += propertyNumber(property, 'Energy Shield')
      const aps = Number((property.match(/Attacks per Second\s*:\s*([\d.]+)/i) || [])[1] || 0)
      const range = property.match(/(Physical|Fire|Cold|Lightning|Chaos) Damage\s*:\s*([\d.]+)\s*[-–]\s*([\d.]+)/i)
      if (range) {
        const average = (Number(range[2]) + Number(range[3])) / 2
        damage[range[1].toLowerCase()] += average
        if (aps > 0) totals.weaponDps += average * aps
      }
    }

    if (/arma|weapon/i.test(slot)) {
      const base = String(item?.base || item?.type || '').toLowerCase()
      if (/spear|sword|axe|mace|claw|dagger|flail/.test(base)) damage.physical += 20
      if (/bow|crossbow|wand|staff|sceptre/.test(base) && damage.physical === 0 && damage.fire + damage.cold + damage.lightning + damage.chaos === 0) {
        damage.lightning += 10
      }
      flags.attack = true
    }

    if (/skill|gem/i.test(slot)) {
      const skillText = `${item?.name || ''} ${item?.base || ''} ${item?.type || ''}`.toLowerCase()
      if (/lightning|spark|storm|thunder|arc|shock/.test(skillText)) damage.lightning += 20
      if (/fire|flame|ignite|explosive|comet|magma|fireball/.test(skillText)) damage.fire += 20
      if (/cold|ice|frost|freeze|chill/.test(skillText)) damage.cold += 20
      if (/chaos|poison|toxic|plague|essence drain|contagion/.test(skillText)) damage.chaos += 20
      if (/physical|bone|blood|slam|strike|arrow|shot|spear/.test(skillText)) damage.physical += 10
      if (/summon|raise|skeletal|minion|companion/.test(skillText)) flags.minion = true
      if (/spell|cast|nova|bolt|comet|fireball|spark|contagion|hex/.test(skillText)) flags.spell = true
      if (/attack|arrow|shot|strike|slam|flurry|wave/.test(skillText)) flags.attack = true
      if (/projectile|arrow|shot|bolt|spark|wave/.test(skillText)) flags.projectile = true
      if (/melee|strike|slam|flurry/.test(skillText)) flags.melee = true
    }

    totals.armour += flatArmour * (1 + incArmour / 100)
    totals.evasion += flatEvasion * (1 + incEvasion / 100)
    totals.es += flatEs * (1 + incEs / 100)

    if (/regenerat|regen/i.test(text)) flags.regen = true
    if (/leech/i.test(text)) flags.leech = true
    if (/chance to stun|stun buildup|increased stun duration/i.test(text)) flags.stun = true
    if (/stun threshold|cannot be stunned/i.test(text)) flags.stunThreshold = true
    if (/block/i.test(text)) flags.block = true
    if (/deflect/i.test(text)) {
      flags.deflect = true
      const m = text.match(/(\d+)% of Evasion Rating/i)
      if (m) totals.deflection += totals.evasion * Number(m[1]) / 100
    }
    if (/projectile/i.test(text)) flags.projectile = true
    if (/melee/i.test(text)) flags.melee = true
    if (/minion|summon|raise|skeletal/i.test(text)) flags.minion = true
    if (/ailment|ignite|shock|chill|freeze/i.test(text)) flags.ailment = true
    if (/flask|charm/i.test(text)) flags.flasks = true
    if (/attack/i.test(text)) flags.attack = true
    if (/spell|cast/i.test(text)) flags.spell = true
  }

  const statResistances = parseResistances(apiStats)
  const hasApiResistances = BUILD_RES_KEYS.some((k) => Number.isFinite(statResistances[k]))
  for (const key of BUILD_RES_KEYS) {
    resistances[key] = Number(statResistances[key] ?? resistances[key] ?? 0)
  }

  totals.armour = Math.round(totals.armour)
  totals.evasion = Math.round(totals.evasion)
  totals.es = Math.round(totals.es)
  totals.deflection = Math.round(totals.deflection)
  totals.weaponDps = Math.round(totals.weaponDps)

  const damageTypes = Object.entries(damage)
    .map(([type, weight]) => ({ type, weight: Math.round(weight * 10) / 10 }))
    .filter((entry) => entry.weight > 0)
    .sort((a, b) => b.weight - a.weight)
  const mainDamage = damageTypes[0]?.type || 'unknown'

  return {
    resistances,
    resistanceSource: hasApiResistances ? 'api' : items.length ? 'gear' : 'unknown',
    ...totals,
    mainDamage,
    damageTypes,
    style: flags.minion ? 'minion' : flags.projectile ? 'ranged' : flags.melee ? 'melee' : flags.spell && !flags.attack ? 'spell' : 'attack',
    flags: {
      ...flags,
      armour: totals.armour > 0,
      evasion: totals.evasion > 0,
      energyShield: totals.es > 0,
      life: totals.life > 0
    },
    itemCount: items.length,
    estimated: true
  }
}

baseCharacter.build = analyzeBuild(baseCharacter.items)
baseCharacter.resistances = baseCharacter.build.resistances

if (process.argv.includes('--print-build')) {
  console.log(JSON.stringify({ character: baseCharacter.name, build: baseCharacter.build }, null, 2))
  process.exit(0)
}

// O JSON oficial marca palavras com [Texto|Texto exibido]. Sem limpar, as
// regexes de vida/resistência não casam com "+23 to maximum [EnergyShield|...]".
function stripPoeMarkup(value) {
  return String(value == null ? '' : value)
    .replace(/\[([^\]|]+)\|([^\]]+)\]/g, '$2')
    .replace(/\[([^\]]+)\]/g, '$1')
}

// A API devolve a classe como "Druid1"; o overlay mostra "Druid".
function classLabel(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const known = {
    warrior: 'Warrior', ranger: 'Ranger', witch: 'Witch', monk: 'Monk',
    druid: 'Druid', mercenary: 'Mercenary', sorceress: 'Sorceress',
    huntress: 'Huntress', shadow: 'Shadow', templar: 'Templar',
    marauder: 'Marauder', duelist: 'Duelist', scion: 'Scion'
  }
  const base = raw.replace(/\d+$/, '').toLowerCase()
  return known[base] || raw.replace(/\d+$/, '')
}

// Converte o JSON oficial de personagem (api.pathofexile.com/character/poe2)
// para o formato usado pelo overlay. Serve tanto para o token OAuth quanto
// para o JSON que o Path of Building guarda em poe_api_response.json.
function characterFromApiPayload(c, source = 'api') {
  const mapItem = (x, slot) => ({
    slot,
    name: stripPoeMarkup(x.name || ''),
    base: stripPoeMarkup(x.baseType || ''),
    type: stripPoeMarkup(x.typeLine || ''),
    icon: x.icon || '',
    frame: x.frameTypeId || x.frameType || 0,
    properties: (x.properties || []).map((p) => ({
      ...p,
      name: stripPoeMarkup(p.name),
      values: (p.values || []).map((v) => (
        Array.isArray(v) ? [stripPoeMarkup(v[0]), ...v.slice(1)] : stripPoeMarkup(v)
      ))
    })),
    mods: (x.explicitMods || []).map(m => stripPoeMarkup(typeof m === 'string' ? m : m.description || '')),
    implicit: (x.implicitMods || []).map(m => stripPoeMarkup(typeof m === 'string' ? m : m.description || '')),
    runeMods: (x.runeMods || []).map(m => stripPoeMarkup(typeof m === 'string' ? m : m.description || ''))
  })
  const items = (c.equipment || []).map((x) => mapItem(x, x.inventoryId))
  const jewels = (c.jewels || []).map((x) => mapItem(x, 'Jewel'))
  const skills = (c.skills || []).map((x) => mapItem(x, 'Skill'))
  const build = analyzeBuild([...items, ...jewels, ...skills], c.stats || [])
  return {
    name: c.name,
    level: c.level,
    ascendancy: classLabel(c.ascendancyClass ?? c.ascendancy ?? c.class ?? ''),
    league: c.league || '',
    items,
    resistances: build.resistances,
    resistanceItems: resistanceContributions([...items, ...jewels]),
    build,
    source
  }
}

async function fetchLiveCharacter() {
  if (!config.account || !config.character || !config.token) return null
  const url = `https://api.pathofexile.com/character/poe2/${encodeURIComponent(config.character)}`
  const r = await fetch(url, {
    headers: {
      Authorization: `Bearer ${config.token}`,
      'User-Agent': 'PoE2 Companion/1.0'
    }
  })
  if (!r.ok) throw new Error('API GGG respondeu ' + r.status)
  const json = await r.json()
  return characterFromApiPayload(json.character || json, 'api')
}

// ---------- Importação do Path of Building (PoE2) ----------
// A GGG não publica personagens de PoE2 no site e o cadastro de novos apps
// OAuth está fechado, então a build vem do próprio Path of Building: ele
// guarda a última resposta da API oficial em "poe_api_response.json" e as
// builds salvas em XML. Tudo é lido do disco do usuário, sob demanda.
const POB_DIRS = [
  path.join(process.env.APPDATA || '', 'Path of Building Community (PoE2)'),
  path.join(process.env.LOCALAPPDATA || '', 'Path of Building Community (PoE2)'),
  path.join(process.env.APPDATA || '', 'Path of Building (PoE2)')
].filter((dir) => dir && !dir.startsWith('Path'))

const POB_BUILD_DIRS = [
  path.join(process.env.USERPROFILE || '', 'Documents', 'Path of Building (PoE2)', 'Builds'),
  path.join(process.env.USERPROFILE || '', 'OneDrive', 'Documents', 'Path of Building (PoE2)', 'Builds'),
  path.join(process.env.USERPROFILE || '', 'Documents', 'Path of Building', 'Builds')
].filter((dir) => dir && !dir.startsWith('Documents'))

function newestFile(file) {
  try { return fs.statSync(file).mtimeMs } catch { return 0 }
}

// Acha o dado mais recente do PoB: primeiro o cache da API oficial, depois
// qualquer build .xml/.build salva.
function findPobSource() {
  const found = []
  for (const dir of POB_DIRS) {
    const file = path.join(dir, 'poe_api_response.json')
    const at = newestFile(file)
    if (at) found.push({ kind: 'api', file, at })
  }
  for (const dir of POB_BUILD_DIRS) {
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (!/\.(xml|build)$/i.test(name)) continue
      const file = path.join(dir, name)
      const at = newestFile(file)
      if (at) found.push({ kind: 'xml', file, at })
    }
  }
  return found.sort((a, b) => b.at - a.at)[0] || null
}

// Converte uma build XML do PoB (itens no formato do Ctrl+C + slots).
function characterFromPobXml(text, fallbackName = '') {
  const buildMatch = text.match(/<Build\b([^>]*)>/i)
  const attr = (name) => {
    const m = buildMatch && buildMatch[1].match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, 'i'))
    return m ? m[1] : ''
  }
  const slots = new Map()
  for (const m of text.matchAll(/<Slot\b([^>]*)\/?>/gi)) {
    const nameMatch = m[1].match(/name="([^"]*)"/i)
    const idMatch = m[1].match(/itemId="([^"]*)"/i)
    if (nameMatch && idMatch) slots.set(idMatch[1], nameMatch[1])
  }
  const items = []
  for (const m of text.matchAll(/<Item\b([^>]*)>([\s\S]*?)<\/Item>/gi)) {
    const idMatch = m[1].match(/id="([^"]+)"/i)
    const parsed = parseCopiedItem(m[2])
    const line = (parsed.name || parsed.baseType || '').trim()
    if (!line) continue
    items.push({
      slot: (idMatch && slots.get(idMatch[1])) || 'Item',
      name: parsed.name || '',
      base: parsed.baseType || '',
      type: parsed.baseType || parsed.name || '',
      icon: '',
      frame: 0,
      properties: (parsed.properties || []).map((p) => ({ name: p.label, values: [[p.value, 0]] })),
      mods: parsed.explicit || [],
      implicit: parsed.implicit || []
    })
  }
  const build = analyzeBuild(items)
  return {
    name: attr('name') || fallbackName || 'Personagem',
    level: Number(attr('level')) || 0,
    ascendancy: classLabel(attr('ascendClassName') || attr('className')),
    league: attr('league') || '',
    items,
    resistances: build.resistances,
    resistanceItems: resistanceContributions(items),
    build,
    source: 'pob'
  }
}

function importPobCharacter() {
  const source = findPobSource()
  if (!source) {
    throw new Error('Não achei o Path of Building. Abra o PoB2, importe seu personagem e clique em "Importar do PoB" de novo.')
  }
  const text = fs.readFileSync(source.file, 'utf8')
  let character
  if (source.kind === 'api') {
    const json = JSON.parse(text)
    character = characterFromApiPayload(json.character || json, 'pob')
  } else {
    const fallbackName = path.basename(source.file).replace(/\.(xml|build)$/i, '')
    character = characterFromPobXml(text, fallbackName)
  }
  if (!character.items.length) throw new Error('O arquivo do Path of Building não tem itens legíveis.')
  character.importedFrom = source.file
  character.importedAt = source.at
  return character
}

// Import character from poe.ninja pathOfBuildingExport (base64 gzipped PoB XML)
function importFromNinjaPoBExport(pobExportBase64, fallbackName = 'poe.ninja') {
  try {
    const zlib = require('node:zlib')
    const buffer = Buffer.from(pobExportBase64, 'base64')
    const xml = zlib.gunzipSync(buffer).toString('utf8')
    const character = characterFromPobXml(xml, fallbackName)
    character.source = 'poeninja'
    return character
  } catch (error) {
    throw new Error('Falha ao decodificar export do poe.ninja: ' + error.message)
  }
}

// ============================================================
// poe.ninja character search/import via browser (CDP)
// ============================================================

// Known leagues with their version/snapshot for poe.ninja API
// These are extracted from the character page HTML (astro-island props).
const NINJA_LEAGUES = [
  { id: 'standard', name: 'Standard', version: 'd5cab16a270639e0f76c53cdf309fbf4cb49df982c763c435bef1ae0f9b5ed20', snapshot: 'standard' },
  { id: 'forbidden-rites', name: 'Forbidden Rites', version: 'd2192fdfed86e882b7f878e93b5004c05abc83fb8ea42f5252e670b821a7a187', snapshot: 'forbidden-rites' },
  // Covens version/snapshot to be added when available
]

async function ninjaSearchCharacters(name, ws) {
  const results = []
  for (const league of NINJA_LEAGUES) {
    try {
      const searchUrl = `https://poe.ninja/api/protected/poe2/builds/${league.version}/search?overview=${league.snapshot}&name=${encodeURIComponent(name)}`
      const response = await fetchWithBrowser(searchUrl)
      if (response && response.status === 200 && response.body) {
        const characters = parseSearchProtobuf(response.body, league)
        for (const char of characters) {
          if (char.name.toLowerCase() === name.toLowerCase()) {
            results.push({ ...char, league: league.id, leagueName: league.name })
          }
        }
      }
    } catch (error) {
      console.log(`poe.ninja search failed for ${league.id}:`, error.message)
    }
  }
  if (ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'ninja-search-result', data: { ok: true, results } }))
  }
}

async function ninjaImportCharacter({ league, version, snapshot, name, account }, ws) {
  try {
    const charUrl = `https://poe.ninja/api/protected/characters/poe2/builds/${version}/character?account=${encodeURIComponent(account || '')}&name=${encodeURIComponent(name)}&overview=${encodeURIComponent(snapshot)}`
    const response = await fetchWithBrowser(charUrl)
    if (!response || response.status !== 200 || !response.body) {
      throw new Error('Falha ao buscar personagem no poe.ninja (status ' + (response?.status || 'erro') + ')')
    }
    const data = JSON.parse(response.body)
    
    let character
    // Prefer the PoB export (base64 gzipped XML) for accurate build import
    if (data.pathOfBuildingExport) {
      character = importFromNinjaPoBExport(data.pathOfBuildingExport, name)
      character.league = league
    } else {
      // Fallback to JSON mapping
      character = characterFromApiPayload(data, 'poeninja')
      character.league = league
    }
    
    sessionCharacter = character
    current = character
    broadcast({ type: 'character', data: character, ts: Date.now() })
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'ninja-import-result', data: { ok: true, name: character.name, level: character.level, league: character.league, items: character.items.length } }))
    }
    console.log('Build importada do poe.ninja:', character.name, `(${character.items.length} itens, ${league})`)
  } catch (error) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'ninja-import-result', data: { ok: false, error: error.message } }))
    }
    console.log('Falha ao importar do poe.ninja:', error.message)
  }
}

// Fetch via the overlay's browser (CDP) to bypass Cloudflare
async function fetchWithBrowser(url) {
  // This will be called from the pc-agent but needs the overlay's browser.
  // We'll use a simple HTTP request first; if it fails with 403, we'd need
  // to delegate to the overlay. For now, we'll rely on the overlay doing the fetch.
  // Actually, the overlay already has the browser infrastructure. Let's make
  // the overlay do the fetch via a new IPC handler.
  // For pc-agent, we'll just return a marker that the overlay should handle it.
  return { status: 403, body: null, needsOverlay: true, url }
}

function parseSearchProtobuf(buf, league) {
  // The search endpoint returns a protobuf. For now, we'll return empty
  // and rely on the overlay to do the search via browser and parse HTML.
  // This is a placeholder - the real implementation will be in the overlay.
  return []
}

function numericStat(item, patterns) {
  const text = [...(item.implicitMods || item.implicit || []), ...(item.explicitMods || item.mods || [])]
    .map(m => stripPoeMarkup(typeof m === 'string' ? m : m.description || '')).join('\n')
  return patterns.reduce((sum, re) => sum + [...text.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0), 0)
}
function itemValue(item) {
  const properties = (item.properties || []).map(p => `${p.name || ''} ${(p.values || []).map(v => Array.isArray(v) ? v[0] : v).join(' ')}`).join('\n')
  const life = numericStat(item, [/([+-]?\d+) to maximum Life/gi])
  const es = numericStat(item, [/([+-]?\d+) to maximum Energy Shield/gi]) + Number((properties.match(/Energy Shield\s+([\d.]+)/i) || [])[1] || 0)
  const armour = numericStat(item, [/([+-]?\d+) to (?:Armour|Armour Rating)/gi]) + Number((properties.match(/Armour(?: Rating)?\s+([\d.]+)/i) || [])[1] || 0)
  const evasion = numericStat(item, [/([+-]?\d+) to (?:Evasion|Evasion Rating)/gi]) + Number((properties.match(/Evasion(?: Rating)?\s+([\d.]+)/i) || [])[1] || 0)
  const res = numericStat(item, [/([+-]?\d+)%[^\n]*(?:Fire|Cold|Lightning|Chaos) Resistance/gi])
    + 3 * numericStat(item, [/([+-]?\d+)%\s*(?:to\s*)?all Elemental Resistances?/gi])
  const flatPositive = numericStat(item, [/\+?([1-9]\d{0,2})%[^\n]*(?:Attack|Cast|Movement|Projectile) Speed/gi])
  const aps = Number((properties.match(/Attacks per Second\s+([\d.]+)/i) || [])[1] || 0)
  const weaponRanges = [...properties.matchAll(/(?:Physical|Elemental|Fire|Cold|Lightning|Chaos) Damage\s+([\d.]+)\s*[-–]\s*([\d.]+)/gi)]
  const weaponDps = weaponRanges.reduce((n, m) => n + (Number(m[1]) + Number(m[2])) / 2, 0) * aps
  return (weaponDps * 0.5) + life + es * 1.15 + armour * 0.12 + evasion * 0.08 + res * 1.7 + flatPositive * 1.2
}
function normalizeTradeItem(entry, slot) {
  const x = entry.item || {}
  return {
    slot, name: x.name || '', base: x.baseType || '', type: x.typeLine || x.baseType || '',
    icon: x.icon || '', frame: x.frameType || 0, properties: x.properties || [],
    mods: (x.explicitMods || []).map(m => typeof m === 'string' ? m : m.description || ''),
    implicit: (x.implicitMods || []).map(m => typeof m === 'string' ? m : m.description || ''),
    itemText: [...(x.properties || []).map(p => `${p.name}: ${(p.values || []).map(v => Array.isArray(v) ? v[0] : v).join(' ')}`), ...(x.explicitMods || [])].join('\n'),
    price: entry.listing?.price || null
  }
}
async function recommendTradeUpgrade(data, ws) {
  const slot = String(data.slot || '')
  const currentItem = current.items.find(x => (SLOT_PT[x.inventoryId || x.slot] || x.slot) === slot)
  const base = String(data.base || currentItem?.baseType || currentItem?.typeLine || '').trim().slice(0, 100)
  if ((current.source !== 'api' && current.source !== 'website' && current.source !== 'pob') || !currentItem) throw new Error('Conecte sua conta no overlay (aba Mapa) para cotar itens.')
  if (!base) throw new Error('Não consegui identificar a base/categoria deste item.')
  const league = String(data.league || activeLeague || 'Standard').slice(0, 60)
  const headers = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'PoE2 Companion/1.0' }
  const search = await fetch(`https://www.pathofexile.com/api/trade2/search/poe2/${encodeURIComponent(league)}`, {
    method: 'POST', headers,
    body: JSON.stringify({ query: { status: { option: 'online' }, type: base }, sort: { price: 'asc' } })
  })
  const searchResult = await search.json().catch(() => ({}))
  if (!search.ok || !searchResult.id) throw new Error(searchResult.error?.message || `Mercado respondeu ${search.status}`)
  const ids = (searchResult.result || []).slice(0, 10)
  if (!ids.length) throw new Error('Não há anúncios online para essa base no momento.')
  const fetched = await fetch(`https://www.pathofexile.com/api/trade2/fetch/${ids.join(',')}?query=${encodeURIComponent(searchResult.id)}&exchange=false`, { headers: { accept: 'application/json', 'user-agent': 'PoE2 Companion/1.0' } })
  const fetchedJson = await fetched.json().catch(() => ({}))
  if (!fetched.ok) throw new Error(fetchedJson.error?.message || `Não consegui ler os anúncios (${fetched.status}).`)
  const candidates = (fetchedJson.result || []).map(x => normalizeTradeItem(x, slot))
  const before = itemValue(currentItem)
  const ranked = candidates.map(item => ({ item, gain: itemValue(item) - before })).sort((a, b) => b.gain - a.gain)
  const best = ranked.find(x => x.gain > 0)
  const url = `https://www.pathofexile.com/trade2/search/poe2/${encodeURIComponent(league)}/${encodeURIComponent(searchResult.id)}?lang=pt_BR`
  // O navegador abre no PC a mesma busca da qual saiu o item recomendado.
  await promisify(execFile)('rundll32.exe', ['url.dll,FileProtocolHandler', url]).catch(e => console.warn('Não foi possível abrir o navegador:', e.message))
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'trade-search-result', data: {
    url, slot, candidate: best?.item || null, gain: best?.gain || 0, resultCount: candidates.length,
    message: best ? 'Recomendação calculada pela melhoria estimada dos atributos do item.' : 'Não encontrei, entre os anúncios consultados, um item com pontuação estimada maior.'
  } }))
}

// Lê o texto completo que o jogo copia (Ctrl+C) e separa nome, base, propriedades
// e modificadores. O mesmo texto alimenta a cotação e os detalhes mostrados no
// cartão do mercado.
function parseCopiedItem(itemText) {
  const rawLines = String(itemText || '').replace(/\r/g, '').split('\n').map(line => line.trim())
  const blocks = []
  let block = []
  for (const line of rawLines) {
    if (/^[-=_]{3,}$/.test(line)) {
      if (block.length) { blocks.push(block); block = [] }
      continue
    }
    if (!line) continue
    block.push(line)
  }
  if (block.length) blocks.push(block)

  const header = blocks[0] || []
  let itemClass = ''
  let rarity = ''
  const nameLines = []
  for (const line of header) {
    const classMatch = line.match(/^(?:Item Class|Classe do Item)\s*:\s*(.+)$/i)
    if (classMatch) { itemClass = classMatch[1].trim(); continue }
    const rarityMatch = line.match(/^(?:Rarity|Raridade)\s*:\s*(.+)$/i)
    if (rarityMatch) { rarity = rarityMatch[1].trim(); continue }
    nameLines.push(line)
  }

  // Remove prefixos "Name:", "Nome:", "Base:", "Tipo Base:" se existirem.
  function stripLabel(line) {
    return line.replace(/^(?:Name|Nome|Base|Tipo Base)\s*:\s*/i, '').trim()
  }

  // Raros/únicos têm nome próprio e base em linhas separadas; itens normais,
  // mágicos e moedas usam a mesma linha para nome e base.
  const name = stripLabel(nameLines[0] || 'Item copiado')
  const baseType = stripLabel(nameLines[1] || name)
  const extraBase = nameLines.slice(2).map(stripLabel).join(' ').trim()

  const properties = []
  const requirements = []
  const sockets = []
  const modBlocks = []
  const flags = []
  let itemLevel = null
  let quality = null

  for (const section of blocks.slice(1)) {
    const first = section[0]
    if (/^(?:Requirements|Requisitos)\s*:/i.test(first)) {
      requirements.push(...section.slice(1))
      continue
    }
    if (/^(?:Sockets|Encaixes)\s*:/i.test(first)) {
      sockets.push(...section)
      continue
    }
    const levelMatch = first.match(/^(?:Item Level|N[íi]vel do Item)\s*:\s*(\d+)/i)
    if (levelMatch) { itemLevel = Number(levelMatch[1]); continue }
    if (section.length === 1 && /^(?:Corrupted|Corrompido|Unidentified|N[ãa]o Identificado|Mirrored|Espelhado)$/i.test(first)) {
      flags.push(first)
      continue
    }
    const propertyLines = section.every(line => /^[^:]{2,40}:\s*\S/.test(line))
    if (propertyLines) {
      for (const line of section) {
        const match = line.match(/^([^:]{2,40})\s*:\s*(.+)$/)
        if (!match) continue
        const label = match[1].trim()
        const value = match[2].trim()
        properties.push({ label, value })
        if (/^(?:Quality|Qualidade)$/i.test(label)) {
          const q = value.match(/([+-]?\d+)%/)
          if (q) quality = Number(q[1])
        }
      }
      continue
    }
    modBlocks.push(section)
  }

  const implicit = modBlocks.length > 1 ? modBlocks[0] : []
  const explicit = modBlocks.length > 1 ? modBlocks.slice(1).flat() : modBlocks.flat()
  const flagText = flags.join(' ')

  return {
    name,
    baseType,
    extraBase,
    rarity,
    itemClass,
    itemLevel,
    quality,
    sockets: sockets.join(' ').replace(/^(?:Sockets|Encaixes)\s*:\s*/i, '').trim(),
    properties,
    requirements,
    implicit,
    explicit,
    corrupted: /Corrupted|Corrompido/i.test(flagText),
    unidentified: /Unidentified|N[ãa]o Identificado/i.test(flagText),
    mirrored: /Mirrored|Espelhado/i.test(flagText)
  }
}

const MAP_NOISE_RE = /^(Corrupted|Unidentified|Mirrored|Corrompido|N[ãa]o Identificado|Espelhado)$/i
const MAP_METADATA_RE = /^(Item Class|Classe do Item|Rarity|Raridade|Name|Nome|Base|Tipo Base|(?:Map|Waystone) Tier|Tier(?: do Mapa| da Pedra[^:]*)?|N[íi]vel (?:do|da) (?:Mapa|Waystone|Pedra[^:]*|[ÁA]rea)|Item Quantity|Quantidade de Itens|Item Rarity|Raridade de Itens|Monster Pack Size|Tamanho (?:do|dos) (?:Grupo|Pacote)[^:]*|Item Level|N[íi]vel do Item|Area Level|N[íi]vel da [ÁA]rea|Revives Available|Reanim[^:]*|Revives Dispon[íi]veis|Waystone|Pedra[^:]*|Quality|Qualidade|Requirements|Requisitos|Level|N[íi]vel|Map Area|[ÁA]rea do Mapa)\s*:/i

// Lê o texto que o jogo copia com Ctrl+C quando o mouse está sobre um mapa.
// Funciona com o texto real do tooltip, sem OCR.
function parseCopiedMap(text) {
  const rawLines = String(text || '').split(/\r?\n/).map((line) => line.trim())
  const lines = rawLines.filter((line) => line && !/^[-=_]{3,}$/.test(line))
  const findLine = (re) => lines.find((line) => re.test(line)) || ''

  const rarityIndex = lines.findIndex((line) => /^(?:Rarity|Raridade)\s*:/i.test(line))

  // Tenta extrair o nome da linha "Name:" ou "Nome:" no cabeçalho.
  let name = 'Mapa'
  const nameLine = lines.find((line) => /^(?:Name|Nome)\s*:/i.test(line))
  if (nameLine) {
    name = nameLine.replace(/^(?:Name|Nome)\s*:\s*/i, '').trim()
  } else {
    // Fallback: primeira linha não-metadado após a raridade.
    for (let i = rarityIndex >= 0 ? rarityIndex + 1 : 0; i < lines.length; i++) {
      const line = lines[i]
      if (MAP_METADATA_RE.test(line)) continue
      if (MAP_NOISE_RE.test(line)) continue
      name = line
      break
    }
  }

  const numberFrom = (re) => {
    const line = findLine(re)
    return Number((line.match(/([+-]?\d+)/) || [])[1] || 0) || 0
  }
  const tierLine = findLine(/^(?:(?:Map|Waystone) Tier|Tier(?: do Mapa| da Pedra[^:]*)?|N[íi]vel (?:do|da) (?:Mapa|Waystone|Pedra[^:]*))\s*:/i)
  const tier = Number((tierLine.match(/(\d+)/) || [])[1] || 0) || null

  const isNoise = (line) => (
    MAP_METADATA_RE.test(line) ||
    MAP_NOISE_RE.test(line)
  )

  const mods = lines.filter((line) => line !== name && !isNoise(line))

  return {
    name,
    tier,
    mods: [...new Set(mods.map((line) => line.trim()).filter(Boolean))],
    quantity: numberFrom(/^(?:Item Quantity|Quantidade de Itens)\s*:/i),
    rarity: numberFrom(/^(?:Item Rarity|Raridade de Itens)\s*:/i),
    packSize: numberFrom(/^(?:Monster Pack Size|Tamanho (?:do|dos) (?:Grupo|Pacote)[^:]*)\s*:/i),
    itemLevel: numberFrom(/^(?:Item Level|N[íi]vel do Item)\s*:/i),
    revives: numberFrom(/^(?:Revives Available|Reanim[^:]*|Revives Dispon[íi]veis)\s*:/i),
    raw: String(text || '').slice(0, 4000)
  }
}

const TRADE_HEADERS = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'PoE2 Companion/1.0' }
const TRADE_FETCH_HEADERS = { accept: 'application/json', 'user-agent': 'PoE2 Companion/1.0' }

// O mercado oficial (trade2) só entende inglês. O jogo em PT-BR copia nomes como
// "Luvas Costuradas" ou "Pedra-guia (Nível 15)"; este dicionário (gerado por
// scripts/build-trade-translations.mjs) converte para o termo exato do mercado.
const TRADE_TRANSLATIONS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'trade-translations.json')
const tradeTranslations = new Map()
try {
  const saved = JSON.parse(fs.readFileSync(TRADE_TRANSLATIONS_FILE, 'utf8'))
  for (const [key, value] of Object.entries(saved.entries || {})) tradeTranslations.set(key, value)
  console.log('Traduções do mercado carregadas:', tradeTranslations.size)
} catch (error) {
  console.warn('Traduções do mercado indisponíveis:', error.message)
}

function normalizeTradeKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function waystoneTier(value) {
  const match = String(value || '').match(/(?:pedra[\s-]*guia|waystone)[^0-9]*(?:n[íi]vel|tier)\s*(\d+)/i)
  return match ? Number(match[1]) : null
}

function translateTradeTerm(value) {
  const key = normalizeTradeKey(value)
  if (!key) return ''
  const direct = tradeTranslations.get(key)
  if (direct) return direct
  const tier = waystoneTier(value)
  if (tier) return `Waystone (Tier ${tier})`
  return ''
}

function asciiTradeTerm(value) {
  const term = String(value || '').trim()
  if (!term || /[^\x20-\x7E]/.test(term)) return ''
  return term
}

async function searchTrade(query, league) {
  const search = await fetch(`https://www.pathofexile.com/api/trade2/search/poe2/${encodeURIComponent(league)}`, {
    method: 'POST',
    headers: TRADE_HEADERS,
    body: JSON.stringify({ query, sort: { price: 'asc' } }),
    signal: AbortSignal.timeout(8000)
  })
  const searchResult = await search.json().catch(() => ({}))
  const searchError = searchResult.error?.message || `Mercado respondeu ${search.status}`
  if (!search.ok || !searchResult.id) {
    if (/unknown item base type/i.test(searchError)) {
      throw new Error('O mercado não reconheceu a base deste item. Atualize o app e copie o item novamente.')
    }
    throw new Error(searchError)
  }
  return {
    ids: (searchResult.result || []).slice(0, 10),
    queryId: searchResult.id,
    total: searchResult.total || searchResult.result?.length || 0,
    url: `https://www.pathofexile.com/trade2/search/poe2/${encodeURIComponent(league)}/${encodeURIComponent(searchResult.id)}?lang=pt_BR`
  }
}

async function quoteTradeQuery(query, league, basis) {
  const found = await searchTrade(query, league)
  if (!found.ids.length) {
    return { quote: { status: 'empty', message: 'Nenhuma oferta online encontrada para este item.' }, tradeUrl: found.url }
  }
  const fetched = await fetch(`https://www.pathofexile.com/api/trade2/fetch/${found.ids.join(',')}?query=${encodeURIComponent(found.queryId)}&exchange=false`, {
    headers: TRADE_FETCH_HEADERS, signal: AbortSignal.timeout(8000)
  })
  const fetchedJson = await fetched.json().catch(() => ({}))
  if (!fetched.ok) throw new Error(fetchedJson.error?.message || `Mercado respondeu ${fetched.status} ao consultar ofertas`)
  const offers = (fetchedJson.result || []).map(entry => ({
    amount: Number(entry.listing?.price?.amount),
    currency: entry.listing?.price?.currency || '',
    itemName: entry.item?.name || entry.item?.typeLine || ''
  })).filter(offer => Number.isFinite(offer.amount) && offer.currency)
  if (!offers.length) {
    return { quote: { status: 'empty', message: 'Encontrei anúncios, mas nenhum tinha preço informado.' }, tradeUrl: found.url }
  }
  const currency = offers[0].currency
  const comparable = offers.filter(offer => offer.currency === currency).sort((a, b) => a.amount - b.amount)
  const middle = Math.floor(comparable.length / 2)
  const median = comparable.length % 2 ? comparable[middle].amount : (comparable[middle - 1].amount + comparable[middle].amount) / 2
  return {
    quote: {
      status: 'ok',
      lowest: comparable[0].amount,
      median,
      currency,
      offers: comparable.length,
      sampled: offers.length,
      total: found.total || offers.length,
      basis,
      league
    },
    tradeUrl: found.url
  }
}

async function quoteCopiedItem(itemText) {
  const item = parseCopiedItem(itemText)
  const unique = /^(unique|único|unico)$/i.test(item.rarity)
  const currency = /^(currency|moeda)$/i.test(item.rarity)

  // Nome do único (estável) e base (para raros/mágicos/moedas/waystones).
  const uniqueName = unique
    ? (translateTradeTerm(item.name) || asciiTradeTerm(item.name))
    : ''
  let base = translateTradeTerm(item.baseType)
  if (!base && item.extraBase) base = translateTradeTerm(`${item.baseType} ${item.extraBase}`)
  if (!base) base = asciiTradeTerm(item.baseType)
  // Raros usam nome aleatório: só a base importa para a cotação.
  if (!base && !unique && !currency) {
    base = asciiTradeTerm(item.name)
  }

  if (unique && !base && uniqueName) {
    // Não consegui traduzir a base, mas o nome do único basta para o mercado.
    const result = await quoteTradeQuery(
      { status: { option: 'online' }, name: uniqueName },
      activeLeague,
      'nome único'
    )
    return { item, ...result }
  }

  if (!base) {
    throw new Error(`Não consegui traduzir "${item.baseType || item.name}" para o mercado. Copie o item novamente ou atualize o app.`)
  }

  const query = { status: { option: 'online' }, type: base }
  if (unique && uniqueName) query.name = uniqueName
  const basis = unique && uniqueName ? 'nome único' : currency ? 'moeda' : 'mesma base'
  const result = await quoteTradeQuery(query, activeLeague, basis)
  return { item, ...result }
}

// Waystones são cotados pela base (tier), sem entrar nos mods: é uma referência
// de mercado, não um preço exato daquele mapa específico.
async function quoteMapMarket(map) {
  const tier = Number(map?.tier)
  if (!Number.isFinite(tier) || tier <= 0) return null
  const result = await quoteTradeQuery(
    { status: { option: 'online' }, type: `Waystone (Tier ${tier})` },
    activeLeague,
    'mesma base (waystone)'
  )
  return { ...result, league: activeLeague, quotedAt: Date.now() }
}

let current = { name: '', level: 0, ascendancy: '', league: '', items: [], resistances: {}, resistanceItems: {}, source: 'unconfigured' }
let sessionCharacter = null
let currentMap = null
const wss = new WebSocketServer({ host: '0.0.0.0', port: config.port })

function broadcast(msg) {
  const payload = JSON.stringify(msg)
  for (const ws of wss.clients) {
    if (ws.readyState === 1) ws.send(payload)
  }
}

// ---------- Atalhos no jogo sem AutoHotkey ----------
// O jogo da Steam roda como PathOfExileSteam.exe, nao PathOfExile2.exe, e o
// AutoHotkey pode nao estar instalado. Esta ponte escuta Ctrl+E/F8 apenas
// quando o jogo esta em foco, copia o tooltip e envia para o servidor HTTP.
let hotkeyProcess = null
let hotkeyReady = false

// Preco automatico de unicos: a ponte verifica se este arquivo existe.
// O overlay liga/desliga pelo WebSocket; a preferencia fica salva no PC.
const AUTO_HOVER_DIR = path.join(process.env.LOCALAPPDATA || os.homedir(), 'PoE2Companion')
const AUTO_HOVER_FLAG = path.join(AUTO_HOVER_DIR, 'auto-hover.on')
const AUTO_HOVER_FILE = path.join(AUTO_HOVER_DIR, 'auto-hover.json')
let autoHoverEnabled = true
try {
  if (fs.existsSync(AUTO_HOVER_FILE)) {
    const saved = JSON.parse(fs.readFileSync(AUTO_HOVER_FILE, 'utf8'))
    if (typeof saved.enabled === 'boolean') autoHoverEnabled = saved.enabled
  }
} catch {}
function writeAutoHover() {
  try {
    fs.mkdirSync(AUTO_HOVER_DIR, { recursive: true })
    fs.writeFileSync(AUTO_HOVER_FILE, JSON.stringify({ enabled: autoHoverEnabled }))
    if (autoHoverEnabled) fs.writeFileSync(AUTO_HOVER_FLAG, '1')
    else { try { fs.unlinkSync(AUTO_HOVER_FLAG) } catch {} }
  } catch (error) {
    console.warn('Preço automático: falha ao salvar preferência:', error.message)
  }
}
writeAutoHover()
console.log('Preço automático de únicos:', autoHoverEnabled ? 'ligado' : 'desligado')

// ---------- Aviso de valor no mercado ----------
// O preço automático só mostra únicos que valem pelo menos o limite definido.
// O padrão é 1 divino ou o equivalente em outra moeda. A taxa "1 divino =
// N exaltados" fica configurável no painel; para as demais moedas usamos a
// cotação do poe.ninja (valores em divinos) em cache no PC.
const MARKET_ALERT_FILE = path.join(AUTO_HOVER_DIR, 'market-alert.json')
const CURRENCY_RATES_FILE = path.join(AUTO_HOVER_DIR, 'currency-rates.json')
const ALERT_CURRENCIES = new Set(['divine', 'exalted', 'chaos'])
const FALLBACK_CURRENCY_VALUES = { divine: 1, exalted: 1 / 350, chaos: 0.3036 }
const ALERT_VERSION = 3
let marketAlert = { enabled: true, amount: 1, currency: 'divine', exPerDivine: 350, version: ALERT_VERSION }
try {
  if (fs.existsSync(MARKET_ALERT_FILE)) {
    const saved = JSON.parse(fs.readFileSync(MARKET_ALERT_FILE, 'utf8'))
    if (typeof saved.enabled === 'boolean') marketAlert.enabled = saved.enabled
    // Versões antigas usavam 50 exaltados por padrão; migra para 1 divino.
    if (saved.version === ALERT_VERSION) {
      if (Number.isFinite(Number(saved.amount)) && Number(saved.amount) > 0) marketAlert.amount = Number(saved.amount)
      if (ALERT_CURRENCIES.has(saved.currency)) marketAlert.currency = saved.currency
      if (Number.isFinite(Number(saved.exPerDivine)) && Number(saved.exPerDivine) > 0) marketAlert.exPerDivine = Number(saved.exPerDivine)
    }
  }
} catch {}
function sanitizeMarketAlert(input) {
  const amount = Number(input?.amount)
  const exPerDivine = Number(input?.exPerDivine)
  return {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : marketAlert.enabled,
    amount: Number.isFinite(amount) && amount > 0 ? amount : marketAlert.amount,
    currency: ALERT_CURRENCIES.has(input?.currency) ? input.currency : marketAlert.currency,
    exPerDivine: Number.isFinite(exPerDivine) && exPerDivine > 0 ? exPerDivine : marketAlert.exPerDivine,
    version: ALERT_VERSION
  }
}
function writeMarketAlert() {
  try {
    fs.mkdirSync(AUTO_HOVER_DIR, { recursive: true })
    fs.writeFileSync(MARKET_ALERT_FILE, JSON.stringify(marketAlert))
  } catch (error) {
    console.warn('Aviso de valor: falha ao salvar preferência:', error.message)
  }
}
writeMarketAlert()
console.log('Aviso de valor:', marketAlert.enabled ? `a partir de ${marketAlert.amount} ${marketAlert.currency} (1 div = ${marketAlert.exPerDivine} ex)` : 'desligado')

let currencyRates = { league: '', fetchedAt: 0, values: {} }
try {
  if (fs.existsSync(CURRENCY_RATES_FILE)) {
    const saved = JSON.parse(fs.readFileSync(CURRENCY_RATES_FILE, 'utf8'))
    if (saved && saved.values && typeof saved.values === 'object') currencyRates = { ...currencyRates, ...saved }
  }
} catch {}
function saveCurrencyRates() {
  try {
    fs.mkdirSync(AUTO_HOVER_DIR, { recursive: true })
    fs.writeFileSync(CURRENCY_RATES_FILE, JSON.stringify(currencyRates))
  } catch {}
}
// Cotações de moeda: o poe.ninja atualiza em ciclos, então 5 min é o menor
// intervalo útil e seguro (mais que isso só repete o mesmo dado). O cache fica
// um pouco abaixo de 5 min para a rotina de 5 min sempre renovar de fato.
const CURRENCY_CACHE_MS = 4 * 60 * 1000
async function getCurrencyRates(league, options = {}) {
  const force = Boolean(options.force)
  const hasValues = currencyRates.values && Object.keys(currencyRates.values).length > 0
  if (!force && currencyRates.league === league && hasValues && Date.now() - Number(currencyRates.fetchedAt || 0) < CURRENCY_CACHE_MS) {
    return currencyRates.values
  }
  try {
    const response = await fetch(
      `https://poe.ninja/poe2/api/economy/exchange/current/overview?league=${encodeURIComponent(league)}&type=Currency`,
      { headers: { accept: 'application/json', 'user-agent': 'PoE2 Companion/1.0' }, signal: AbortSignal.timeout(8000) }
    )
    const json = await response.json().catch(() => ({}))
    const values = {}
    for (const line of json.lines || []) {
      const value = Number(line?.primaryValue)
      if (line?.id && Number.isFinite(value) && value > 0) values[line.id] = value
    }
    if (Object.keys(values).length) {
      currencyRates = { league, fetchedAt: Date.now(), values }
      saveCurrencyRates()
      return values
    }
  } catch (error) {
    console.warn('Aviso de valor: falha ao buscar cotações de moeda:', error.message)
  }
  // Sem rede nova: usa o último cache e, se não houver, valores aproximados.
  return { ...FALLBACK_CURRENCY_VALUES, ...(currencyRates.values || {}) }
}
// A taxa divino→exaltado é manual (padrão 350) para bater com a economia que
// você usa no jogo; as outras moedas continuam vindo do poe.ninja.
function alertRateValues(values) {
  const merged = { ...FALLBACK_CURRENCY_VALUES, ...(values || {}) }
  const divine = Number(merged.divine) > 0 ? Number(merged.divine) : 1
  const exPerDivine = Number(marketAlert.exPerDivine) > 0 ? Number(marketAlert.exPerDivine) : 350
  merged.divine = divine
  merged.exalted = divine / exPerDivine
  return merged
}
function marketAlertPayload() {
  return { ...marketAlert, rates: alertRateValues(currencyRates.values) }
}
function quoteValueInUnit(quote, values, unit) {
  if (!quote || quote.status !== 'ok') return null
  const price = Number(quote.median)
  const priceValue = Number(values[quote.currency])
  const unitValue = Number(values[unit])
  if (!Number.isFinite(price) || price <= 0) return null
  if (!Number.isFinite(priceValue) || priceValue <= 0) return null
  if (!Number.isFinite(unitValue) || unitValue <= 0) return null
  return price * priceValue / unitValue
}
const recentAlerts = new Map()
function isDuplicateAlert(name, value) {
  const key = String(name || '') + '|' + Math.round((Number(value) || 0) * 100)
  const now = Date.now()
  const last = recentAlerts.get(key)
  if (last && now - last < 90000) return true
  recentAlerts.set(key, now)
  for (const [entry, at] of recentAlerts) {
    if (now - at > 180000) recentAlerts.delete(entry)
  }
  return false
}
function maybeNotifyMarket(data, quote, value) {
  if (!marketAlert.enabled) return
  if (value == null || value < marketAlert.amount) return
  if (isDuplicateAlert(data.name, value)) return
  broadcast({
    type: 'market-alert',
    data: {
      name: data.name,
      baseType: data.baseType,
      rarity: data.rarity,
      amount: quote.median,
      currency: quote.currency,
      value,
      threshold: marketAlert.amount,
      thresholdCurrency: marketAlert.currency,
      tradeUrl: data.tradeUrl,
      capturedAt: Date.now()
    },
    ts: Date.now()
  })
}

// ---------- Atualização conjunta: itens, mapas, personagem e moedas ----------
// A sincronização de liga também recotiza os últimos itens, atualiza o preço de
// referência do mapa atual e reconsulta o personagem (quando há token OAuth).
// Itens recotizados são casados pelo id, então o painel não duplica cartões.
const RECENT_QUOTE_LIMIT = 8
const recentQuotes = new Map()
let lastFullSync = { at: 0, league: '', categories: {} }
let lastCheckAt = 0

function rememberQuote(id, itemText, data) {
  if (!id || !itemText) return
  recentQuotes.delete(id)
  recentQuotes.set(id, { itemText, data })
  while (recentQuotes.size > RECENT_QUOTE_LIMIT) {
    recentQuotes.delete(recentQuotes.keys().next().value)
  }
}

async function quoteValueFor(quote) {
  if (!marketAlert.enabled || quote?.status !== 'ok') return null
  const values = alertRateValues(await getCurrencyRates(activeLeague))
  return quoteValueInUnit(quote, values, marketAlert.currency)
}

async function repriceRecentQuotes() {
  const entries = [...recentQuotes.entries()]
  const report = { updated: 0, removed: 0, errors: 0, checked: entries.length }
  for (const [id, entry] of entries) {
    try {
      const result = await quoteCopiedItem(entry.itemText)
      const value = await quoteValueFor(result.quote)
      const data = { ...entry.data, ...result, id, league: activeLeague, value, repricedAt: Date.now() }
      const belowLimit = Boolean(data.auto) && marketAlert.enabled
        && (result.quote.status !== 'ok' || (value != null && value < marketAlert.amount))
      if (belowLimit) {
        recentQuotes.delete(id)
        broadcast({ type: 'market-item-removed', data: { id, league: activeLeague }, ts: Date.now() })
        report.removed += 1
      } else {
        recentQuotes.set(id, { itemText: entry.itemText, data })
        broadcast({ type: 'market-item-updated', data, ts: Date.now() })
        report.updated += 1
      }
    } catch (error) {
      report.errors += 1
      console.warn('Recotação falhou para', entry.data?.name || id, ':', error.message)
    }
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  return report
}

async function repriceCurrentMap() {
  if (!currentMap) return { ok: true, skipped: true, at: Date.now() }
  try {
    const market = await quoteMapMarket(currentMap)
    currentMap = { ...currentMap, market, league: activeLeague, repricedAt: Date.now() }
    broadcast({
      type: 'map-price',
      data: { capturedAt: currentMap.capturedAt, market, league: activeLeague },
      ts: Date.now()
    })
    return { ok: market?.quote?.status === 'ok', status: market?.quote?.status || 'empty', at: Date.now() }
  } catch (error) {
    return { ok: false, error: error.message, at: Date.now() }
  }
}

async function refreshCharacterData() {
  if (config.token && config.account && config.character && !sessionCharacter) {
    try {
      const live = await fetchLiveCharacter()
      if (live) {
        current = live
        return { ok: true, at: Date.now(), name: current.name, source: 'api', league: current.league || '' }
      }
    } catch (error) {
      return { ok: false, at: Date.now(), source: 'api', error: error.message }
    }
  }
  const league = current.league || sessionCharacter?.league || ''
  const stale = Boolean(league && activeLeague && league !== activeLeague)
  return {
    ok: true,
    at: Date.now(),
    name: current.name || '',
    source: current.source || '',
    league,
    stale,
    needsWebsiteRefresh: stale && current.source === 'website'
  }
}

// ---------- Sincronização automática da liga ----------
// O mercado oficial do PoE2 publica a lista de ligas em trade2/data/leagues.
// O agente confere essa lista de tempos em tempos: quando aparece uma liga nova
// (temporada), ele passa a cotar nela e atualiza as cotações de moeda usadas
// pelo aviso de valor. Também dá para fixar uma liga manualmente no overlay.
const LEAGUE_FILE = path.join(AUTO_HOVER_DIR, 'league.json')
// Rotina leve: liga + moedas a cada 5 min. Rotina completa a cada 15 min.
// Os limites ficam um pouco abaixo do tick para a checagem sempre ocorrer.
const LEAGUE_CHECK_MS = 4 * 60 * 1000
const LEAGUE_SYNC_MS = 5 * 60 * 1000
const FULL_SYNC_MS = 15 * 60 * 1000
const LEAGUE_HEADERS = { accept: 'application/json', 'user-agent': 'PoE2 Companion/1.0' }
let leagueState = {
  available: [],
  checkedAt: 0,
  updatedAt: 0,
  auto: true,
  error: ''
}
try {
  if (fs.existsSync(LEAGUE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(LEAGUE_FILE, 'utf8'))
    if (saved && typeof saved.active === 'string' && saved.active) {
      activeLeague = saved.active.slice(0, 60)
      activeLeagueSource = saved.auto === false ? 'manual' : 'auto'
      leagueState.auto = saved.auto !== false
    }
    if (saved && Number.isFinite(Number(saved.checkedAt))) leagueState.checkedAt = Number(saved.checkedAt)
    if (saved && Array.isArray(saved.available)) {
      leagueState.available = saved.available
        .filter((item) => item && item.id)
        .map((item) => ({ id: String(item.id), text: String(item.text || item.id) }))
    }
  }
} catch {}
function saveLeagueState() {
  try {
    fs.mkdirSync(AUTO_HOVER_DIR, { recursive: true })
    fs.writeFileSync(LEAGUE_FILE, JSON.stringify({
      active: activeLeague,
      auto: leagueState.auto,
      checkedAt: leagueState.checkedAt,
      updatedAt: leagueState.updatedAt,
      available: leagueState.available
    }))
  } catch (error) {
    console.warn('Liga: falha ao salvar estado:', error.message)
  }
}
function leagueLabel(id) {
  return leagueState.available.find((item) => item.id === id)?.text || id
}
// Mantém a liga de desafio atual enquanto ela existir; se o mercado anunciar
// uma nova temporada, troca para ela. Standard/Hardcore só ficam quando não há
// nenhuma liga de desafio ativa.
function pickActiveLeague(list, current) {
  const ids = list.map((item) => item.id)
  const challenge = list.find((item) => {
    if (!item.id) return false
    if (/^(Standard|Hardcore)$/i.test(item.id)) return false
    if (/^(Hardcore|SSF|HC)\b/i.test(item.id)) return false
    return true
  })
  const currentIsChallenge = current && ids.includes(current) && !/^(Standard|Hardcore)$/i.test(current)
  if (currentIsChallenge) return current
  if (challenge) return challenge.id
  if (current && ids.includes(current)) return current
  return ids.includes('Standard') ? 'Standard' : (ids[0] || current || 'Standard')
}
async function fetchLeagueList() {
  const response = await fetch('https://www.pathofexile.com/api/trade2/data/leagues', {
    headers: LEAGUE_HEADERS,
    signal: AbortSignal.timeout(8000)
  })
  if (!response.ok) throw new Error(`lista de ligas respondeu ${response.status}`)
  const json = await response.json().catch(() => ({}))
  const list = Array.isArray(json.result) ? json.result : []
  return list
    .filter((item) => item && item.id)
    .map((item) => ({ id: String(item.id), text: String(item.text || item.id) }))
}
function leaguePayload() {
  return {
    id: activeLeague,
    name: leagueLabel(activeLeague),
    auto: leagueState.auto && activeLeagueSource !== 'manual',
    source: activeLeagueSource,
    available: leagueState.available,
    checkedAt: leagueState.checkedAt,
    updatedAt: leagueState.updatedAt,
    ratesAt: currencyRates.league === activeLeague ? Number(currencyRates.fetchedAt || 0) : 0,
    ratesLeague: currencyRates.league || '',
    syncing: Boolean(leagueSync),
    error: leagueState.error
  }
}
let leagueSync = null
let leagueSyncAgain = false
async function syncLeagueData(options = {}) {
  // Se uma sincronização já está rodando, um pedido manual (force) entra na
  // fila para rodar de novo em seguida, em vez de ser descartado.
  if (leagueSync) {
    if (options.force || options.full) leagueSyncAgain = true
    await leagueSync.catch(() => {})
    if (!leagueSyncAgain) return leaguePayload()
  }
  leagueSyncAgain = false
  const job = (async () => {
    const force = Boolean(options.force)
    const checkLeagues = options.checkLeagues !== false
    const previous = activeLeague
    let changed = false
    let error = ''
    if (checkLeagues && (force || Date.now() - leagueState.checkedAt > LEAGUE_CHECK_MS)) {
      try {
        const list = await fetchLeagueList()
        if (list.length) {
          leagueState.available = list
          leagueState.checkedAt = Date.now()
          if (leagueState.auto) {
            const picked = pickActiveLeague(list, activeLeague)
            if (picked && picked !== activeLeague) {
              activeLeague = picked
              activeLeagueSource = 'auto'
              changed = true
            }
          }
        }
      } catch (fetchError) {
        error = fetchError.message
      }
    }
    if (changed) leagueState.updatedAt = 0
    let currencyOk = false
    try {
      await getCurrencyRates(activeLeague, { force: force || changed })
      if (currencyRates.league === activeLeague && currencyRates.fetchedAt) {
        leagueState.updatedAt = Number(currencyRates.fetchedAt)
        currencyOk = true
      }
    } catch (ratesError) {
      error = error || ratesError.message
    }
    leagueState.error = error
    saveLeagueState()

    // A troca de liga e o botão "Atualizar tudo" recotam também os itens
    // recentes, o mapa atual e o personagem. A verificação periódica leve
    // mantém liga + moedas frescas sem gastar consultas do mercado.
    const full = Boolean(options.full || changed)
    const categories = {
      league: {
        ok: !error,
        at: leagueState.checkedAt || Date.now(),
        count: leagueState.available.length,
        changed
      },
      currency: {
        ok: currencyOk,
        at: leagueState.updatedAt || 0,
        league: currencyRates.league || '',
        count: Object.keys(currencyRates.values || {}).length
      }
    }
    if (full) {
      const items = await repriceRecentQuotes()
      categories.items = { ok: items.errors === 0, at: Date.now(), ...items }
      const character = await refreshCharacterData()
      categories.character = { ...character }
      const map = await repriceCurrentMap()
      categories.map = { ...map }
    } else {
      categories.items = { ok: true, skipped: true, at: lastFullSync.categories?.items?.at || 0 }
      categories.character = {
        ok: true,
        skipped: true,
        at: lastFullSync.categories?.character?.at || 0,
        name: current.name || '',
        league: current.league || sessionCharacter?.league || ''
      }
      categories.map = {
        ok: true,
        skipped: true,
        at: currentMap ? Number(currentMap.quotedAt || currentMap.repricedAt || 0) : 0
      }
    }
    lastCheckAt = Date.now()
    if (full) {
      lastFullSync = { at: lastCheckAt, league: activeLeague, full: true, categories }
    }
    broadcast({ type: 'market-alert-config', data: marketAlertPayload(), ts: Date.now() })
    broadcast({ type: 'league-state', data: leaguePayload(), ts: Date.now() })
    broadcast({
      type: 'data-sync',
      data: {
        at: lastFullSync.at || 0,
        checkedAt: lastCheckAt,
        league: activeLeague,
        full,
        categories
      },
      ts: Date.now()
    })
    // Reenvia o estado atual para o overlay ficar sempre alinhado, mesmo que
    // o F8/mapa e o personagem não tenham mudado.
    broadcast({ type: 'character', data: current, ts: Date.now() })
    if (currentMap) broadcast({ type: 'map', data: currentMap, ts: Date.now() })

    if (changed) {
      console.log('Liga atualizada automaticamente:', previous, '->', activeLeague)
      broadcast({
        type: 'league-changed',
        data: {
          from: previous,
          to: activeLeague,
          name: leagueLabel(activeLeague),
          categories
        },
        ts: Date.now()
      })
    } else if (error) {
      console.warn('Liga: sincronização parcial:', error)
    } else {
      console.log('Liga sincronizada:', activeLeague, `(${leagueState.available.length} liga(s) na lista)${full ? ', dados completos' : ''}`)
    }
    return leaguePayload()
  })()
  leagueSync = job
  try {
    return await job
  } finally {
    if (leagueSync === job) {
      leagueSync = null
      // Avisa o overlay que a sincronização terminou (some o "Sincronizando…").
      broadcast({ type: 'league-state', data: leaguePayload(), ts: Date.now() })
    }
  }
}

function setHotkeyReady(ready) {
  hotkeyReady = Boolean(ready)
  broadcast({ type: 'hotkeys', data: { ready: hotkeyReady }, ts: Date.now() })
}

function startHotkeyBridge() {
  if (config.hotkeys === false) return
  if (process.platform !== 'win32') return
  const script = fileURLToPath(new URL('./hotkeys.ps1', import.meta.url))
  if (!fs.existsSync(script)) {
    console.warn('Atalhos: hotkeys.ps1 nao encontrado; Ctrl+E/F8 podem nao funcionar.')
    return
  }
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
  )
  if (!fs.existsSync(powershell)) {
    console.warn('Atalhos: PowerShell nao encontrado; Ctrl+E/F8 podem nao funcionar.')
    return
  }
  try {
    hotkeyProcess = spawn(powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden', '-STA',
      '-File', script,
      '-HttpPort', String(SCAN_PORT),
      '-ParentPid', String(process.pid),
      '-AutoHoverFlag', AUTO_HOVER_FLAG,
      '-LogFile', path.join(os.tmpdir(), 'poe2-companion-hotkeys.log')
    ], { stdio: 'ignore', windowsHide: true })
    hotkeyProcess.on('exit', (code) => {
      if (code && code !== 0) console.warn('Atalhos: ponte de teclado encerrou (codigo ' + code + ').')
      else console.warn('Atalhos: ponte de teclado encerrou.')
      hotkeyProcess = null
      setHotkeyReady(false)
    })
    hotkeyProcess.on('error', (error) => {
      console.warn('Atalhos: falha ao iniciar a ponte de teclado:', error.message)
      hotkeyProcess = null
      setHotkeyReady(false)
    })
    console.log('Atalhos: iniciando ponte de teclado (Ctrl+E/F8)...')
  } catch (error) {
    console.warn('Atalhos: falha ao iniciar a ponte de teclado:', error.message)
  }
}

function stopHotkeyBridge() {
  if (hotkeyProcess && !hotkeyProcess.killed) {
    try { hotkeyProcess.kill() } catch {}
  }
  hotkeyProcess = null
}

// AutoHotkey e a ponte interna podem enviar o mesmo texto quase ao mesmo tempo.
// Ignora a segunda copia identica para nao duplicar a cotacao no painel.
const recentCaptures = new Map()
function isDuplicateCapture(kind, text) {
  const body = String(text || '').trim()
  if (!body) return false
  const key = kind + ':' + body
  const now = Date.now()
  const last = recentCaptures.get(key)
  if (last && now - last < 1500) return true
  recentCaptures.set(key, now)
  for (const [entry, at] of recentCaptures) {
    if (now - at > 5000) recentCaptures.delete(entry)
  }
  return false
}

// ---------- Progresso automático (log do jogo) ----------
// O cliente grava a área interna e o nível dela em logs/Client.txt:
//   Generating level 43 area "G3_14"
//   [SCENE] Set Source [Utzaal]
// Assim o overlay sabe ato/área atual sem nenhum clique.

const ZONE_LABEL = {
  act1: 'Ato 1', act2: 'Ato 2', act3: 'Ato 3', act4: 'Ato 4',
  inter1: 'Interlúdio I', inter2: 'Interlúdio II', inter3: 'Interlúdio III',
  endgame: 'Endgame'
}

function zoneMeta(areaId, level) {
  const id = String(areaId || '')
  const lvl = Number(level) || 0
  // Áreas de nível 65+ (mapas, trials, esconderijos) são endgame.
  if (lvl >= 65 || /^(Map|Hideout|Atlas|G_Endgame)/i.test(id)) {
    return { key: 'endgame', order: 90, label: ZONE_LABEL.endgame }
  }
  let m = id.match(/^G([1-4])_/i)
  if (m) return { key: `act${m[1]}`, order: Number(m[1]), label: ZONE_LABEL[`act${m[1]}`] }
  m = id.match(/^P([1-3])_/i)
  if (m) return { key: `inter${m[1]}`, order: 4 + Number(m[1]), label: ZONE_LABEL[`inter${m[1]}`] }
  return { key: '', order: 0, label: '' }
}

let currentZone = null
let lastArea = null
let logPath = ''
let logPos = 0
let logPartial = ''
let logDecoder = new StringDecoder('utf8')

function emitZone(name, areaId, level) {
  const meta = zoneMeta(areaId, level)
  if (!meta.key) return
  const zone = {
    areaId: String(areaId || ''),
    name: String(name || ''),
    level: Number(level) || 0,
    ...meta,
    at: Date.now()
  }
  if (currentZone
    && currentZone.key === zone.key
    && currentZone.areaId === zone.areaId
    && currentZone.name === zone.name
    && currentZone.level === zone.level) return
  currentZone = zone
  broadcast({ type: 'zone', data: zone, ts: Date.now() })
  console.log('Área detectada:', zone.name || zone.areaId, `· ${meta.label}`)
}

function handleLogLine(line) {
  processQuestLine(line)
  const generated = line.match(/Generating level (\d+) area "([^"]+)"/)
  if (generated) {
    lastArea = { id: generated[2], level: Number(generated[1]) }
    return
  }
  const scene = line.match(/\[SCENE\] Set Source \[(.+?)\]/)
  if (!scene) return
  const name = scene[1].trim()
  if (!name || /^\((null|unknown)\)$/i.test(name)) return
  const area = lastArea || { id: '', level: 0 }
  emitZone(name, area.id, area.level)
}

// ---------- Missões: recompensas registradas no log ----------
// O cliente grava quando uma recompensa permanente é recebida, por exemplo:
//   Kingrim recebeu +10% à [Resistances|resistência a dano de fogo].
//   Kingrim recebeu +30 de [Spirit|espírito].
//   Você recebeu 2 pontos de habilidades passivas de conjunto de armas.
// O overlay cruza isso com a área atual para saber qual missão foi concluída.
const questEvents = []
const questEventKeys = new Set()
const questCharBySession = new Map()
let questCharacter = ''
let questScanDone = false
let currentAreaName = ''

function normalizeElement(word) {
  const w = String(word || '').toLowerCase()
  if (w.startsWith('fogo') || w.startsWith('fire')) return 'fire'
  if (w.startsWith('frio') || w.startsWith('cold')) return 'cold'
  if (w.startsWith('elétr') || w.startsWith('eletr') || w.startsWith('raio') || w.startsWith('lightning')) return 'lightning'
  if (w.startsWith('caos') || w.startsWith('chaos')) return 'chaos'
  return ''
}

function parseReward(text) {
  let m
  if ((m = text.match(/(?:Voc[eê] recebeu|You have received) (\d+) pontos? de habilidades passivas/i))
    || (m = text.match(/(?:Voc[eê] recebeu|You have received) (\d+) passive skill points?/i))) {
    return { type: 'points', value: Number(m[1]) }
  }
  if ((m = text.match(/(?:Voc[eê] recebeu|You have received) (\d+) pontos? de ascens[ãa]o/i))
    || (m = text.match(/You have received (\d+) ascendancy points?/i))) {
    return { type: 'ascend', value: Number(m[1]) }
  }
  if ((m = text.match(/recebeu \+?(\d+)%?[^\n]*?resist[êe]ncia a (?:dano )?(?:de |a |ao )?(fogo|frio|el[ée]tric[oa]|raios|caos)/i))
    || (m = text.match(/received \+?(\d+)%? to [^\n]*?(Fire|Cold|Lightning|Chaos) Resistance/i))) {
    return { type: 'res', value: Number(m[1]), element: normalizeElement(m[2]) }
  }
  if ((m = text.match(/recebeu \+?(\d+) de [^\n]*?esp[íi]rito/i))
    || (m = text.match(/received \+?(\d+) [^\n]*?Spirit/i))) {
    return { type: 'spirit', value: Number(m[1]) }
  }
  // Votos Antigos (Ato 2): novo espaço de patuá e bônus de duração.
  if ((m = text.match(/recebeu \+?(\d+) espa[çc]o de \[Charm\|patu[áa]\]/i))
    || (m = text.match(/received \+?(\d+) Charm slot/i))) {
    return { type: 'charm', value: Number(m[1]) }
  }
  // Veneno da Serpente-Cadáver (Ato 3): uma das dádivas é regeneração de mana.
  if ((m = text.match(/Velocidade de regenera[çc][ãa]o de mana aumentada em (\d+)%/i))
    || (m = text.match(/increased Mana Regeneration Rate by (\d+)%/i))) {
    return { type: 'manaregen', value: Number(m[1]) }
  }
  // Pilares de Qimah (Interlúdio II): dádiva de defesas.
  if ((m = text.match(/\[Armour\|[^\]]*\]\s*,\s*\[Evasion\|[^\]]*\] e \[EnergyShield\|[^\]]*\] globais aumentados em (\d+)%/i))
    || (m = text.match(/increased global Armour, Evasion and Energy Shield by (\d+)%/i))) {
    return { type: 'defense', value: Number(m[1]) }
  }
  // Grande Branco · Lição de Rakiata (Ato 4): três bônus defensivos.
  if ((m = text.match(/\+(\d+)% da \[Armour\|[^\]]*\] tamb[ée]m se aplica ao \[ElementalDamage\|[^\]]*\]/i))) {
    return { type: 'armor_ele', value: Number(m[1]) }
  }
  if ((m = text.match(/Ganha \[Deflect\|[^\]]*\] equivalente a (\d+)% da \[Evasion\|[^\]]*\]/i))) {
    return { type: 'deflect', value: Number(m[1]) }
  }
  if ((m = text.match(/\[FasterESRechargeStart\|/i))) {
    const speed = text.match(/(\d+)% mais r[áa]pido/i)
    return { type: 'esrecharge', value: speed ? Number(speed[1]) : 0 }
  }
  // Deusa da Justiça (Ato 4): recuperação de Vida ou Mana por frascos.
  if ((m = text.match(/(Vida|Mana) recuperad[oa] de \[Flask\|[^\]]*\] aumentad[oa] em (\d+)%/i))
    || (m = text.match(/increased (Life|Mana) Recovery from Flasks by (\d+)%/i))) {
    return { type: 'flask', value: Number(m[2]), element: /vida|life/i.test(m[1]) ? 'life' : 'mana' }
  }
  if ((m = text.match(/Vida m[áa]xima aumentada em (\d+)%/i))
    || (m = text.match(/increased maximum Life by (\d+)%/i))) {
    return { type: 'life', value: Number(m[1]), unit: '%' }
  }
  if ((m = text.match(/recebeu \+?(\d+) de vida m[áa]xima/i))
    || (m = text.match(/received \+?(\d+) to maximum Life/i))) {
    return { type: 'life', value: Number(m[1]), unit: 'flat' }
  }
  if ((m = text.match(/recebeu \+?(\d+)%? de mana m[áa]xima/i))
    || (m = text.match(/Mana m[áa]ximo aumentado em (\d+)%/i))
    || (m = text.match(/received \+?(\d+)%? (?:to )?maximum Mana/i))
    || (m = text.match(/increased maximum Mana by (\d+)%/i))) {
    return { type: 'mana', value: Number(m[1]), unit: '%' }
  }
  return null
}

function addQuestEvent(ev) {
  const key = `${ev.ts}|${ev.type}|${ev.value}|${ev.element || ''}`
  if (questEventKeys.has(key)) return false
  questEventKeys.add(key)
  questEvents.push(ev)
  if (questEvents.length > 400) questEvents.shift()
  if (ev.char) questCharacter = ev.char
  if (questScanDone) broadcast({ type: 'quest-event', data: ev, ts: Date.now() })
  return true
}

function processQuestLine(line) {
  const scene = line.match(/\[SCENE\] Set Source \[(.+?)\]/)
  if (scene) {
    const name = scene[1].trim()
    if (name && !/^\((null|unknown)\)$/i.test(name)) currentAreaName = name
    return
  }
  if (!line.includes('] : ')) return
  const body = line.split('] : ').slice(1).join('] : ')
  if (!body) return
  const ts = (line.match(/^(\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d)/) || [])[1] || ''
  const session = (line.match(/Client (\d+)\]/) || [])[1] || ''

  // Personagem ativo na sessão (anúncios de morte/nível).
  let m = body.match(/^(.+?) \(.+?\) chegou ao n[íi]vel \d+/i)
  if (!m) m = body.match(/^(.+?) (?:is now|reached) level \d+/i)
  if (!m) m = body.match(/^(.+?) (?:morreu|has been slain)\.?$/i)
  if (m) {
    const name = m[1].trim()
    if (name && session) questCharBySession.set(session, name)
    if (name) questCharacter = name
  }

  if (!/recebeu|received/i.test(body)) return

  let char = ''
  const named = body.match(/^(.+?) (?:recebeu|has received)\b/i)
  if (named) {
    char = named[1].trim()
    if (/^voc[eê]$/i.test(char)) {
      char = ''
    } else if (session) {
      questCharBySession.set(session, char)
      questCharacter = char
    }
  }
  if (!char) char = questCharBySession.get(session) || ''

  const reward = parseReward(body)
  if (!reward) return
  addQuestEvent({ ...reward, ts, char, area: currentAreaName, session })
}

// Lê o histórico do log (uma vez, ao iniciar) para marcar o que já foi feito.
function scanQuestHistory() {
  if (!logPath) { questScanDone = true; return }
  try {
    const stat = fs.statSync(logPath)
    const from = Math.max(0, stat.size - 64 * 1024 * 1024)
    const fd = fs.openSync(logPath, 'r')
    const chunk = Buffer.alloc(1024 * 1024)
    const decoder = new StringDecoder('utf8')
    let partial = ''
    let pos = from
    while (pos < stat.size) {
      const length = Math.min(chunk.length, stat.size - pos)
      fs.readSync(fd, chunk, 0, length, pos)
      pos += length
      const lines = (partial + decoder.write(chunk.subarray(0, length))).split(/\r?\n/)
      partial = lines.pop() || ''
      for (const entry of lines) processQuestLine(entry)
    }
    fs.closeSync(fd)
    if (partial) processQuestLine(partial)
    if (questEvents.length) {
      console.log(`Missões: ${questEvents.length} recompensas encontradas no log${questCharacter ? ` (personagem ${questCharacter})` : ''}.`)
    }
  } catch (error) {
    console.warn('Missões: não consegui ler o histórico do log:', error.message)
  } finally {
    questScanDone = true
    broadcast({ type: 'quests', data: { events: questEvents, character: questCharacter }, ts: Date.now() })
  }
}

function readLogTail() {
  try {
    const stat = fs.statSync(logPath)
    if (stat.size < logPos) { logPos = 0; logPartial = ''; logDecoder = new StringDecoder('utf8') }
    if (stat.size === logPos) return
    const length = stat.size - logPos
    const buffer = Buffer.alloc(length)
    const fd = fs.openSync(logPath, 'r')
    fs.readSync(fd, buffer, 0, length, logPos)
    fs.closeSync(fd)
    logPos = stat.size
    const lines = (logPartial + logDecoder.write(buffer)).split(/\r?\n/)
    logPartial = lines.pop() || ''
    for (const line of lines) handleLogLine(line)
  } catch {}
}

function steamLibraryRoots() {
  const roots = []
  const pf = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const vdf = path.join(pf, 'Steam', 'steamapps', 'libraryfolders.vdf')
  try {
    const text = fs.readFileSync(vdf, 'utf8')
    for (const match of text.matchAll(/"path"\s+"([^"]+)"/g)) {
      roots.push(match[1].replace(/\\\\/g, '\\'))
    }
  } catch {}
  return roots
}

function clientLogCandidates() {
  const pf = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const pf64 = process.env['ProgramFiles'] || 'C:\\Program Files'
  const list = []
  const add = (base) => { if (base) list.push(path.join(base, 'Path of Exile 2', 'logs', 'Client.txt')) }
  for (const root of steamLibraryRoots()) add(path.join(root, 'steamapps', 'common'))
  for (const base of [
    path.join(pf, 'Steam', 'steamapps', 'common'),
    path.join(pf64, 'Steam', 'steamapps', 'common'),
    'C:\\SteamLibrary\\steamapps\\common',
    'D:\\SteamLibrary\\steamapps\\common',
    'E:\\SteamLibrary\\steamapps\\common'
  ]) add(base)
  add(path.join(pf, 'Grinding Gear Games'))
  add(path.join(pf64, 'Grinding Gear Games'))
  return [...new Set(list)]
}

function findClientLog() {
  return clientLogCandidates().find((file) => {
    try { return fs.statSync(file).isFile() } catch { return false }
  }) || ''
}

function startLogWatch() {
  try {
    logPath = findClientLog()
    if (!logPath) {
      console.log('Log do jogo não encontrado: progresso automático de ato desligado.')
      return
    }
    const size = fs.statSync(logPath).size
    const from = Math.max(0, size - 262144)
    const length = size - from
    if (length > 0) {
      const buffer = Buffer.alloc(length)
      const fd = fs.openSync(logPath, 'r')
      fs.readSync(fd, buffer, 0, length, from)
      fs.closeSync(fd)
      let area = null
      let found = null
      for (const line of buffer.toString('utf8').split(/\r?\n/)) {
        const generated = line.match(/Generating level (\d+) area "([^"]+)"/)
        if (generated) {
          area = { id: generated[2], level: Number(generated[1]) }
          continue
        }
        const scene = line.match(/\[SCENE\] Set Source \[(.+?)\]/)
        if (!scene || !area) continue
        const name = scene[1].trim()
        if (!name || /^\((null|unknown)\)$/i.test(name)) continue
        found = { name, areaId: area.id, level: area.level }
      }
      if (found) {
        lastArea = { id: found.areaId, level: found.level }
        emitZone(found.name, found.areaId, found.level)
      }
    }
    logPos = size
    console.log('Progresso automático lendo', logPath)
    fs.watchFile(logPath, { interval: 1500 }, readLogTail)
    setTimeout(scanQuestHistory, 300)
  } catch (error) {
    console.error('Falha ao ler o log do jogo:', error.message)
  }
}

wss.on('connection', (ws) => {
  console.log('APK conectado:', ws._socket.remoteAddress)
  ws.send(JSON.stringify({ type: 'character', data: current, ts: Date.now() }))
  ws.send(JSON.stringify({ type: 'hotkeys', data: { ready: hotkeyReady }, ts: Date.now() }))
  ws.send(JSON.stringify({ type: 'auto-hover', data: { enabled: autoHoverEnabled }, ts: Date.now() }))
  ws.send(JSON.stringify({ type: 'market-alert-config', data: marketAlertPayload(), ts: Date.now() }))
  ws.send(JSON.stringify({ type: 'league-state', data: leaguePayload(), ts: Date.now() }))
  ws.send(JSON.stringify({
    type: 'data-sync',
    data: {
      at: lastFullSync.at || 0,
      checkedAt: lastCheckAt,
      league: activeLeague,
      full: Boolean(lastFullSync.at),
      categories: lastFullSync.categories || {}
    },
    ts: Date.now()
  }))
  if (currentMap) ws.send(JSON.stringify({ type: 'map', data: currentMap, ts: Date.now() }))
  ws.send(JSON.stringify({ type: 'quests', data: { events: questEvents, character: questCharacter }, ts: Date.now() }))
  if (currentZone) ws.send(JSON.stringify({ type: 'zone', data: currentZone, ts: Date.now() }))
  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(String(raw)) } catch { return }
    if (msg.type === 'map-scan-request') {
      broadcast({ type: 'map', data: { ...sampleMap, league: activeLeague } })
      console.log('Scan F8 solicitado pelo APK')
    }
    if (msg.type === 'character-set' && msg.data && Array.isArray(msg.data.items)) {
      sessionCharacter = { ...msg.data, source: msg.data.source || 'website' }
      current = sessionCharacter
      broadcast({ type: 'character', data: current, ts: Date.now() })
      console.log('Build recebida do overlay:', current.name, `(${current.items.length} itens)`)
    }
    if (msg.type === 'character-clear') {
      sessionCharacter = null
      current = {
        name: '', level: 0, ascendancy: '', league: '', items: [],
        resistances: {}, resistanceItems: {}, source: 'unconfigured'
      }
      broadcast({ type: 'character', data: current })
      console.log('Build esquecida pelo overlay.')
    }
    if (msg.type === 'pob-import') {
      try {
        const character = importPobCharacter()
        sessionCharacter = character
        current = character
        broadcast({ type: 'character', data: character, ts: Date.now() })
        broadcast({
          type: 'pob-import-result',
          data: {
            ok: true,
            file: character.importedFrom,
            at: character.importedAt,
            name: character.name,
            level: character.level,
            items: character.items.length
          }
        })
        console.log('Build importada do PoB:', character.name, `(${character.items.length} itens)`)
      } catch (error) {
        broadcast({ type: 'pob-import-result', data: { ok: false, error: error.message } })
        console.log('Falha ao importar do PoB:', error.message)
      }
    }

    // --- poe.ninja character search/import ---
    if (msg.type === 'ninja-search-characters' && msg.data?.name) {
      const name = String(msg.data.name).trim()
      if (name) {
        ninjaSearchCharacters(name, ws).catch((error) => {
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ninja-search-result', data: { ok: false, error: error.message } }))
        })
      }
    }

    if (msg.type === 'ninja-import-character' && msg.data?.league && msg.data?.version && msg.data?.snapshot && msg.data?.name) {
      const { league, version, snapshot, name, account } = msg.data
      ninjaImportCharacter({ league, version, snapshot, name, account }, ws).catch((error) => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ninja-import-result', data: { ok: false, error: error.message } }))
      })
    }
    // O overlay devolve as últimas cotações salvas ao reconectar. Elas entram
    // na fila de recotação, então o painel continua atualizando sozinho mesmo
    // depois de fechar e abrir o app.
    if (msg.type === 'market-restore' && Array.isArray(msg.data?.items)) {
      let needsReprice = false
      for (const item of msg.data.items.slice(0, RECENT_QUOTE_LIMIT)) {
        if (!item?.itemText) continue
        const id = String(item.id || '').slice(0, 80)
        if (!id) continue
        rememberQuote(id, item.itemText, { ...item, id })
        if (item.league && item.league !== activeLeague) needsReprice = true
      }
      if (needsReprice) {
        setTimeout(() => { repriceRecentQuotes().catch(() => {}) }, 1200)
      }
    }
    if (msg.type === 'trade-search-request') {
      recommendTradeUpgrade(msg.data || {}, ws).catch((error) => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'trade-search-result', data: { error: `Falha ao analisar o mercado: ${error.message}` } }))
      })
    }
    if (msg.type === 'auto-hover-set') {
      autoHoverEnabled = Boolean(msg.data?.enabled)
      writeAutoHover()
      broadcast({ type: 'auto-hover', data: { enabled: autoHoverEnabled }, ts: Date.now() })
      console.log('Preço automático de únicos:', autoHoverEnabled ? 'ligado' : 'desligado')
    }
    if (msg.type === 'market-alert-set') {
      marketAlert = sanitizeMarketAlert(msg.data || {})
      writeMarketAlert()
      broadcast({ type: 'market-alert-config', data: marketAlertPayload(), ts: Date.now() })
      console.log('Aviso de valor:', marketAlert.enabled ? `acima de ${marketAlert.amount} ${marketAlert.currency}` : 'desligado')
    }
    if (msg.type === 'league-refresh' || msg.type === 'sync-all') {
      syncLeagueData({ force: true, checkLeagues: true, full: true }).catch(() => {})
    }
    if (msg.type === 'league-set' && msg.data) {
      const auto = Boolean(msg.data.auto)
      const league = String(msg.data.league || '').slice(0, 60)
      leagueState.auto = auto
      if (league) {
        activeLeague = league
        activeLeagueSource = auto ? 'auto' : 'manual'
      } else if (auto) {
        activeLeagueSource = 'auto'
      }
      saveLeagueState()
      broadcast({ type: 'league-state', data: leaguePayload(), ts: Date.now() })
      console.log('Liga definida pelo overlay:', activeLeague, auto ? '(automática)' : '(manual)')
      syncLeagueData({ force: true, checkLeagues: auto, full: true }).catch(() => {})
    }
  })
})

// Endpoint para o atalho do teclado (AutoHotkey): POST/GET em /scan
const scanServer = http.createServer((req, res) => {
  const requestUrl = new URL(req.url, 'http://127.0.0.1')
  const path = requestUrl.pathname
  const autoCapture = requestUrl.searchParams.get('auto') === '1'
  if (path !== '/scan' && path !== '/item' && path !== '/hotkeys-ready' && path !== '/pob') { res.writeHead(404); res.end(); return }
  let body = ''
  req.on('data', (c) => {
    body += c
    if (body.length > 20000) { res.writeHead(413); res.end(); req.destroy() }
  })
  req.on('end', async () => {
    if (path === '/hotkeys-ready') {
      setHotkeyReady(true)
      console.log('Atalhos de teclado prontos: Ctrl+E (item) e F8 (mapa).')
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('ok')
      return
    }
    if (path === '/pob') {
      try {
        const character = importPobCharacter()
        sessionCharacter = character
        current = character
        broadcast({ type: 'character', data: character, ts: Date.now() })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          ok: true,
          name: character.name,
          level: character.level,
          league: character.league,
          items: character.items.length,
          file: character.importedFrom,
          at: character.importedAt,
          build: character.build
        }))
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: error.message }))
      }
      return
    }
    if (path === '/item') {
      const itemText = body.trim()
      if (!itemText) { res.writeHead(400); res.end('Item vazio'); return }
      if (isDuplicateCapture('item', itemText)) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, duplicate: true }))
        return
      }
      let result
      try { result = await quoteCopiedItem(itemText) }
      catch (error) { result = { item: parseCopiedItem(itemText), quote: { status: 'error', message: error.message }, tradeUrl: '' } }
      const captureId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      const data = {
        id: captureId,
        ...result.item,
        ...result,
        itemText,
        source: 'clipboard-hotkey',
        league: activeLeague,
        auto: autoCapture,
        capturedAt: Date.now()
      }
      let value = null
      if (result.quote.status === 'ok' && marketAlert.enabled) {
        const values = alertRateValues(await getCurrencyRates(activeLeague))
        value = quoteValueInUnit(result.quote, values, marketAlert.currency)
      }
      // Preço automático: abaixo do limite o item é ignorado por completo
      // (nem entra na lista), como se a cotação não tivesse acontecido.
      if (autoCapture && marketAlert.enabled) {
        const belowLimit = value != null && value < marketAlert.amount
        if (result.quote.status !== 'ok' || belowLimit) {
          console.log('Preço automático ignorado (fora do limite):', data.name)
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, ignored: true, value }))
          return
        }
      }
      data.value = value
      rememberQuote(captureId, itemText, data)
      broadcast({ type: 'market-item-captured', data })
      maybeNotifyMarket(data, result.quote, value)
      console.log('Cotação consultada:', data.item.name)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, id: captureId, name: data.item.name, quote: data.quote, league: activeLeague }))
      return
    }
    let map = sampleMap
    const trimmed = body.trim()
    if (trimmed && isDuplicateCapture('scan', trimmed)) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, duplicate: true }))
      return
    }
    if (trimmed.startsWith('{')) {
      try { map = { ...sampleMap, ...JSON.parse(trimmed) } } catch (e) {}
    } else if (trimmed) {
      map = parseCopiedMap(trimmed)
    }
    map.capturedAt = Date.now()
    map.source = trimmed ? 'clipboard-hotkey' : 'sample'
    map.league = activeLeague
    currentMap = map
    broadcast({ type: 'map', data: map })
    // A referência de preço do waystone é buscada em paralelo: o F8 responde
    // na hora e o preço chega logo depois, já na liga ativa.
    quoteMapMarket(map)
      .then((market) => {
        if (!market) return
        if (currentMap && currentMap.capturedAt === map.capturedAt) {
          currentMap = { ...currentMap, market, league: activeLeague, quotedAt: Date.now() }
        }
        broadcast({
          type: 'map-price',
          data: { capturedAt: map.capturedAt, market, league: activeLeague },
          ts: Date.now()
        })
      })
      .catch((error) => console.warn('Mapa: falha ao cotar referência:', error.message))
    console.log('Scan F8 recebido do teclado:', map.name, `(${(map.mods || []).length} mods)`)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, map: map.name, tier: map.tier, mods: (map.mods || []).length, league: activeLeague }))
  })
})
scanServer.listen(SCAN_PORT, '127.0.0.1', () => {
  console.log('Atalho de scan: http://127.0.0.1:' + SCAN_PORT + '/scan')
  startHotkeyBridge()
  // Primeira sincronização: liga, moedas, itens recentes, personagem e mapa.
  syncLeagueData({ force: true, checkLeagues: true, full: true }).catch(() => {})
})
// A cada 5 min mantém liga + moedas frescas; a cada 15 min atualiza tudo
// (itens, personagem e referência de preço do mapa) sem estourar o mercado.
const leagueTimer = setInterval(() => {
  syncLeagueData({ checkLeagues: true }).catch(() => {})
}, LEAGUE_SYNC_MS)
leagueTimer.unref?.()
const fullSyncTimer = setInterval(() => {
  syncLeagueData({ checkLeagues: true, full: true }).catch(() => {})
}, FULL_SYNC_MS)
fullSyncTimer.unref?.()

process.on('exit', stopHotkeyBridge)
process.on('SIGINT', () => { stopHotkeyBridge(); process.exit(0) })
process.on('SIGTERM', () => { stopHotkeyBridge(); process.exit(0) })

console.log(`PC agent ouvindo em ws://0.0.0.0:${config.port}`)
for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
  for (const a of addrs || []) {
    if (a.family === 'IPv4' && !a.internal) {
      console.log(`  ${name}: ws://${a.address}:${config.port}`)
    }
  }
}
console.log(config.token ? 'Modo: API oficial + captura local' : 'Modo: aguardando token OAuth da API oficial (sem dados fictícios)')
startLogWatch()

async function tick() {
  if (sessionCharacter) {
    broadcast({ type: 'character', data: sessionCharacter, ts: Date.now() })
    return
  }
  try {
    const live = await fetchLiveCharacter()
    if (live) current = live
  } catch (e) {
    console.error('Falha na API:', e.message)
    current = { ...current, source: 'error', error: e.message }
  }
  broadcast({ type: 'character', data: current, ts: Date.now() })
}
tick()
setInterval(tick, config.pollMs)
