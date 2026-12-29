import { eventHealth } from './event-relay.mjs';
import { listGlobalEvents } from './events.mjs';
import { deliveryProjectionForPerson } from './subscribers/delivery-match.mjs';

/**
 * 事件与投影的只读接口。只新增 GET，不改任何既有接口的行为与返回结构。
 * - /events/health：每个工作的 lag、最老未消费事件年龄、订阅清单与位点；
 * - /events/global：不归属任何工作空间的全局事件（能力安装 / 客户端授权 / Token 签发 / 记忆等）；
 * - /projections/deliveries：交付三件套的服务端投影（读不到 ready=false，前端回落拼装）。
 */
export function mountEventReadRoutes(api, { requireScope, wrap }) {
  api.get('/events/health', requireScope('result:read'), wrap((req, res) => {
    res.json({ data: eventHealth({ personId: req.person.id }) });
  }));

  api.get('/events/global', requireScope('result:read'), wrap((req, res) => {
    const items = listGlobalEvents({
      recipientType: req.query.recipient_type ? String(req.query.recipient_type) : '',
      afterSeq: req.query.after_seq ? Number(req.query.after_seq) : 0,
      limit: req.query.limit ? Number(req.query.limit) : 100,
    });
    res.json({ data: { items } });
  }));

  api.get('/projections/deliveries', requireScope('result:read'), wrap((req, res) => {
    res.json({
      data: deliveryProjectionForPerson(req.person.id, {
        workspaceId: String(req.query.workspace_id ?? '').trim(),
      }),
    });
  }));
}