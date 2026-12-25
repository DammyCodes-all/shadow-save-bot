import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Telegraf } from 'telegraf';
import type { MessageEntity } from 'telegraf/types';

export type BroadcastContent =
  | { kind: 'text'; text: string }
  | {
      kind: 'photo';
      fileId: string;
      caption?: string;
      captionEntities?: MessageEntity[];
    };

@Injectable()
export class BroadcastService {
  private readonly logger = new Logger(BroadcastService.name);
  private readonly bot: Telegraf;
  private readonly concurrency = 5;
  private isRunning = false;

  constructor(configService: ConfigService) {
    this.bot = new Telegraf(
      configService.getOrThrow<string>('TELEGRAM_BOT_API_KEY'),
    );
  }

  sendAll(userIds: number[], content: BroadcastContent): boolean {
    if (this.isRunning) {
      this.logger.warn('Broadcast already in progress, skipping');
      return false;
    }

    this.isRunning = true;
    this.logger.log(`Broadcasting to ${userIds.length} users...`);

    setImmediate(() => {
      void this.runBroadcast(userIds, content);
    });
    return true;
  }

  private async runBroadcast(
    userIds: number[],
    content: BroadcastContent,
  ): Promise<void> {
    let sent = 0;
    let failed = 0;
    let blocked = 0;

    try {
      for (let i = 0; i < userIds.length; i += this.concurrency) {
        const batch = userIds.slice(i, i + this.concurrency);
        const results = await Promise.allSettled(
          batch.map((chatId) => this.sendOne(chatId, content)),
        );

        for (const r of results) {
          if (r.status === 'fulfilled') {
            if (r.value === 'blocked') blocked++;
            else sent++;
          } else {
            failed++;
            const reason =
              r.reason instanceof Error ? r.reason.message : 'unknown error';
            this.logger.error(`Broadcast failed: ${reason}`);
          }
        }

        if (i + this.concurrency < userIds.length) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    } finally {
      this.isRunning = false;
    }

    this.logger.log(
      `Broadcast complete: ${sent} sent, ${blocked} blocked, ${failed} failed`,
    );
  }

  private async sendOne(
    chatId: number,
    content: BroadcastContent,
  ): Promise<'sent' | 'blocked'> {
    try {
      if (content.kind === 'photo') {
        await this.bot.telegram.sendPhoto(chatId, content.fileId, {
          caption: content.caption,
          caption_entities: content.captionEntities,
        });
      } else {
        await this.bot.telegram.sendMessage(chatId, content.text);
      }
      return 'sent';
    } catch (error: unknown) {
      if (
        error &&
        typeof error === 'object' &&
        'response' in error &&
        error.response &&
        typeof error.response === 'object' &&
        'error_code' in error.response &&
        error.response.error_code === 403
      ) {
        this.logger.warn(`User ${chatId} blocked the bot, skipping`);
        return 'blocked';
      }
      throw error;
    }
  }
}
