# Como funciona

| Parte | Pasta | O que é |
| --- | --- | --- |
| Servidor de sinalização | `server/` | Node.js puro, sem dependências e sem banco de dados. Cria salas, confere senhas, repassa os dados de conexão e serve a página. **Nenhum vídeo passa por ele.** |
| Interface | `web/` | Uma interface só, em JavaScript puro, usada pelo navegador e pelo app. |
| App | `app/` | Electron. Mostra a interface, roda o engine e se atualiza sozinho. |
| App do servidor | `host/` | Electron. O servidor de sinalização e o painel dele em uma janela, para quem quer hospedar um. |
| Engine | `engine/` | Go, com [pion](https://github.com/pion/webrtc) e GStreamer, e partes do auxiliar do [Openlive](https://github.com/henriquefps/openlive). Captura, codifica uma vez por qualidade e envia uma cópia para cada espectador. |

```mermaid
sequenceDiagram
    participant V as Espectador
    participant S as Servidor de sinalização
    participant B as Transmissor (engine)
    V->>S: assistir: oferta SDP + candidatos ICE
    S->>B: repassada na próxima consulta, anunciada por um "sino" WebSocket
    B->>S: resposta SDP + candidatos ICE
    S->>V: repassada
    V-->>B: testes ICE pela LAN, IPv6 e IPv4 (STUN)
    B->>V: H.264 + Opus sobre SRTP, direto
```

**O que é um servidor de sinalização?** Dois PCs que nunca se viram não conseguem se encontrar. O WebRTC precisa de um
lugar em comum para trocar, antes, alguns kilobytes de dados de conexão. Esse lugar é o servidor de sinalização. Depois
que os PCs se conectam, ele só mantém a lista de quem está na sala.

## Conexão

- A topologia é em malha. A conexão existe só enquanto alguém assiste àquela transmissão, então fechar ou ocultar um quadro libera o envio.
- O espectador faz a oferta, o que economiza uma ida e volta.
- A janela e o motor são dois programas para um firewall. Se a janela não conectar em cerca de 4 segundos, ela tenta de novo com mais um endereço, aberto pelo próprio motor (`engine/internal/bridge`). Os dois conversam por TURN dentro do computador, e o vídeo continua indo direto de uma pessoa para a outra.
- Não há relé (TURN) por padrão. Se os dois lados estiverem atrás de NAT simétrico ou CGNAT sem IPv6, a conexão falha e o app avisa. Um servidor TURN pode ser configurado no servidor de sinalização.

## Protocolo de sinalização

JSON sobre HTTPS, todas as chamadas são `POST` em `/api/`:

| Chamada | O que faz |
| --- | --- |
| `rooms` | Cria uma sala e devolve o token de lugar, o link e o código curto |
| `access`, `access/enter` | Diz se este dispositivo precisa de uma palavra-chave, e aceita a palavra-chave de um grupo |
| `look` | Diz se uma sala existe e se tem senha |
| `join` | Entra em uma sala e devolve um token de lugar |
| `sync` | A única chamada que se repete. Envia o estado e as mensagens de saída, devolve a lista de membros quando ela mudou e as novas mensagens |
| `leave`, `remove` | Sai, ou tira alguém (só quem criou a sala pode) |
| `admin/*` | O painel do dono, protegido por cookie de sessão |

`GET /api/wake` é um WebSocket que não carrega dados. Ele só toca quando há novidade, então o `sync` roda a cada 10 s
em vez de a cada 0,5 a 2 s. Se o host fechar WebSockets, tudo continua funcionando, só um pouco mais devagar.

As salas ficam na memória. Cada pessoa guarda um **token de lugar**, cifrado pelo servidor com AES-GCM, com tudo o que
é preciso para reconstruir a sala. Quando o servidor reinicia, o primeiro que voltar recria a sala, com a mesma senha e
os mesmos lugares. As transmissões não percebem.

## Grupos e o painel do dono

Por padrão, qualquer pessoa com o endereço pode usar um servidor. O dono pode fechá-lo: em `/admin`, cria grupos, cada um
com uma palavra-chave e um número de lugares, e liga a chave que exige uma. A partir daí, todos digitam a palavra-chave uma vez.

- A palavra-chave certa dá ao dispositivo uma **passagem** que vale por 7 dias e é renovada a cada visita. O navegador guarda em um cookie `HttpOnly`, e o app nas configurações. O servidor guarda apenas o SHA-256 dela.
- Uma passagem vale para uma pessoa em uma sala por vez, a própria ou a de outra pessoa. Entrar em outra sala deixa a anterior.
- Quem estava em uma sala quando a palavra-chave foi ligada termina a chamada e digita a palavra-chave na próxima vez.
- Um lugar pertence ao dispositivo. O app também envia um hash do ID de instalação do sistema, feito só para aquele servidor, então reinstalar devolve o mesmo lugar. Depois de 7 dias sem uso o lugar fica livre, e depois de 60 o registro é apagado.
- Remover alguém encerra a sala dele na hora e bloqueia aquela passagem e aquele computador.
- O painel tem uma conta só. A senha é guardada como hash scrypt com sal, as sessões são `HttpOnly` e `SameSite=Strict`, e as tentativas erradas são limitadas. A primeira senha precisa de um link de uso único: o servidor o imprime ao iniciar, ou ele sai de `node scripts/admin-key.mjs`.
- Tudo fica em `groups.json` e `admin.json`, na pasta de dados, legível só pelo usuário que roda o servidor. As palavras-chave são cifradas ali. Esqueceu a senha? Apague `admin.json` e reinicie.

## Captura

- **Linux:** o portal ScreenCast para a imagem. Para o som, os nós do PipeWire são ligados um a um, depois que uma regra avalia o programa e toda a família de processos dele. Na dúvida, o som fica de fora. Scripts do KWin informam a posição das janelas. O Flatpak roda só a interface dentro do sandbox: o engine precisa enxergar processos e o KWin, então roda no host (`app/sandbox.mjs`).
- **Windows:** Windows Graphics Capture para a imagem e WASAPI process loopback para o som.
- Duas camadas: a qualidade escolhida e uma leve para miniaturas (480p30, 1,2 Mbps), codificadas só quando alguém precisa. Com placa de vídeo, até mais duas para espectadores que escolhem outra qualidade. A estimativa de banda é o GCC do pion, com uma recuperação mais rápida por cima.

## Atualizações

`app/updates.mjs` procura uma versão quando o app abre e a cada poucas horas, e nunca baixa enquanto você está em uma
sala. O repositório Flatpak é assinado com GPG e verificado pelo próprio Flatpak. Os outros dois leem o `update.json` da
última release: uma assinatura Ed25519 cobre a versão, os tamanhos e o SHA-256 dos arquivos, e a chave pública vem dentro
do app. Um arquivo que não bate é descartado, e a versão atual continua funcionando.

Os motivos de cada escolha estão em [architecture.md](../architecture.md#why-it-is-like-this), em inglês.
