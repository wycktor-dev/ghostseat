# Hospede seu próprio servidor

[English](../hosting.md) · [Como usar o app](using.md) · [Exemplos](examples.md) · [Problemas comuns](troubleshooting.md)

O servidor apresenta uma pessoa à outra e serve a página web. Nenhum vídeo passa por ele, então qualquer computador dá conta.
O que ele precisa é de **um endereço https que todos consigam abrir**: sem isso, os navegadores recusam a câmera e o app
recusa o servidor.

1. [Coloque um servidor no ar](#1-coloque-um-servidor-no-ar)
2. [Escolha quem entra](#2-escolha-quem-entra)
3. [Configure os aplicativos](#3-configure-os-aplicativos)

## 1. Coloque um servidor no ar

| Onde | Endereço | Bom para |
| --- | --- | --- |
| [Seu PC, endereço temporário](#seu-pc) | Criado para você, muda toda vez | Testar, uma noite só |
| [Seu PC, domínio próprio](#seu-pc-com-endereço-fixo) | Seu, fixo | Um PC que fica ligado |
| [VPS](#vps) | Seu, fixo | Sempre no ar, controle total |
| [Hospedagem compartilhada com Node.js](#hospedagem-compartilhada) | Dado pela hospedagem, ou seu | Sempre no ar, sem manutenção |

### Seu PC

1. Instale o **Ghostseat Server**.
   - Windows: [Ghostseat-Server-Setup.exe](https://github.com/wycktor-dev/ghostseat/releases/latest/download/Ghostseat-Server-Setup.exe)
   - Linux: `flatpak install --user https://wycktor-dev.github.io/ghostseat/ghostseat-server.flatpakref`
2. Abra o programa. O servidor já está rodando, na porta 7800.
3. Em **Acesso pela internet**, escolha **Endereço temporário** e aceite o download.
4. Espere aparecer **Endereço acessível pela internet**. Nos nossos testes isso levou uns dez minutos. Depois copie o endereço: é dele que seus amigos precisam.

O endereço temporário é um [túnel rápido da Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/).
Ele funciona atrás de CGNAT e sem mexer no roteador, mas a Cloudflare o oferece para testes, sem garantia, e o endereço muda
sempre que o servidor abre. Se ele não ficar pronto em vinte minutos, escolha **Desativado** e depois **Endereço temporário**
de novo para receber outro.

Fechar a janela deixa o servidor rodando na bandeja. **Encerrar servidor** desliga de vez. Ele se atualiza sozinho quando não
há sala aberta.

### Seu PC com endereço fixo

Você precisa de um domínio. Escolha um dos jeitos abaixo e digite o endereço em **Domínio próprio**. **Testar** vai até a
internet e volta para conferir.

**Um túnel da Cloudflare com nome.** Grátis com uma conta, funciona atrás de CGNAT e não precisa abrir portas. Siga
[o guia deles](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) e aponte o endereço
público para `http://localhost:7800`.

**Portas abertas e um proxy reverso.** Só sem CGNAT.

1. Aponte o domínio para o seu IP público. Se o IP muda, use um cliente de DNS dinâmico.
2. Encaminhe as portas 80 e 443 do roteador para este PC.
3. Rode o [Caddy](https://caddyserver.com), que consegue o certificado sozinho, com este `Caddyfile`:

```
ghostseat.exemplo.com {
	reverse_proxy localhost:7800
}
```

### VPS

Qualquer Linux. Aponte o domínio para o IP da VPS e libere as portas 80 e 443 no firewall dela.

**Com Docker.** O pacote traz o servidor e o [Caddy](https://caddyserver.com), que consegue o certificado sozinho.

```sh
curl -L https://github.com/wycktor-dev/ghostseat/releases/latest/download/Ghostseat-Server.tar.gz | tar -xz
cd ghostseat-server
echo "GHOSTSEAT_DOMAIN=ghostseat.exemplo.com" > .env
docker compose up -d
docker compose logs server | grep admin     # se não aparecer nada, espere alguns segundos e rode de novo
```

A última linha mostra um link que termina em `/admin#` e uma chave. Abra `https://seu-dominio/admin#chave` e crie a senha do
painel.

Os grupos, a senha e a chave das salas abertas ficam no volume `data`. Para copiar:
`docker compose cp server:/home/node/data ./backup`. A cópia abre os seus grupos para quem a tiver, então guarde bem.

**Sem Docker,** com [Node.js](https://nodejs.org) 20 ou mais recente, instalado para o sistema todo. O servidor roda sem tela e se
atualiza sozinho.

```sh
sudo useradd --system --create-home --home-dir /var/lib/ghostseat --shell /usr/sbin/nologin ghostseat
curl -L https://github.com/wycktor-dev/ghostseat/releases/latest/download/Ghostseat-Server.tar.gz | sudo tar -xz -C /opt
sudo tee /etc/systemd/system/ghostseat.service > /dev/null <<'S'
[Unit]
Description=Ghostseat signaling server
After=network-online.target
Wants=network-online.target

[Service]
User=ghostseat
Environment=GHOSTSEAT_DATA_DIR=/var/lib/ghostseat/data PORT=7800 HOST=127.0.0.1
ExecStart=/usr/bin/env node /opt/ghostseat-server/launch.mjs
Restart=always
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/ghostseat

[Install]
WantedBy=multi-user.target
S
sudo systemctl enable --now ghostseat
sudo journalctl -u ghostseat | grep admin
```

A última linha mostra o mesmo tipo de link de cima.

Coloque o [Caddy](https://caddyserver.com) na frente, para o domínio e o certificado, com o mesmo `Caddyfile` de cima.

As versões novas são baixadas para a pasta de dados, conferidas com a chave de assinatura do projeto e usadas assim que não
houver sala aberta. `GHOSTSEAT_AUTO_UPDATE=0` desliga isso.

### Hospedagem compartilhada

Funciona em qualquer plano que rode apps Node.js, como os da Hostinger.

1. Faça um fork deste repositório e conecte ao app Node.js da hospedagem, ou envie o conteúdo de `Ghostseat-Server.tar.gz`.
2. Comando para iniciar: `npm start`. Não há nada para compilar.
3. Defina `GHOSTSEAT_DATA_DIR` com uma pasta fora do app, como `~/.ghostseat`. As hospedagens trocam a pasta do app a cada atualização, e aquela guarda os grupos, a senha do painel e a chave das salas abertas.
4. Defina `GHOSTSEAT_ADMIN_KEY` com o valor de `node scripts/admin-key.mjs https://seu-endereco`, se a hospedagem não mostrar o log em que o servidor escreve o link.

O app só procura versões novas quando é iniciado pelo `launch.mjs`. Em uma hospedagem que publica pelo Git, atualize
sincronizando o fork.

## 2. Escolha quem entra

Enquanto você não fizer isto, **qualquer pessoa com o endereço pode criar salas**. É feito no painel: a janela do Ghostseat
Server, ou `/admin` no endereço do servidor.

1. Clique em **Adicionar grupo**. Dê um nome, uma palavra-chave e quantas pessoas cabem nele.
2. Ligue **Exigir palavra-chave** e confirme.
3. Envie o endereço e a palavra-chave para os seus amigos.

Cada pessoa digita a palavra-chave uma vez e ocupa um lugar no grupo. Depois de 7 dias sem uso, o lugar fica livre para outra.

- **Remover alguém** encerra o acesso na hora e sugere uma palavra-chave nova. Quem já está dentro continua.
- **Vários grupos** dividem o mesmo servidor sem ver as salas uns dos outros: uma sala só é encontrada com o código ou o link.

### Limites

**Alterar limites**, no painel, define quantas salas podem ficar abertas ao mesmo tempo (40 no começo, até 1.000) e quantas
pessoas cabem em cada uma (10 no começo, até 30). Vale na hora, e diminuir não fecha salas nem tira ninguém. Pense antes de
aumentar as pessoas por sala: o vídeo sai do computador de quem transmite, uma vez para cada espectador.

As variáveis `GHOSTSEAT_MAX_ROOMS` e `GHOSTSEAT_MAX_MEMBERS` definem os números iniciais, até algo ser escolhido no painel.

### Cópias

**Baixar cópia** guarda os grupos, as palavras-chave e as pessoas com acesso em um arquivo, cifrado com a senha que você digita.
**Restaurar** troca o que o servidor tem por ele, também em um servidor novo, depois de mostrar o que há dentro. Quem foi
removido depois da cópia digita a palavra-chave de novo. Sem aquela senha, ninguém abre o arquivo, nem você.

**Chave de cópia**, só no painel da web, cria uma chave que só baixa essa cópia, para um programa que guarda uma antes de cada
atualização. Coloque o arquivo em `docs/private/copy-key.json` e rode `node scripts/fetch-copy.mjs <arquivo de saída>`. A cópia
continua abrindo só com a senha do painel. Trocar a senha encerra a chave. Quem achar a chave não consegue ler os grupos nem
mudar nada, mas guarde bem mesmo assim.

### A senha do painel

Na janela do Ghostseat Server não há login, porque quem está no computador já o controla. Para abrir o painel de outro lugar,
crie antes uma senha nela, em **Senha do painel**.

**Esqueceu?** Apague `admin.json` na pasta de dados e inicie o servidor de novo: o log mostra um link novo para criar outra. Se
você definiu `GHOSTSEAT_ADMIN_KEY`, o link que veio com ela volta a funcionar. Os grupos continuam.

## 3. Configure os aplicativos

Cada pessoa que vai **criar salas** faz isto uma vez:

1. Na tela inicial do Ghostseat, ao lado de **Servidor**, clique em **Alterar**.
2. Cole o endereço e clique em **Usar servidor**.
3. Digite a palavra-chave, se houver.

Ou abra o endereço em um navegador, no computador que tem o app, e clique em **Usar no aplicativo**.

- **Para só entrar em uma sala, não precisa mudar nada:** o link dela já leva ao servidor certo. O código curto só funciona em um app que usa o mesmo servidor.
- **Para voltar** ao servidor que veio com o app: **Alterar** e depois **Usar o padrão**.
- Com um endereço temporário, repita isto sempre que ele mudar.

## Quando alguém não consegue conectar

O servidor só apresenta as pessoas. Se os dois lados estiverem atrás de CGNAT sem IPv6, o vídeo não tem por onde passar. Um
servidor TURN resolve, ao custo da banda dele: defina `GHOSTSEAT_TURN_URL`, `GHOSTSEAT_TURN_USER` e `GHOSTSEAT_TURN_PASSWORD`.
Todas as opções estão em [.env.example](../../.env.example). Outras causas estão em [problemas comuns](troubleshooting.md).

## Quanto ele consome

Medido em um plano compartilhado pequeno, um processo atende muito mais gente do que os amigos precisam: 400 pessoas conectadas
usaram menos de 1% de um núcleo e 90 MB. Os limites que importam são os da própria hospedagem.
