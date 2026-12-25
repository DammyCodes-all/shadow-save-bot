import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getBotToken, TelegrafModule } from 'nestjs-telegraf';
import { Telegraf, Telegram } from 'telegraf';
import type { Message, Update } from 'telegraf/types';
import { DownloadService } from '../download/download.service';
import { ReportNotifierService } from '../report/report-notifier.service';
import { ReportPresenter } from '../report/report.presenter';
import { ReportService } from '../report/report.service';
import { UserService } from '../user/user.service';
import { VideoRenderService } from '../video/video-render.service';
import { VideoRequestStore } from '../video/video-request.store';
import { BotService } from './bot.service';
import { BotUpdate } from './bot.update';
import { BroadcastService } from './broadcast.service';

describe('Telegram broadcast flow (mocked API)', () => {
  const admin = { id: 42, is_bot: false, first_name: 'Admin' };
  const recipientIds = [101, 102];
  const photos = [
    { file_id: 'small', file_unique_id: 'a', width: 80, height: 80 },
    { file_id: 'large', file_unique_id: 'b', width: 800, height: 800 },
  ];
  const captionEntities = [{ type: 'bold' as const, offset: 0, length: 5 }];
  const users = {
    getAllNonBannedUserIds: jest.fn().mockResolvedValue(recipientIds),
    isBanned: jest.fn().mockResolvedValue(false),
  };
  let module: TestingModule;
  let bot: Telegraf;
  let api: jest.SpyInstance<
    Promise<unknown>,
    [string, { chat_id: number; caption?: string; text?: string }]
  >;
  let updateId = 0;

  function message(content: Partial<Message>, from = admin): Update {
    updateId++;
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from,
        ...content,
      },
    } as Update;
  }

  async function command(text: string) {
    await bot.handleUpdate(
      message({
        text,
        entities: [{ type: 'bot_command', offset: 0, length: text.length }],
      }),
    );
  }

  async function flushBroadcast() {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  function sendsToRecipients(method: string) {
    return api.mock.calls.filter(
      ([name, payload]) =>
        name === method && recipientIds.includes(payload.chat_id),
    );
  }

  beforeEach(async () => {
    users.getAllNonBannedUserIds.mockClear();
    // All API calls, including acknowledgement and broadcast messages, are
    // intercepted before a Telegram request can go out.
    api = jest
      .spyOn(Telegram.prototype, 'callApi')
      .mockResolvedValue({} as never) as unknown as typeof api;
    module = await Test.createTestingModule({
      imports: [
        TelegrafModule.forRoot({
          token: '123:fake-test',
          launchOptions: false,
        }),
      ],
      providers: [
        BotUpdate,
        BroadcastService,
        {
          provide: ConfigService,
          useValue: { getOrThrow: () => '123:fake-test' },
        },
        {
          provide: BotService,
          useValue: { isAdmin: (id: number) => id === admin.id },
        },
        {
          provide: DownloadService,
          useValue: {
            detectPlatform: () => null,
            getSupportedPlatforms: () => [],
          },
        },
        { provide: UserService, useValue: users },
        { provide: ReportService, useValue: {} },
        { provide: ReportNotifierService, useValue: {} },
        { provide: ReportPresenter, useValue: {} },
        { provide: VideoRenderService, useValue: {} },
        { provide: VideoRequestStore, useValue: {} },
      ],
    }).compile();
    bot = module.get<Telegraf>(getBotToken());
    bot.botInfo = {
      id: 123,
      is_bot: true,
      first_name: 'Test',
      username: 'test_bot',
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    };
    jest.spyOn(bot, 'stop').mockImplementation(() => {});
    // The unsupported link handler must not broadcast normal text.
    module.get(BotService).getUnsupportedLinkMessage = () => 'unsupported';
    await module.init();
  });

  afterEach(async () => {
    await flushBroadcast();
    await module.close();
    jest.restoreAllMocks();
  });

  it('broadcasts a photo and its formatted caption immediately, once per recipient', async () => {
    await command('/broadcast');
    await bot.handleUpdate(
      message({
        photo: photos,
        caption: 'Merry Christmas! 🎄',
        caption_entities: captionEntities,
      }),
    );
    await flushBroadcast();
    expect(users.getAllNonBannedUserIds).toHaveBeenCalledTimes(1);
    expect(sendsToRecipients('sendPhoto')).toMatchObject(
      recipientIds.map((chat_id) => [
        'sendPhoto',
        {
          chat_id,
          photo: 'large',
          caption: 'Merry Christmas! 🎄',
          caption_entities: captionEntities,
        },
      ]),
    );
    expect(sendsToRecipients('sendMessage')).toHaveLength(0);
    await bot.handleUpdate(message({ text: 'ordinary message' }));
    expect(users.getAllNonBannedUserIds).toHaveBeenCalledTimes(1);
  });

  it('supports photos without captions', async () => {
    await command('/broadcast');
    await bot.handleUpdate(message({ photo: photos }));
    await flushBroadcast();
    expect(sendsToRecipients('sendPhoto')).toHaveLength(2);
    expect(sendsToRecipients('sendPhoto')[0][1].caption).toBeUndefined();
  });

  it('preserves the existing text broadcast', async () => {
    await command('/broadcast');
    await bot.handleUpdate(message({ text: 'Hello!' }));
    await flushBroadcast();
    expect(sendsToRecipients('sendMessage')).toMatchObject(
      recipientIds.map((chat_id) => [
        'sendMessage',
        { chat_id, text: 'Hello!' },
      ]),
    );
    expect(sendsToRecipients('sendPhoto')).toHaveLength(0);
  });

  it('ignores photos outside composer mode and from non-admins', async () => {
    await bot.handleUpdate(message({ photo: photos }));
    await command('/broadcast');
    await bot.handleUpdate(
      message(
        { photo: photos, caption: 'Not authorised' },
        { ...admin, id: 99 },
      ),
    );
    await flushBroadcast();
    expect(users.getAllNonBannedUserIds).not.toHaveBeenCalled();
    expect(sendsToRecipients('sendPhoto')).toHaveLength(0);
  });

  it('cancels with /exit and prevents partial album broadcasts', async () => {
    await command('/broadcast');
    await command('/exit');
    await bot.handleUpdate(message({ photo: photos }));
    await command('/broadcast');
    await bot.handleUpdate(message({ photo: photos, media_group_id: 'album' }));
    await bot.handleUpdate(message({ photo: photos, media_group_id: 'album' }));
    await flushBroadcast();
    expect(users.getAllNonBannedUserIds).not.toHaveBeenCalled();
    expect(sendsToRecipients('sendPhoto')).toHaveLength(0);
  });

  it('reports a busy broadcast instead of saying a second one started', async () => {
    const service = module.get(BroadcastService);
    const running = jest.spyOn(service, 'sendAll').mockReturnValue(false);
    await command('/broadcast');
    await bot.handleUpdate(message({ photo: photos }));
    expect(running).toHaveBeenCalledTimes(1);
    expect(
      api.mock.calls.some(
        ([method, payload]) =>
          method === 'sendMessage' &&
          payload.chat_id === admin.id &&
          payload.text?.includes('already running'),
      ),
    ).toBe(true);
    expect(sendsToRecipients('sendPhoto')).toHaveLength(0);
  });

  it('continues broadcasting when one recipient has blocked the bot', async () => {
    api.mockImplementation((method, payload) =>
      method === 'sendPhoto' && payload.chat_id === recipientIds[0]
        ? Promise.reject(
            Object.assign(new Error('blocked'), {
              response: { error_code: 403 },
            }),
          )
        : Promise.resolve({}),
    );
    await command('/broadcast');
    await bot.handleUpdate(message({ photo: photos, caption: 'Hello' }));
    await flushBroadcast();
    expect(sendsToRecipients('sendPhoto')).toHaveLength(2);
  });
});
