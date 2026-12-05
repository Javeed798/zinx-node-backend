import { randomUUID } from 'node:crypto';

import type { Logger } from '../../common/logger.js';
import { RowIterator, SqlPageIterator } from '../sql/row-iterator.js';
import { SqlQuery } from '../sql/query-prototype.js';
import type { UnitOfWork } from '../sql/unit-of-work.js';
import { OutboxMessageBuilder, type OutboxMessage } from './message.js';
import type { MessageBus } from './message-bus.js';

const PENDING = new SqlQuery(
  `SELECT id, topic, payload
     FROM platform_outbox
    WHERE published_at IS NULL
    ORDER BY created_at`,
);

type OutboxRow = {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
};

/** After commit, unpublished rows are published in-process and then marked. */
export class OutboxRelay {
  constructor(
    private readonly unitOfWork: UnitOfWork,
    private readonly bus: MessageBus,
    private readonly logger: Logger,
  ) {}

  async enqueue(
    sql: { query: (text: string, params?: readonly unknown[]) => Promise<unknown> },
    message: OutboxMessage,
  ): Promise<void> {
    await sql.query(
      `INSERT INTO platform_outbox (id, topic, payload)
       VALUES ($1, $2, $3::jsonb)`,
      [randomUUID(), message.topic, JSON.stringify(message.payload)],
    );
  }

  async flush(): Promise<void> {
    const pending: OutboxRow[] = [];

    try {
      for await (const row of new SqlPageIterator<OutboxRow>(this.unitOfWork, PENDING, 20)) {
        pending.push(normalize(row));
        if (pending.length >= 100) {
          break;
        }
      }
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'outbox scan skipped',
      );
      return;
    }

    for (const row of new RowIterator(pending)) {
      try {
        await this.bus.publish(
          new OutboxMessageBuilder()
            .topic(row.topic)
            .key(row.id)
            .payload(row.payload)
            .build(),
        );
        await this.unitOfWork.run((sql) =>
          sql.query(
            `UPDATE platform_outbox
                SET published_at = now()
              WHERE id = $1
                AND published_at IS NULL`,
            [row.id],
          ),
        );
      } catch (error) {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error), id: row.id },
          'outbox publish failed — row stays unpublished',
        );
        return;
      }
    }
  }
}

function normalize(row: OutboxRow): OutboxRow {
  const payload =
    typeof row.payload === 'string'
      ? (JSON.parse(row.payload) as Record<string, unknown>)
      : row.payload;

  return { id: row.id, topic: row.topic, payload };
}
