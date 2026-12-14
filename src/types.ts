import { z } from "zod";

export const id = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/)
  .refine((s) => /^[0-9]{1,20}$/.test(s) && BigInt(s) <= 18446744073709551615n);
export const timestamp = z.iso.datetime({ offset: true });
export const user = z.object({
  id,
  username: z.string(),
  global_name: z.string().nullish(),
  bot: z.boolean().optional(),
});
export const member = z.object({
  user,
  nick: z.string().nullish(),
  roles: z.array(id),
  joined_at: timestamp.nullish(),
});
export const guild = z.object({
  id,
  name: z.string(),
  owner: z.boolean().optional(),
  approximate_member_count: z.int().optional(),
  approximate_presence_count: z.int().optional(),
});
export const channel = z.object({
  id,
  type: z.int(),
  name: z.string().nullish(),
  parent_id: id.nullish(),
  position: z.int().optional(),
  topic: z.string().nullish(),
});
export const dm = z.object({
  id,
  type: z.int(),
  name: z.string().nullish(),
  last_message_id: id.nullish(),
  recipients: z.array(user),
});
export const thread = channel.extend({
  parent_id: id,
  owner_id: id.optional(),
  message_count: z.int().optional(),
  member_count: z.int().optional(),
  thread_metadata: z.object({
    archived: z.boolean(),
    archive_timestamp: timestamp,
    locked: z.boolean().optional(),
  }),
});
export const participant = z.object({ user_id: id, join_timestamp: timestamp });
const embed = z.object({
  type: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  url: z.string().optional(),
  fields: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
});
const component = z.looseObject({ type: z.int() });
const body = z.object({
  content: z.string(),
  type: z.int(),
  timestamp,
  flags: z.int().optional(),
  edited_timestamp: timestamp.nullish(),
  attachments: z
    .array(
      z.object({
        filename: z.string(),
        size: z.int(),
        url: z.string(),
        content_type: z.string().optional(),
        width: z.number().nullish(),
        height: z.number().nullish(),
      }),
    )
    .optional(),
  embeds: z.array(embed).optional(),
  components: z.array(component).optional(),
  sticker_items: z.array(z.object({ id, name: z.string(), format_type: z.int() })).optional(),
  poll: z
    .object({
      question: z.object({ text: z.string().optional() }),
      answers: z.array(
        z.object({
          answer_id: z.int(),
          poll_media: z.object({
            text: z.string().optional(),
            emoji: z.object({ name: z.string().nullish() }).optional(),
          }),
        }),
      ),
      expiry: timestamp.nullish(),
      results: z.object({ answer_counts: z.array(z.object({ id: z.int(), count: z.int() })) }).optional(),
    })
    .optional(),
});
const baseMessage = body.extend({
  id,
  channel_id: id,
  author: user.nullable(),
  mentions: z.array(user).optional(),
  message_reference: z
    .object({
      type: z.int().optional(),
      message_id: id.optional(),
      channel_id: id.optional(),
      guild_id: id.optional(),
    })
    .optional(),
  thread: channel.optional(),
  reactions: z
    .array(z.object({ count: z.int(), emoji: z.object({ name: z.string().nullable(), id: id.nullable() }) }))
    .optional(),
  message_snapshots: z.array(z.object({ message: body })).optional(),
});
export const message = baseMessage.extend({ referenced_message: baseMessage.nullish() });
export const search = z.object({
  threads: z.array(z.object({ id })).optional(),
  messages: z.array(z.array(message)),
  total_results: z.int(),
  doing_deep_historical_index: z.boolean().optional(),
  documents_indexed: z.int().optional(),
});
export const pins = z.object({
  items: z.array(z.object({ message, pinned_at: timestamp })),
  has_more: z.boolean(),
});
