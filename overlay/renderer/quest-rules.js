// Regras para marcar missões da campanha automaticamente.
// As recompensas são lidas do log do jogo pelo pc-agent (pc-agent.js):
//   { type, value, element, unit, area, char, ts }
// Cada missão da campanha é identificada por "<ato>-<índice>", igual ao
// campaign-data.js. Uma regra combina tipo de recompensa + área onde foi
// recebida. A maioria das escolhas também aparece no log (ex.: espaço de patuá,
// dádiva de mana, recuperação por frascos); o que o jogo não escreve (pontos de
// Ascensão dos Trials) continua sendo marcado à mão.

const QUEST_RULES = {
  // Ato 1
  'act1-0': [{ type: 'res', element: 'cold', min: 10 }], // Beira · +10% frio
  'act1-1': [{ type: 'points', areas: ['campos de caca'] }], // Crowbell
  'act1-2': [{ type: 'spirit', min: 30, areas: ['freythorn'] }], // Rei nas Brumas
  'act1-3': [{ type: 'points', areas: ['acampamento clearfell', 'campos de ogham', 'glebas de ogham', 'vilarejo de ogham'] }], // Alaúde de Una
  'act1-4': [{ type: 'life', unit: 'flat', min: 20 }], // Candlemass

  // Ato 2
  'act2-0': [{ type: 'points', areas: ['keth'] }], // Kabala
  'act2-1': [{ type: 'charm', min: 1 }], // Votos Antigos — +1 espaço de patuá no log
  'act2-2': [{ type: 'points', areas: ['a caravana ardura', 'deshar'] }], // A Carta Final
  'act2-3': [{ type: 'res', element: 'lightning', min: 10 }], // Irmãs de Garukhan
  'act2-4': [{ type: 'ascend', min: 2 }], // Trial of the Sekhemas

  // Ato 3
  'act3-0': [{ type: 'points', areas: ['ruinas da selva'] }], // Silverfist
  'act3-1': [{ type: 'spirit', min: 30, areas: ['acampamento zigurate', 'pantano de azak', 'charco azak'] }], // Ignagduk
  'act3-2': [{ type: 'manaregen', min: 25 }], // Veneno da Serpente-Cadáver — dádiva de mana no log
  'act3-3': [{ type: 'res', element: 'fire', min: 10 }], // Blackjaw
  'act3-4': [{ type: 'points', areas: ['aggorat'] }], // Coração Sacrificial
  'act3-5': [{ type: 'ascend', min: 2 }], // Trial of Chaos

  // Ato 4
  'act4-0': [{ type: 'points', areas: ['fim da jornada', 'jornada do fim', 'kingsmarch'] }], // Hartlin — tomo usado em Kingsmarch
  'act4-1': [{ type: 'armor_ele' }, { type: 'deflect' }, { type: 'esrecharge' }], // Grande Branco — lição de Rakiata
  'act4-2': [{ type: 'mana', unit: '%', min: 5 }], // Prestar Respeito
  'act4-3': [{ type: 'res', element: 'cold', min: 5, max: 5, areas: ['salao dos mortos'] }], // Tasalio
  'act4-4': [{ type: 'res', element: 'fire', min: 5, max: 5, areas: ['salao dos mortos'] }], // Ngamahu
  'act4-5': [{ type: 'res', element: 'lightning', min: 5, max: 5, areas: ['salao dos mortos'] }], // Tawhoa
  'act4-6': [{ type: 'points', areas: ['provacao dos ancestrais', 'salao dos mortos'] }], // Yama
  'act4-7': [{ type: 'flask', min: 30 }], // Deusa da Justiça — recuperação por frascos no log

  // Interlúdio I
  'inter1-0': [{ type: 'points', areas: ['forte dos lobos', 'wolvenhold'] }], // Oswin

  // Interlúdio II
  'inter2-0': [{ type: 'life', unit: '%', min: 5 }], // Presente do Fundido
  'inter2-1': [{ type: 'points', areas: ['bazar khari', 'travessia khari', 'qimah'] }], // Akthi e Anundr
  'inter2-2': [{ type: 'defense', min: 15, areas: ['qimah'] }], // Pilares de Qimah — dádiva de defesas no log

  // Interlúdio III
  'inter3-0': [{ type: 'spirit', min: 40 }], // Lythara
  'inter3-1': [{ type: 'points', areas: ['cavernas uivantes', 'a clareira', 'hilda'] }], // Abominável Yeti — livro usado na Clareira
  'inter3-2': [{ type: 'points', areas: ['kingsmarch'] }] // Conclusão dos três ramos
}

const questNorm = (value) => String(value || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()

function questAreaHit(event, areas) {
  const area = questNorm(event.area)
  if (!area) return false
  return areas.some((name) => area.includes(questNorm(name)))
}

function questRuleHit(event, rule) {
  if (!event || event.type !== rule.type) return false
  if (rule.min != null && Number(event.value || 0) < rule.min) return false
  if (rule.max != null && Number(event.value || 0) > rule.max) return false
  if (rule.unit && event.unit !== rule.unit) return false
  if (rule.element && event.element !== rule.element) return false
  if (rule.areas && !questAreaHit(event, rule.areas)) return false
  return true
}

// true se alguma recompensa do log bate com alguma regra da missão.
// Eventos sem personagem conhecido são aceitos (o log nem sempre nomeia
// as linhas de "Você recebeu 2 pontos...").
function questAutoMatches(key, events, character) {
  const rules = QUEST_RULES[key]
  if (!rules || !Array.isArray(events) || !events.length) return false
  const who = String(character || '')
  return events.some((event) => {
    if (event.char && who && event.char !== who) return false
    return rules.some((rule) => questRuleHit(event, rule))
  })
}
