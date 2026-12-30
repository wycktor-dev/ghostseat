# Desenvolvimento

Você precisa de [Node.js](https://nodejs.org) 24, [Go](https://go.dev) 1.26 e dos arquivos de desenvolvimento do GStreamer
(Fedora: `gstreamer1-devel gstreamer1-plugins-base-devel`).

```sh
npm start                                                # servidor de sinalização em http://localhost:7800
(cd engine && go build -o bin/ghostseat-engine ./cmd/engine)
cd app && npm install && npm start                       # o app, usando o servidor acima
```

`GHOSTSEAT_SERVER=https://endereco` faz o app usar outro servidor.

## Testes

```sh
npm test                          # lógica do servidor, do atualizador e da interface
(cd engine && go test ./...)       # engine
cd tests && npm install          # testes de tela: apps e navegador reais, sem janela e sem barulho
```

| Teste de tela | O que cobre |
| --- | --- |
| `end-to-end.mjs` | Criar, entrar, transmitir, assistir, e um servidor que cai e volta |
| `room.mjs`, `clicks.mjs`, `dialogs.mjs` | Quadros, botões que respondem em toda a área, diálogos que nunca mudam de tamanho sozinhos |
| `panel.mjs` | Palavra-chave no app e no navegador, e o painel do dono desde a primeira senha até remover alguém |
| `host.mjs` | O app do servidor: porta, endereço, painel sem login, e um cliente que muda para ele |
| `settings.mjs`, `camera.mjs` | Limites, avisos, câmera |
| `floating-window.mjs` | Janela flutuante ao lado de um Discord falso, dentro de um KWin invisível |
| `sound-split.mjs` | Discord e o próprio app ficam fora do som capturado, em um PipeWire privado |
| `flatpak-update.mjs`, `file-update.mjs` | Instalar uma versão, atualizar para a seguinte, abrir de novo |
| `two-homes.mjs` | Duas casas simuladas, cada uma atrás do seu roteador: a câmera e a tela chegam com roteadores comuns e difíceis. Só no Linux, fora do CI |
| `slow-network.mjs` | A imagem não trava quando uma conexão residencial simulada perde pacotes |
| `hide-and-show.mjs`, `crash.mjs`, `av-sync.mjs` | Imagem depois de ocultar, queda do app, atraso entre áudio e vídeo |

## Releases

Envie uma tag como `v0.5.0-beta`. O [workflow](../../.github/workflows/release.yml) compila tudo, instala em máquinas Windows e
Linux limpas, roda os testes de tela, atualiza da versão atual para uma posterior e só então publica. Um push para a branch
`rehearsal` faz o mesmo, sem publicar.

Segredos do repositório: `GHOSTSEAT_SERVER` (endereço do servidor colocado no app), `GHOSTSEAT_UPDATE_KEY` (Ed25519) e
`GHOSTSEAT_FLATPAK_KEY` (GPG). Em um fork, crie suas próprias chaves e substitua `app/update-key.pub`.
