import type { CollectionConfig, Field, PayloadRequest } from 'payload'

/** One kind of thing an invitation can offer. */
export type OfferKind = {
  /** Stored on the invitation, for example `member` or `captain`. */
  value: string
  /** What the person reads on the offer page. */
  label: string
  /** The collections the target may come from. With this set, every offer of this kind needs a target. */
  relationTo?: string[]
}

/** An invitation as the host's functions see it. It never carries a hash. */
export type Invitation = {
  id: string | number
  delivery: 'email'
  email: string
  name?: string | null
  note?: string | null
  offers: { kind: string; label?: string | null; target?: { relationTo: string; value: string | number } | null }[]
  status: 'pending' | 'answered' | 'withdrawn' | 'expired'
  expires: string
  /** True when the invitation was made with a code beside its link (codes on). */
  hasCode?: boolean | null
  /** When the code stops working. Empty when it has no end. */
  codeExpires?: string | null
  invitedBy?: string | number | { id: string | number } | null
  [key: string]: unknown
}

export type InvitationOffer = Invitation['offers'][number]

export type InvitationEventType = 'created' | 'sent' | 'sendFailed' | 'withdrawn' | 'answered' | 'offerAccepted' | 'offerDeclined' | 'limitHit' | 'codeReissued'

/** What `onEvent` receives. It never carries a token, a hash or free text. */
export type InvitationEvent = {
  type: InvitationEventType
  invitation: string | number | null
  /** The signed-in account that did it, if any. */
  actor: string | number | null
  at: Date
  /** The offer kind, for the per-offer events. */
  offer?: string
  /** A short code such as `send-threw` or `no-address`, never free text. */
  reason?: string
  /** For `limitHit`: which limit. A paused code's `limitHit` carries no invitation id. */
  limit?: LimitName
  /** For `answered` and the per-offer events: `code` when the answer came with a code. Left out for a link. */
  via?: 'code'
  /** The request, which carries the transaction when the host opened one. */
  req: PayloadRequest
}

export type LimitName = 'link' | 'send' | 'code' | 'codeDaily'

export type LimitRule = { max?: number; seconds?: number }

export type Account = { id: string | number; [key: string]: unknown }

export type InvitationsOptions = {
  /** Turns the plugin on. Off keeps the collection and refuses every send and answer. Default true. Only `true` or `false` is taken. */
  enabled?: boolean
  /** The collection's slug. Default `invitations`. */
  slug?: string
  /** Your auth collection. Default `admin.user`, else `users`. */
  usersSlug?: string
  /** The kinds of thing an invitation can offer. */
  offers: OfferKind[]
  /**
   * Who may send this invitation. Only an exact `true` passes. With no function, nobody can. `operation` is `create` for a
   * send. It is `withdraw`, with the stored record as `data`, when the sender of a waiting invitation withdraws it. Only the
   * sender is ever asked about a withdrawal. It is `reissue`, again with the stored record, when the sender asks for a new code.
   */
  canInvite?: (args: { req: PayloadRequest; data: Record<string, unknown>; operation: 'create' | 'withdraw' | 'reissue' }) => boolean | Promise<boolean>
  /** Who may read it, and withdraw it whoever sent it. Only an exact `true` passes. With no function, nobody can. */
  canManage?: (args: { req: PayloadRequest; doc: Invitation }) => boolean | Promise<boolean>
  /** Who may delete a record. Only an exact `true` passes. Default: nobody. */
  canDelete?: (args: { req: PayloadRequest; doc: Invitation }) => boolean | Promise<boolean>
  /**
   * Whether the account may take these offers. Only an exact `true` allows. Anything else, or a throw, refuses with one plain
   * message that is the same for every reason, so a refusal tells nobody why. A refusal spends nothing. With no function, every account may try, and `grant` decides.
   */
  canAccept?: (args: { req: PayloadRequest; invitation: Invitation; offers: InvitationOffer[]; user: Account }) => unknown
  /**
   * Gives one accepted offer to the account. Throwing refuses that offer and the others carry on. The person answering is told
   * the offer was refused, with no reason. The plugin stores and reports only that the person accepted, so staff and the audit
   * trail can't tell a refused grant from a given one. Keep your own note of a refusal if you need one.
   */
  grant: (args: { req: PayloadRequest; invitation: Invitation; offer: InvitationOffer; user: Account }) => void | Promise<void>
  /**
   * Emails the link. Called once, after the save is committed. A save that is rolled back sends nothing. With `codes` on it
   * gets the code too, once, and it is called again with a fresh link and code when a code is reissued.
   */
  send: (args: { req: PayloadRequest; invitation: Invitation; url: string; code?: string }) => void | Promise<void>
  /** The page where the person opens the invitation. A string gets `?token=<token>` added. A function builds the whole address. */
  linkUrl: string | ((token: string) => string)
  /** Receives every step, for your audit log. Its failures are logged and change nothing. */
  onEvent?: (event: InvitationEvent) => void | Promise<void>
  /** How long an emailed link lasts. Default 7. */
  linkDays?: number
  /**
   * Turns on invitation codes beside the emailed link. Every new invitation also gets a code, which reaches `send` once.
   * `lifetimeDays` is how long a code lasts. Left out, a code has no end date and works until the invitation is answered
   * or withdrawn.
   */
  codes?: { lifetimeDays?: number | null }
  /** Names the sender on the offer page, for example from their profile. */
  senderLabel?: (user: Record<string, unknown>) => string | undefined
  /** Returns true when the session is read-only, such as an administrator viewing the site as someone else. Every write is refused then. */
  isReadOnly?: (req: PayloadRequest) => boolean
  limits?: {
    /** Looking up or answering a link, per network address. Default 10 an hour. */
    link?: LimitRule
    /** Invitations sent and codes reissued, per sender. Default 50 an hour. */
    send?: LimitRule
    /** Looking up or claiming a code, per network address. Default 10 an hour. */
    code?: LimitRule
    /** Tries against one code, from any address. Default 20 a day. Past it the code pauses. It never ends the invitation. */
    codeDaily?: LimitRule
    /** Your own limiter. Only an exact `true` lets the try through. With it set, the plugin stores no counters. */
    allow?: (name: LimitName, key: string) => boolean | Promise<boolean>
    /**
     * How many proxies you run in front of the site, each adding the address it saw to `x-forwarded-for`. The plugin reads the
     * entry that many from the end, which is the one your outermost proxy wrote. Without it no header is read at all.
     */
    proxies?: number
    /** The caller's network address, read your own way. Used in place of `proxies`. A try with no address is refused. */
    addressOf?: (req: PayloadRequest) => string | undefined
  }
  /**
   * Lets the site start on a database that has no transactions, such as a MongoDB that isn't a replica set, or an adapter
   * with transactions turned off. Default false, and the site refuses to start there. With `true` the email goes out
   * straight after the save, and a failure later in the same request undoes neither the save nor the email. The same
   * option decides a single send or withdrawal whose request carries no transaction, such as a Local API call with
   * `disableTransaction: true`: refused with a 500 by default, let through with `true`. Only `true` or `false` is taken.
   */
  allowNoTransactions?: boolean
  /** The key for hashing tokens. Default: Payload's own secret. Changing it ends every waiting link. */
  secret?: string
  overrides?: {
    labels?: CollectionConfig['labels']
    group?: string
    /** Extra fields. The sender may fill them at create. After that they are locked like the rest. */
    fields?: Field[]
  }
}

export type Resolved = {
  slug: string
  limitsSlug: string
  usersSlug: string
  options: InvitationsOptions
  linkSeconds: number
  /** Whether codes are on. */
  codes: boolean
  /** How long a code lasts, or null for no end. */
  codeSeconds: number | null
  builtInLimits: boolean
  /** Work that waits for a transaction to commit, by transaction id. Filled only once the adapter's commit is watched. */
  afterCommit: { watched: boolean; waiting: Map<string, (() => Promise<void>)[]> }
}
