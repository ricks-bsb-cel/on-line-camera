# On-line Camera

Transmite ao vivo a imagem de uma câmera USB (DJI Osmo Pocket 4) ligada a um celular Android,
ou da câmera do próprio celular,
para quem tiver o link, direto no navegador e com pouco atraso.

```
Osmo Pocket 4 --USB-C--> app Android --WebRTC--> Cloudflare Realtime SFU --WebRTC--> navegador
                              \________ Worker + Durable Object ________/
                                 link, presença, chat, revogação
```

- `android/`: app em Kotlin. Captura UVC, codifica em H.264 e publica.
- `server/`: Worker do Cloudflare. Página dos espectadores, chat, link e sinalização do vídeo.

O vídeo não é gravado. O servidor não guarda o chat; o histórico de mensagens e transmissões fica só
no celular de quem transmite e pode ser apagado nos Ajustes.

Quem assiste pode pedir para ser avisado quando uma transmissão começa (Web Push). O servidor guarda só
o endereço de notificação do navegador, apagado quando o link é revogado. No iPhone, é preciso adicionar
a página à Tela de Início.

## Servidor

Publicado pelo Cloudflare Workers Builds a partir deste repositório, com `server` como diretório raiz.

Segredos do Worker (painel do Cloudflare; **nunca** no repositório, que é público):

| Nome | O que é |
|---|---|
| `SFU_APP_ID` | ID do app em Realtime > SFU |
| `SFU_APP_TOKEN` | "App Secret" do mesmo app |
| `OWNER_KEY` | Opcional: chave do primeiro celular, de antes do cadastro automático; mantém o link antigo dele |
| `DOWNLOAD_PASSWORD` | Senha do download do app na página inicial (mínimo de 8 caracteres). Sem ela, o download fica fechado |
| `ADMIN_PASSWORD` | Senha da página `/admin`, que lista, bloqueia e exclui câmeras (mínimo de 8 caracteres) |
| `TURN_KEY_ID`, `TURN_KEY_TOKEN` | Opcionais: chave de Realtime > TURN, para espectadores em redes que bloqueiam UDP |

Cada celular se cadastra sozinho na primeira abertura do app e ganha link, conversa e espectadores próprios.
O cadastro exige o código de instalação, que vai dentro do APK; o servidor guarda só o resumo dele
(`INSTALL_HASH`). `MAX_DEVICES` limita quantos celulares podem se cadastrar.

O limite de espectadores é `MAX_VIEWERS`, em `server/wrangler.jsonc`.

```bash
cd server && npm ci && npm run typecheck && npm test
```

O teste sobe o Worker localmente, um SFU de teste e navegadores reais (Playwright).

## App

Requer JDK 17 ou mais novo e Android SDK 36.

```bash
cd android && ./gradlew testReleaseUnitTest assembleRelease
```

O APK sai em `android/app/build/outputs/apk/release/`. Para assinar com uma chave própria, crie
`android/keystore.properties` com `storeFile`, `storePassword`, `keyAlias` e `keyPassword`.
No mesmo arquivo, `serverUrl` e `installCode` definem o servidor e o código de cadastro embutidos no app.
Um APK assinado com outra chave só instala depois de remover o anterior.

Para oferecer a versão nova na página inicial (o APK fica no Cloudflare, nunca no repositório):

```bash
cd server && RELEASE_TOKEN=... node publish-app.mjs https://servidor 0.6 app-release.apk
```

## Administração

Depois de 1 minuto sem ninguém assistindo, o app fecha a câmera e para de enviar vídeo; quando alguém entra, ela
reabre sozinha. Vale por padrão para a câmera do celular e é opcional para a USB (Ajustes).

`/admin` lista todas as câmeras e permite assistir, ligar e desligar o som e o
chat, trocar o link, bloquear, excluir e pausar novos cadastros. O administrador
aparece na lista de pessoas de quem transmite. Ligar a transmissão a distância exige o app 0.7 e a autorização do
dono do celular, em Ajustes > Controle de longe; o app avisa sempre que isso acontece.

## Limites conhecidos

- A câmera precisa oferecer MJPEG ou vídeo sem compressão por USB. H.264 por USB ainda não é lido.
- O nome digitado pelo espectador não é verificado.
- Remover uma pessoa não a bloqueia; para isso, revogue o link.

## Publicação

O Cloudflare publica a pasta `server/` sozinho a cada envio para a branch `main` (Workers Builds, comando
`npx wrangler deploy`). As chaves ficam só no painel, em Variables and Secrets do Worker,
sempre com o tipo **Secret**; `keep_vars` no `wrangler.jsonc` evita que uma publicação apague as demais.
