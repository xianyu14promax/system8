import {
  createHubMessage,
  hubUnreadCount,
  listHubMessages,
  markAllHubMessagesRead,
  markHubMessageRead,
} from './messages.mjs';

/**
 * 消息中台 API：统一收件箱、发送通知/任务、已读与全部已读。
 * 所有读取按当前身份裁剪；写入走 CSRF 校验。
 */
export function mountMessageRoutes(api, { requireScope, csrf, wrap, recordAudit }) {
  const read = requireScope('result:read');

  api.get('/messages', read, wrap((req, res) => {
    res.json({
      data: listHubMessages(req.person.id, {
        box: req.query.box,
        channel: req.query.channel,
        bucket: req.query.bucket,
        unread: req.query.unread,
        q: req.query.q,
        limit: req.query.limit,
      }),
    });
  }));

  api.get('/messages/summary', read, wrap((req, res) => {
    res.json({ data: hubUnreadCount(req.person.id) });
  }));

  api.post('/messages', read, csrf, wrap((req, res) => {
    const created = createHubMessage(req.person, req.body ?? {});
    recordAudit?.(req.person.id, req.session?.tokenId ?? null, 'message.hub.send', true, created.item.id);
    res.status(201).json({ data: created });
  }));

  api.post('/messages/read', read, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    const read = body.read !== false && body.read !== 0;
    res.json({ data: markHubMessageRead(req.person.id, body.id, read) });
  }));

  api.post('/messages/read-all', read, csrf, wrap((req, res) => {
    const body = req.body ?? {};
    res.json({ data: markAllHubMessagesRead(req.person.id, { channel: body.channel, bucket: body.bucket }) });
  }));
}