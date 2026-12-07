/** Every background job the outbox worker runs, by event type. */
import type { OutboxHandler } from './outbox-worker.js';
import { captureTransportActivity, TRANSPORT_CAPTURED_EVENT } from './esg-capture.js';
import { DELIVER_EVENT, deliverNotification, notifyTechnicianAssigned } from '../notifications/index.js';

export const OUTBOX_HANDLERS: Record<string, OutboxHandler> = {
  [TRANSPORT_CAPTURED_EVENT]: captureTransportActivity,
  [DELIVER_EVENT]: deliverNotification,
  'vms.service.technician_assigned.v1': notifyTechnicianAssigned,
};
