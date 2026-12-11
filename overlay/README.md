# Overlay do PC

Painel flutuante **sempre no topo** para Windows, com três funções do protótipo:

- **Mercado** — preço automático ao passar o mouse em **itens únicos**, aviso discreto a partir de 1 divino (ou equivalente), cotação de qualquer item pelo atalho **Ctrl+E** e sincronização automática de **itens, mapas, personagem, moedas e liga** (`hotkeys.ps1` → `pc-agent` → trade2).
- **Mapa** — o **F8** copia o texto real do tooltip (Ctrl+C), lê nome/tier/mods e cruza com a sua build.
- **Campanha** — checklist de recompensas permanentes, marcado automaticamente pelo log do jogo.

O Android/Capacitor e o `teste-no-pc.html` continuam intactos.

## O que a aba Mapa mostra

Depois do F8, o painel exibe:

1. **Build lida** — personagem, nível/ascendência, vida, escudo, armadura, evasão, resistências, dano principal e mecânicas (regen, leech, projéteis etc.).
2. **Veredito** — `BOM`, `MEDIANO` ou `RUIM`, com nota de 0 a 100.
3. **Pontos negativos** — cada mod que ataca a sua build, com o motivo e o número da sua defesa/resistência.
4. **Pontos positivos** — mods que ajudam (densidade, raridade, bônus).
5. **Neutros / não avaliados** — mods que não entram na nota.

A análise é por regras, não é uma simulação completa do Path of Building. Mods sem regra aparecem como “não avaliados” e não puxam a nota para baixo.

## Campanha automática

A aba **Campanha** marca sozinha as recompensas permanentes que o jogo escreve no
`logs\Client.txt` (resistências, espírito, vida/mana, pontos passivos, espaço de
patuá, dádivas de escolha etc.). O agente lê o histórico do log ao iniciar e
continua observando em tempo real; cada recompensa é cruzada com a área onde foi
recebida para identificar a missão.

- Missão concluída aparece com a caixa marcada e o título riscado.
- Clique na caixa para corrigir manualmente (útil para escolhas que o log não
  registra e para limpar um falso positivo).
- **Trial of the Sekhemas** e **Trial of Chaos** não são escritos no log, então
  os 2 pontos de Ascensão continuam sendo marcados à mão.
- O progresso fica salvo por personagem no próprio PC.

## Preço automático de únicos

Com o jogo em foco, **pare o mouse sobre um item único**: depois de ~0,6 s parado,
a ponte envia um único **Ctrl+C** (o mesmo atalho que o jogo já usa), lê o tooltip
e consulta o mercado. Se o item for único, o preço aparece sozinho na aba
**Mercado**. Raros, mágicos e normais são ignorados nesse modo.

- O interruptor **Preço automático: ON/OFF** fica no topo da aba **Mercado**.
  A escolha é salva no PC (`%LOCALAPPDATA%\PoE2Companion\auto-hover.json`) e
  continua valendo nas próximas aberturas.
- O gatilho só dispara com o mouse **parado**, com o jogo em foco e sem os botões
  do mouse pressionados; ele rearma quando você move o mouse e para de novo.
- **Ctrl+E** continua funcionando para cotar **qualquer item** (raro, único ou base).
- Não é OCR: o texto vem do próprio tooltip do jogo via Ctrl+C.

### Nomes em português e detalhes do item

O jogo em PT-BR copia nomes como **“Luvas Costuradas”**, **“Pedra-guia (Nível 15)”**
ou **“Presságio da Melhora”**. O mercado oficial aceita apenas inglês; o agente
converte esses nomes automaticamente antes de consultar o trade2, usando o
dicionário local `trade-translations.json` (gerado a partir da base PT do PoE2DB
por `scripts/build-trade-translations.mjs`). A conversão cobre **únicos, bases
raras/mágicas, waystones e moedas**.

Cada cartão mostra, além do preço (menor e mediana), os atributos que vieram no
texto copiado: **nível do item, qualidade, propriedades** (dano, armadura, escudo,
velocidade etc.), **modificadores** implícitos/explícitos, **requisitos** e o
aviso de **corrompido**. Assim dá para comparar o anúncio com o item antes de
comprar.

### Aviso de valor (notificação discreta)

No topo da aba **Mercado**, o bloco **Aviso** define o limite:

- **Aviso: ON/OFF** — liga ou desliga o filtro e a notificação.
- **a partir de [valor] [moeda]** — o padrão é **1 Divino**.
- **1 Divino = [350] Exaltados** — taxa usada para considerar equivalentes. Ajuste se a sua liga estiver diferente.

Quando o preço mediano do item atinge o limite **ou o equivalente em outra moeda**,
aparece um cartão discreto no próprio overlay por alguns segundos, com nome e
valor. Exemplo com a taxa padrão: um item de **350 exaltados** conta como
**1 divino** e mostra o aviso; um de **300 exaltados** fica abaixo e é ignorado.
**Abaixo do limite, o preço automático ignora o item por completo**: não entra na
lista e não gera aviso. O **Ctrl+E** manual continua mostrando a cotação de
qualquer item, mesmo abaixo do limite (sem aviso).

A taxa divino→exaltado é manual (padrão **350**) para bater com a economia que
você usa. Para as demais moedas (caos etc.), a conversão usa as cotações do
**poe.ninja** para a liga configurada (cache de 5 min no PC); se o poe.ninja não
responder, o agente usa o último cache ou valores aproximados. O limite, a taxa e
o ON/OFF ficam salvos em `%LOCALAPPDATA%\PoE2Companion\market-alert.json`.

### Sincronização automática da liga (itens, mapas, personagem e moedas)

O agente confere a lista oficial do mercado do PoE2 (`trade2/data/leagues`) ao
abrir e a cada 5 minutos. Quando uma liga nova aparece (início de temporada), ele:

- passa a cotar os itens nela automaticamente;
- **recotiza os últimos itens únicos** que já apareceram no painel;
- renova a **referência de preço do mapa/waystone atual** (F8) na liga nova;
- tenta reler o **personagem** (quando há token OAuth) e reenvia a build;
- atualiza as cotações de **moeda** usadas pelo aviso de valor;
- avisa no overlay com um cartão discreto **“Liga atualizada”**.

O botão **Atualizar tudo** dispara a mesma sincronização completa na hora. Além
dele, o agente mantém uma rotina automática:

- **a cada 5 min** — versão leve: confere a liga e renova as cotações de moeda;
- **a cada 15 min** — versão completa: itens recentes, personagem e referência do
  mapa, além da liga e das moedas.

Itens recotizados são casados pelo **id**, então o cartão é atualizado no lugar
(não duplica) e mostra a hora da última recotação. Se um item que era automático
cair abaixo do limite, ele sai da lista; cotações manuais do **Ctrl+E** continuam
aparecendo.

No topo da aba **Mercado** você vê a liga atual, a hora das cotações, a hora do
último **“tudo atualizado”**, um resumo do que foi sincronizado e o botão
**Atualizar tudo**. O seletor **Liga** permite fixar uma liga manualmente; escolha
**Automática (detectar)** para voltar a acompanhar a temporada sozinho.

O estado fica em `%LOCALAPPDATA%\PoE2Companion\league.json`. O poe.ninja pode
demorar alguns minutos para publicar a economia de uma liga recém-criada; nesse
intervalo o aviso usa a taxa manual **1 divino = 350 exaltados** e o último cache.
Cada cotação na lista mostra a liga usada, para você não confundir preços de
temporadas diferentes.

> **Personagem no site:** reler a build pelo site oficial abre o navegador (o
> site não permite atualização silenciosa). Quando o personagem está numa liga
> diferente da ativa, o painel mostra um aviso com o botão **Atualizar
> personagem**; com token OAuth a releitura é automática.

> **Mapas:** o preço do waystone é uma **referência por tier** (`Waystone (Tier
> N)`, mediana da mesma base), não um preço exato dos mods daquele mapa.

> **Limitação:** o `Client.txt` não registra o nome dos itens que você pega (só
> “1 item identificado”, chat e erros). Por isso o preço automático usa o
> **mouse sobre o item**, e não o momento do pickup.

## Como rodar

```powershell
cd C:\Users\epoth\poe2-companion
npm install          # instala o Electron (só na primeira vez)

# opção 1: sobe agente + overlay juntos
npm run app

# opção 2: processos separados
npm run agent        # terminal 1
npm run overlay      # terminal 2
```

Depois disso:

1. Com o jogo em foco, pare o mouse sobre um **item único** para ver o preço automaticamente.
2. Para cotar qualquer item, mantenha o cursor sobre ele e pressione **Ctrl+E**.
3. Com o mouse sobre o mapa no inventário, pressione **F8**.

Não é preciso instalar AutoHotkey nem abrir os `.ahk`: o próprio agente captura
os atalhos quando o jogo está em foco (funciona com `PathOfExile2.exe` e com
`PathOfExileSteam.exe`). Os scripts `.ahk` continuam no projeto como alternativa.

O overlay conecta sozinho em `ws://127.0.0.1:8766` (o `pc-agent`). Se o agente não estiver rodando, o status fica vermelho e ele tenta reconectar a cada 3 s.

## Versão .exe (duplo clique)

Gere o app Windows com:

```powershell
npm run exe
```

O executável fica em:

```
release\PoE2 Companion-win32-x64\PoE2 Companion.exe
```

Ao abrir o `.exe`, o overlay aparece e o agente sobe sozinho (não precisa de terminal nem de `npm run app`).

Para a build real, clique em **Entrar na Path of Exile** no próprio overlay. O `config.json` só é necessário no modo avançado com token OAuth.

## Ler a sua build (login pelo site)

Ao abrir o overlay sem build, aparece o botão **Entrar na Path of Exile**. Ele abre o **Edge** (ou Chrome) na página de login oficial, onde você entra com **Steam, conta GGG, PlayStation ou Xbox**.

Depois do login, o overlay lê seus personagens de PoE2 e monta o cartão **Build lida** com resistências, vida, escudo, armadura, evasão e dano principal. O navegador fecha sozinho no fim.

A build fica salva no PC: nas próximas aberturas o overlay carrega na hora, sem abrir navegador. O botão **Atualizar build** reabre o navegador para reler a versão atual do personagem.

- A GGG fechou novas inscrições de apps OAuth, então o login usa a sessão do site oficial (não é um app registrado).
- O Cloudflare pode pedir uma verificação na janela de login; conclua normalmente.
- Se a GGG mudar o site, a leitura pode parar de funcionar; nesse caso o perfil padrão continua valendo.

### Alternativa avançada (token OAuth)

Se você já tem um token da API oficial, ainda pode usar `npm run setup` ou preencher `config.json` à mão:

```json
{
  "account": "SuaConta#1234",
  "character": "NomeDoPersonagem",
  "token": "SEU_TOKEN_OAUTH",
  "pollMs": 30000,
  "port": 8766,
  "league": "Standard"
}
```

> O token fica só no seu PC, dentro de `config.json`. Não compartilhe esse arquivo.
> A documentação de autorização da GGG fica em `https://www.pathofexile.com/developer/docs/index#authorize`.

## Atalhos do overlay

| Atalho | Ação |
|---|---|
| `Alt+O` | Mostrar/ocultar o painel |
| `Alt+1` | Abrir Mercado |
| `Alt+2` | Abrir Mapa |
| `Alt+3` | Abrir Campanha |
| `Esc` | Ocultar |

A janela é arrastável pela barra de título e o tamanho/posição ficam salvos.

## Requisitos e limitações

- **PoE2 em janela sem borda** (windowed/borderless). Overlay sobre tela cheia exclusiva não aparece.
- Sem login (ou sem `config.json` com token OAuth), o agente não recebe o personagem real: o painel mostra **Conecte sua conta** e usa o perfil padrão (`75/75/75/22`).
- O **F8 lê o texto do tooltip** via Ctrl+C; não é OCR. Se o mouse não estiver sobre o mapa, o jogo não copia nada e o F8 não envia.
- O **Ctrl+E/F8 é capturado pelo agente** (via `hotkeys.ps1` + PowerShell) e só age quando a janela do jogo está em foco. Não precisa de AutoHotkey.
- O **preço automático** só cota **itens únicos** e depende do tooltip do jogo (Ctrl+C). Ele não detecta o momento do pickup, porque o `Client.txt` não grava nomes de itens.
- O **aviso de valor** compara a **mediana** das ofertas com o limite escolhido (padrão **1 divino**) e trata moedas equivalentes pela taxa configurada (padrão **1 divino = 350 exaltados**).
- A **troca automática de liga** usa a lista oficial do mercado. Se a GGG demorar a publicar a temporada nova, fixe a liga no seletor da aba **Mercado** até ela aparecer.
- A **sincronização completa** (“Atualizar tudo”, troca de liga e a cada 15 min) recotiza os últimos itens, a referência do mapa e o personagem; a rotina leve de 5 min cuida só da liga e das moedas.
- O **preço do mapa** é uma referência por tier de waystone (mediana da mesma base), não considera os mods específicos do mapa.
- Reler o **personagem pelo site** abre o navegador; quando há token OAuth a atualização é automática e silenciosa.
- Os modificadores podem vir em **português ou inglês**: o agente traduz os termos do jogo antes de aplicar as regras.
- Resistências calculadas só pelos itens (sem passivas/buffs) quando a API não devolve o total; o cartão mostra “soma dos itens”.
- A análise é **estimativa por regras**, não uma simulação completa do Path of Building.
- Click-through não é usado: o painel é uma janela compacta no canto da tela. Use `Alt+O` para esconder quando atrapalhar.
- O overlay abre links de mercado no navegador padrão.

## Estrutura

```
overlay/
  main.cjs                 janela Electron + atalhos globais + IPC
  preload.cjs              ponte segura para ocultar/fechar/receber aba
  renderer/
    index.html             shell do painel
    overlay.css            tema escuro PoE2
    campaign-data.js       dados da campanha
    quest-rules.js         recompensa do log → missão concluída
    app.js                 WebSocket, views, análise de mapa e persistência
hotkeys.ps1                captura Ctrl+E/F8 e o preço automático de únicos sem AutoHotkey
trade-translations.json    dicionário PT-BR → inglês usado nas cotações do mercado
scripts/start-overlay.mjs  sobe agente + overlay com um comando
scripts/build-trade-translations.mjs  regenera o dicionário de traduções do mercado
scripts/setup-config.mjs   cria/testa o config.json (conta, personagem, token)
```
