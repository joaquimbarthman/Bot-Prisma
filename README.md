# Prisma — bot de moderação para Discord

Monitora mensagens, remove conteúdo ofensivo, aplica avisos progressivos e registra ações da moderação. Ao atingir o limite de avisos, o membro fica de castigo temporariamente e seus avisos são zerados. A análise por IA é opcional, mas recomendada para entender contexto, preconceito velado e tentativas de burlar palavras-chave.

## Instalação

1. Instale Node.js 22 ou superior e rode `npm install`.
2. Copie `.env.example` para `.env` e preencha `DISCORD_TOKEN` e `DISCORD_CLIENT_ID`.
3. No [Discord Developer Portal](https://discord.com/developers/applications), ative **Message Content Intent** e **Server Members Intent** em Bot → Privileged Gateway Intents.
4. Convide o bot com os escopos `bot` e `applications.commands`. Dê as permissões **View Channels**, **Send Messages**, **Manage Messages** e **Moderate Members**.
5. Rode `npm run dev`.

## Deploy no Render

O arquivo `render.yaml` cria um Web Service pago com build `npm ci && npm run build`, start `npm start`, health check em `/ready` e disco persistente para os arquivos em `DATA_DIR`. Na criação do serviço, preencha os segredos e os IDs específicos da instalação. As demais configurações já possuem padrões no código e não precisam ser copiadas para o painel. Não envie o `.env` para o repositório.

Antes do primeiro deploy, execute `supabase/schema.sql` e todas as migrations pendentes no Supabase. O disco persistente protege os JSONs locais de reinícios, mas não substitui banco de dados para múltiplas instâncias.

Durante testes, preencha `DISCORD_GUILD_ID` para os comandos aparecerem imediatamente. Sem ele, os comandos são globais e podem demorar para aparecer.

## IA opcional

Preencha `OPENAI_API_KEY` para ativar a análise de assédio, ameaças e discurso de ódio. O bot usa o endpoint dedicado `omni-moderation-latest`, gratuito para usuários da API e que não consome o crédito mensal. Resultados repetidos ficam em cache por 6 horas e `AI_MAX_DAILY_REQUESTS` evita abuso (padrão: 1000 por dia). A mensagem é enviada à API configurada; informe isso nas regras/privacidade do servidor. Falhas ou limite atingido deixam a mensagem passar e são registrados no console.

## Segurança e ajustes

- Administradores são monitorados por padrão para facilitar testes. Use `IGNORE_ADMINISTRATORS=true` se quiser ignorá-los em produção.
- Cada ciclo completo de 3 avisos reduz a reputação em 25%: 100%, 75%, 50%, 25% e 0%. Ao completar 3 avisos, o membro recebe um castigo temporário e os avisos voltam a zero. Ao chegar a 0%, recebe o cargo `Mutado`, perde a visibilidade dos canais e ganha um canal privado de recurso. `/limpar-avisos` ou `Confiar` restaura 100%, remove o cargo e apaga o canal privado.
- `PUNISHMENT_CATEGORY_ID` define a categoria onde os canais privados de castigo serão criados.
- `FILTER_JSON_PATH` permite carregar frases externas. Apenas `bloqueio_imediato` remove mensagens diretamente; `revisao_contextual` não pune por palavra isolada.
- A galeria usa os ícones personalizados de `assets/` (`coracao`, `linha` e `lixo`) em botões sem texto. O bot precisa da permissão **Criar expressões** no servidor; se não tiver, usa símbolos Unicode.
- Defina `MOD_LOG_CHANNEL_ID` para manter revisão humana das decisões.
- Defina `MONITORED_CHANNEL_IDS` para limitar o monitoramento a canais específicos.
- `LOG_MONITORED_MESSAGES=true` exibe no terminal cada mensagem verificada e o resultado. O texto fica oculto por padrão; mantenha `LOG_MESSAGE_CONTENT=false` em produção.
- Avisos, confiança e o período de monitoramento por IA ficam em `moderation_user_states` no Supabase. Sem Supabase, o desenvolvimento local usa `data/moderation-states.json`.

## Prisma IA

O módulo da Prisma fica em `src/modules/ai/`. A conversa ocorre em `AI_GENERAL_CHANNEL_ID` e segue as regras de acesso do servidor. O menu **Painéis** é publicado no canal `1538026735017394238` na inicialização. Administradores podem republicá-lo com `/configurar-prisma`.

Com `SUPABASE_URL` e `SUPABASE_SECRET_KEY`, preferências, vínculo, estado emocional, histórico temporário e métricas usam o Supabase. Em instalações novas, execute `supabase/schema.sql`.

A personalidade-base da Prisma fica em `data/personality/prisma.json` (caminho substituível por `PRISMA_SOUL_PATH`). No painel pessoal, cada membro pode definir apelido e aniversário, ver o vínculo e apagar conversas salvas, memórias e vínculo de uma vez.

`prisma_memories` é a fonte oficial das preferências e estilos aprendidos. `prisma_user_profiles` funciona somente como cache consolidado dessas memórias; configurações escolhidas pela própria pessoa continuam em `user_settings`, e `prisma_relationships` guarda apenas a evolução do vínculo e seus marcos.

Os campos `interests` e `known_preferences` não são persistidos no perfil: são derivados das memórias ativas durante a leitura. A migration converte valores legados em memórias antes de remover os arrays, evitando perda de dados.

Memórias possuem ciclo de vida: somente registros `active` entram no contexto; mudanças de opinião arquivam a versão anterior como `superseded`, ligam-na à nova por `superseded_by` e preservam quando ela foi confirmada. Registros com `valid_until` vencido passam para `forgotten` durante a limpeza automática.

A validade é renovada quando surge nova evidência, e todos os tipos de memória duram no máximo 180 dias desde a confirmação mais recente. Emoções não usam esse prazo porque possuem decaimento próprio.

As conversas salvas em `prisma_messages` expiram após 24 horas. Resumos antigos seguem seus prazos de retenção.

Para limitar o crescimento do banco, memórias `forgotten` são removidas 180 dias depois da mudança de status e versões `superseded` são removidas depois de 365 dias. Memórias `active` nunca são apagadas diretamente pela retenção: primeiro vencem e passam para `forgotten`.

Sem as duas variáveis do Supabase, o módulo usa `data/ai-module.json` em modo local. O arquivo contém dados de usuários e nunca deve ser versionado. Custos são estimados com os preços e a cotação definidos no `.env`, e novas chamadas são bloqueadas ao atingir `AI_MONTHLY_BUDGET_BRL`.

## Jogar

O canal Jogar aceita texto e recebe reações com os ícones dos jogos mencionados. Convites com ping no canal geral configurado em `AI_GENERAL_CHANNEL_ID` são republicados no canal Jogar. Use `LFG_CHANNEL_ID` para apontar para outro canal. A Prisma precisa conseguir ler o histórico, apagar mensagens, publicar e adicionar reações nos canais envolvidos.

## Calls Personalizadas

O menu **Painéis** abre um painel privado para criar e gerenciar a call `🔊・call {username}`. O dono adiciona ou remove membros com permissões individuais do Discord. A categoria pode ser configurada em `CUSTOM_CALL_CATEGORY_ID`.
