# Screen Room 6.0 — amigos, conversas, grupos, chamadas e tema escuro

- **PC**: abre o site no Chrome/Edge/Firefox e transmite a tela (com áudio).
- **Celular Android**: instala o app **Screen Room** (pasta `android-app`), que abre a mesma sala e
  transmite **a tela inteira do celular**. O navegador do celular não permite isso, por isso o app.
- Todos assistem a todos: PC vê o celular, celular vê o PC, com chat e reações.
- A câmera foi removida.

## Novidades da 6.0
- **Tela inicial com 3 abas**: **Salas**, **Amigos** e **Conversas** (no PC fica estilo Discord; no
  celular as abas ficam embaixo e a conversa abre em tela cheia).
- **Amigos**: adicione pelo nome de usuário, aceite/recuse pedidos, veja quem está online, remova.
- **Mensagens no privado (PV)** e **grupos**: histórico salvo, "não lidas", avisos ao vivo e som.
  No grupo o **dono** adiciona/remove membros, renomeia e pode apagar; qualquer um pode sair
  (se o dono sair, o membro mais antigo vira dono).
- **Chamadas de voz** no PV e nos grupos: o outro lado **toca** (Atender/Recusar). Dentro da chamada
  dá para **compartilhar a tela**, mutar o microfone, e o boneco de quem fala **brilha em verde**.
- **Microfone também nas salas** (botão "Mic" na barra).
- **Salas com nome personalizado**: em "Criar sala nova" digite um nome, ex.: *Games do Nick* →
  código `GAMES-DO-NICK`. Sem nome, o código é sorteado.
- **Tema escuro**: ⚙️ Configurações → Tema **Claro / Escuro / Automático** (segue o celular/PC).
  Dentro da sala: Ajustes → "Tema claro/escuro".
- Avisos (mensagem, pedido de amizade, chamada) funcionam **com o site/app aberto** (também
  minimizado no Android enquanto o sistema não fechar o app). No PC o navegador pede permissão de
  notificações na primeira vez.

## Novidades da 5.0
- **Contas**: cada pessoa cria uma conta só com **nome de usuário e senha** (senha guardada com
  criptografia scrypt; nunca em texto puro). O login fica salvo no aparelho.
- **Salas de verdade**: só dá para entrar com o código de uma sala que **existe**. Salas são criadas
  pelo botão "Criar sala nova", aparecem em "Minhas salas" e o dono pode apagá-las (quem estiver
  dentro volta para o lobby). Salas sem uso por 60 dias são apagadas sozinhas.
- **Avatares** no estilo do boneco brilhante, em 8 cores. A cor é sorteada ao criar a conta e pode ser
  trocada no **Perfil** (toque no seu boneco no lobby ou no canto da sala).
- **Ícone novo** no PC (app instalado/aba do navegador) e no Android.
- Menos lag: H.264 por hardware também no PC (modo Fluidez) e no celular, e o app Android usa só UDP.

---

## ⚠️ 0. Banco de dados grátis (obrigatório para as contas não sumirem)

O plano grátis do Render **apaga os arquivos** toda vez que o servidor reinicia ou "dorme". Para as
contas e salas ficarem salvas, use um PostgreSQL grátis do **Neon** (leva 3 minutos):

1. Entre em **https://neon.tech** e crie uma conta grátis (dá para entrar com o GitHub).
2. Crie um projeto (qualquer nome; região **São Paulo / sa-east-1** se aparecer, para ficar rápido).
3. Na tela do projeto, clique em **Connect** e copie a **Connection string**
   (começa com `postgresql://...`).
4. No **Render** → seu serviço → **Environment** → **Add Environment Variable**:
   - Key: `DATABASE_URL`
   - Value: cole a connection string
5. Salve. O Render reinicia sozinho. Nos **Logs** deve aparecer `Banco de dados: PostgreSQL`.

As tabelas são criadas automaticamente. Sem `DATABASE_URL` o app funciona, mas guarda tudo no
arquivo `data/db.json` — ótimo para testar no PC, ruim no Render grátis.

---

## 1. Corrigir o "Cannot GET /" no Render

Esse erro aparece quando a pasta **`public`** não chega ao GitHub (acontece muito ao arrastar arquivos
soltos no site do GitHub). O repositório precisa ficar **exatamente** assim:

```
(raiz do repositório)
├── server.js
├── package.json
├── Dockerfile
├── render.yaml
├── db.js
├── social.js          ← amigos, conversas, grupos e chamadas
├── public/            ← PASTA, com tudo dentro (inclui avatars/ e icons/)
│   ├── index.html
│   ├── app.js
│   ├── style.css
│   ├── sw.js
│   ├── manifest.webmanifest
│   └── icons/ (várias .png)
└── android-app/       ← projeto do Android Studio (o Render ignora)
```

**Jeito mais fácil de enviar:** no GitHub, abra o repositório → *Add file* → *Upload files* →
**arraste as PASTAS** `public` e `android-app` junto com os arquivos da raiz (não abra as pastas para
arrastar o conteúdo). Depois *Commit changes*. O Render publica sozinho.

Esta versão do servidor também se vira se os arquivos do site ficarem soltos na raiz, e, se faltar
algo, mostra uma página explicando o que está faltando em vez da tela branca.

Teste: abra `https://SEU-APP.onrender.com/health` → tem que aparecer `{"ok":true,...}`.

---

## 2. Gerar o app Android (Android Studio)

1. Abra o Android Studio → **Open** → selecione a pasta **`android-app`**.
2. Abra o arquivo **`gradle.properties`** e troque a última linha pelo endereço do seu Render:
   ```
   SCREEN_ROOM_URL=https://SEU-APP.onrender.com
   ```
   (sem barra no final)
3. Espere o **Gradle Sync** terminar (barra de baixo). Se ele pedir para instalar o
   *Android SDK Platform 35* ou atualizar algo, aceite.
4. Menu **Build → Build App Bundle(s) / APK(s) → Build APK(s)**.
   Quando terminar, clique em **locate**: o arquivo é `app/build/outputs/apk/debug/app-debug.apk`.

**Testar direto no celular:** ative o *Modo desenvolvedor* + *Depuração USB*, ligue o cabo e clique no
▶ (Run) do Android Studio.

**Instalar pelo arquivo:** mande o `.apk` para o celular e abra. O Android vai pedir para permitir
"instalar apps desconhecidos" — permita para o app que está abrindo o arquivo.

### Deixar o app para download no seu site (opcional)
Renomeie o APK para **`screen-room.apk`**, coloque dentro da pasta **`public`** e envie ao GitHub.
Quem abrir o site pelo celular Android vai ver o botão **"Baixar o app Android"**
(o endereço é `https://SEU-APP.onrender.com/android`).

### Como funciona no celular
1. Abra o app → entre na sua conta → digite o código da sala (ou crie uma) → **Entrar**.
2. Toque em **Tela** → o Android pergunta "Começar a gravar ou transmitir?" → **Começar agora**
   (em Android 14+, escolha **Tela inteira**).
3. Pode sair do app e abrir jogo, vídeo, o que quiser: continua transmitindo. Aparece uma notificação
   "Transmitindo sua tela" com o botão **Parar**.

### Som do celular (Android 10 ou mais novo)
Na primeira transmissão o app pede a permissão de **áudio/microfone** — aceite. Ela é exigida pelo
Android para captar o **som interno** (jogos, YouTube, música). O microfone **não** é transmitido:
o app troca o microfone pelo som dos apps assim que a transmissão começa. Pode aparecer o pontinho
verde de microfone na barra; é normal.
- Alguns apps bloqueiam a captura do som por direitos autorais (ex.: Netflix, Prime Video, alguns
  bancos). Nesses, vai só a imagem — é regra do próprio app.
- O som do próprio Screen Room fica de fora (sem eco se você estiver assistindo alguém).
- Para transmitir sem som, desmarque "Enviar o áudio" em **Ajustes** antes de tocar em Tela.

### Para não cair nem travar (importante em Xiaomi / Redmi / POCO)
Na primeira transmissão o app pede para **ignorar a otimização de bateria** — aceite. Em celulares
Xiaomi também faça:
1. Configurações → Apps → **Screen Room** → **Economia de bateria** → **Sem restrições**.
2. Na mesma tela, ative **Início automático**.
3. No menu de apps recentes, segure o card do Screen Room e toque no **cadeado** (impede que a
   limpeza feche o app).

Dicas de fluidez:
- **720p · 60 FPS** é o padrão no celular e é o mais fluido. 1080p exige internet de upload boa.
- Em Wi-Fi a transmissão é bem mais estável do que no 4G.
- Cada pessoa assistindo recebe uma cópia direta do celular. Com muita gente assistindo
  (4+), use 720p ou 480p.
- Se você **bloquear a tela** do celular, o Android encerra a transmissão (regra do sistema).


---

## 3. Redes difíceis (TURN)

Se o vídeo ficar em "Não foi possível conectar" (comum em 4G/5G), configure um servidor TURN
(Metered.ca tem plano grátis) e preencha no Render: `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`.
O site e o app Android pegam essa configuração sozinhos.

## Rodar no Windows (teste local)
Instale o Node.js 20+ e execute `start.bat` → `http://localhost:3000`.

Ao alterar arquivos de `public/`, aumente `VERSION` em `public/sw.js` para os navegadores pegarem a atualização.
