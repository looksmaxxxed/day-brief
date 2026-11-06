import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { App } from './app.js';
import { readConfig } from './config.js';
import { Gitlab } from './gitlab.js';
import { moscowDate, reportPeriod } from './periods.js';
import { sanitizer } from './privacy.js';
import { Store } from './store.js';
import { Telegram } from './telegram.js';

const HELP = `DayBrief — личные сводки GitLab

npm start -- projects
npm start -- telegram-chat
npm start -- preview --kind daily|monthly [--date YYYY-MM-DD]
npm start -- approve --report ID --hash SHA256
npm start -- generate --report ID
npm start -- show --report ID
npm start -- send --report ID
npm start -- status
npm start -- run
npm start -- retry-generation --report ID
npm start -- resolve-send --report ID --sent|--not-sent

preview читает только GitLab. generate обращается к модели только после approve.
approve разрешает будущие пакеты той же политики, модели и правила выбора проектов.
В авторежиме новые проекты подхватываются автоматически. Отправка Telegram
отдельно выключена до TELEGRAM_SEND_ENABLED=true. run используется планировщиком.
--date — дата отправки по МСК, не дата начала собираемого периода.
`;

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      kind: { type: 'string' },
      date: { type: 'string' },
      report: { type: 'string' },
      hash: { type: 'string' },
      sent: { type: 'boolean' },
      'not-sent': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const command = positionals[0];
  if (!command || command === 'help' || values.help) {
    console.log(HELP);
    return;
  }
  const commands = [
    'projects',
    'telegram-chat',
    'preview',
    'approve',
    'generate',
    'show',
    'send',
    'status',
    'run',
    'retry-generation',
    'resolve-send',
  ];
  if (!commands.includes(command) || positionals.length !== 1)
    throw new Error('Неизвестная команда. Выполните npm start -- help.');
  const config = readConfig();
  if (command === 'projects') {
    console.log(JSON.stringify(await new Gitlab(config).projects(), null, 2));
    return;
  }
  if (command === 'telegram-chat') {
    const chats = await new Telegram(config).privateChats();
    console.log(JSON.stringify(chats, null, 2));
    if (!chats.length)
      console.error(
        'Личных чатов пока нет: отправьте боту /start и повторите команду в течение суток.',
      );
    return;
  }
  const reportId = values.report;
  if (
    [
      'approve',
      'generate',
      'show',
      'send',
      'retry-generation',
      'resolve-send',
    ].includes(command) &&
    !reportId
  )
    throw new Error('Укажите --report ID из preview/status.');
  const store = new Store(join(config.dataDir, 'day-brief.sqlite'));
  try {
    const app = new App(config, store);
    switch (command) {
      case 'preview': {
        if (values.kind !== 'daily' && values.kind !== 'monthly')
          throw new Error('Укажите --kind daily или --kind monthly.');
        const period = reportPeriod(
          values.kind,
          values.date ?? moscowDate(new Date()),
        );
        const report = await app.preview(period);
        console.log(
          JSON.stringify(
            {
              reportId: report.id,
              requestHash: report.requestHash,
              policyHash: report.policyHash,
              request: report.request,
            },
            null,
            2,
          ),
        );
        console.error(
          'Сохранён локальный preview. Модель и Telegram не вызывались. Проверьте пакет перед approve.',
        );
        break;
      }
      case 'approve':
        if (!values.hash)
          throw new Error('Укажите --hash из проверенного preview.');
        store.approve(reportId!, values.hash);
        console.log(
          'Одобрены первый пакет и будущие отчёты той же политики. Данные ещё не отправлены. Для generate понадобится платный запрос OpenRouter.',
        );
        break;
      case 'generate': {
        const generation = await app.generate(reportId!);
        console.log(generation.text);
        console.error(
          JSON.stringify({
            promptTokens: generation.promptTokens,
            completionTokens: generation.completionTokens,
            costUSD: generation.cost,
          }),
        );
        break;
      }
      case 'show': {
        const report = store.required(reportId!);
        console.log(
          report.generation?.text ??
            JSON.stringify(
              {
                reportId: report.id,
                requestHash: report.requestHash,
                request: report.request,
              },
              null,
              2,
            ),
        );
        break;
      }
      case 'send':
        console.log(await app.send(reportId!));
        break;
      case 'run':
        console.log((await app.run()).join('\n'));
        break;
      case 'status':
        console.log(JSON.stringify(store.list(), null, 2));
        break;
      case 'retry-generation':
        store.retryGeneration(reportId!);
        console.log(
          'Генерация разблокирована. Повторный generate может повторно списать средства.',
        );
        break;
      case 'resolve-send':
        if (Boolean(values.sent) === Boolean(values['not-sent']))
          throw new Error(
            'После проверки чата укажите ровно один флаг: --sent или --not-sent.',
          );
        store.resolveSend(reportId!, Boolean(values.sent));
        console.log(
          values.sent
            ? 'Отмечен отправленным.'
            : 'Отмечен неотправленным; можно снова выполнить send.',
        );
        break;
    }
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  const clean = sanitizer([
    process.env.GITLAB_TOKEN ?? '',
    process.env.OPENROUTER_API_KEY ?? '',
    process.env.TELEGRAM_BOT_TOKEN ?? '',
  ]);
  console.error(
    clean(
      error instanceof Error ? error.message : 'Неизвестная ошибка.',
      4_000,
    ),
  );
  process.exitCode = 1;
});
