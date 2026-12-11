const WS_URL = 'ws://127.0.0.1:8766'
const STORAGE_MARKET = 'poe2OverlayMarket'
const STORAGE_CAMPAIGN = 'poe2CampaignChecks'
const STORAGE_QUEST_AUTO = 'poe2QuestAuto'
const STORAGE_PROGRESS = 'poe2CampaignProgress'
const STORAGE_BUILD = 'poe2BuildCache'
const DEFAULT_RESISTANCES = { fogo: 75, frio: 75, raios: 75, caos: 22 }
const CURRENCY_PT = {
  chaos: 'Orbe do Caos', divine: 'Orbe Divino', exalted: 'Orbe Exaltado',
  regal: 'Orbe Real', annul: 'Orbe do Anulamento', mirror: 'Espelho de Kalandra',
  vaal: 'Orbe Vaal', alchemy: 'Orbe da Alquimia', chance: 'Orbe da Chance',
  fusing: 'Orbe da Fusão', chromatic: 'Orbe Cromático', jewellers: 'Orbe do Joalheiro'
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]))

const fmt = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('pt-BR') : '—')

function loadJSON(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null')
    return value ?? fallback
  } catch {
    return fallback
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {}
}

// Id estável para casar a cotação salva no painel com a recotação do agente
// (inclusive depois de fechar e abrir o app).
function quoteIdFor(item) {
  if (item && item.id) return String(item.id)
  const base = String(item?.itemText || `${item?.name || ''}|${item?.baseType || ''}|${item?.capturedAt || ''}`)
  let hash = 0
  for (let i = 0; i < base.length; i++) hash = (hash * 31 + base.charCodeAt(i)) | 0
  return 'q' + (hash >>> 0).toString(36)
}

function formatSyncTime(value) {
  const at = Number(value) || 0
  return at ? new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''
}

function shortDate(value) {
  const at = Number(value) || 0
  if (!at) return ''
  return new Date(at).toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
  })
}

function defaultBuild() {
  return {
    source: 'default',
    resistances: { ...DEFAULT_RESISTANCES },
    resistanceSource: 'default',
    life: 0,
    es: 0,
    armour: 0,
    evasion: 0,
    deflection: 0,
    weaponDps: 0,
    mainDamage: 'unknown',
    damageTypes: [],
    style: 'unknown',
    flags: {
      armour: false, evasion: false, energyShield: false, life: false,
      regen: false, leech: false, stun: false, stunThreshold: false,
      block: false, deflect: false,
      projectile: false, melee: false, spell: false, attack: false,
      minion: false, ailment: false, flasks: false
    },
    itemCount: 0,
    estimated: true
  }
}

function normalizeBuild(raw) {
  const base = defaultBuild()
  if (!raw || typeof raw !== 'object') return base
  const damageTypes = Array.isArray(raw.damageTypes)
    ? raw.damageTypes.filter((entry) => entry && entry.type && Number(entry.weight) > 0)
    : []
  return {
    ...base,
    ...raw,
    resistances: { ...base.resistances, ...(raw.resistances || {}) },
    flags: { ...base.flags, ...(raw.flags || {}) },
    damageTypes,
    mainDamage: raw.mainDamage || damageTypes[0]?.type || 'unknown'
  }
}

const cleanText = (value) => String(value || '')
  .replace(/\[[^\]|]+\|([^\]]+)\]/g, '$1')
  .replace(/\[([^\]]+)\]/g, '$1')

// Fallback: se o agente for antigo e não mandar o resumo da build,
// o overlay calcula uma versão simplificada a partir dos itens.
function deriveBuild(items, resistances) {
  const build = defaultBuild()
  if (resistances && typeof resistances === 'object' && Object.keys(resistances).length) {
    build.resistances = { ...DEFAULT_RESISTANCES, ...resistances }
    build.resistanceSource = 'gear'
  }
  if (!Array.isArray(items) || !items.length) return build

  const totals = { life: 0, es: 0, armour: 0, evasion: 0 }
  const damage = { physical: 0, fire: 0, cold: 0, lightning: 0, chaos: 0 }
  const flags = { ...build.flags }
  const gearRes = { fogo: 0, frio: 0, raios: 0, caos: 0 }

  for (const item of items) {
    const mods = [...(item?.implicit || []), ...(item?.mods || [])].map(cleanText)
    const props = (item?.properties || []).map((p) => (
      typeof p === 'string'
        ? p
        : `${p.name || ''}: ${(p.values || []).map((v) => (Array.isArray(v) ? v[0] : v)).join(' ')}`
    ))
    const text = [...mods, ...props].join('\n')
    let flatEvasion = 0
    let flatEs = 0
    let flatArmour = 0
    let incEvasion = 0
    let incEs = 0
    let incArmour = 0

    for (const mod of mods) {
      let m
      if ((m = mod.match(/([+-]?\d+)%\s*(?:to\s*)?all\s+elemental\s+resistances?/i))) {
        for (const key of ['fogo', 'frio', 'raios']) gearRes[key] += Number(m[1])
      }
      if ((m = mod.match(/([+-]?\d+)%[^\n]*?(fire|cold|lightning|chaos)\s+resistance/i))) {
        const key = { fire: 'fogo', cold: 'frio', lightning: 'raios', chaos: 'caos' }[m[2].toLowerCase()]
        if (key) gearRes[key] += Number(m[1])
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

    for (const property of props) {
      let m
      m = property.match(/(?:Armour(?: Rating)?)\s*:\s*([\d.]+)/i) || property.match(/([\d.]+)\s*Armour(?: Rating)?/i)
      if (m) flatArmour += Number(m[1])
      m = property.match(/(?:Evasion(?: Rating)?)\s*:\s*([\d.]+)/i) || property.match(/([\d.]+)\s*Evasion(?: Rating)?/i)
      if (m) flatEvasion += Number(m[1])
      m = property.match(/(?:Energy Shield)\s*:\s*([\d.]+)/i) || property.match(/([\d.]+)\s*Energy Shield/i)
      if (m) flatEs += Number(m[1])
    }

    totals.armour += flatArmour * (1 + incArmour / 100)
    totals.evasion += flatEvasion * (1 + incEvasion / 100)
    totals.es += flatEs * (1 + incEs / 100)

    if (/regenerat|regen/i.test(text)) flags.regen = true
    if (/leech/i.test(text)) flags.leech = true
    if (/chance to stun|stun buildup|increased stun duration/i.test(text)) flags.stun = true
    if (/stun threshold|cannot be stunned/i.test(text)) flags.stunThreshold = true
    if (/block/i.test(text)) flags.block = true
    if (/deflect/i.test(text)) flags.deflect = true
    if (/projectile/i.test(text)) flags.projectile = true
    if (/melee/i.test(text)) flags.melee = true
    if (/minion|summon|raise|skeletal/i.test(text)) flags.minion = true
    if (/ailment|ignite|shock|chill|freeze/i.test(text)) flags.ailment = true
    if (/flask|charm/i.test(text)) flags.flasks = true
    if (/attack/i.test(text)) flags.attack = true
    if (/spell|cast/i.test(text)) flags.spell = true
  }

  if (build.resistanceSource !== 'gear') {
    build.resistances = items.length ? { ...gearRes } : { ...DEFAULT_RESISTANCES }
    build.resistanceSource = items.length ? 'gear' : 'default'
  }
  build.life = Math.round(totals.life)
  build.es = Math.round(totals.es)
  build.armour = Math.round(totals.armour)
  build.evasion = Math.round(totals.evasion)
  build.itemCount = items.length
  build.flags = {
    ...flags,
    armour: build.armour > 0,
    evasion: build.evasion > 0,
    energyShield: build.es > 0,
    life: build.life > 0
  }
  build.damageTypes = Object.entries(damage)
    .map(([type, weight]) => ({ type, weight: Math.round(weight * 10) / 10 }))
    .filter((entry) => entry.weight > 0)
    .sort((a, b) => b.weight - a.weight)
  build.mainDamage = build.damageTypes[0]?.type || 'unknown'
  build.style = flags.minion ? 'minion' : flags.projectile ? 'ranged' : flags.melee ? 'melee' : flags.spell && !flags.attack ? 'spell' : 'attack'
  return build
}

const RES_LABEL = { fogo: 'Fogo', frio: 'Frio', raios: 'Raio', caos: 'Caos' }
const DAMAGE_LABEL = {
  physical: 'Físico', fire: 'Fogo', cold: 'Frio', lightning: 'Raio', chaos: 'Caos', unknown: 'Não identificado'
}
const STYLE_LABEL = {
  attack: 'Ataque', ranged: 'Ataque à distância', melee: 'Corpo a corpo',
  spell: 'Magia', minion: 'Minions', unknown: 'Não identificado'
}
const RISK_WEIGHT = { high: 22, mid: 12, low: 5 }
const GOOD_WEIGHT = { high: 8, mid: 5, low: 3 }

const risk = (severity, why) => ({ kind: 'risk', severity, why })
const good = (severity, why) => ({ kind: 'good', severity, why })
const neutral = (why, unrated = false) => ({ kind: 'neutral', severity: 'low', why, unrated })

// Normaliza o texto do mod para inglês canônico (sem acentos), aceitando PT-BR e EN.
// Assim as mesmas regras valem para o cliente em português ou em inglês.
function normalizeModText(raw) {
  let t = String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[–—]/g, '-')

  // Frases compostas primeiro (evita traduzir palavra por palavra e perder o sentido).
  const phrases = [
    [/\bdo dano como dano de fogo adicional\b/g, 'as extra fire damage'],
    [/\bdo dano como dano de frio adicional\b/g, 'as extra cold damage'],
    [/\bdo dano como dano de caos adicional\b/g, 'as extra chaos damage'],
    [/\bdo dano como dano (?:de raio|eletrico|de eletricidade|de relampago) adicional\b/g, 'as extra lightning damage'],
    [/\bdo dano como dano fisico adicional\b/g, 'as extra physical damage'],
    [/\bcomo dano (?:de )?fogo adicional\b/g, 'as extra fire damage'],
    [/\bcomo dano (?:de )?frio adicional\b/g, 'as extra cold damage'],
    [/\bcomo dano (?:de )?caos adicional\b/g, 'as extra chaos damage'],
    [/\bcomo dano (?:de raio|eletrico|de eletricidade|de relampago) adicional\b/g, 'as extra lightning damage'],
    [/\bcomo dano fisico adicional\b/g, 'as extra physical damage'],
    [/\bvelocidade de ataque\b/g, 'attack speed'],
    [/\bvelocidade de conjuracao\b/g, 'cast speed'],
    [/\bvelocidade de movimento\b/g, 'movement speed'],
    [/\bvelocidade de recarga\b/g, 'recharge rate'],
    [/\barea de efeito\b/g, 'area of effect'],
    [/\bacumulo de atordoamento\b/g, 'stun buildup'],
    [/\bresistencia[ -]limite a atordoamento\b/g, 'stun threshold'],
    [/\bresistencia[ -]limite a afec[^ ]*/g, 'ailment threshold'],
    [/\bcargas de frasco\b/g, 'flask charges'],
    [/\bchao incendiado\b/g, 'burning ground'],
    [/\bsifao de mana\b/g, 'mana siphon'],
    [/\bvida maxima\b/g, 'maximum life'],
    [/\bescudo de energia maximo\b/g, 'maximum energy shield'],
    [/\bresistencias maximas\b/g, 'maximum resistances'],
    [/\bresistencia maxima\b/g, 'maximum resistance'],
    [/\bquantidade de itens\b/g, 'item quantity'],
    [/\braridade de itens\b/g, 'item rarity'],
    [/\btamanho do grupo\b/g, 'pack size'],
    [/\bquantidade de monstros\b/g, 'monster quantity'],
    [/\bchance de acerto critico\b/g, 'critical hit chance'],
    [/\bgolpe critico\b/g, 'critical hit'],
    [/\bgolpes criticos\b/g, 'critical hits'],
    [/\bdano critico\b/g, 'critical damage'],
    [/\bdano recebido\b/g, 'damage taken'],
    [/\bescudo de energia\b/g, 'energy shield'],
    [/\bdano fisico\b/g, 'physical damage'],
    [/\bdano de fogo\b/g, 'fire damage'],
    [/\bdano de frio\b/g, 'cold damage'],
    [/\bdano de caos\b/g, 'chaos damage'],
    [/\bdano (?:de raio|eletrico|de eletricidade|de relampago)\b/g, 'lightning damage'],
    [/\bnao podem ser\b/g, 'cannot be'],
    [/\bnao pode ser\b/g, 'cannot be'],
    [/\bmonstros raros\b/g, 'rare monsters']
  ]
  for (const [re, rep] of phrases) t = t.replace(re, rep)

  // Palavras soltas.
  const words = [
    [/\bmonstros?\b/g, 'monsters'],
    [/\bjogador(?:es)?\b/g, 'players'],
    [/\bcausam\b/g, 'deal'],
    [/\bcausa\b/g, 'deal'],
    [/\bganham\b/g, 'gain'],
    [/\bganha\b/g, 'gain'],
    [/\brecebem\b/g, 'take'],
    [/\brecebe\b/g, 'take'],
    [/\btem\b/g, 'have'],
    [/\bpossuem\b/g, 'have'],
    [/\bsao\b/g, 'are'],
    [/\bperiodicamente\b/g, 'periodically'],
    [/\bamaldicoad[ao]s?\b/g, 'cursed'],
    [/\bignoram\b/g, 'ignore'],
    [/\bigora\b/g, 'ignores'],
    [/\brefletem\b/g, 'reflect'],
    [/\breflete\b/g, 'reflect'],
    [/\bpenetram\b/g, 'penetrate'],
    [/\bcontem\b/g, 'contains'],
    [/\bconjuracao\b/g, 'cast speed'],
    [/\bcomo\b/g, 'as'],
    [/\bmais\b/g, 'more'],
    [/\bmenos\b/g, 'less'],
    [/\baumentad[ao]s?\b/g, 'increased'],
    [/\baumentam\b/g, 'increases'],
    [/\breduzid[ao]s?\b/g, 'reduced'],
    [/\breduzem\b/g, 'reduces'],
    [/\badiciona(?:l|is)\b/g, 'extra'],
    [/\bdano\b/g, 'damage'],
    [/\bfisico\b/g, 'physical'],
    [/\bfogo\b/g, 'fire'],
    [/\bfrio\b/g, 'cold'],
    [/\b(?:raio|eletrico|eletricidade|relampago)\b/g, 'lightning'],
    [/\bcaos\b/g, 'chaos'],
    [/\belementais?\b/g, 'elemental'],
    [/\barmadura\b/g, 'armour'],
    [/\bevasao\b/g, 'evasion'],
    [/\bvida\b/g, 'life'],
    [/\brecarga\b/g, 'recharge'],
    [/\brecuperacao\b/g, 'recovery'],
    [/\bregeneracao\b/g, 'regeneration'],
    [/\bvelocidade\b/g, 'speed'],
    [/\braridade\b/g, 'rarity'],
    [/\bquantidade\b/g, 'quantity'],
    [/\bdensidade\b/g, 'density'],
    [/\btamanho\b/g, 'size'],
    [/\b(?:grupo|pacote)\b/g, 'pack'],
    [/\batordoad[ao]s?\b/g, 'stunned'],
    [/\batordoamento\b/g, 'stun'],
    [/\batordoar\b/g, 'stun'],
    [/\bcriticos?\b/g, 'critical'],
    [/\bresistencias?\b/g, 'resistance'],
    [/\bprecisao\b/g, 'accuracy'],
    [/\bacerto\b/g, 'hit'],
    [/\bmaldicoes?\b/g, 'curse'],
    [/\bveneno\b/g, 'poison'],
    [/\benvenenamento\b/g, 'poison'],
    [/\bsangramento\b/g, 'bleed'],
    [/\bsangrando\b/g, 'bleed'],
    [/\bignicao\b/g, 'ignite'],
    [/\bincendio\b/g, 'ignite'],
    [/\beletrificacao\b/g, 'shock'],
    [/\bchoque\b/g, 'shock'],
    [/\bcongelar\b/g, 'freeze'],
    [/\bcongelamento\b/g, 'freeze'],
    [/\besfriamento\b/g, 'chill'],
    [/\bfrascos?\b/g, 'flask'],
    [/\bcargas?\b/g, 'charges'],
    [/\bmovimento\b/g, 'movement'],
    [/\befetividade\b/g, 'effectiveness'],
    [/\befetivo\b/g, 'effectiveness'],
    [/\bespelhados?\b/g, 'mirrored'],
    [/\blargam\b/g, 'drop'],
    [/\blarga\b/g, 'drop'],
    [/\bitens\b/g, 'items'],
    [/\brecompensas?\b/g, 'reward'],
    [/\bmodificadores\b/g, 'modifiers'],
    [/\bmodificador\b/g, 'modifier'],
    [/\bnivel\b/g, 'level'],
    [/\barea\b/g, 'area'],
    [/\bnao\b/g, 'not'],
    [/\be\b/g, 'and']
  ]
  for (const [re, rep] of words) t = t.replace(re, rep)

  return t.replace(/\s+/g, ' ').replace(/\s+([,.;:])/g, '$1').trim()
}

const MOD_DAMAGE_TYPE = /\b(physical|fire|cold|lightning|chaos)\b/

function classifyMod(mod, build) {
  const t = normalizeModText(mod)
  const res = build.resistances
  const resOf = (type) => Number(res[{ fire: 'fogo', cold: 'frio', lightning: 'raios', chaos: 'caos' }[type]] ?? 0)
  const resLabel = (type) => RES_LABEL[{ fire: 'fogo', cold: 'frio', lightning: 'raios', chaos: 'caos' }[type]] || type
  const isMonster = /\bmonsters?\b/.test(t) || /\bmonster\b/.test(t)
  const isPlayer = /\bplayers?\b/.test(t)
  const isArea = /\barea\b/.test(t)
  const isNegative = /-\s*\d+\s*%/.test(t) || /\b(less|reduced)\b/.test(t)
  const pct = Math.abs(Number((t.match(/(-?\d+)\s*%/) || [])[1] || 0))
  const typeFrom = (text) => (String(text).match(MOD_DAMAGE_TYPE) || [])[1] || null
  let m

  // 1) Penetração / ignora resistências
  if (/(ignor|penetrat)/.test(t) && /resistance/.test(t)) {
    return risk('high', `Penetração reduz sua resistência efetiva. Suas resistências: Fogo ${res.fogo}%, Frio ${res.frio}%, Raio ${res.raios}%, Caos ${res.caos}%.`)
  }

  // 2) Teto de resistências
  if (/maximum resistances?/.test(t)) {
    return risk('high', 'Reduz o teto das resistências; afeta todas as defesas elementais.')
  }

  // 3) Dano extra dos monstros (direto ou "ganham X% como dano de fogo adicional")
  if (/\bextra\b/.test(t) && /damage/.test(t) && !isPlayer) {
    const mExtra = t.match(/(?:as\s+)?extra\s+(physical|fire|cold|lightning|chaos)(?:\s+damage)?/)
    const type = (mExtra && mExtra[1]) || typeFrom(t)
    if (type) {
      const value = resOf(type)
      if (type === 'physical') {
        const severity = build.armour < 300 ? 'high' : build.armour < 1500 ? 'mid' : 'low'
        return risk(severity, build.armour < 300
          ? `${pct}% de dano físico extra contra uma build com ${build.armour ? `pouca armadura (${fmt(build.armour)})` : 'zero de armadura'}; a evasão evita o golpe, mas não reduz o dano quando ele acerta.`
          : `${pct}% de dano físico extra; sua armadura atual é ${fmt(build.armour)}.`)
      }
      const severity = type === 'chaos'
        ? (value < 40 ? 'high' : value < 75 ? 'mid' : 'low')
        : (value < 60 ? 'high' : value < 75 ? 'mid' : 'low')
      return risk(severity, `${pct}% de dano ${resLabel(type)} extra; sua resistência a ${resLabel(type)} é ${value}%.`)
    }
  }

  // 4) Dano geral dos monstros aumentado
  if (isMonster && /damage/.test(t) && /(increased|more)/.test(t) && !/\bextra\b/.test(t)) {
    return risk('mid', 'Os monstros causam mais dano de forma geral; vale reforçar defesa e vida neste mapa.')
  }

  // 5) Recuperação de vida/escudo reduzida
  if (isPlayer && /(recovery|regeneration)/.test(t) && isNegative) {
    return (build.flags.regen || build.flags.leech || build.es > 0)
      ? risk('high', 'Sua build depende de regeneração/leech/escudo; este mod corta a recuperação.')
      : risk('low', 'Reduz a recuperação, mas sua build não parece depender dela.')
  }

  // 6) Velocidade de recarga reduzida
  if (isPlayer && /recharge/.test(t) && isNegative) {
    return build.es > 0
      ? risk('high', `Sua build usa escudo de energia (${fmt(build.es)}); a recarga do escudo fica comprometida.`)
      : neutral('Você não usa escudo de energia; o mod quase não te afeta.')
  }

  // 7) Defesas do jogador reduzidas
  if (isPlayer && /armour/.test(t) && isNegative) {
    return build.armour > 0
      ? risk('high', `Sua defesa usa armadura (${fmt(build.armour)}); este mod reduz justamente esse valor.`)
      : neutral('Você não usa armadura; o mod quase não te afeta.')
  }
  if (isPlayer && /evasion/.test(t) && isNegative) {
    return build.evasion > 0
      ? risk('high', `Sua defesa principal é evasão (${fmt(build.evasion)}); este mod ataca esse ponto.`)
      : neutral('Você não usa evasão; o mod quase não te afeta.')
  }
  if (isPlayer && /energy shield/.test(t) && isNegative) {
    return build.es > 0
      ? risk('high', `Sua build usa escudo de energia (${fmt(build.es)}); você perde parte do seu pool efetivo.`)
      : neutral('Você não usa escudo de energia; o mod quase não te afeta.')
  }

  // 8) Frascos
  if (/flask/.test(t) && /(charges|effect)/.test(t) && /(less|reduced|gain|menos)/.test(t)) {
    return build.flags.flasks
      ? risk('mid', 'Sua build usa frascos/charm; menos cargas ou efeito reduz a sobrevivência.')
      : risk('low', 'Afeta frascos; impacto pequeno se você não depende deles.')
  }

  // 9) Maldições
  if (/(cursed|curse)/.test(t) && !/cannot be cursed/.test(t)) {
    return risk('mid', 'Maldição no mapa: reduz sua defesa ou sua recuperação durante o combate.')
  }

  // 10) Monstros imunes a atordoamento
  if (isMonster && /stunned/.test(t) && /(cannot|not)/.test(t)) {
    return build.flags.stun
      ? risk('mid', 'Sua build usa atordoamento para controlar os monstros; eles ficam imunes.')
      : neutral('Você não depende de atordoar monstros; o mod é quase neutro para você.')
  }

  // 11) Limite de atordoamento / afecções dos monstros
  if (isMonster && /(stun threshold|ailment threshold)/.test(t)) {
    if (/stun threshold/.test(t) && build.flags.stun) {
      return risk('mid', 'Monstros mais difíceis de atordoar; sua build usa atordoamento.')
    }
    if (/ailment threshold/.test(t) && build.flags.ailment) {
      return risk('mid', 'Monstros mais resistentes a afecções; sua build aplica afecções.')
    }
    return risk('low', 'Monstros mais resistentes a atordoamento/afecções; impacto pequeno para a sua build.')
  }

  // 12) Acúmulo de atordoamento dos monstros
  if (isMonster && /stun buildup/.test(t)) {
    return build.flags.stunThreshold
      ? risk('low', 'Você tem limiar/imunidade a atordoamento; o impacto é menor.')
      : risk('mid', 'Monstros atordoam mais; sua build não tem proteção clara contra atordoamento.')
  }

  // 13) Precisão dos monstros
  if (isMonster && /accuracy/.test(t) && /(increased|more)/.test(t)) {
    return build.evasion > 0
      ? risk('high', `Sua defesa principal é evasão (${fmt(build.evasion)}); precisão maior dos monstros reduz esse benefício.`)
      : neutral('Você não usa evasão; precisão dos monstros quase não te afeta.')
  }

  // 14) Velocidade dos monstros
  if (isMonster && /speed/.test(t) && /(increased|more)/.test(t)) {
    return risk(build.style === 'melee' ? 'mid' : 'low', 'Monstros mais rápidos exigem mais controle de multidão e posicionamento.')
  }

  // 15) Área de efeito dos monstros
  if (isMonster && /area of effect/.test(t) && /(increased|more)/.test(t)) {
    return risk('low', 'Os monstros acertam em uma área maior; golpes de área ficam mais difíceis de esquivar.')
  }

  // 16) Críticos dos monstros
  if (isMonster && /critical/.test(t)) {
    return risk('mid', 'Críticos dos monstros podem causar picos de dano acima da sua defesa atual.')
  }

  // 17) Reflexo de dano
  if (/reflect/.test(t)) {
    return build.mainDamage !== 'unknown'
      ? risk('high', `Você causa dano ${DAMAGE_LABEL[build.mainDamage] || ''}; refletir esse dano pode te matar.`)
      : risk('mid', 'Reflexo de dano é perigoso para qualquer build que ataque.')
  }

  // 18) Jogador recebe mais dano
  if (isPlayer && /damage taken/.test(t) && /(increased|more)/.test(t)) {
    return risk('high', 'Você recebe mais dano de todos os monstros; é um dos mods mais perigosos para qualquer build.')
  }
  if (isPlayer && /\btake\b/.test(t) && /damage/.test(t) && /(increased|more)/.test(t)) {
    return risk('high', 'Você recebe mais dano de todos os monstros; é um dos mods mais perigosos para qualquer build.')
  }

  // 19) Velocidade de movimento do jogador reduzida
  if (isPlayer && /movement speed/.test(t) && isNegative) {
    return risk(build.style === 'melee' ? 'mid' : 'low', `Sua build é ${STYLE_LABEL[build.style] || 'de ataque'}; mobilidade reduzida pesa mais em corpo a corpo.`)
  }

  // 20) Área de efeito do jogador reduzida
  if (isPlayer && /area of effect/.test(t) && isNegative) {
    return risk('low', 'Sua área de efeito fica menor; o clear desacelera e fica mais fácil ser cercado.')
  }

  // 21) Resistências dos monstros
  if (isMonster && /resistance/.test(t)) {
    const type = typeFrom(t) || (/elemental/.test(t) ? 'elemental' : null)
    const main = build.mainDamage
    const affected = type === 'elemental'
      ? ['fire', 'cold', 'lightning'].includes(main)
      : (type ? type === main : false)
    if (type && main !== 'unknown' && affected) {
      return risk('mid', `Monstros ganham resistência a ${type === 'elemental' ? 'elementos' : resLabel(type)}; seu dano principal é ${DAMAGE_LABEL[main] || main}.`)
    }
    if (type) {
      return neutral(`Monstros ganham resistência a ${type === 'elemental' ? 'elementos' : resLabel(type)}, mas isso não atinge seu dano principal.`)
    }
    return risk('mid', 'Monstros ficam mais resistentes; o dano efetivo cai neste mapa.')
  }

  // 22) Afecções (veneno, sangramento, etc.)
  if (/(poison|bleed|ignite|shock|freeze|chill)/.test(t) && /(chance|on hit|hit)/.test(t)) {
    const isPoison = /poison/.test(t)
    return risk(isPoison && res.caos < 40 ? 'high' : 'mid', isPoison
      ? `Veneno é dano de caos; sua resistência a caos é ${res.caos}%.`
      : 'Afecções dos monstros aumentam o dano recebido ao longo da luta.')
  }

  // 23) Chão perigoso (queimando, sifão de mana)
  if (/(burning ground|mana siphon)/.test(t)) {
    return risk(/burning ground/.test(t) ? 'mid' : 'low',
      /burning ground/.test(t)
        ? 'Chão incendiado causa dano contínuo; builds com pouca vida/regeneração sofrem mais.'
        : 'Sifão de mana pode atrapalhar builds que dependem de mana para atacar/conjurar.')
  }

  // 24) Monstros raros
  if (/rare monsters/.test(t)) {
    if (/(drop|reward)/.test(t)) {
      return good('mid', 'Monstros raros dão recompensas extras; bom para o loot se você aguenta a luta.')
    }
    if (/(mirrored|extra|additional|modifiers?|chance)/.test(t)) {
      return risk('mid', 'Monstros raros ficam mais fortes ou duplicados; o mapa exige mais cuidado.')
    }
  }

  // 25) Monstros recebem menos dano extra de críticos (afeta builds de crítico)
  if (isMonster && /critical hits?/.test(t) && /(reduced|less)/.test(t)) {
    return risk('low', 'Monstros recebem menos dano extra de acertos críticos; builds de crítico perdem eficiência.')
  }

  // 26) Vida / escudo / efetividade dos monstros
  if (isMonster && /energy shield/.test(t) && /life/.test(t) && /(extra|gain)/.test(t)) {
    return risk('low', 'Monstros ganham escudo de energia extra; o mapa fica mais lento, mas não necessariamente mais mortal.')
  }
  if (isMonster && /effectiveness/.test(t) && /(increased|more|\+)/.test(t)) {
    return risk('mid', 'Monstros ficam mais fortes no geral (mais vida e dano); mapa mais perigoso.')
  }
  if (isMonster && /life/.test(t) && /(increased|more|\+)/.test(t) && !/energy shield/.test(t)) {
    return risk('low', 'Monstros com mais vida deixam o mapa mais lento, mas não necessariamente mais perigoso.')
  }

  // Nível dos monstros aumentado (área)
  if (isArea && /level/.test(t) && /monsters?/.test(t) && /\+\s*\d/.test(t)) {
    return risk('low', 'Monstros de nível mais alto; o mapa fica um pouco mais perigoso.')
  }

  // ---------- Vantagens ----------

  // 27) Densidade de monstros
  if (isArea && /density/.test(t) && /monsters?/.test(t)) {
    return good('mid', 'Mais monstros = mais loot e experiência; bom se o seu clear aguenta a pressão.')
  }

  // 28) Loot (quantidade/raridade/tamanho de grupo)
  if (/(item rarity|item quantity|pack size|rarity|quantity)/.test(t) && /(increased|more|additional|\+\s*\d|\d+\s*%)/.test(t)) {
    return good('mid', 'Aumenta o loot do mapa sem aumentar o perigo diretamente.')
  }

  // 29) Bônus direto para o jogador
  if (isPlayer && /(increased|more)/.test(t) && /(damage|attack speed|cast speed|movement speed)/.test(t) && !/damage taken|take/.test(t)) {
    return good('mid', 'Bônus direto para o seu personagem neste mapa.')
  }

  // 30) Monstros mais fracos/lentos
  if (isMonster && /(reduced|less)/.test(t) && /(damage|accuracy|speed|life)/.test(t)) {
    return good('mid', 'Monstros mais fracos ou mais lentos: mapa mais seguro para a sua build.')
  }

  // 31) Monstros não largam itens
  if (isMonster && /\bitems\b/.test(t) && /drop/.test(t) && /(not|no)/.test(t)) {
    return neutral('Monstros não largam itens: reduz o loot, mas não deixa o combate mais perigoso.', false)
  }

  // 32) Conteúdo extra
  if (/contains/.test(t)) {
    return neutral('Conteúdo extra do mapa; não altera diretamente o risco da sua build.')
  }

  // ---------- Genéricos ----------
  if (isPlayer && /speed/.test(t) && isNegative) {
    return risk('mid', 'Reduz a velocidade do seu personagem neste mapa.')
  }
  if (isPlayer && isNegative) {
    return risk('mid', 'Modificador defensivo negativo; não tenho uma regra específica para ele.')
  }
  if (isMonster && /(increased|more|extra)/.test(t)) {
    return risk('low', 'Monstros ficam mais fortes de forma genérica; impacto moderado.')
  }
  if (isArea) {
    return neutral('Conteúdo/efeito de área; não altera diretamente o risco da sua build.')
  }

  return neutral('Ainda não tenho uma regra para este modificador; ele não entrou na nota.', true)
}

function analyzeMap(map, build) {
  const b = normalizeBuild(build)
  const risks = []
  const positives = []
  const neutralMods = []

  for (const mod of map.mods || []) {
    const entry = classifyMod(mod, b)
    const item = { ...entry, mod }
    if (entry.kind === 'risk') risks.push(item)
    else if (entry.kind === 'good') positives.push(item)
    else neutralMods.push(item)
  }

  if (Number(map.quantity) > 0) {
    positives.push({ kind: 'good', severity: 'low', mod: `Quantidade de itens +${map.quantity}%`, why: 'Propriedade do mapa: mais itens por execução.' })
  }
  if (Number(map.rarity) > 0) {
    positives.push({ kind: 'good', severity: 'low', mod: `Raridade de itens +${map.rarity}%`, why: 'Propriedade do mapa: chance maior de itens raros.' })
  }
  if (Number(map.packSize) > 0) {
    positives.push({ kind: 'good', severity: 'low', mod: `Tamanho dos grupos +${map.packSize}%`, why: 'Propriedade do mapa: mais monstros e loot.' })
  }

  const riskScore = risks.reduce((sum, entry) => sum + (RISK_WEIGHT[entry.severity] || 0), 0)
  const goodScore = Math.min(15, positives.reduce((sum, entry) => sum + (GOOD_WEIGHT[entry.severity] || 0), 0))
  const score = Math.max(0, Math.min(100, 100 - riskScore + goodScore))
  const high = risks.filter((entry) => entry.severity === 'high').length
  const unrated = neutralMods.filter((entry) => entry.unrated).length

  let verdict = 'MEDIANO'
  if (high === 0 && score >= 75) verdict = 'BOM'
  else if (high <= 1 && score >= 40) verdict = 'MEDIANO'
  else verdict = 'RUIM'

  const counter = high >= 3 || (high >= 2 && score <= 35)

  return { verdict, score, risks, positives, neutral: neutralMods, high, unrated, counter }
}

/* ---------- estado ---------- */

const state = {
  tab: 'market',
  connected: false,
  hotkeysReady: false,
  character: {
    name: '',
    league: '',
    source: '',
    items: [],
    resistances: { ...DEFAULT_RESISTANCES },
    build: defaultBuild()
  },
  auth: {
    busy: false,
    message: '',
    error: '',
    account: '',
    characters: [],
    needAccount: false,
    pobFile: '',
    pobAt: 0
  },
  ninjaSearch: {
    busy: false,
    name: '',
    results: [],
    selectedIndex: -1,
    error: '',
    message: ''
  },
  market: loadJSON(STORAGE_MARKET, []),
  autoHover: true,
  marketAlert: { enabled: true, amount: 1, currency: 'divine', exPerDivine: 350 },
  league: { id: '', name: '', auto: true, available: [], checkedAt: 0, updatedAt: 0, ratesAt: 0, ratesLeague: '', syncing: false, error: '' },
  dataSync: { at: 0, checkedAt: 0, league: '', full: false, categories: {} },
  map: null,
  zone: null,
  progress: loadJSON(STORAGE_PROGRESS, { order: 0, key: '' }),
  chapter: 'act1',
  openQuest: '',
  questEvents: [],
  questCharacter: '',
  questAuto: {},
  questAutoSaved: loadJSON(STORAGE_QUEST_AUTO, {}),
  campaignChecks: loadJSON(STORAGE_CAMPAIGN, {}),
  lastType: '',
  lastAt: 0
}

if (!Array.isArray(state.market)) state.market = []
state.market = state.market.map((item) => ({ ...item, id: quoteIdFor(item) }))
if (!state.progress || typeof state.progress !== 'object') state.progress = { order: 0, key: '' }
if (!state.questAutoSaved || typeof state.questAutoSaved !== 'object') state.questAutoSaved = {}
if (!state.campaignChecks || typeof state.campaignChecks !== 'object') state.campaignChecks = {}

/* ---------- views ---------- */

// Detalhes do item copiado (propriedades, nível, mods) exibidos junto do preço.
// Ajuda a comparar o anúncio mais barato com o item que o jogador tem em mãos.
function quoteDetailsCard(q) {
  const props = Array.isArray(q.properties) ? q.properties.filter((p) => p && p.label && p.value) : []
  const mods = [
    ...(Array.isArray(q.implicit) ? q.implicit : []),
    ...(Array.isArray(q.explicit) ? q.explicit : [])
  ].filter(Boolean)
  const chips = []
  if (q.itemLevel) chips.push(`Nível ${q.itemLevel}`)
  if (q.quality !== null && q.quality !== undefined && Number.isFinite(Number(q.quality))) chips.push(`Qualidade ${Number(q.quality)}%`)
  if (q.sockets) chips.push(`Encaixes ${q.sockets}`)
  if (q.corrupted) chips.push('Corrompido')
  if (q.unidentified) chips.push('Não identificado')
  const shownProps = props.slice(0, 6)
  const shownMods = mods.slice(0, 10)
  const requirements = Array.isArray(q.requirements) ? q.requirements.filter(Boolean) : []
  let html = ''
  if (chips.length) {
    html += `<div class="item-chips">${chips.map((text) => `<span class="chip${text === 'Corrompido' ? ' bad' : ''}">${esc(text)}</span>`).join('')}</div>`
  }
  if (shownProps.length) {
    html += `<div class="item-stats">${shownProps.map((prop) =>
      `<div class="stat"><span>${esc(prop.label)}</span><b>${esc(prop.value)}</b></div>`).join('')}</div>`
  }
  if (props.length > shownProps.length) {
    html += `<div class="small muted">+${props.length - shownProps.length} propriedade(s)</div>`
  }
  if (shownMods.length) {
    html += `<ul class="item-mods">${shownMods.map((mod) => `<li>${esc(mod)}</li>`).join('')}</ul>`
  }
  if (mods.length > shownMods.length) {
    html += `<div class="small muted">+${mods.length - shownMods.length} modificador(es)</div>`
  }
  if (requirements.length) {
    html += `<div class="small requirements">Requer: ${requirements.map((line) => esc(line)).join(' · ')}</div>`
  }
  return html
}

function quoteCard(q) {
  const quote = q.quote || {}
  const currency = CURRENCY_PT[quote.currency] || quote.currency || ''
  const when = new Date(q.capturedAt || Date.now()).toLocaleTimeString('pt-BR', {
    hour: '2-digit', minute: '2-digit'
  })
  const repriced = q.repricedAt
    ? new Date(q.repricedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : ''
  let body
  if (quote.status === 'ok') {
    body = `<div class="price"><b>${fmt(quote.lowest)} ${esc(currency)}</b><span>menor preço</span></div>
      <div class="small">Mediana ${fmt(quote.median)} ${esc(currency)} · ${fmt(quote.offers)} ofertas</div>
      <div class="small">${fmt(quote.sampled)} anúncios · ${esc(quote.basis || 'mesma base')}${q.league ? ` · liga ${esc(q.league)}` : ''}${repriced ? ` · atualizado ${repriced}` : ''}</div>`
  } else {
    body = `<div class="small warn">${esc(quote.message || 'Cotação indisponível')}</div>`
  }
  const link = q.tradeUrl
    ? `<a class="link" href="${esc(q.tradeUrl)}">Ver anúncios no PoE Trade</a>`
    : ''
  return `<div class="card item">
    <div class="item-head"><span class="item-name">${esc(q.name || 'Item copiado')}</span><span class="time">${when}</span></div>
    ${q.baseType ? `<div class="small line">${esc(q.baseType)}${q.rarity ? ` · ${esc(q.rarity)}` : ''}</div>` : ''}
    ${body}
    ${quoteDetailsCard(q)}
    ${link}
  </div>`
}

function hasBuildData() {
  const build = state.character.build || {}
  return state.character.source === 'api'
    || state.character.source === 'website'
    || state.character.source === 'pob'
    || state.character.source === 'snapshot'
    || (build.itemCount || 0) > 0
}

/* ---------- campanha automática (recompensas do log) ---------- */

function currentQuestCharacter() {
  return state.questCharacter || state.character.name || ''
}

function questManualFor(character) {
  const all = state.campaignChecks || {}
  return (character && all[character]) || {}
}

// Junta o que já foi detectado no log com o que ficou salvo de sessões antigas.
function refreshQuestAuto() {
  const character = currentQuestCharacter()
  if (!character) { state.questAuto = {}; return }
  const previous = state.questAutoSaved[character] || {}
  const auto = { ...previous }
  for (const chapter of CAMPAIGN_CHAPTERS) {
    chapter.quests.forEach((_, index) => {
      const key = `${chapter.id}-${index}`
      if (auto[key]) return
      if (questAutoMatches(key, state.questEvents, character)) auto[key] = Date.now()
    })
  }
  state.questAuto = auto
  if (JSON.stringify(previous) !== JSON.stringify(auto)) {
    state.questAutoSaved[character] = auto
    saveJSON(STORAGE_QUEST_AUTO, state.questAutoSaved)
  }
}

function questIsDone(character, key) {
  const manual = questManualFor(character)
  if (manual[key] !== undefined) return Boolean(manual[key])
  return Boolean(state.questAuto && state.questAuto[key])
}

function marketView() {
  const list = state.market.length
    ? state.market.map(quoteCard).join('')
    : `<div class="card empty">As cotações recebidas por Ctrl+E ou pelo preço automático aparecerão aqui.</div>`
  const auto = state.autoHover
  const alert = state.marketAlert || { enabled: true, amount: 1, currency: 'divine', exPerDivine: 350 }
  const currencyOptions = [['exalted', 'Exaltado'], ['divine', 'Divino'], ['chaos', 'Caos']]
    .map(([id, label]) => `<option value="${id}"${alert.currency === id ? ' selected' : ''}>${label}</option>`)
    .join('')
  const alertAmount = Number(alert.amount) || 0
  const exPerDivine = Number(alert.exPerDivine) || 350
  const equivalent = alert.currency === 'divine'
    ? `${fmt(alertAmount * exPerDivine)} exaltados`
    : alert.currency === 'exalted'
      ? `${fmt(alertAmount / exPerDivine)} divinos`
      : ''
  const league = state.league || {}
  const leagueOptions = [
    `<option value="auto"${league.auto !== false ? ' selected' : ''}>Automática (detectar)</option>`,
    ...(league.available || []).map((item) =>
      `<option value="${esc(item.id)}"${league.auto === false && league.id === item.id ? ' selected' : ''}>${esc(item.text || item.id)}</option>`)
  ]
  if (league.id && !(league.available || []).some((item) => item.id === league.id)) {
    leagueOptions.push(`<option value="${esc(league.id)}" selected>${esc(league.name || league.id)}</option>`)
  }
  const syncAt = Number(league.updatedAt || league.ratesAt || 0)
  const syncLabel = syncAt ? new Date(syncAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''
  const staleRates = league.ratesLeague && league.ratesLeague !== league.id
  const leagueName = league.name || league.id || 'Standard'
  const fullAt = Number(state.dataSync?.at) || 0
  const fullLabel = formatSyncTime(fullAt)
  const categories = state.dataSync?.categories || {}
  const itemsInfo = categories.items || {}
  const mapInfo = categories.map || {}
  const charInfo = categories.character || {}
  const leagueNote = league.error
    ? `Liga ${esc(leagueName)} · falha ao sincronizar: ${esc(league.error)}`
    : syncAt
      ? `Liga ${esc(leagueName)} · cotações às ${syncLabel}${fullLabel ? ` · tudo atualizado às ${fullLabel}` : ''}${league.auto ? ' · troca automática' : ''}`
      : staleRates
        ? `Liga ${esc(leagueName)} · sem cotações novas; usando a taxa manual e o último cache.`
        : `Liga ${esc(leagueName)} · buscando cotações de moeda…`
  const detailParts = []
  if (fullLabel) {
    if (itemsInfo.checked != null) detailParts.push(`${itemsInfo.updated || 0} item(ns) recotado(s)`)
    if (mapInfo.ok && !mapInfo.skipped) detailParts.push('mapa com referência de preço')
    if (charInfo.name) detailParts.push(`personagem ${charInfo.name}`)
  }
  const syncDetail = detailParts.length ? `<p class="small league-note">${esc(detailParts.join(' · '))}</p>` : ''
  const characterLeague = state.character.league || charInfo.league || ''
  const characterStale = Boolean(
    (characterLeague && league.id && characterLeague !== league.id) || charInfo.needsWebsiteRefresh
  )
  const staleCharacter = characterStale
    ? `<div class="alert-box league-box">
        <span class="small warn">Personagem ${esc(state.character.name || 'atual')} está na liga ${esc(characterLeague || '?')}; a liga ativa é ${esc(league.id || '?')}.</span>
        <button class="ghost" data-action="${state.character.source === 'pob' ? 'pob-import' : 'auth-refresh'}">${state.character.source === 'pob' ? 'Reimportar do PoB' : 'Atualizar personagem'}</button>
      </div>`
    : ''
  return `<div class="stack">
    <div class="card hint">
      <div class="hint-title">Cotação rápida</div>
      <p>Com o jogo em foco, pare o mouse sobre um <b>item único</b>: o preço aparece sozinho. O <b>Ctrl+E</b> continua cotando qualquer item.</p>
      <p class="small">Abaixo do limite, o preço automático ignora o item e não mostra aviso.</p>
      <div class="row-actions">
        <button class="${auto ? 'primary' : 'ghost'}" data-action="auto-hover">Preço automático: ${auto ? 'ON' : 'OFF'}</button>
      </div>
      <div class="alert-box league-box">
        <label class="alert-field">Liga
          <select id="leagueSelect" class="alert-select">${leagueOptions.join('')}</select>
        </label>
        <button class="ghost" data-action="sync-all"${league.syncing ? ' disabled' : ''}>${league.syncing ? 'Sincronizando…' : 'Atualizar tudo'}</button>
      </div>
      <p class="small league-note">${leagueNote}</p>
      ${syncDetail}
      ${staleCharacter}
      <div class="alert-box">
        <button class="ghost${alert.enabled ? ' on' : ''}" data-action="market-alert-toggle">Aviso: ${alert.enabled ? 'ON' : 'OFF'}</button>
        <label class="alert-field">a partir de
          <input id="alertAmount" class="alert-input" type="number" min="0.1" step="0.1" inputmode="decimal" value="${esc(alert.amount)}" />
          <select id="alertCurrency" class="alert-select">${currencyOptions}</select>
        </label>
      </div>
      <div class="alert-box">
        <label class="alert-field">1 Divino =
          <input id="alertExRate" class="alert-input" type="number" min="1" step="1" inputmode="numeric" value="${esc(alert.exPerDivine)}" />
          <span>Exaltados</span>
        </label>
        ${equivalent ? `<span class="small alert-equiv">≈ ${esc(equivalent)}</span>` : ''}
      </div>
      ${hasBuildData() ? '' : '<button class="primary" data-action="pob-import">Importar build do PoB</button>'}
    </div>
    <div class="row-actions">
      <span class="small">${state.market.length} cotação(ões)</span>
      ${state.market.length ? '<button class="ghost" data-action="market-clear">Limpar</button>' : ''}
    </div>
    ${list}
  </div>`
}

function buildCard() {
  const build = state.character.build || defaultBuild()
  const hasData = hasBuildData()

  if (!hasData) {
    const auth = state.auth
    const ninja = state.ninjaSearch
    const accountStep = auth.needAccount
      ? `<div class="auth-form">
          <label class="small">Nome da conta (ex.: Nome#1234)</label>
          <input id="authAccount" class="auth-input" placeholder="Nome#1234" value="${esc(auth.account)}" />
          <button class="ghost" data-action="auth-characters"${auth.busy ? ' disabled' : ''}>Continuar</button>
        </div>`
      : ''
    const chooseStep = auth.characters.length > 1
      ? `<div class="auth-form">
          <label class="small">Personagem</label>
          <select id="authCharacter" class="auth-input">
            ${auth.characters.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}${c.class ? ` · ${esc(c.class)}` : ''}${c.level ? ` · nível ${c.level}` : ''}${c.league ? ` · ${esc(c.league)}` : ''}</option>`).join('')}
          </select>
          <button class="ghost" data-action="auth-build"${auth.busy ? ' disabled' : ''}>Ler build</button>
        </div>`
      : ''
    const pobInfo = auth.pobFile
      ? `<p class="small">Lido de <b>${esc(auth.pobFile)}</b>${auth.pobAt ? ` · ${esc(shortDate(auth.pobAt))}` : ''}</p>`
      : ''

    // poe.ninja search UI
    const ninjaResultsHtml = ninja.results.length
      ? `<div class="auth-form">
          <label class="small">Resultados (${ninja.results.length})</label>
          <select id="ninjaCharacter" class="auth-input">
            ${ninja.results.map((c, i) => `<option value="${i}"${i === ninja.selectedIndex ? ' selected' : ''}>${esc(c.name)} · nível ${c.level} · ${esc(c.class || '?')} · ${esc(c.leagueName)}</option>`).join('')}
          </select>
          <div class="row-actions auth-actions">
            <button class="primary" data-action="ninja-import"${ninja.busy || ninja.selectedIndex < 0 ? ' disabled' : ''}>${ninja.busy ? 'Importando…' : 'Importar selecionado'}</button>
            <button class="ghost" data-action="ninja-search-clear">Limpar</button>
          </div>
        </div>`
      : ''
    const ninjaSearchHtml = `<div class="auth-form">
        <label class="small">Conta no poe.ninja (ex.: Quilocura-9075 ou Quilocura#9075)</label>
        <input id="ninjaAccount" class="auth-input" placeholder="Obrigatório para buscar" value="${esc(state.auth.account || '')}" />
        <label class="small" style="margin-top: 8px;">Nome do personagem</label>
        <div class="row-input-btn">
          <input id="ninjaName" class="auth-input" placeholder="Ex.: Kingrim" value="${esc(ninja.name)}" />
          <button class="primary" data-action="ninja-search"${ninja.busy ? ' disabled' : ''}>${ninja.busy ? 'Buscando…' : 'Buscar'}</button>
        </div>
        ${ninja.error ? `<p class="small warn">${esc(ninja.error)}</p>` : ''}
        ${ninja.message ? `<p class="small">${esc(ninja.message)}</p>` : ''}
      </div>`

    return `<div class="card hint">
      <div class="hint-title">Conectar sua build</div>
      <p>O site da GGG <b>não publica personagens de PoE2</b> (a página de perfil só tem Path of Exile 1), então o login não consegue ler nível, itens nem resistências.</p>
      <p>Opções para obter sua build:</p>
      <div class="stack" style="margin-top: 8px;">
        <details class="auth-more" open>
          <summary><b>poe.ninja (novo)</b> — busca pelo nome e importa direto do site</summary>
          ${ninjaSearchHtml}
          ${ninjaResultsHtml}
          <p class="small">Busca nas ligas conhecidas (Standard, Forbidden Rites). O site exige Cloudflare, então o overlay abre um navegador oculto para buscar.</p>
        </details>
        <details class="auth-more">
          <summary><b>Path of Building</b> — lê o cache local do PoB2</summary>
          <p>A forma mais confiável: o PoB2 baixa sua build pela API oficial e guarda no PC.</p>
          <button class="primary" data-action="pob-import"${auth.busy ? ' disabled' : ''}>${auth.busy ? 'Lendo…' : 'Importar do Path of Building'}</button>
          ${pobInfo}
          <p class="small">No PoB2, use <b>Import &gt; Character</b> uma vez; depois é só clicar aqui de novo para atualizar.</p>
        </details>
        <details class="auth-more">
          <summary>Já tenho token da API oficial (avançado)</summary>
          <p class="small">Coloque <b>token</b>, <b>account</b> e <b>character</b> no config.json ao lado do app. O overlay passa a ler direto de api.pathofexile.com.</p>
        </details>
        <details class="auth-more">
          <summary>Login do site (só confere a conta)</summary>
          <p class="small">Abre o Edge no login oficial e detecta o nome da conta (ex.: Nome#1234). Não traz personagens de PoE2.</p>
          <button class="ghost" data-action="auth-login"${auth.busy ? ' disabled' : ''}>${auth.busy ? 'Aguardando…' : 'Entrar na Path of Exile'}</button>
          ${accountStep}
          ${chooseStep}
          ${auth.error || auth.needAccount
            ? `<div class="row-actions auth-actions">
                <button class="ghost" data-action="auth-reset"${auth.busy ? ' disabled' : ''}>Limpar sessão do navegador</button>
              </div>`
            : ''}
        </details>
      </div>
      ${auth.message ? `<p class="small">${esc(auth.message)}</p>` : ''}
      ${auth.error ? `<p class="small warn">${esc(auth.error)}</p>` : ''}
      <p class="small">Sem build conectada, a análise usa um perfil padrão e não sabe o que é ruim para a <b>sua</b> build.</p>
    </div>`
  }

  const name = state.character.name || 'Personagem'
  const meta = [
    state.character.level ? `Nível ${state.character.level}` : '',
    state.character.ascendancy || ''
  ].filter(Boolean).join(' · ')
  const res = ['fogo', 'frio', 'raios', 'caos']
    .map((key) => `${RES_LABEL[key]} ${Number(build.resistances[key] ?? 0)}%`)
    .join(' · ')
  const damage = build.damageTypes.length
    ? build.damageTypes.slice(0, 2).map((entry) => DAMAGE_LABEL[entry.type] || entry.type).join(' + ')
    : (DAMAGE_LABEL[build.mainDamage] || build.mainDamage)

  const mechanics = []
  if (build.flags.regen) mechanics.push('regeneração')
  if (build.flags.leech) mechanics.push('leech')
  if (build.flags.block) mechanics.push('bloqueio')
  if (build.flags.stun) mechanics.push('stun')
  if (build.flags.stunThreshold) mechanics.push('limiar de stun')
  if (build.flags.ailment) mechanics.push('ailments')
  if (build.flags.projectile) mechanics.push('projéteis')
  if (build.flags.minion) mechanics.push('minions')

  const sourceLabel = state.character.source === 'pob'
    ? 'Path of Building'
    : state.character.source === 'website'
      ? 'site oficial'
      : build.resistanceSource === 'api'
        ? 'API oficial'
        : build.resistanceSource === 'gear' ? 'soma dos itens' : 'perfil padrão'

  return `<div class="card build">
    <div class="build-head">
      <div>
        <div class="build-name">${esc(name)}</div>
        <div class="small">${esc(meta || 'Build lida do PC')}</div>
      </div>
      <span class="source-tag">${esc(sourceLabel)}</span>
    </div>
    <div class="build-grid">
      <div><span>Vida</span><b>${build.life ? `+${fmt(build.life)}` : '—'}</b></div>
      <div><span>Escudo</span><b>${build.es ? fmt(build.es) : '—'}</b></div>
      <div><span>Armadura</span><b>${build.armour ? fmt(build.armour) : '—'}</b></div>
      <div><span>Evasão</span><b>${build.evasion ? fmt(build.evasion) : '—'}</b></div>
    </div>
    <div class="small">Resistências: ${esc(res)}</div>
    <div class="small">Dano principal: <b>${esc(damage)}</b> · ${esc(STYLE_LABEL[build.style] || build.style)}</div>
    ${mechanics.length ? `<div class="small">Mecânicas: ${esc(mechanics.join(' · '))}</div>` : ''}
    ${build.weaponDps ? `<div class="small">DPS estimado da arma: ${fmt(build.weaponDps)}</div>` : ''}
    ${build.resistanceSource === 'gear' ? '<div class="small warn">Resistências somadas só dos itens (sem passivas/buffs).</div>' : ''}
    ${state.character.source === 'pob' && state.auth.pobAt
      ? `<div class="small">Importado do PoB em ${esc(shortDate(state.auth.pobAt))}.</div>`
      : ''}
    ${state.auth.error ? `<p class="small warn">${esc(state.auth.error)}</p>` : ''}
    ${state.character.source === 'pob'
      ? `<div class="row-actions auth-actions">
          <button class="ghost" data-action="pob-import"${state.auth.busy ? ' disabled' : ''}>Reimportar do PoB</button>
          <button class="ghost" data-action="build-forget">Esquecer build</button>
        </div>`
      : ''}
    ${state.character.source === 'website'
      ? `<div class="row-actions auth-actions">
          ${state.auth.error ? '<button class="ghost" data-action="auth-login">Entrar de novo</button>' : ''}
          <button class="ghost" data-action="auth-refresh">Atualizar build</button>
          <button class="ghost" data-action="auth-logout">Sair da conta</button>
        </div>`
      : ''}
  </div>`
}

function mapView() {
  const map = state.map

  if (!map) {
    return `<div class="stack">
      ${buildCard()}
      <div class="card hint">
        <div class="hint-title">Verificar mapa</div>
        <p>Com o mouse sobre o mapa/waystone no inventário, pressione <b>F8</b>. O PC copia o texto do tooltip e analisa o mapa real, sem OCR.</p>
        <p class="small">O resultado mostra o que é ruim, bom ou neutro para a build lida acima.</p>
      </div>
    </div>`
  }

  const build = state.character.build || defaultBuild()
  const analysis = analyzeMap(map, build)
  const verdictClass = analysis.verdict === 'BOM' ? 'good' : analysis.verdict === 'MEDIANO' ? 'warn' : 'danger'
  const riskHtml = analysis.risks.length
    ? `<div class="issues">${analysis.risks.map((entry) => `<div class="issue ${entry.severity}">
        <b>✖ ${esc(entry.mod)}</b><span>${esc(entry.why)}</span>
      </div>`).join('')}</div>`
    : '<div class="small ok">Nenhum ponto negativo relevante para esta build.</div>'
  const goodHtml = analysis.positives.length
    ? `<div class="issues">${analysis.positives.map((entry) => `<div class="issue good">
        <b>✔ ${esc(entry.mod)}</b><span>${esc(entry.why)}</span>
      </div>`).join('')}</div>`
    : ''
  const neutralHtml = analysis.neutral.length
    ? `<details class="mods"><summary>Neutros / não avaliados (${analysis.neutral.length})</summary>
        ${analysis.neutral.map((entry) => `<div><b>${esc(entry.mod)}</b> — ${esc(entry.why)}</div>`).join('')}
      </details>`
    : ''
  const props = [
    Number(map.quantity) ? `Qtd +${map.quantity}%` : '',
    Number(map.rarity) ? `Raridade +${map.rarity}%` : '',
    Number(map.packSize) ? `Grupos +${map.packSize}%` : '',
    Number(map.itemLevel) ? `Item level ${map.itemLevel}` : ''
  ].filter(Boolean).join(' · ')
  const allMods = (map.mods || []).map((mod) => `<div>${esc(mod)}</div>`).join('')
  const market = map.market || null
  const marketQuote = market?.quote || null
  const marketCurrency = CURRENCY_PT[marketQuote?.currency] || marketQuote?.currency || ''
  const marketHtml = marketQuote?.status === 'ok'
    ? `<div class="small">Referência ${fmt(marketQuote.median)} ${esc(marketCurrency)} (mediana · ${fmt(marketQuote.offers)} ofertas · liga ${esc(map.league || market.league || '')})</div>
       ${market.tradeUrl ? `<a class="link" href="${esc(market.tradeUrl)}">Ver waystones no PoE Trade</a>` : ''}`
    : map.league
      ? `<div class="small">Liga ${esc(map.league)}${marketQuote?.message ? ` · ${esc(marketQuote.message)}` : ' · sem referência de preço para este waystone.'}</div>`
      : ''
  const stale = map.source === 'sample'
    ? '<div class="small warn">Mapa de exemplo: o F8 não copiou nenhum texto. Deixe o mouse sobre o mapa e tente de novo.</div>'
    : ''

  return `<div class="stack">
    ${buildCard()}
    <div class="card">
      <div class="map-head">
        <div>
          <div class="map-name">${esc(map.name || 'Mapa')}</div>
          <div class="small">Tier ${esc(String(map.tier ?? '?'))}${props ? ` · ${esc(props)}` : ''}</div>
        </div>
        <button class="ghost" data-action="map-clear">Limpar</button>
      </div>
      <div class="verdict ${verdictClass}">${analysis.verdict} · nota ${analysis.score}</div>
      ${analysis.counter ? '<span class="counter">COUNTER DA SUA BUILD</span>' : ''}
      ${marketHtml}
      <div class="small">${analysis.risks.length} ponto(s) negativo(s) · ${analysis.high} crítico(s) · ${analysis.positives.length} positivo(s)</div>
      ${stale}
      ${analysis.unrated ? `<div class="small warn">${analysis.unrated} modificador(es) sem regra: não entraram na nota.</div>` : ''}
    </div>
    <div class="card">
      <div class="section-title">Pontos negativos</div>
      ${riskHtml}
    </div>
    ${analysis.positives.length ? `<div class="card">
      <div class="section-title">Pontos positivos</div>
      ${goodHtml}
    </div>` : ''}
    ${neutralHtml}
    <div class="card hint">
      <details class="mods"><summary>Modificadores lidos (${(map.mods || []).length})</summary>${allMods}</details>
      <p class="small">Análise por regras sobre a build lida; não é uma simulação completa do Path of Building.</p>
    </div>
  </div>`
}

const ZONE_ORDER = { act1: 1, act2: 2, act3: 3, act4: 4, inter1: 5, inter2: 6, inter3: 7 }

function campaignView() {
  const chapter = CAMPAIGN_CHAPTERS.find((c) => c.id === state.chapter) || CAMPAIGN_CHAPTERS[0]
  const zone = state.zone
  const character = currentQuestCharacter()
  const manual = questManualFor(character)
  const top = Number(state.progress.order) || 0
  const acts = CAMPAIGN_CHAPTERS.map((c) => {
    const order = ZONE_ORDER[c.id] || 0
    const done = top >= 90 || order < top
    const now = zone && zone.key === c.id
    return `<button class="act${c.id === chapter.id ? ' on' : ''}${done ? ' done' : ''}${now ? ' now' : ''}"
      data-action="chapter" data-value="${esc(c.id)}">${esc(c.label)}</button>`
  }).join('')

  const isDone = (chapterId, index) => questIsDone(character, `${chapterId}-${index}`)
  const completed = chapter.quests.filter((_, i) => isDone(chapter.id, i)).length
  const hasEvents = state.questEvents.length > 0

  const zoneLine = zone
    ? `<b>${esc(zone.label || '')}</b>${zone.name ? ` · ${esc(zone.name)}` : ''}`
    : 'Aguardando o jogo…'
  const zoneNote = zone
    ? `Detectado sozinho pelo log do jogo${zone.level ? ` · área nível ${zone.level}` : ''}.`
    : 'Abra o Path of Exile 2 e o overlay mostra seu ato aqui.'

  const quests = chapter.quests.map((q, i) => {
    const key = `${chapter.id}-${i}`
    const done = isDone(chapter.id, i)
    const auto = Boolean(state.questAuto[key]) && manual[key] === undefined
    const open = state.openQuest === key
    const action = done ? 'Marcar como pendente' : 'Marcar como concluída'
    return `<div class="quest${done ? ' done' : ''}">
      <button class="check${done ? ' done' : ''}${auto ? ' auto' : ''}"
        data-action="quest-toggle" data-value="${esc(key)}"
        title="${action}${auto ? ' · marcada pelo log do jogo' : ''}"
        aria-label="${action}"></button>
      <div class="quest-body">
        <button class="quest-title ${open ? 'open' : ''}" data-action="detail" data-value="${esc(key)}">
          <span>${esc(q[0])}</span>
          <span class="reward">${esc(q[1])}</span>
        </button>
        ${open ? `<div class="quest-loc">${esc(q[2])}</div>` : ''}
      </div>
    </div>`
  }).join('')

  const tracker = character
    ? `Recompensas de <b>${esc(character)}</b>${hasEvents ? ` · ${state.questEvents.length} eventos no log` : ' · nenhuma recompensa no log ainda'}.`
    : 'Abra o jogo para o overlay ler as recompensas da campanha.'

  return `<div class="stack">
    <div class="card zone">
      <div class="hint-title">Sua posição</div>
      <div class="zone-now">${zoneLine}</div>
      <div class="small">${zoneNote}</div>
      <div class="small tracker">${tracker}</div>
    </div>
    <div class="acts">${acts}</div>
    <div class="card">
      <div class="chapter-head">
        <div>
          <div class="chapter-title">${esc(chapter.label)} · ${esc(chapter.title)}</div>
          <p class="small">${esc(chapter.intro)}</p>
        </div>
        <span class="meta">${completed}/${chapter.quests.length}</span>
      </div>
      ${quests}
    </div>
    <div class="card hint"><p class="small">Concluídas são marcadas sozinhas pelas recompensas no log do jogo (resistências, espírito, vida/mana, pontos passivos, dádivas de escolha). Os dois Trials de Ascensão não aparecem no log: marque-os clicando na caixa.</p></div>
  </div>`
}

/* ---------- render ---------- */

function updateStatus() {
  const dot = document.getElementById('connDot')
  const text = document.getElementById('connText')
  const char = document.getElementById('charText')
  const last = document.getElementById('lastPc')
  if (dot) dot.className = state.connected ? 'dot on' : 'dot'
  if (text) {
    text.textContent = state.connected
      ? (state.hotkeysReady ? 'Agente conectado · atalhos OK' : 'Agente conectado · atalhos…')
      : 'Agente offline'
  }
  if (char) {
    const label = state.character.name
      || (state.character.source === 'unconfigured' ? 'sem personagem'
        : state.character.source === 'error' ? 'erro na API' : '')
    char.textContent = label
    char.title = state.character.source ? `Fonte: ${state.character.source}` : ''
  }
  if (last) {
    last.textContent = state.lastAt
      ? `${state.lastType} · ${new Date(state.lastAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
      : '—'
  }
}

let lastRenderedTab = null

function render() {
  const view = document.getElementById('view')
  const scrollTop = view && lastRenderedTab === state.tab ? view.scrollTop : 0

  document.querySelectorAll('[data-tab]').forEach((button) => {
    button.classList.toggle('on', button.dataset.tab === state.tab)
  })
  if (view) {
    view.innerHTML = state.tab === 'map'
      ? mapView()
      : state.tab === 'campaign'
        ? campaignView()
        : marketView()
    view.scrollTop = scrollTop
  }
  updateStatus()
  lastRenderedTab = state.tab
}

function touch(label) {
  state.lastType = label
  state.lastAt = Date.now()
}

/* ---------- integração com o pc-agent ---------- */

function applyCharacter(data) {
  const build = normalizeBuild(data.build || deriveBuild(data.items, data.resistances))
  build.source = data.source || build.source
  const before = JSON.stringify([
    state.character.name, state.character.source, state.character.level,
    state.character.ascendancy, state.character.league, state.character.resistances, state.character.build
  ])
  if (data.name) state.character.name = data.name
  if (data.league || data.league === '') state.character.league = data.league || state.character.league
  state.character.source = data.source || ''
  state.character.level = data.level || 0
  state.character.ascendancy = data.ascendancy || ''
  state.character.items = Array.isArray(data.items) ? data.items : []
  state.character.resistances = { ...build.resistances }
  state.character.build = build
  touch('Personagem')
  return before !== JSON.stringify([
    state.character.name, state.character.source, state.character.level,
    state.character.ascendancy, state.character.league, state.character.resistances, state.character.build
  ])
}

function applyMarketUpdate(data) {
  const id = quoteIdFor(data)
  const item = { ...data, id }
  const index = state.market.findIndex((quote) => quote.id === id)
  if (index >= 0) state.market[index] = { ...state.market[index], ...item }
  else state.market.unshift(item)
  state.market = state.market.slice(0, 30)
  saveJSON(STORAGE_MARKET, state.market)
  touch('Cotação')
}

function applyMarket(data) {
  applyMarketUpdate(data)
  state.tab = 'market'
}

function removeMarketItem(id) {
  const before = state.market.length
  state.market = state.market.filter((quote) => quote.id !== id)
  if (state.market.length !== before) {
    saveJSON(STORAGE_MARKET, state.market)
    touch('Cotação')
  }
}

/* ---------- aviso discreto de valor ---------- */

let toastTimer = 0

function hideToast() {
  const toast = document.getElementById('toast')
  if (toast) toast.classList.remove('show')
}

function showToast(data) {
  const toast = document.getElementById('toast')
  if (!toast) return
  const amount = Number(data.amount)
  const threshold = Number(data.threshold)
  const currency = CURRENCY_PT[data.currency] || data.currency || ''
  const thresholdCurrency = CURRENCY_PT[data.thresholdCurrency] || data.thresholdCurrency || ''
  const equivalent = Number(data.value)
  const showEquivalent = data.currency !== data.thresholdCurrency && Number.isFinite(equivalent)
  const title = /^(unique|único|unico)$/i.test(data.rarity || '') ? 'Único valioso' : 'Item valioso'
  toast.innerHTML = `
    <div class="toast-title">${title}</div>
    <div class="toast-name">${esc(data.name || 'Item')}</div>
    <div class="toast-price">${fmt(amount)} ${esc(currency)}</div>
    ${showEquivalent ? `<div class="toast-sub">≈ ${fmt(equivalent)} ${esc(thresholdCurrency)}</div>` : ''}
    <div class="toast-sub">Mediana no mercado · aviso a partir de ${fmt(threshold)} ${esc(thresholdCurrency)}</div>
    <button class="toast-close" data-action="toast-close" title="Fechar">×</button>`
  toast.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(hideToast, 6000)
}

function setMarketAlert(patch) {
  state.marketAlert = { ...(state.marketAlert || {}), ...patch }
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'market-alert-set', data: state.marketAlert }))
  }
}

function applyMarketAlertConfig(data) {
  const current = state.marketAlert || { enabled: true, amount: 1, currency: 'divine', exPerDivine: 350 }
  const amount = Number(data?.amount)
  const exPerDivine = Number(data?.exPerDivine)
  state.marketAlert = {
    enabled: typeof data?.enabled === 'boolean' ? data.enabled : current.enabled,
    amount: Number.isFinite(amount) && amount > 0 ? amount : current.amount,
    currency: ['divine', 'exalted', 'chaos'].includes(data?.currency) ? data.currency : current.currency,
    exPerDivine: Number.isFinite(exPerDivine) && exPerDivine > 0 ? exPerDivine : current.exPerDivine
  }
  if (state.tab === 'market') render()
}

function applyLeagueState(data) {
  const available = Array.isArray(data?.available)
    ? data.available
        .filter((item) => item && item.id)
        .map((item) => ({ id: String(item.id), text: String(item.text || item.id) }))
    : []
  state.league = {
    id: String(data?.id || ''),
    name: String(data?.name || data?.id || ''),
    auto: data?.auto !== false,
    available,
    checkedAt: Number(data?.checkedAt) || 0,
    updatedAt: Number(data?.updatedAt) || 0,
    ratesAt: Number(data?.ratesAt) || 0,
    ratesLeague: String(data?.ratesLeague || ''),
    syncing: Boolean(data?.syncing),
    error: String(data?.error || '')
  }
  if (state.tab === 'market') render()
}

function applyDataSync(data) {
  state.dataSync = {
    at: Number(data?.at) || 0,
    checkedAt: Number(data?.checkedAt) || 0,
    league: String(data?.league || ''),
    full: Boolean(data?.full),
    categories: data?.categories && typeof data.categories === 'object' ? data.categories : {}
  }
  if (state.tab === 'market' || state.tab === 'map') render()
}

function applyMapPrice(data) {
  if (!state.map || state.map.capturedAt !== data?.capturedAt) return
  state.map = {
    ...state.map,
    market: data.market || null,
    league: data.league || state.map.league || '',
    quotedAt: Date.now()
  }
  if (state.tab === 'map') render()
}

function showLeagueToast(data) {
  const toast = document.getElementById('toast')
  if (!toast) return
  const name = data.name || data.to || 'Nova liga'
  toast.innerHTML = `
    <div class="toast-title">Liga atualizada</div>
    <div class="toast-name">${esc(name)}</div>
    <div class="toast-sub">Moedas, itens recentes e referência dos mapas sincronizados automaticamente.</div>
    <button class="toast-close" data-action="toast-close" title="Fechar">×</button>`
  toast.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(hideToast, 7000)
}

function applyMap(data) {
  state.map = data
  state.tab = 'map'
  touch('Mapa')
}

// Área/ato vêm do log do jogo (pc-agent). Nada de clique.
function applyZone(zone) {
  if (!zone || !zone.key) return
  state.zone = zone
  const order = Number(zone.order) || 0
  const top = Number(state.progress.order) || 0
  if (zone.areaId === 'G1_1') {
    // Primeira área de personagem novo: recomeça a campanha.
    state.progress = { order: 1, key: 'act1' }
    saveJSON(STORAGE_PROGRESS, state.progress)
  } else if (order > top) {
    state.progress = { order, key: zone.key }
    saveJSON(STORAGE_PROGRESS, state.progress)
  }
  if (zone.key !== 'endgame') state.chapter = zone.key
  touch('Área')
}

/* ---------- login pelo site da GGG ---------- */

function authError(error) {
  return (error && error.message) || String(error || 'Falha no login.')
}

// ---------- importação do Path of Building (fonte que funciona no PoE2) ----------
let pobImportResolve = null

function resolvePobImport(result) {
  const resolve = pobImportResolve
  pobImportResolve = null
  if (resolve) resolve(result)
}

async function importFromPob() {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    state.auth.error = 'O agente local não está conectado. Abra o app de novo.'
    render()
    return
  }
  state.auth.busy = true
  state.auth.error = ''
  state.auth.message = 'Lendo o Path of Building…'
  render()

  const result = await new Promise((resolve) => {
    pobImportResolve = resolve
    try {
      socket.send(JSON.stringify({ type: 'pob-import' }))
    } catch (error) {
      resolvePobImport({ ok: false, error: error.message })
    }
    setTimeout(() => resolvePobImport({ ok: false, error: 'O agente não respondeu à importação.' }), 15000)
  })

  state.auth.busy = false
  if (!result || !result.ok) {
    state.auth.error = result?.error || 'Não consegui importar do Path of Building.'
    state.auth.message = ''
    render()
    return
  }
  state.auth.pobFile = result.file || ''
  state.auth.pobAt = Number(result.at) || Date.now()
  state.auth.message = `Build de ${result.name} lida do PoB (${result.items} itens).`
  saveBuildCache(result.name)
  render()
}

// ---------- poe.ninja character search/import ----------
async function ninjaSearch(name) {
  if (!window.overlay?.ninja) {
    state.ninjaSearch.error = 'Módulo de IPC não disponível. Reinicie o app.'
    render()
    return
  }
  // Get account from input field (required)
  const accountInput = document.getElementById('ninjaAccount')
  const accountHint = (accountInput?.value || state.auth.account || '').trim()
  
  if (!accountHint) {
    state.ninjaSearch.error = 'Informe a conta (ex.: Quilocura-9075 ou Quilocura#9075) para buscar.'
    render()
    return
  }
  
  state.ninjaSearch.busy = true
  state.ninjaSearch.name = name
  state.ninjaSearch.error = ''
  state.ninjaSearch.message = 'Buscando personagens da conta nas ligas conhecidas…'
  state.ninjaSearch.results = []
  state.ninjaSearch.selectedIndex = -1
  render()

  try {
    const result = await window.overlay.ninja.search({ name, account: accountHint })
    if (!result || !result.ok) {
      state.ninjaSearch.error = result?.error || 'Falha na busca.'
      state.ninjaSearch.busy = false
      render()
      return
    }
    state.ninjaSearch.results = result.results || []
    state.ninjaSearch.selectedIndex = state.ninjaSearch.results.length ? 0 : -1
    state.ninjaSearch.message = state.ninjaSearch.results.length
      ? `${state.ninjaSearch.results.length} personagem(ns) encontrado(s). Selecione um para importar.`
      : 'Nenhum personagem com esse nome nas ligas conhecidas.'
    state.ninjaSearch.busy = false
    render()
  } catch (error) {
    state.ninjaSearch.error = error.message
    state.ninjaSearch.busy = false
    render()
  }
}

async function ninjaImport() {
  if (!window.overlay?.ninja) {
    state.ninjaSearch.error = 'Módulo de IPC não disponível. Reinicie o app.'
    render()
    return
  }
  const idx = state.ninjaSearch.selectedIndex
  if (idx < 0 || idx >= state.ninjaSearch.results.length) return
  const char = state.ninjaSearch.results[idx]

  state.ninjaSearch.busy = true
  state.ninjaSearch.error = ''
  state.ninjaSearch.message = `Importando ${char.name} (${char.leagueName})…`
  render()

  try {
    const result = await window.overlay.ninja.import({
      league: char.league,
      version: char.version,
      snapshot: char.snapshot,
      name: char.name,
      account: char.account || ''
    })
    if (!result || !result.ok) {
      state.ninjaSearch.error = result?.error || 'Falha na importação.'
      state.ninjaSearch.busy = false
      render()
      return
    }
    // The character data comes in the 'character' WS message from the agent
    // But we can also apply it directly here if the IPC returns the data
    if (result.data) {
      applyCharacter({ ...result.data, source: 'poeninja' })
    }
    state.ninjaSearch.busy = false
    state.ninjaSearch.message = `Build de ${char.name} importada do poe.ninja (${char.leagueName}).`
    render()
  } catch (error) {
    state.ninjaSearch.error = error.message
    state.ninjaSearch.busy = false
    render()
  }
}

function bestCharacter(list) {
  return [...(list || [])].sort((a, b) => (b.level || 0) - (a.level || 0))[0]
}

function characterLeague(name) {
  const meta = (state.auth.characters || []).find((c) => c.name === name)
  return meta?.league || state.character.league || ''
}

function publishCharacter() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  if (!state.character.items.length) return
  socket.send(JSON.stringify({
    type: 'character-set',
    data: {
      name: state.character.name,
      level: state.character.level || 0,
      ascendancy: state.character.ascendancy || '',
      league: state.character.league || characterLeague(state.character.name),
      items: state.character.items,
      resistances: state.character.resistances,
      build: state.character.build,
      source: state.character.source || 'website'
    }
  }))
}

async function authLogin() {
  if (!window.overlay?.auth) {
    state.auth.error = 'Este overlay não tem o módulo de login. Gere o .exe de novo.'
    render()
    return
  }
  state.auth.busy = true
  state.auth.error = ''
  state.auth.message = 'Abrindo a janela de login…'
  state.auth.characters = []
  state.auth.needAccount = false
  render()
  setTimeout(() => {
    if (state.auth.busy && state.auth.message === 'Abrindo a janela de login…') {
      state.auth.message = 'Aguardando você entrar no navegador…'
      render()
    }
  }, 8000)
  try {
    const result = await window.overlay.auth.connect()
    if (!result || !result.ok) throw new Error(result?.error || 'Login não concluído.')
    if (result.needAccount) {
      state.auth.needAccount = true
      state.auth.busy = false
      state.auth.message = 'Se você já entrou, digite o nome da sua conta (ex.: Nome#1234).'
      render()
      return
    }
    state.auth.account = result.account || ''
    const characters = result.characters || []
    if (!characters.length) throw new Error('Conta detectada, mas a GGG não publica personagens de PoE2 no site. Clique em "Importar do Path of Building".')
    if (characters.length === 1) {
      state.auth.characters = characters
      await authBuild(characters[0].name)
      return
    }
    state.auth.characters = characters
    state.auth.busy = false
    state.auth.message = 'Escolha qual personagem analisar.'
    render()
  } catch (error) {
    state.auth.busy = false
    state.auth.error = authError(error)
    render()
  }
}

async function authCharacters(account) {
  state.auth.busy = true
  state.auth.error = ''
  state.auth.message = 'Buscando personagens…'
  render()
  try {
    const result = await window.overlay.auth.characters(account)
    if (!result || !result.ok) throw new Error(result?.error || 'Conta não encontrada.')
    const characters = result.characters || []
    if (!characters.length) throw new Error('Conta detectada, mas a GGG não publica personagens de PoE2 no site. Clique em "Importar do Path of Building".')
    state.auth.account = result.account || account
    state.auth.needAccount = false
    state.auth.characters = characters
    if (characters.length === 1) {
      await authBuild(characters[0].name)
      return
    }
    state.auth.busy = false
    state.auth.message = 'Escolha qual personagem analisar.'
    render()
  } catch (error) {
    state.auth.busy = false
    state.auth.error = authError(error)
    render()
  }
}

function saveBuildCache(character) {
  saveJSON(STORAGE_BUILD, {
    account: state.auth.account,
    character,
    level: state.character.level || 0,
    ascendancy: state.character.ascendancy || '',
    league: state.character.league || characterLeague(character),
    items: state.character.items,
    source: state.character.source || 'website',
    pobFile: state.auth.pobFile || '',
    pobAt: state.auth.pobAt || 0,
    savedAt: Date.now()
  })
}

async function authBuild(character) {
  state.auth.busy = true
  state.auth.error = ''
  state.auth.message = `Lendo ${character}…`
  render()
  try {
    const result = await window.overlay.auth.build({ account: state.auth.account, character })
    if (!result || !result.ok) throw new Error(result?.error || 'Não consegui ler esse personagem.')
    const meta = state.auth.characters.find((c) => c.name === character) || {}
    applyCharacter({
      name: character,
      level: meta.level || 0,
      ascendancy: meta.class || '',
      league: meta.league || '',
      items: result.items || [],
      source: 'website'
    })
    saveBuildCache(character)
    state.auth.busy = false
    state.auth.message = `Build de ${character} conectada.`
    publishCharacter()
    render()
  } catch (error) {
    state.auth.busy = false
    state.auth.error = authError(error)
    render()
  }
}

async function authRefresh() {
  if (!state.auth.account) return authLogin()
  const current = state.character.name
  state.auth.busy = true
  state.auth.error = ''
  state.auth.message = 'Abrindo o navegador para atualizar…'
  render()
  try {
    const result = await window.overlay.auth.characters(state.auth.account)
    if (!result || !result.ok) throw new Error(result?.error || 'Sessão expirada.')
    const characters = result.characters || []
    if (!characters.length) throw new Error('Nenhum personagem encontrado.')
    state.auth.characters = characters
    const leagueId = state.league?.id || ''
    const currentChar = characters.find((c) => c.name === current)
    const sameLeague = characters.find((c) => c.league && c.league === leagueId)
    const target = (currentChar && (!currentChar.league || !leagueId || currentChar.league === leagueId))
      ? currentChar
      : (sameLeague || currentChar || bestCharacter(characters))
    state.auth.busy = false
    if (target) await authBuild(target.name)
  } catch (error) {
    state.auth.busy = false
    state.auth.error = authError(error)
    render()
  }
}

async function authLogout() {
  try { await window.overlay?.auth?.logout() } catch {}
  forgetBuild()
}

// Esquece só a build importada (não mexe na sessão do navegador).
function forgetBuild() {
  try { localStorage.removeItem(STORAGE_BUILD) } catch {}
  state.auth.busy = false
  state.auth.message = 'Build esquecida.'
  state.auth.error = ''
  state.auth.pobFile = ''
  state.auth.pobAt = 0
  state.character = {
    name: '', league: '', source: '', items: [],
    resistances: { ...DEFAULT_RESISTANCES }, build: defaultBuild()
  }
  if (socket && socket.readyState === WebSocket.OPEN) {
    try { socket.send(JSON.stringify({ type: 'character-clear' })) } catch {}
  }
  render()
}

async function authReset() {
  state.auth.busy = true
  state.auth.error = ''
  state.auth.message = 'Apagando a sessão do navegador…'
  render()
  try { await window.overlay?.auth?.logout() } catch {}
  try { localStorage.removeItem(STORAGE_BUILD) } catch {}
  state.auth = {
    busy: false,
    message: 'Sessão do navegador apagada. Clique em Entrar na Path of Exile.',
    error: '', account: '', characters: [], needAccount: false, pobFile: '', pobAt: 0
  }
  render()
}

// Ao abrir, usa a última build salva no PC (abre na hora, sem navegador).
function restoreAuth() {
  const cache = loadJSON(STORAGE_BUILD, null)
  if (!cache || !Array.isArray(cache.items) || !cache.items.length || !cache.character) return
  state.auth.account = cache.account || ''
  state.auth.pobFile = cache.pobFile || ''
  state.auth.pobAt = Number(cache.pobAt) || 0
  state.auth.characters = [{
    name: cache.character,
    level: cache.level || 0,
    class: cache.ascendancy || '',
    league: cache.league || ''
  }]
  applyCharacter({
    name: cache.character,
    level: cache.level || 0,
    ascendancy: cache.ascendancy || '',
    league: cache.league || '',
    items: cache.items,
    source: cache.source || 'website'
  })
}

let socket = null
let retryTimer = null

function scheduleReconnect() {
  clearTimeout(retryTimer)
  retryTimer = setTimeout(connect, 3000)
}

// Devolve ao agente as últimas cotações salvas para que a recotação automática
// continue funcionando depois de fechar e abrir o app.
function restoreMarketForAgent() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  const items = state.market
    .slice(0, 8)
    .filter((quote) => quote.itemText)
    .map((quote) => ({
      id: quote.id,
      itemText: quote.itemText,
      league: quote.league || '',
      name: quote.name || '',
      baseType: quote.baseType || '',
      rarity: quote.rarity || '',
      auto: Boolean(quote.auto),
      capturedAt: quote.capturedAt || 0
    }))
  if (items.length) {
    socket.send(JSON.stringify({ type: 'market-restore', data: { items } }))
  }
}

function connect() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return
  try {
    socket = new WebSocket(WS_URL)
  } catch {
    scheduleReconnect()
    return
  }
  socket.onopen = () => {
    state.connected = true
    updateStatus()
    publishCharacter()
    restoreMarketForAgent()
  }
  socket.onmessage = (event) => {
    let message
    try { message = JSON.parse(event.data) } catch { return }
    if (!message || !message.type) return
    let needsRender = true
    if (message.type === 'character') needsRender = applyCharacter(message.data || {})
    else if (message.type === 'pob-import-result') { resolvePobImport(message.data || {}); return }
    else if (message.type === 'market-item-captured') applyMarket(message.data || {})
    else if (message.type === 'market-item-updated') applyMarketUpdate(message.data || {})
    else if (message.type === 'market-item-removed') {
      removeMarketItem(message.data?.id)
      if (state.tab === 'market') render()
      return
    }
    else if (message.type === 'map') applyMap(message.data || {})
    else if (message.type === 'map-price') {
      applyMapPrice(message.data || {})
      return
    }
    else if (message.type === 'zone') applyZone(message.data || {})
    else if (message.type === 'quests') {
      const data = message.data || {}
      state.questEvents = Array.isArray(data.events) ? data.events : []
      if (data.character) state.questCharacter = data.character
      refreshQuestAuto()
      if (state.tab === 'campaign') render()
      return
    }
    else if (message.type === 'quest-event') {
      state.questEvents.push(message.data || {})
      if (message.data?.char) state.questCharacter = message.data.char
      refreshQuestAuto()
      if (state.tab === 'campaign') render()
      return
    }
    else if (message.type === 'hotkeys') {
      state.hotkeysReady = Boolean(message.data?.ready)
      updateStatus()
      return
    }
    else if (message.type === 'auto-hover') {
      state.autoHover = Boolean(message.data?.enabled)
      if (state.tab === 'market') render()
      return
    }
    else if (message.type === 'market-alert-config') {
      applyMarketAlertConfig(message.data || {})
      return
    }
    else if (message.type === 'market-alert') {
      showToast(message.data || {})
      return
    }
    else if (message.type === 'league-state') {
      applyLeagueState(message.data || {})
      return
    }
    else if (message.type === 'data-sync') {
      applyDataSync(message.data || {})
      return
    }
    else if (message.type === 'league-changed') {
      showLeagueToast(message.data || {})
      if (state.tab === 'market') render()
      else updateStatus()
      return
    }
    else return
    if (needsRender) render()
    else updateStatus()
  }
  socket.onclose = () => {
    state.connected = false
    state.hotkeysReady = false
    updateStatus()
    scheduleReconnect()
  }
  socket.onerror = () => {}
}

/* ---------- eventos ---------- */

document.addEventListener('click', (event) => {
  const winButton = event.target.closest('[data-win]')
  if (winButton) {
    if (winButton.dataset.win === 'hide') window.overlay?.hide()
    if (winButton.dataset.win === 'min') window.overlay?.minimize()
    if (winButton.dataset.win === 'close') window.overlay?.close()
    return
  }

  const tabButton = event.target.closest('[data-tab]')
  if (tabButton) {
    state.tab = tabButton.dataset.tab
    render()
    return
  }

  const button = event.target.closest('[data-action]')
  if (!button) return
  const { action, value } = button.dataset

  if (action === 'market-clear') {
    state.market = []
    saveJSON(STORAGE_MARKET, state.market)
  } else if (action === 'auto-hover') {
    state.autoHover = !state.autoHover
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'auto-hover-set', data: { enabled: state.autoHover } }))
    }
  } else if (action === 'league-refresh' || action === 'sync-all') {
    if (socket && socket.readyState === WebSocket.OPEN) {
      state.league = { ...(state.league || {}), syncing: true }
      socket.send(JSON.stringify({ type: action === 'sync-all' ? 'sync-all' : 'league-refresh' }))
    }
  } else if (action === 'market-alert-toggle') {
    const enabled = state.marketAlert?.enabled !== false
    setMarketAlert({ enabled: !enabled })
  } else if (action === 'toast-close') {
    hideToast()
    return
  } else if (action === 'map-clear') {
    state.map = null
  } else if (action === 'chapter') {
    state.chapter = value
    state.openQuest = ''
  } else if (action === 'quest-toggle') {
    const character = currentQuestCharacter()
    const manual = { ...questManualFor(character) }
    manual[value] = !questIsDone(character, value)
    state.campaignChecks[character] = manual
    saveJSON(STORAGE_CAMPAIGN, state.campaignChecks)
  } else if (action === 'detail') {
    state.openQuest = state.openQuest === value ? '' : value
  } else if (action === 'pob-import') {
    importFromPob()
    return
  } else if (action === 'ninja-search') {
    const nameInput = document.getElementById('ninjaName')
    const accountInput = document.getElementById('ninjaAccount')
    const name = (nameInput?.value || '').trim()
    const account = (accountInput?.value || '').trim()
    if (!account) {
      state.ninjaSearch.error = 'Informe a conta (ex.: Quilocura-9075 ou Quilocura#9075) para buscar.'
      render()
      return
    }
    ninjaSearch(name)
    return
  } else if (action === 'ninja-import') {
    ninjaImport()
    return
  } else if (action === 'ninja-search-clear') {
    state.ninjaSearch = { busy: false, name: '', results: [], selectedIndex: -1, error: '', message: '' }
    render()
    return
  } else if (action === 'build-forget') {
    forgetBuild()
    return
  } else if (action === 'auth-login') {
    authLogin()
    return
  } else if (action === 'auth-characters') {
    const input = document.getElementById('authAccount')
    authCharacters((input?.value || '').trim())
    return
  } else if (action === 'auth-build') {
    const select = document.getElementById('authCharacter')
    authBuild(select?.value || '')
    return
  } else if (action === 'auth-refresh') {
    authRefresh()
    return
  } else if (action === 'auth-logout') {
    authLogout()
    return
  } else if (action === 'auth-reset') {
    authReset()
    return
  } else {
    return
  }
  render()
})

document.addEventListener('change', (event) => {
  const target = event.target
  if (!target || !target.id) return
  if (target.id === 'alertAmount') {
    const amount = Number(String(target.value).replace(',', '.'))
    if (!Number.isFinite(amount) || amount <= 0) {
      render()
      return
    }
    setMarketAlert({ amount })
  } else if (target.id === 'alertCurrency') {
    setMarketAlert({ currency: target.value })
  } else if (target.id === 'alertExRate') {
    const exPerDivine = Number(String(target.value).replace(',', '.'))
    if (!Number.isFinite(exPerDivine) || exPerDivine <= 0) {
      render()
      return
    }
    setMarketAlert({ exPerDivine })
  } else if (target.id === 'leagueSelect') {
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    if (target.value === 'auto') {
      socket.send(JSON.stringify({ type: 'league-set', data: { auto: true } }))
    } else {
      socket.send(JSON.stringify({ type: 'league-set', data: { league: target.value, auto: false } }))
    }
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.overlay?.hide()
})

window.overlay?.onTab((tab) => {
  if (['market', 'map', 'campaign'].includes(tab)) {
    state.tab = tab
    render()
  }
})

restoreAuth()
if (!hasBuildData()) state.tab = 'map'
render()
connect()
