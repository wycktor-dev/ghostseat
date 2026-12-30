// The owner's panel and the keyword, from the first password to taking someone out, with the app and a browser.
// Usage: node tests/panel.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { answer, button, openApp, openBrowser, run, Server, shots, step } from './support.mjs';

/** After the animations. */
const shot = async (page, name) => (await page.waitForTimeout(400), page.screenshot({ path: join(shots, `${name}.png`) }));

const KEY = 'setup-key-of-this-test';
const PASSWORD = 'a long password';
const server = await new Server(7841, { GHOSTSEAT_ADMIN_KEY: createHash('sha256').update(KEY).digest('hex') }).start();

await run(async () => {
  const owner = await openBrowser('owner');
  await owner.goto(`${server.url}/admin`);
  await owner.getByText('ainda não tem senha').waitFor();
  assert.equal(await owner.locator('input').count(), 0, 'without the key, nobody chooses the password');
  await owner.goto('about:blank');
  await owner.goto(`${server.url}/admin#${KEY}`);
  await owner.getByLabel('Nova senha').fill('short');
  await button(owner, 'Criar senha').click();
  await owner.getByText('pelo menos 10 caracteres.', { exact: false }).first().waitFor();
  await owner.getByLabel('Nova senha').fill(PASSWORD);
  await owner.getByLabel('Confirmar senha').fill(PASSWORD);
  await shot(owner, 'panel-setup');
  await button(owner, 'Criar senha').click();
  await owner.getByText('Nenhum grupo.').waitFor();
  assert.equal(new URL(owner.url()).hash, '', 'the key leaves the address');
  step('the setup link creates the password once');

  const stranger = await openBrowser('stranger');
  await stranger.goto(`${server.url}/painel#${KEY}`); // english-ok
  await stranger.getByLabel('Senha').fill('guess guess guess');
  await button(stranger, 'Entrar').click();
  await stranger.getByText('Senha incorreta').waitFor();
  assert.ok(!(await stranger.content()).includes('Grupos'));
  step('nothing shows without the login, not even with the old link');

  assert.ok(await owner.getByLabel(/Exigir palavra-chave/).isDisabled());
  await button(owner, 'Adicionar grupo').click();
  const box = owner.getByRole('dialog');
  await box.getByLabel('Nome').fill('Amigos');
  assert.match(await box.getByLabel('Palavra-chave').inputValue(), /^[a-z]+ [a-z]+ \d\d$/);
  await box.getByLabel('Palavra-chave').fill('abc');
  await button(box, 'Adicionar').click();
  await box.getByText('pelo menos 4 caracteres').waitFor();
  await box.getByLabel('Palavra-chave').fill('Maçã Verde');
  await box.getByLabel('Limite de pessoas').fill('2');
  await shot(owner, 'panel-group');
  await button(box, 'Adicionar').click();
  await owner.getByRole('heading', { name: 'Amigos' }).waitFor();
  await owner.getByLabel(/Exigir palavra-chave/).click();
  await answer(owner, 'Exigir');
  await owner.waitForFunction(() => document.querySelector('.toggle').checked);
  step('a group with a keyword, and the server starts asking for it');

  const ana = await openApp('ana', { server: server.url, size: [1280, 800] });
  await ana.getByLabel('Seu nome').fill('Ana');
  await ana.getByLabel('Palavra-chave').fill('banana');
  await button(ana, 'Entrar no grupo').click();
  await ana.getByText('Palavra-chave incorreta').waitFor();
  await shot(ana, 'keyword-app');
  await ana.getByLabel('Palavra-chave').fill(' maca  verde');
  await button(ana, 'Entrar no grupo').click();
  assert.equal(await ana.getByLabel('Seu nome').inputValue(), 'Ana');
  await button(ana, 'Criar sala').click();
  const link = await button(ana, 'Copiar link').getAttribute('data-link');
  await ana.reload();
  await button(ana, 'Criar sala').waitFor();
  assert.equal(await ana.getByLabel('Palavra-chave').count(), 0);
  step('the app asks for the keyword once');

  const bia = await openBrowser('bia');
  await bia.goto(link);
  await bia.getByLabel('Seu nome').waitFor();
  await ana.getByLabel('Seu nome').fill('Aninha');
  await button(ana, 'Criar sala').click();
  const second = await button(ana, 'Copiar link').getAttribute('data-link');
  await bia.goto(second);
  await bia.getByLabel('Seu nome').fill('Bia');
  await bia.getByLabel('Palavra-chave').fill('maçã verde');
  await shot(bia, 'keyword-browser');
  await button(bia, 'Entrar').click();
  await button(bia, 'Copiar link').waitFor();
  step('the browser asks for it together with the name, in the same card');

  // No reload: everything arrives by itself, and what is being typed stays.
  await button(owner, 'Editar').click();
  await box.getByLabel('Nome').fill('Amigos do');
  await owner.locator('.member', { hasText: 'Bia' }).waitFor({ timeout: 8000 });
  assert.match(await owner.locator('.member', { hasText: 'Aninha' }).innerText(), /Antes: Ana[\s\S]*Aplicativo[\s\S]*Em uma sala/);
  assert.match(await owner.locator('.member', { hasText: 'Bia' }).innerText(), /Navegador/);
  assert.equal(await box.getByLabel('Nome').inputValue(), 'Amigos do');
  await box.getByLabel('Limite de pessoas').fill('1');
  await button(box, 'Salvar').click();
  await owner.getByText('2 de 1').waitFor();
  assert.deepEqual(await owner.locator('.numbers strong').allTextContents(), ['1', '2', '2']);
  await shot(owner, 'panel');
  await owner.setViewportSize({ width: 390, height: 760 });
  await shot(owner, 'panel-phone');
  assert.ok(await owner.evaluate(() => document.querySelector('.admin').scrollWidth <= innerWidth), 'no sideways scroll on a phone');
  await owner.setViewportSize({ width: 1280, height: 720 });
  step('people and numbers update by themselves, without erasing what is being typed');

  const caio = await openBrowser('caio');
  await caio.goto(second);
  await caio.getByLabel('Seu nome').fill('Caio');
  await caio.getByLabel('Palavra-chave').fill('maca verde');
  await button(caio, 'Entrar').click();
  await caio.getByText('atingiu o limite de pessoas').waitFor();
  step('a full group lets nobody else in, and a lower limit took nobody out');

  await button(owner, 'Remover Bia').click();
  assert.ok(await box.getByLabel(/Alterar também/).isChecked(), 'changing the keyword is the suggestion');
  await box.getByLabel('Nova palavra-chave').fill('outro segredo');
  await shot(owner, 'panel-remove');
  await button(box, 'Remover').click();
  await bia.getByText('Seu acesso a este servidor foi removido.').waitFor({ timeout: 15_000 });
  await owner.getByText('outro segredo').waitFor();
  await owner.locator('.member', { hasText: 'Bia' }).waitFor({ state: 'detached' });
  await button(owner, 'Editar').click();
  await box.getByLabel('Limite de pessoas').fill('2');
  await button(box, 'Salvar').click();
  await bia.goto(second);
  await bia.getByLabel('Palavra-chave').fill('outro segredo');
  await button(bia, 'Entrar').click();
  await button(bia, 'Copiar link').waitFor();
  await owner.locator('.member', { hasText: 'Bia' }).waitFor();
  assert.equal(await button(ana, 'Copiar link').count(), 1, 'the others stay in the room');
  step('taking someone out ends their room at once, and they come back with the new keyword');

  await owner.waitForTimeout(400);
  await owner.getByText('Até 40 salas abertas ao mesmo tempo, com até 10 pessoas em cada uma. 1 aberta agora.').waitFor();
  await button(owner, 'Alterar limites').click();
  await box.getByLabel('Pessoas por sala').fill('31');
  await button(box, 'Salvar').click();
  await box.getByText('entre 2 e 30 pessoas').waitFor();
  await box.getByLabel('Pessoas por sala').fill('4');
  await box.getByLabel('Salas abertas ao mesmo tempo').fill('1');
  await shot(owner, 'panel-limits');
  await button(box, 'Salvar').click();
  await owner.getByText('Até 1 sala aberta ao mesmo tempo, com até 4 pessoas em cada uma. 1 aberta agora.').waitFor();
  assert.equal(await button(ana, 'Copiar link').count(), 1, 'the open room goes on');
  await owner.waitForTimeout(400);
  step('the limits of the rooms change in the panel, and count at once');

  // The copy: only with the password, and nothing is replaced without a yes.
  await button(owner, 'Baixar cópia').click();
  await box.getByLabel('Senha do painel').fill('not this one');
  await button(box, 'Baixar').click();
  await box.getByText('Senha incorreta').waitFor();
  await box.getByLabel('Senha do painel').fill(PASSWORD);
  await shot(owner, 'panel-copy');
  const [download] = await Promise.all([owner.waitForEvent('download'), button(box, 'Baixar').click()]);
  assert.match(download.suggestedFilename(), /^ghostseat-grupos-\d{4}-\d\d-\d\d\.json$/); // english-ok
  const copy = await download.path();
  await owner.waitForTimeout(400);
  await button(owner, 'Adicionar grupo').click();
  await box.getByLabel('Nome').fill('Engano');
  await button(box, 'Adicionar').click();
  await owner.getByRole('heading', { name: 'Engano' }).waitFor();
  await owner.waitForTimeout(400);
  await button(owner, 'Restaurar').click();
  await button(box, 'Continuar').click();
  await box.getByText('Escolha o arquivo').waitFor();
  await box.getByLabel('Arquivo da cópia').setInputFiles(copy);
  await box.getByLabel('Senha do painel').fill(PASSWORD);
  await shot(owner, 'panel-restore');
  await button(box, 'Continuar').click();
  await owner.getByText('tem 1 grupo e ').waitFor();
  await shot(owner, 'panel-restore-confirm');
  await answer(owner, 'Substituir');
  await owner.getByRole('heading', { name: 'Engano' }).waitFor({ state: 'detached' });
  await owner.getByText('Grupos restaurados').waitFor();
  assert.equal(await owner.locator('.member', { hasText: 'Aninha' }).count(), 1);
  assert.equal(await button(ana, 'Copiar link').count(), 1, 'whoever is in the copy stays in the room');
  step('a copy of the groups goes out with the password, and comes back after a yes');

  await owner.waitForTimeout(400);
  await button(owner, 'Criar chave').click();
  await box.getByLabel('Senha do painel').fill(PASSWORD);
  const [keyFile] = await Promise.all([owner.waitForEvent('download'), button(box, 'Criar').click()]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(await keyFile.path(), 'utf8'))), ['address', 'key']);
  await owner.getByText('Ainda não foi usada.').waitFor();
  await shot(owner, 'panel-copy-key');
  await owner.waitForTimeout(400);
  await button(owner, 'Apagar').click();
  await answer(owner, 'Apagar');
  await button(owner, 'Criar chave').waitFor();
  step('the key of the copy goes to a file, and can be ended');

  await server.kill();
  await owner.getByText('Sem conexão. Tentando novamente…').waitFor({ timeout: 10_000 });
  await shot(owner, 'panel-offline');
  await server.start();
  await owner.getByText('Ao vivo').waitFor({ timeout: 10_000 });
  assert.equal(await owner.locator('.member', { hasText: 'Aninha' }).count(), 1);
  step('the panel says when the connection drops, and comes back by itself with everything kept');

  await button(owner, 'Alterar senha').click();
  await box.getByLabel('Senha atual').fill('not this one');
  for (const f of ['Nova senha', 'Confirmar senha']) await box.getByLabel(f).fill('a better password');
  await button(box, 'Alterar senha').click();
  await box.getByText('Senha incorreta').waitFor();
  await box.getByLabel('Senha atual').fill(PASSWORD);
  await button(box, 'Alterar senha').click();
  await owner.getByText('Senha alterada').waitFor();
  await owner.waitForTimeout(400);
  await button(owner, 'Remover').click();
  await owner.getByText('2 pessoas perderão o acesso').waitFor();
  await answer(owner, 'Remover');
  await ana.getByText('Seu acesso a este servidor foi removido.').waitFor({ timeout: 15_000 });
  await button(owner, 'Sair').click();
  await owner.getByLabel('Senha').waitFor();
  step('removing the group takes everyone out, and Sair ends the session');
}, server);
