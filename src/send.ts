import type { PayloadRequest } from 'payload'

import { emit, isTransactionId, toInvitation } from './support.js'
import type { Resolved } from './types.js'

/**
 * Hands the link, and the code when there is one, to the host's `send` once the save is certain. Inside a transaction,
 * Payload's own or the host's, that is after the commit, and a rollback sends nothing. With no transaction the save is
 * already in the database, so the email goes out here. Only a host that passed `allowNoTransactions: true` gets that far,
 * because a send and a reissue with no transaction are refused for everyone else. A database without transactions can
 * leave a pending null or an empty object as the request's transaction id, and neither one counts as a transaction.
 */
export async function queueSend(req: PayloadRequest, r: Resolved, doc: Record<string, unknown>, token: string, code: string | undefined): Promise<void> {
  const o = r.options
  const db = req.payload.db
  const url = typeof o.linkUrl === 'function' ? o.linkUrl(token) : `${o.linkUrl}${o.linkUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
  const invitation = toInvitation(doc)
  const id = doc.id as string | number
  // `later` is the request without the finished transaction.
  const deliver = async (later: PayloadRequest) => {
    let what = 'sent'
    try {
      await o.send({ req: later, invitation, url, ...(code === undefined ? {} : { code }) })
      await emit(later, r, { type: 'sent', invitation: id })
    } catch {
      what = 'sending failed'
      await emit(later, r, { type: 'sendFailed', invitation: id, reason: 'send-threw' })
    }
    try {
      const fresh = (await db.findOne({ collection: r.slug as never, where: { id: { equals: id } }, req: later })) as { history?: { at: string; what: string }[] } | null
      await db.updateOne({ collection: r.slug as never, id, data: { history: [...(fresh?.history ?? []), { at: new Date().toISOString(), what }] }, req: later })
    } catch {
      later.payload.logger.error('payload-plugin-invitations: the history line for a send could not be saved')
    }
  }
  const transaction = await req.transactionID
  if (r.afterCommit.watched && isTransactionId(transaction)) {
    const outside = new Proxy(req, {
      get: (target, key) => {
        if (key === 'transactionID') return undefined
        const value = Reflect.get(target, key, target) as unknown
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      },
    })
    const waiting = r.afterCommit.waiting
    waiting.set(String(transaction), [...(waiting.get(String(transaction)) ?? []), () => deliver(outside)])
  } else {
    await deliver(req)
  }
}
