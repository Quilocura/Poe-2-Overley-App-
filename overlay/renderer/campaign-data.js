// Recompensas permanentes da campanha de PoE2 (dados do protótipo teste-no-pc.html).
// Usado apenas pelo overlay; o app Android não lê este arquivo.
const CAMPAIGN_CHAPTERS = [
  { id: 'act1', label: 'Ato 1', title: 'Ogham', intro: 'Atravesse a floresta Ezomita e Ogham antes de perseguir a Besta.', quests: [
    ['Beira do Bando Podre', '+10% de Resistência a Frio', 'Clearfell — derrote Beira e use a Cabeça do Lobo Invernal.'],
    ['O Sino do Crowbell', '+2 pontos passivos de conjunto de armas', 'Campos de Caça — derrote o Crowbell e use o Livro de Especialização.'],
    ['O Rei nas Brumas', '+30 de Espírito', 'Freythorn — derrote o Rei nas Brumas e use o Crânio Gembloom.'],
    ['O Alaúde de Una', '+2 pontos passivos de conjunto de armas', 'Campos de Ogham — encontre o alaúde e entregue-o a Una no acampamento; use o livro recebido.'],
    ['Candlemass, o Rito Vivo', '+20 de Vida máxima', 'Solar de Ogham — derrote Candlemass e use sua Essência.']
  ] },
  { id: 'act2', label: 'Ato 2', title: 'Vastiri', intro: 'Reúna o Chifre de Vastiri e atravesse o deserto com os Ardura.', quests: [
    ['Kabala, Rainha Constritora', '+2 pontos passivos de conjunto de armas', 'Keth — derrote Kabala e use o Livro de Especialização.'],
    ['Votos Antigos', '+1 espaço de amuleto e um bônus escolhido', 'Vale dos Titãs — coloque as relíquias dos clãs Kabala e Sol no altar da Estátua de um Titã.'],
    ['A Carta Final', '+2 pontos passivos de conjunto de armas', 'Deshar — encontre a carta e entregue-a a Shambrin; use o Livro de Especialização.'],
    ['Irmãs de Garukhan', '+10% de Resistência a Raios', 'Pináculos de Deshar — interaja com o monumento das Irmãs.'],
    ['Trial of the Sekhemas', '2 pontos de Ascensão', 'Trial of the Sekhemas — use uma Barya Djinn para entrar e conclua a prova.']
  ] },
  { id: 'act3', label: 'Ato 3', title: 'Aggorat', intro: 'Abra os canais, entre em Utzaal e persiga a Besta no passado.', quests: [
    ['Mighty Silverfist', '+2 pontos passivos de conjunto de armas', 'Ruínas da Selva — derrote Silverfist e use o Livro de Especialização.'],
    ['Ignagduk, a Bruxa do Pântano', '+30 de Espírito', 'Pântano de Azak — derrote Ignagduk e use o Crânio Gemrot.'],
    ['Veneno da Serpente-Cadáver', 'Escolha: limiar de atordoamento, limiar de aflições ou regeneração de mana', 'Criptas Venenosas — recupere o veneno e entregue-o a Servi; beba a Dádiva escolhida.'],
    ['Blackjaw, o Remanescente', '+10% de Resistência a Fogo', 'Maquinário de Jiquani — derrote Blackjaw e use o Núcleo Flamejante.'],
    ['Coração Sacrificial', '+2 pontos passivos de conjunto de armas', 'Aggorat — encontre o coração e sacrifique-o no altar ritual.'],
    ['Trial of Chaos', '2 pontos de Ascensão', 'Templo do Caos — conclua a prova usando um Ultimato Inscrito válido.']
  ] },
  { id: 'act4', label: 'Ato 4', title: 'Ngamakanui', intro: 'Explore o arquipélago; a ordem das ilhas pode variar.', quests: [
    ['Capitão Hartlin · Névoas Sombrias', '+2 pontos passivos de conjunto de armas', 'Jornada do Fim — conclua a sequência das Névoas Sombrias, liberte Freya, fale com Tujen e use o Tomo Encoberto.'],
    ['Grande Branco · Lição de Kaom ou Rakiata', 'Escolha um bônus defensivo permanente', 'Ilha Whakapanu — derrote o Grande Branco, entregue a barbatana a Kaimana e use a lição escolhida.'],
    ['Prestar Respeito', '+5% de Mana máxima', 'Olho de Hinekora — encontre o Repouso de Navali e preste suas homenagens.'],
    ['Prova de Tasalio', '+5% de Resistência a Frio ou +5 de Inteligência', 'Salões dos Mortos — conclua a prova, escolha a tatuagem ancestral e aplique-a.'],
    ['Prova de Ngamahu', '+5% de Resistência a Fogo ou +5 de Força', 'Salões dos Mortos — conclua a prova, escolha a tatuagem ancestral e aplique-a.'],
    ['Prova de Tawhoa', '+5% de Resistência a Raios ou +5 de Destreza', 'Salões dos Mortos — conclua a prova, escolha a tatuagem ancestral e aplique-a.'],
    ['Prova dos Ancestrais · Yama, o Branco', '+2 pontos passivos de conjunto de armas', 'Salões dos Mortos — conclua a prova, derrote Yama e use a Tatuagem de Hinekora.'],
    ['Deusa da Justiça', 'Escolha: recuperação de Vida ou Mana por frascos', 'Prisão Abandonada — encontre a deusa na capela e aceite a bênção.']
  ] },
  { id: 'inter1', label: 'Interlúdio I', title: 'Os Ezimitas', intro: 'Retorne a Ogham e ajude os Ezimitas a enfrentar a maldição.', quests: [
    ['Oswin, Guardião do Pavor', '+2 pontos passivos de conjunto de armas', 'Wolvenhold — derrote Oswin e use o Registro do Guardião.']
  ] },
  { id: 'inter2', label: 'Interlúdio II', title: 'Os Maraketh', intro: 'Complete a trilha Maraketh; as áreas podem ser feitas em ordem flexível.', quests: [
    ['Presente do Fundido', '+5% de Vida máxima', 'Travessia Khari — encontre o santuário de magma na área lateral e use o Presente do Fundido.'],
    ['Akthi e Anundr', '+2 pontos passivos de conjunto de armas', 'Travessia Khari — derrote os dois e entregue a recompensa a Risu; use o Livro de Especialização.'],
    ['Pilares de Qimah', 'Escolha um benefício permanente', 'Qimah — encontre os Sete Pilares e escolha uma dádiva de atributos, defesas, área, recarga, movimento ou resistências.']
  ] },
  { id: 'inter3', label: 'Interlúdio III', title: 'Os Vaal', intro: 'Conclua o ramo Vaal e reivindique seus bônus permanentes.', quests: [
    ['Lythara', '+40 de Espírito', 'Vila Kriar — derrote Lythara e use o Crânio Gemcrust.'],
    ['Abominável Yeti', '+2 pontos passivos de conjunto de armas', 'Cavernas Uivantes — derrote o Yeti, fale com Hilda na cidade e use o Livro de Especialização.'],
    ['Conclusão dos três ramos', '+2 pontos passivos de conjunto de armas', 'Kingsmarch — depois de concluir os três ramos, fale com o Capuzado e use o Livro de Especialização.']
  ] }
]
